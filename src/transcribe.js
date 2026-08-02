'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const GROQ_MODEL = process.env.GROQ_MODEL || 'whisper-large-v3-turbo';
const GROQ_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const GROQ_MAX_BYTES = 24 * 1024 * 1024; // stay under Groq's 25MB upload limit
const CHUNK_SECONDS = parseInt(process.env.TRANSCRIBE_CHUNK_SECONDS || '180', 10);

// Local whisper.cpp backend (server-side machine paths; kept in env, not the user URL).
const WHISPER_BIN = process.env.WHISPER_BIN || 'whisper-cli';
const WHISPER_MODEL = process.env.WHISPER_MODEL || '';
const WHISPER_THREADS = process.env.WHISPER_THREADS || '';
const WHISPER_LANG = process.env.WHISPER_LANG || ''; // '' = auto-detect

// 'groq' (cloud) or 'local' (whisper.cpp on this host).
function resolveProvider(config) {
  const p = String((config && config.transcribeProvider) || process.env.TRANSCRIBE_PROVIDER || 'groq').toLowerCase();
  return (p === 'local' || p === 'whisper') ? 'local' : 'groq';
}

// Groq accepts compressed opus (small upload); whisper.cpp wants 16-bit PCM WAV.
function audioFormat(config) {
  if (resolveProvider(config) === 'local') {
    return { ext: 'wav', codecArgs: ['-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le'] };
  }
  return { ext: 'ogg', codecArgs: ['-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '16k'] };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtTs = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;

// Whisper tends to hallucinate filler on near-silent lead-in/out. We only strip
// these when they sit right at a chunk edge, to avoid eating real dialogue.
const HALLUCINATIONS = [
  /^the end\.?$/i,
  /^thank you( for watching)?\.?$/i,
  /^(please )?subscribe.*$/i,
  /^subtitles?\b.*$/i,
  /^[\s♪🎵.]+$/,
];

function normText(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9֐-׿]+/g, '');
}

// True when a cue is ENTIRELY a non-speech annotation ([music], (applause), ♪ …) —
// whisper.cpp's smaller models emit these as standalone cues. Dropping them avoids
// noisy subtitles and wasted translation tokens. Mixed lines (real words + a tag) stay.
function isNonSpeech(t) {
  const s = String(t || '').trim();
  if (!s) return true;
  return /^(?:[\[(][^\])]*[\])]|[♪🎵*_-]|\s)+$/.test(s);
}

// ---------- Groq ----------

function parseRetrySeconds(body) {
  const m = /try again in (?:(\d+)m)?([\d.]+)s/i.exec(body || '');
  if (!m) return 0;
  return (parseInt(m[1] || '0', 10) * 60) + Math.ceil(parseFloat(m[2] || '0'));
}

