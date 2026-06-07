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

// segments (seconds, chunk-relative) -> cues (ms, absolute via offset)
function segsToCues(data, offsetMs) {
  const segs = Array.isArray(data.segments) ? data.segments : [];
  return segs
    .filter((s) => s.text && s.text.trim())
    .map((s) => ({
      start: Math.round(s.start * 1000) + offsetMs,
      end: Math.round(s.end * 1000) + offsetMs,
      text: s.text.trim(),
    }));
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

// Whole-file extraction (fallback path + dev audio cache).
function extractAudio(streamUrl) {
  const out = path.join(os.tmpdir(), `hebsub-${crypto.randomBytes(6).toString('hex')}.ogg`);
  const args = [
    ...ffmpegInputArgs(streamUrl),
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '16k',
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
async function transcribeChunked(streamUrl, config, onChunkCues) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hebsub-seg-'));
  const csvPath = path.join(dir, 'list.csv');
  const segPattern = path.join(dir, 'seg_%03d.ogg');
  const args = [
    ...ffmpegInputArgs(streamUrl),
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '16k',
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

  console.log(`[transcribe] streaming audio in ${CHUNK_SECONDS}s chunks (segment muxer)...`);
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
          const data = await groqTranscribe(seg.file, config.groqKey, prevTail);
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

async function wholeFileTranscribe(streamUrl, config) {
  const audioCache = process.env.TRANSCRIBE_AUDIO_CACHE;
  let audioPath;
  if (audioCache && fs.existsSync(audioCache)) {
    audioPath = audioCache;
    const mb = (fs.statSync(audioPath).size / 1e6).toFixed(2);
    console.log(`[transcribe] reusing cached audio: ${audioPath} (${mb} MB)`);
  } else {
    audioPath = await extractAudio(streamUrl);
    if (audioCache) { try { fs.copyFileSync(audioPath, audioCache); } catch (_) {} }
  }
  try {
    const data = await groqTranscribe(audioPath, config.groqKey);
    console.log(`[transcribe] Groq OK: language=${data.language || '?'}, segments=${(data.segments || []).length}`);
    const cues = segsToCues(data, 0);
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
  if (!config.groqKey) throw new Error('groqKey required for transcription');

  const forceWhole = process.env.TRANSCRIBE_WHOLE_FILE || process.env.TRANSCRIBE_AUDIO_CACHE;
  if (!forceWhole) {
    try {
      const cues = await transcribeChunked(streamUrl, config, onChunkCues);
      if (cues.length) return cues;
      console.warn('[transcribe] chunked produced no cues; falling back to whole-file');
    } catch (err) {
      console.warn('[transcribe] chunked failed, falling back to whole-file:', err.message);
    }
  }

  const cues = await wholeFileTranscribe(streamUrl, config);
  // We bypassed the per-chunk path, so emit once so progressive callers still get output.
  if (onChunkCues && cues.length) await onChunkCues(cues);
  return cues;
}

module.exports = { transcribeFromStream };
