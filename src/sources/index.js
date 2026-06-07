'use strict';

const { parseSrt } = require('../lib/srt');

// Parse a Stremio content id into { imdb, season, episode }.
function parseId(id) {
  const parts = String(id).split(':');
  return {
    imdb: parts[0],
    season: parts[1] ? parseInt(parts[1], 10) : null,
    episode: parts[2] ? parseInt(parts[2], 10) : null,
  };
}

async function fetchText(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.text();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, opts = {}, timeoutMs = 15000) {
  const text = await fetchText(url, opts, timeoutMs);
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

// 2-letter -> OpenSubtitles 3-letter lang code (extend as needed).
const LANG3 = { en: 'eng', he: 'heb' };

// OpenSubtitles v3 — keyless Stremio community addon. Returns subtitle file URLs
// (already converted to UTF-8). https://opensubtitles-v3.strem.io
async function searchOpenSubtitlesV3(id, type, lang, extra) {
  const want3 = LANG3[lang] || lang;
  // Query by IMDb id only (no videoHash): narrowing to the exact file-hash often
  // returns nothing and would force an unnecessary transcription. We just need
  // any English subtitle to translate; source timestamps are preserved.
  const resource = `${type}/${encodeURIComponent(id)}`;
  const data = await fetchJson(`https://opensubtitles-v3.strem.io/subtitles/${resource}.json`);
  if (!data || !Array.isArray(data.subtitles)) return [];
  return data.subtitles
    .filter((s) => s && s.url && s.lang === want3)
    .map((s) => ({ url: s.url, lang, source: 'opensubtitles-v3' }));
}

// OpenSubtitles REST v1 (optional, needs API key). Returns candidate file_ids,
// then resolves a download link.
async function searchOpenSubtitles(id, lang, apiKey) {
  if (!apiKey) return [];
  const { imdb, season, episode } = parseId(id);
  const imdbNum = imdb.replace(/^tt/, '');
  const params = new URLSearchParams({ languages: lang, imdb_id: imdbNum });
  if (season != null) params.set('season_number', String(season));
  if (episode != null) params.set('episode_number', String(episode));
  const headers = { 'Api-Key': apiKey, 'User-Agent': 'stremio-hebrew-subs/0.1' };
  const data = await fetchJson(
    `https://api.opensubtitles.com/api/v1/subtitles?${params.toString()}`,
    { headers }
  );
  if (!data || !Array.isArray(data.data)) return [];
  const out = [];
  for (const item of data.data.slice(0, 3)) {
    const fileId = item.attributes && item.attributes.files && item.attributes.files[0]
      && item.attributes.files[0].file_id;
    if (fileId) out.push({ fileId, lang, source: 'opensubtitles' });
  }
  return out;
}

async function resolveOpenSubtitlesUrl(fileId, apiKey) {
  const headers = {
    'Api-Key': apiKey,
    'Content-Type': 'application/json',
    'User-Agent': 'stremio-hebrew-subs/0.1',
  };
  const data = await fetchJson('https://api.opensubtitles.com/api/v1/download', {
    method: 'POST', headers, body: JSON.stringify({ file_id: fileId }),
  });
  return data && data.link ? data.link : null;
}

// Try sources in order, return the first parseable cue list.
// Returns { cues, lang, source } or null.
async function fetchExistingSubtitle(id, type, extra, config, sourceLang = 'en') {
  const candidates = [];

  const v3 = await searchOpenSubtitlesV3(id, type, sourceLang, extra);
  candidates.push(...v3);

  if (config.openSubtitlesKey) {
    const os = await searchOpenSubtitles(id, sourceLang, config.openSubtitlesKey);
    for (const c of os) {
      const link = await resolveOpenSubtitlesUrl(c.fileId, config.openSubtitlesKey);
      if (link) candidates.push({ url: link, lang: c.lang, source: c.source });
    }
  }

  for (const cand of candidates) {
    if (!cand.url) continue;
    const content = await fetchText(cand.url);
    if (!content) continue;
    const cues = parseSrt(content);
    if (cues.length > 5) {
      return { cues, lang: cand.lang, source: cand.source };
    }
  }
  return null;
}

module.exports = { fetchExistingSubtitle, parseId };