// Upload one audio file to Groq Whisper. `promptText` biases continuity across
// chunk seams (names/terms). Retries on 429 with backoff.
async function groqTranscribe(filePath, groqKey, promptText) {
  const buf = fs.readFileSync(filePath);
  if (buf.length > GROQ_MAX_BYTES) {
    throw new Error(`audio ${(buf.length / 1e6).toFixed(1)}MB exceeds Groq 25MB limit`);
  }
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    const form = new FormData();
    form.append('file', new Blob([buf], { type: 'audio/ogg' }), path.basename(filePath));
    form.append('model', GROQ_MODEL);
    form.append('response_format', 'verbose_json');
    if (promptText) form.append('prompt', String(promptText).slice(0, 600));

    const res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${groqKey}` },
      body: form,
    });
    if (res.ok) return res.json();

    const body = await res.text();
    if (res.status === 429 && attempt < 3) {
      const wait = Math.min(parseRetrySeconds(body) || (5 * (attempt + 1)), 30);
      console.warn(`[transcribe] Groq 429, retrying in ${wait}s...`);
      await sleep(wait * 1000);
      lastErr = new Error(`Groq 429: ${body.slice(0, 200)}`);
      continue;
    }
    throw new Error(`Groq ${res.status}: ${body.slice(0, 300)}`);
  }
  throw lastErr || new Error('Groq failed');
}

// ---------- local whisper.cpp ----------

// Run whisper.cpp on one audio file, returning the same { language, segments }
// shape as Groq (segment times in seconds, chunk-relative).
function whisperLocalTranscribe(filePath, promptText) {
  if (!WHISPER_MODEL) {
    return Promise.reject(new Error(
      'WHISPER_MODEL env required for local transcription (path to a ggml model, e.g. ~/whisper.cpp/models/ggml-base.bin)'));
  }
  const outBase = filePath.replace(/\.[^.]+$/, '') + '-w';
  const outJson = `${outBase}.json`;
  const args = ['-m', WHISPER_MODEL, '-f', filePath, '-oj', '-of', outBase];
  if (WHISPER_THREADS) args.push('-t', WHISPER_THREADS);
  if (WHISPER_LANG) args.push('-l', WHISPER_LANG);
  if (promptText) args.push('--prompt', String(promptText).slice(0, 600));

  return new Promise((resolve, reject) => {
    const w = spawn(WHISPER_BIN, args);
    let stderr = '';
    w.stderr.on('data', (d) => { stderr += d.toString(); });
    w.on('error', (err) => reject(err.code === 'ENOENT'
      ? new Error(`whisper binary not found: "${WHISPER_BIN}" (set WHISPER_BIN; build whisper.cpp first)`)
      : err));
    w.on('close', (code) => {
      if (code !== 0) { reject(new Error(`whisper exited ${code}: ${stderr.slice(0, 300)}`)); return; }
      let raw;
      try { raw = fs.readFileSync(outJson, 'utf8'); }
      catch (e) { reject(new Error(`whisper produced no JSON (${outJson}): ${e.message}`)); return; }
      finally { fs.unlink(outJson, () => {}); }
      let parsed;
      try { parsed = JSON.parse(raw); } catch (e) { reject(new Error(`whisper JSON parse: ${e.message}`)); return; }
      const tr = Array.isArray(parsed.transcription) ? parsed.transcription : [];
      resolve({
        language: parsed.result && parsed.result.language,
        segments: tr.map((s) => ({
          start: (s.offsets ? s.offsets.from : 0) / 1000, // whisper.cpp offsets are ms
          end: (s.offsets ? s.offsets.to : 0) / 1000,
          text: s.text,
        })),
      });
    });
  });
}

// Dispatch one audio file to the configured backend.
function transcribeFile(filePath, config, promptText) {
  if (resolveProvider(config) === 'local') return whisperLocalTranscribe(filePath, promptText);
  if (!config.groqKey) return Promise.reject(new Error('groqKey required for Groq transcription'));
  return groqTranscribe(filePath, config.groqKey, promptText);
}

// Whisper returns segments that tile the audio edge to edge: each one ends exactly
// where the next begins, silence included. Rendered as-is, a short line sits on screen
// for the whole gap until somebody speaks again. Shorten each cue to a plausible
// reading time for its own text — never lengthen, so we can't overrun the next cue.
const MAX_CUE_MS = parseInt(process.env.MAX_CUE_MS || '7000', 10);
const MIN_CUE_MS = parseInt(process.env.MIN_CUE_MS || '1200', 10);
const CHARS_PER_SEC = 17; // ~average subtitle reading speed

function tightenTimings(cues) {
  return cues.map((c) => {
    const readMs = Math.round((c.text.length / CHARS_PER_SEC) * 1000);
    const want = Math.min(Math.max(readMs, MIN_CUE_MS), MAX_CUE_MS);
    return want < (c.end - c.start) ? { ...c, end: c.start + want } : c;
  });
}

// segments (seconds, chunk-relative) -> cues (ms, absolute via offset)
function segsToCues(data, offsetMs) {
  const segs = Array.isArray(data.segments) ? data.segments : [];
  const cues = segs
    .filter((s) => s.text && s.text.trim() && !isNonSpeech(s.text))
    .map((s) => ({
      start: Math.round(s.start * 1000) + offsetMs,
      end: Math.round(s.end * 1000) + offsetMs,
      text: s.text.trim(),
    }));
  return tightenTimings(cues);
}

function cleanBoundary(cues, chunkStartMs, chunkEndMs) {
  return cues.filter((c) => {
    if (c.end <= c.start) return false; // zero/negative duration
    const nearEdge = (c.start - chunkStartMs) < 3000 || (chunkEndMs - c.end) < 3000;
    if (nearEdge && HALLUCINATIONS.some((re) => re.test(c.text))) return false;
    return true;
  });
}

// Drop leading cues of this chunk that duplicate the tail of what we already have.
function dedupAgainstTail(cues, all) {
  if (!all.length || !cues.length) return cues;
  const tail = new Set(all.slice(-4).map((c) => normText(c.text)));
  let i = 0;
  while (i < cues.length && tail.has(normText(cues[i].text))) i++;
  return cues.slice(i);
}

// ---------- audio extraction ----------

function ffmpegInputArgs(streamUrl) {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
    '-i', streamUrl,
  ];
}

// ---------- audio track selection ----------

// Which language's audio to transcribe (ISO 639-2, as tagged in the container).
const AUDIO_LANG = (process.env.AUDIO_LANG || 'eng').toLowerCase();

// Releases frequently ship a dub as track 0, which is exactly what ffmpeg picks
// when you give it `-vn` and no `-map`. Transcribing that yields fluent nonsense
// in the wrong language, with no error anywhere. Prefer a track tagged with the
// wanted language; fall back to the first one when nothing is tagged.
function pickAudioStream(streams, wantLang) {
  if (!streams || !streams.length) return null;
  const lang = (s) => String((s.tags && s.tags.language) || '').toLowerCase();
  return streams.find((s) => lang(s).startsWith(wantLang)) || streams[0];
}

// Returns ['-map', '0:<idx>'] for the chosen audio track, or [] if we can't tell
// (no ffprobe, single track, untagged) — in which case ffmpeg's default applies.
function audioMapArgs(streamUrl) {
  return new Promise((resolve) => {
    const ff = spawn('ffprobe', ['-v', 'error', '-select_streams', 'a',
      '-show_entries', 'stream=index:stream_tags=language,title', '-of', 'json', streamUrl]);
    let out = '';
    ff.stdout.on('data', (d) => { out += d.toString(); });
    ff.on('error', () => resolve([])); // ffprobe missing -> keep ffmpeg's default
    ff.on('close', () => {
      let streams;
      try { streams = JSON.parse(out).streams; } catch (_) { return resolve([]); }
      if (!streams || streams.length < 2) return resolve([]); // nothing to choose between
      const chosen = pickAudioStream(streams, AUDIO_LANG);
      if (!chosen) return resolve([]);
      const label = (s) => `${(s.tags && s.tags.language) || '?'}${s.tags && s.tags.title ? ` "${s.tags.title}"` : ''}`;
      console.log(`[transcribe] ${streams.length} audio tracks (${streams.map(label).join(', ')}) -> using ${label(chosen)}`);
      resolve(['-map', `0:${chosen.index}`]);
    });
  });
}

// Whole-file extraction (fallback path + dev audio cache).
function extractAudio(streamUrl, fmt, mapArgs) {
  fmt = fmt || { ext: 'ogg', codecArgs: ['-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '16k'] };
  const out = path.join(os.tmpdir(), `hebsub-${crypto.randomBytes(6).toString('hex')}.${fmt.ext}`);
  const args = [
    ...ffmpegInputArgs(streamUrl),
    '-vn', ...(mapArgs || []), ...fmt.codecArgs,
    '-y', out,
  ];
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args);
    let stderr = '';
    ff.stderr.on('data', (d) => { stderr += d.toString(); });
    ff.on('error', (err) => {
      if (err.code === 'ENOENT') reject(new Error('ffmpeg not installed'));
      else reject(err);
    });
    ff.on('close', (code) => {
      if (code === 0 && fs.existsSync(out)) {
        const bytes = fs.statSync(out).size;
        const mb = (bytes / 1e6).toFixed(2);
        console.log(`[transcribe] extracted audio: ${out} (${mb} MB)`);
        if (bytes < 100 * 1024) {
          reject(new Error(`extracted audio is only ${mb} MB — resolved stream looks wrong/empty (not the actual video file)`));
          return;
        }
        resolve(out);
      } else {
        reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(0, 500)}`));
      }
    });
  });
}

