'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CACHE_DIR = process.env.CACHE_DIR || path.join(process.cwd(), '.cache', 'subs');
fs.mkdirSync(CACHE_DIR, { recursive: true });

// In-memory registry of in-flight generation jobs, keyed by cache key.
// status: 'pending' | 'done' | 'error'
const jobs = new Map();

function keyFor(id, extra, targetLang, mode) {
  const sig = [id, extra.videoHash || '', extra.videoSize || '', extra.filename || '', targetLang, mode || 'auto']
    .join('|');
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
