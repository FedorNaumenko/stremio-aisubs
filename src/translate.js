'use strict';

const { langName } = require('./config');

const BATCH_SIZE = parseInt(process.env.TRANSLATE_BATCH_SIZE || '20', 10);

function systemPrompt(lang) {
  return [
    `You are a professional ${lang} subtitle translator.`,
    `Translate each numbered subtitle line into natural, fluent, modern ${lang}.`,
    'Rules:',
    `- Return ONLY a JSON array of objects: [{"i": <number>, "t": "<${lang} text>"}].`,
    '- Keep the exact same set of indices you were given. Do not merge or split lines.',
    '- Preserve line breaks inside a cue using \\n.',
    '- Keep proper nouns, brand names and on-screen text sensible; transliterate names when natural.',
    '- Match the register and tone (slang stays casual, formal stays formal).',
    '- Keep gender/formality consistent for a given speaker across lines.',
    '- Do not translate non-speech markers like [music] or (laughs); leave them as-is.',
    '- Output text in logical reading order (the player handles RTL display).',
    '- No commentary, no markdown, JSON only.',
  ].join('\n');
}

function stripFences(text) {
  return text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

async function callGemini(apiKey, batchJson, lang) {
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt(lang) }] },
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
    // MAX_TOKENS etc. — the JSON is truncated, but the lines the model *did* finish
    // are still good. Return it so the caller can salvage them; throwing here is what
    // used to make a whole batch fall back to English.
    console.warn(`[translate] Gemini finishReason=${cand.finishReason}, salvaging partial response`);
  }
  return text;
}

async function callOpenAI(apiKey, batchJson, lang) {
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt(lang) + '\nWrap the array in {"lines": [...]}.' },
        { role: 'user', content: batchJson },
      ],
    }),
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

// Salvage {"i":N,"t":"..."} pairs out of JSON that won't parse (truncated mid-array
// is the common case). Keeps the lines the model did finish instead of throwing the
// whole batch away and leaking source text.
function salvagePairs(text) {
  const out = [];
  const re = /"i"\s*:\s*(\d+)\s*,\s*"t"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    // Re-parse as a JSON string so \n, \" and \uXXXX are unescaped correctly.
    try { out.push({ i: parseInt(m[1], 10), t: JSON.parse(`"${m[2]}"`) }); } catch (_) {}
  }
  return out;
}

function parseModelArray(raw) {
  const text = stripFences(raw);
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { return salvagePairs(text); }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.lines)) return parsed.lines;
  return salvagePairs(text);
}

// Ask the model for the lines of `cues` that are still null in `out`, and fill them
// in place. Returns the number still missing afterwards, so a retry re-asks only for
// those (cheaper, and far likelier to fit the output budget than the whole batch).
async function translateBatch(cues, config, out) {
  const provider = config.translateProvider || 'gemini';
  const lang = langName(config.targetLang);
  const todo = cues.map((c, i) => ({ i, t: c.text })).filter((x) => out[x.i] == null);
  if (!todo.length) return 0;
  const payload = JSON.stringify(todo);

  let raw;
  if (provider === 'openai') raw = await callOpenAI(config.openaiKey, payload, lang);
  else raw = await callGemini(config.geminiKey, payload, lang);

  const arr = parseModelArray(raw);
  // Only accept indices we actually asked for. A retry sends a short list, and a model
  // that renumbers it 0..n-1 would otherwise overwrite lines that are already correct —
  // wrong text on screen is worse than leaving one line in English.
  const asked = new Set(todo.map((x) => x.i));
  for (const item of arr) {
    const idx = typeof item.i === 'number' ? item.i : parseInt(item.i, 10);
    if (asked.has(idx) && typeof item.t === 'string') out[idx] = item.t;
  }
  const missing = out.reduce((n, t) => n + (t == null ? 1 : 0), 0);
  if (missing && !arr.length) {
    throw new Error(`unparseable model response (${raw.length} chars): ${raw.slice(0, 200)}`);
  }
  return missing;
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

// Translate a full cue list to config.targetLang, preserving timings. Returns new
// cues. Throws if not a single line got translated (so we never cache untranslated
// source as a translation). onProgress(partialCues) is called after each batch
// completes, in timestamp order, so callers can serve a growing file while work runs.
async function translateCues(cues, config, onProgress) {
  const batches = [];
  for (let i = 0; i < cues.length; i += BATCH_SIZE) batches.push(cues.slice(i, i + BATCH_SIZE));

  const translatedBatches = new Array(batches.length);
  let filledTotal = 0;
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
      // Partial results accumulate across attempts — a truncated response still
      // contributes its finished lines, and only the gaps are re-asked.
      const out = new Array(batch.length).fill(null);
      let missing = batch.length;
      let lastErr = null;
      for (let attempt = 0; attempt < 3 && missing > 0; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 500 * attempt));
        try {
          missing = await translateBatch(batch, config, out);
          lastErr = missing ? new Error(`${missing}/${batch.length} lines not returned`) : null;
        } catch (err) {
          lastErr = err;
        }
      }
      filledTotal += batch.length - missing;
      if (missing) {
        console.error(`[translate] batch ${idx}: ${missing}/${batch.length} lines kept as source:`, lastErr && lastErr.message);
      }
      translatedBatches[idx] = out.map((t, j) => (t == null ? batch[j].text : t));
      done++;
      console.log(`[translate] batch ${idx} done (${done}/${batches.length})`);
      emit();
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker));

  // Count lines, not batches: batches that fill 1 of 20 and give up would otherwise
  // pass this check and get near-total source text cached as a "translation".
  if (!filledTotal) {
    throw new Error('all translation batches failed (check API key / provider)');
  }

  const result = [];
  batches.forEach((batch, idx) => {
    const translated = translatedBatches[idx];
    batch.forEach((c, j) => result.push({ start: c.start, end: c.end, text: translated[j] }));
  });
  return result;
}

module.exports = { translateCues, parseModelArray };
