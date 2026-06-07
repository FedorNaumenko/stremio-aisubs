'use strict';

const BATCH_SIZE = parseInt(process.env.TRANSLATE_BATCH_SIZE || '20', 10);

const SYSTEM_PROMPT = [
  'You are a professional Hebrew subtitle translator.',
  'Translate each numbered subtitle line into natural, fluent, modern Hebrew.',
  'Rules:',
  '- Return ONLY a JSON array of objects: [{"i": <number>, "t": "<hebrew text>"}].',
  '- Keep the exact same set of indices you were given. Do not merge or split lines.',
  '- Preserve line breaks inside a cue using \\n.',
  '- Keep proper nouns, brand names and on-screen text sensible; transliterate names when natural.',
  '- Match the register and tone (slang stays casual, formal stays formal).',
  '- Keep gender/formality consistent for a given speaker across lines.',
  '- Do not translate non-speech markers like [music] or (laughs); leave them as-is.',
  '- Output Hebrew text in logical reading order (the player handles RTL display).',
  '- No commentary, no markdown, JSON only.',
].join('\n');

function stripFences(text) {
  return text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

async function callGemini(apiKey, batchJson) {
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: batchJson }] }],
    generationConfig: {
      temperature: 0.3,
      responseMimeType: 'application/json',
      maxOutputTokens: 8192,
      // Disable "thinking" — it burns the output budget and truncates the JSON
      // (the root cause of the silent English-passthrough bug).
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const cand = data.candidates?.[0];
  const text = cand?.content?.parts?.[0]?.text || '';
  if (!text) {
    throw new Error(`Gemini empty response (finishReason=${cand?.finishReason || '?'})`);
  }
  if (cand?.finishReason && cand.finishReason !== 'STOP') {
    // MAX_TOKENS etc. — the JSON is almost certainly truncated.
    throw new Error(`Gemini finishReason=${cand.finishReason} (likely truncated)`);
  }
  return text;
}

async function callOpenAI(apiKey, batchJson) {
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT + '\nWrap the array in {"lines": [...]}.' },
        { role: 'user', content: batchJson },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

function parseModelArray(raw) {
  const text = stripFences(raw);
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { return null; }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.lines)) return parsed.lines;
  return null;
}

async function translateBatch(cues, config) {
  const provider = config.translateProvider || 'gemini';
  const payload = JSON.stringify(cues.map((c, i) => ({ i, t: c.text })));
  let raw;
  if (provider === 'openai') raw = await callOpenAI(config.openaiKey, payload);
  else raw = await callGemini(config.geminiKey, payload);

  const arr = parseModelArray(raw);
  if (!arr) {
    // Unparseable / truncated JSON — surface it so the batch is retried instead
    // of silently caching the English source as "Hebrew".
    throw new Error(`unparseable model response (${raw.length} chars): ${raw.slice(0, 200)}`);
  }

  const out = cues.map((c) => c.text); // fallback to original (per-line)
  let filled = 0;
  for (const item of arr) {
    const idx = typeof item.i === 'number' ? item.i : parseInt(item.i, 10);
    if (idx >= 0 && idx < out.length && typeof item.t === 'string') {
      out[idx] = item.t;
      filled++;
    }
  }
  // If the model dropped a meaningful chunk of lines (truncation), retry rather
  // than serve a half-translated batch.
  if (filled < Math.ceil(cues.length * 0.8)) {
    throw new Error(`only ${filled}/${cues.length} lines translated (incomplete)`);
  }
  return out;
}

const CONCURRENCY = parseInt(process.env.TRANSLATE_CONCURRENCY || '4', 10);

// Assemble every batch translated so far into a timestamp-ordered cue list.
function collectDone(batches, translatedBatches) {
  const out = [];
  batches.forEach((batch, bi) => {
    const tr = translatedBatches[bi];
    if (!tr) return; // batch not finished yet -> leave a gap, filled later
    batch.forEach((c, j) => out.push({ start: c.start, end: c.end, text: tr[j] }));
  });
  out.sort((a, b) => a.start - b.start);
  return out;
}

// Translate a full cue list to Hebrew, preserving timings. Returns new cues.
// Throws if every batch fails (so we never cache untranslated source as Hebrew).
// onProgress(partialCues) is called after each batch completes, in timestamp
// order, so callers can serve a growing subtitle file while work continues.
async function translateToHebrew(cues, config, onProgress) {
  const batches = [];
  for (let i = 0; i < cues.length; i += BATCH_SIZE) batches.push(cues.slice(i, i + BATCH_SIZE));

  const translatedBatches = new Array(batches.length);
  let failures = 0;
  let done = 0;
  let next = 0;

  function emit() {
    if (!onProgress) return;
    try { onProgress(collectDone(batches, translatedBatches)); } catch (_) {}
  }

  async function worker() {
    while (next < batches.length) {
      const idx = next++;
      const batch = batches[idx];
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          translatedBatches[idx] = await translateBatch(batch, config);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
      if (lastErr) {
        failures++;
        console.error(`[translate] batch ${idx} failed after retries, keeping source:`, lastErr.message);
        translatedBatches[idx] = batch.map((c) => c.text);
      }
      done++;
      console.log(`[translate] batch ${idx} done (${done}/${batches.length})`);
      emit();
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));

  if (failures === batches.length) {
    throw new Error('all translation batches failed (check API key / provider)');
  }

  const result = [];
  batches.forEach((batch, idx) => {
    const translated = translatedBatches[idx];
    batch.forEach((c, j) => result.push({ start: c.start, end: c.end, text: translated[j] }));
  });
  return result;
}

module.exports = { translateToHebrew };