// ---------- chunked transcription (primary path) ----------

function parseCsv(csvPath, dir) {
  let raw;
  try { raw = fs.readFileSync(csvPath, 'utf8'); } catch (_) { return []; }
  return raw.split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
    const parts = line.split(',');
    const name = path.basename(parts[0]);
    return {
      file: path.join(dir, name),
      startMs: Math.round(parseFloat(parts[1] || '0') * 1000),
      endMs: Math.round(parseFloat(parts[2] || '0') * 1000),
    };
  });
}

// Stream the source once through ffmpeg's segment muxer, transcribing each
// segment as it completes so subtitles for the start appear within seconds.
// Calls onChunkCues(cues) per segment. Returns the full cue list.
async function transcribeChunked(streamUrl, config, onChunkCues, mapArgs) {
  const fmt = audioFormat(config);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hebsub-seg-'));
  const csvPath = path.join(dir, 'list.csv');
  const segPattern = path.join(dir, `seg_%03d.${fmt.ext}`);
  const args = [
    ...ffmpegInputArgs(streamUrl),
    '-vn', ...(mapArgs || []), ...fmt.codecArgs,
    '-f', 'segment', '-segment_time', String(CHUNK_SECONDS), '-reset_timestamps', '1',
    '-segment_list', csvPath, '-segment_list_type', 'csv',
    segPattern,
  ];

  const ff = spawn('ffmpeg', args);
  let stderr = '';
  let ffClosed = false; let ffCode = null; let ffSpawnErr = null;
  ff.stderr.on('data', (d) => { stderr += d.toString(); });
  ff.on('error', (err) => { ffSpawnErr = err.code === 'ENOENT' ? new Error('ffmpeg not installed') : err; ffClosed = true; });
  ff.on('close', (code) => { ffClosed = true; ffCode = code; });

  console.log(`[transcribe] streaming audio in ${CHUNK_SECONDS}s chunks (segment muxer, provider=${resolveProvider(config)})...`);
  const all = [];
  let processed = 0;
  let prevTail = '';
  const t0 = Date.now();

  try {
    while (true) {
      if (ffSpawnErr) throw ffSpawnErr;
      const lines = parseCsv(csvPath, dir);
      while (processed < lines.length) {
        const seg = lines[processed];
        const cstart = Date.now();
        try {
          const data = await transcribeFile(seg.file, config, prevTail);
          let cues = segsToCues(data, seg.startMs);
          cues = cleanBoundary(cues, seg.startMs, seg.endMs);
          cues = dedupAgainstTail(cues, all);
          if (cues.length) {
            prevTail = cues.slice(-2).map((c) => c.text).join(' ');
            all.push(...cues);
            console.log(`[transcribe] chunk ${processed} [${fmtTs(seg.startMs)}] ${cues.length} cues (+${((Date.now() - cstart) / 1000).toFixed(1)}s, ${((Date.now() - t0) / 1000).toFixed(1)}s total)`);
            if (processed === 0) cues.slice(0, 3).forEach((c) => console.log(`   [${fmtTs(c.start)}] ${c.text}`));
            if (onChunkCues) await onChunkCues(cues);
          }
        } catch (err) {
          console.error(`[transcribe] chunk ${processed} failed, skipping:`, err.message);
        }
        fs.unlink(seg.file, () => {});
        processed++;
      }
      if (ffClosed) {
        const after = parseCsv(csvPath, dir);
        if (after.length > processed) continue; // drain final segment(s)
        break;
      }
      await sleep(400);
    }
  } finally {
    try { ff.kill('SIGKILL'); } catch (_) {}
    fs.rm(dir, { recursive: true, force: true }, () => {});
  }

  if (ffSpawnErr) throw ffSpawnErr;
  if ((ffCode !== 0 && ffCode !== null) && all.length === 0) {
    throw new Error(`ffmpeg exited ${ffCode}: ${stderr.slice(0, 400)}`);
  }
  if (ffCode !== 0 && all.length > 0) {
    console.warn(`[transcribe] ffmpeg exited ${ffCode} but produced ${all.length} cues; using partial result`);
  }
  return all;
}

