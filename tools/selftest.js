'use strict';

// Offline self-check — no API keys, no network, no media. `npm test`.
// Covers the logic that is easy to break silently: hallucination trimming,
// salvaging truncated model JSON, and the retry merge that stops source text
// from leaking into the output.

const assert = require('assert');

const { cleanBoundary, isNonSpeech, pickAudioStream } = require('../src/transcribe');
const { translateCues, parseModelArray } = require('../src/translate');
const { normalize, langName } = require('../src/config');
const { parseSrt, buildSrt } = require('../src/lib/srt');

const cue = (start, end, text) => ({ start, end, text });

// ---------- hallucination trim (the widened 3000ms window) ----------

{
  const chunk = [
    cue(500, 2000, 'The End.'),        // whisper filler on a near-silent lead-in
    cue(2500, 4000, 'Get in, we are late.'),
    cue(90000, 92000, 'The End.'),     // mid-chunk: could be real dialogue, keep it
    cue(178500, 179900, 'Thank you for watching'),
    cue(60000, 60000, 'zero length'),
  ];
  const kept = cleanBoundary(chunk, 0, 180000).map((c) => c.text);
  assert.deepStrictEqual(kept, ['Get in, we are late.', 'The End.'],
    'boundary trim: drop edge hallucinations + zero-length, keep mid-chunk text');

  // 2500ms in used to survive the old 1500ms window — lock the widening in.
  assert.strictEqual(cleanBoundary([cue(2400, 2900, 'The End.')], 0, 180000).length, 0,
    'boundary trim: 3000ms window covers a cue starting at 2.4s');

  // The whole-file path passes chunkEnd = last cue end; the trailing cue is at the edge.
  assert.deepStrictEqual(
    cleanBoundary([cue(1000, 2000, 'Hello.'), cue(50000, 51000, 'Subscribe to my channel')], 0, 51000)
      .map((c) => c.text),
    ['Hello.'], 'whole-file path trims the trailing hallucination');
}

assert.ok(isNonSpeech('[music]') && isNonSpeech('(laughs)') && isNonSpeech('♪'), 'non-speech tags dropped');
assert.ok(!isNonSpeech('(laughs) that is absurd'), 'mixed line kept');

// ---------- audio track selection ----------

{
  // Real layout from a dubbed release: two Russian dubs before the English track.
  // ffmpeg's default (-vn, no -map) takes index 1 and transcribes the dub.
  const dubbed = [
    { index: 1, tags: { language: 'rus', title: 'Кураж-Бамбей' } },
    { index: 2, tags: { language: 'rus', title: 'СТС' } },
    { index: 3, tags: { language: 'eng', title: 'English' } },
  ];
  assert.strictEqual(pickAudioStream(dubbed, 'eng').index, 3, 'picks the English track, not ffmpeg default');
  assert.strictEqual(pickAudioStream(dubbed, 'rus').index, 1, 'honours a different AUDIO_LANG');

  // No match -> first track, so we still produce something rather than no audio
  // (an empty -map is what caused "Output file does not contain any stream").
  assert.strictEqual(pickAudioStream(dubbed, 'jpn').index, 1, 'no match falls back to first track');
  assert.strictEqual(pickAudioStream([{ index: 1 }], 'eng').index, 1, 'untagged single track');
  assert.strictEqual(pickAudioStream([], 'eng'), null, 'no audio -> null');
}

// ---------- salvaging truncated / malformed model JSON ----------

{
  // Truncated mid-array (MAX_TOKENS) — the finished objects must survive.
  const truncated = '[{"i":0,"t":"שלום"},{"i":1,"t":"מה קורה"},{"i":2,"t":"חצי מש';
  assert.deepStrictEqual(parseModelArray(truncated), [{ i: 0, t: 'שלום' }, { i: 1, t: 'מה קורה' }],
    'salvage: keeps complete pairs from a truncated array');

  // Escapes must be unescaped, not taken literally — a naive [^"]* regex mangles these.
  const escaped = '[{"i":0,"t":"line one\\nline two"},{"i":1,"t":"he said \\"go\\" then left"}] trailing junk';
  assert.deepStrictEqual(parseModelArray(escaped),
    [{ i: 0, t: 'line one\nline two' }, { i: 1, t: 'he said "go" then left' }],
    'salvage: \\n and escaped quotes decoded');

  // Well-formed responses still take the fast path, in both shapes.
  assert.deepStrictEqual(parseModelArray('```json\n[{"i":0,"t":"x"}]\n```'), [{ i: 0, t: 'x' }], 'fenced array');
  assert.deepStrictEqual(parseModelArray('{"lines":[{"i":0,"t":"x"}]}'), [{ i: 0, t: 'x' }], 'openai object shape');
  assert.deepStrictEqual(parseModelArray('total garbage'), [], 'garbage -> no pairs');
}

// ---------- retry merge: partial batches must not leak source text ----------

