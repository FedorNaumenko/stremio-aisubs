'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CACHE_DIR = process.env.CACHE_DIR || path.join(process.cwd(), '.cache', 'subs');
fs.mkdirSync(CACHE_DIR, { recursive: true });

// In-memory registry of in-flight generation jobs, keyed by cache key.
// status: 'pending' | 'done' | 'error'
const jobs = new Map();

// Deliberately ignores `extra` (videoHash/videoSize/filename). Stremio sends several
// subtitle requests per playback with different `extra` payloads, and including them
// minted a fresh key each time — so the same episode was transcribed and translated
// twice over, at double the CPU and double the API spend. In transcribe mode we
// re-resolve the stream ourselves anyway, so `extra` bought us nothing.
// Trade-off: a different rip of the same episode reuses these subtitles.
function keyFor(id, targetLang, mode) {
  const sig = [id, targetLang, mode || 'auto'].join('|');
  return crypto.createHash('sha1').update(sig).digest('hex').slice(0, 16);
}

function cachePath(key) {
  return path.join(CACHE_DIR, `${key}.srt`);
}

function getCached(key) {
  const p = cachePath(key);
  try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; }
}

function putCached(key, srt) {
  fs.writeFileSync(cachePath(key), srt, 'utf8');
}

function getJob(key) {
  return jobs.get(key);
}

function setJob(key, status, error) {
  jobs.set(key, { status, error: error || null, at: Date.now() });
}

module.exports = { keyFor, getCached, putCached, getJob, setJob, CACHE_DIR };