// ---------- whole-file transcription (fallback) ----------

async function wholeFileTranscribe(streamUrl, config, mapArgs) {
  const fmt = audioFormat(config);
  const audioCache = process.env.TRANSCRIBE_AUDIO_CACHE;
  let audioPath;
  if (audioCache && fs.existsSync(audioCache)) {
    audioPath = audioCache;
    const mb = (fs.statSync(audioPath).size / 1e6).toFixed(2);
    console.log(`[transcribe] reusing cached audio: ${audioPath} (${mb} MB)`);
  } else {
    audioPath = await extractAudio(streamUrl, fmt, mapArgs);
    if (audioCache) { try { fs.copyFileSync(audioPath, audioCache); } catch (_) {} }
  }
  try {
    const data = await transcribeFile(audioPath, config);
    console.log(`[transcribe] ${resolveProvider(config)} OK: language=${data.language || '?'}, segments=${(data.segments || []).length}`);
    const raw = segsToCues(data, 0);
    // Same lead-in/out hallucination trim the chunked path gets — the whole file
    // is one "chunk", so its edges are 0 .. last cue end.
    const cues = cleanBoundary(raw, 0, raw.length ? raw[raw.length - 1].end : 0);
    console.log('[transcribe] first transcript lines:');
    cues.slice(0, 4).forEach((c) => console.log(`   [${fmtTs(c.start)}] ${c.text}`));
    return cues;
  } finally {
    if (audioPath !== audioCache) fs.unlink(audioPath, () => {});
  }
}