// Stub the Gemini endpoint. Attempt 1 hits the output budget and truncates after 2 of
// 3 lines — `finishReason: 'MAX_TOKENS'`, which is what real truncation looks like and
// which callGemini must NOT throw on, or there is nothing to salvage. Attempt 2 returns
// only the still-missing line. Neither response alone is complete, so the old
// "retry the whole batch, keep source on failure" path leaked English.
async function testRetryMerge() {
  const realFetch = globalThis.fetch;
  const asked = [];
  let call = 0;
  const reply = (text, finishReason) => new Response(
    JSON.stringify({ candidates: [{ finishReason, content: { parts: [{ text }] } }] }),
    { headers: { 'Content-Type': 'application/json' } });

  globalThis.fetch = async (_url, opts) => {
    const sent = JSON.parse(JSON.parse(opts.body).contents[0].parts[0].text);
    asked.push(sent.map((s) => s.i));
    call++;
    if (call === 1) return reply('[{"i":0,"t":"אחת"},{"i":1,"t":"שתיים"},{"i":2,"t":"של', 'MAX_TOKENS');
    return reply('[{"i":2,"t":"שלוש"}]', 'STOP');
  };

  try {
    const cues = [cue(0, 1000, 'one'), cue(1000, 2000, 'two'), cue(2000, 3000, 'three')];
    const out = await translateCues(cues, normalize({ geminiKey: 'x' }));
    assert.deepStrictEqual(out.map((c) => c.text), ['אחת', 'שתיים', 'שלוש'],
      'retry merge: every line translated, no English left');
    assert.deepStrictEqual(out.map((c) => c.start), [0, 1000, 2000], 'timings preserved');
    assert.deepStrictEqual(asked, [[0, 1, 2], [2]], 'retry re-asks only the missing index');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// A retry sends a one-element list; a model that renumbers it to i:0 must not clobber
// line 0, which is already correctly translated.
async function testRenumberedRetryIgnored() {
  const realFetch = globalThis.fetch;
  let call = 0;
  const reply = (text, finishReason) => new Response(
    JSON.stringify({ candidates: [{ finishReason, content: { parts: [{ text }] } }] }),
    { headers: { 'Content-Type': 'application/json' } });

  globalThis.fetch = async () => {
    call++;
    if (call === 1) return reply('[{"i":0,"t":"אחת"},{"i":1,"t":"שת', 'MAX_TOKENS');
    return reply('[{"i":0,"t":"שתיים"}]', 'STOP'); // wrong index — line 1's text as i:0
  };

  try {
    const out = await translateCues([cue(0, 1000, 'one'), cue(1000, 2000, 'two')],
      normalize({ geminiKey: 'x' }));
    assert.deepStrictEqual(out.map((c) => c.text), ['אחת', 'two'],
      'renumbered retry ignored: line 0 keeps its correct translation');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// Nothing translated at all -> throw rather than cache the source as a translation.
async function testTotalFailure() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 500 });
  try {
    await assert.rejects(
      () => translateCues([cue(0, 1000, 'one')], normalize({ geminiKey: 'x' })),
      /all translation batches failed/, 'total failure throws instead of returning source');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ---------- target language plumbing ----------

{
  assert.strictEqual(normalize({}).targetLang, 'heb', 'default stays Hebrew for old install URLs');
  assert.strictEqual(normalize({ targetLang: 'spa' }).targetLang, 'spa', 'user choice honoured');
  assert.strictEqual(normalize({ targetLang: 'klingon' }).targetLang, 'heb', 'unknown code falls back');
  assert.strictEqual(langName('spa'), 'Spanish');
  assert.strictEqual(langName(undefined), 'Hebrew');
}

// ---------- cue timing is tightened to speech, not left tiling the audio ----------

{
  const { keyFor } = require('../src/lib/cache');
  // One key per (id, lang, mode) — Stremio's varying `extra` used to mint a new key
  // per request and run the whole job twice.
  assert.strictEqual(keyFor('tt1:3:9', 'heb', 'transcribe'), keyFor('tt1:3:9', 'heb', 'transcribe'),
    'same content -> same key');
  assert.notStrictEqual(keyFor('tt1:3:9', 'heb', 'transcribe'), keyFor('tt1:3:9', 'spa', 'transcribe'),
    'language still separates cache entries');
  assert.notStrictEqual(keyFor('tt1:3:9', 'heb', 'transcribe'), keyFor('tt1:3:9', 'heb', 'auto'),
    'mode still separates cache entries');
}

{
  const { tightenTimings } = require('../src/transcribe');
  // Real timings from a Whisper run — segments tile the audio edge to edge, so
  // "Anything yet?" (13 chars) occupied the screen for a full 5 seconds.
  const out = tightenTimings([
    cue(0, 5000, 'Anything yet?'),
    cue(5000, 7000, 'Diopens it, and there on his porch is the snail,'),
    cue(7000, 30000, 'x'.repeat(400)),
  ]);
  assert.strictEqual(out[0].end, 1200, 'short line clamped to the 1200ms floor, not left hanging 5s');
  assert.strictEqual(out[1].end, 7000, 'a cue that already fits its text is left alone');
  assert.strictEqual(out[2].end, 7000 + 7000, 'very long text capped at MAX_CUE_MS');
  assert.ok(out.every((c) => c.end > c.start), 'never produces a zero/negative duration');
  // Only ever shortens — a tightened cue can never run into the next one.
  assert.ok(out.every((c, i) => c.end <= [5000, 7000, 30000][i]), 'never extends past the original end');
}

// ---------- RTL punctuation ----------

{
  const { isRtl } = require('../src/config');
  assert.ok(isRtl('heb') && isRtl('ara'), 'hebrew/arabic are RTL');
  assert.ok(!isRtl('spa') && !isRtl('eng'), 'latin scripts are not');
}

// ---------- srt round-trip ----------

{
  const cues = [cue(0, 1500, 'first'), cue(61000, 62250, 'second\nline')];
  const back = parseSrt(buildSrt(cues));
  assert.deepStrictEqual(back.map((c) => [c.start, c.end, c.text]), cues.map((c) => [c.start, c.end, c.text]),
    'srt build -> parse round-trip');
}

// Sequential: they all swap the global fetch.
testRetryMerge()
  .then(testRenumberedRetryIgnored)
  .then(testTotalFailure)
  .then(() => console.log('selftest OK'))
  .catch((e) => { console.error('selftest FAILED:', e.message); process.exit(1); });