// Returns cues [{ start, end, text }] in milliseconds, in the audio's language.
// Chunked (progressive) by default; falls back to whole-file extraction.
async function transcribeFromStream(streamUrl, config, { onChunkCues } = {}) {
  if (resolveProvider(config) === 'groq' && !config.groqKey) {
    throw new Error('groqKey required for transcription (or set transcribeProvider=local + WHISPER_MODEL)');
  }

  // One probe up front so both paths mux the right audio track.
  const mapArgs = await audioMapArgs(streamUrl);

  const forceWhole = process.env.TRANSCRIBE_WHOLE_FILE || process.env.TRANSCRIBE_AUDIO_CACHE;
  if (!forceWhole) {
    try {
      const cues = await transcribeChunked(streamUrl, config, onChunkCues, mapArgs);
      if (cues.length) return cues;
      console.warn('[transcribe] chunked produced no cues; falling back to whole-file');
    } catch (err) {
      console.warn('[transcribe] chunked failed, falling back to whole-file:', err.message);
    }
  }

  const cues = await wholeFileTranscribe(streamUrl, config, mapArgs);
  // We bypassed the per-chunk path, so emit once so progressive callers still get output.
  if (onChunkCues && cues.length) await onChunkCues(cues);
  return cues;
}

module.exports = { transcribeFromStream, cleanBoundary, isNonSpeech, pickAudioStream, tightenTimings };
