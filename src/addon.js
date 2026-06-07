'use strict';

const pkg = require('../package.json');
const { FIELDS, TARGET_LANG, normalize } = require('./config');
const cache = require('./lib/cache');
const { generateHebrewSrt } = require('./generate');

const SDK_TYPE_MAP = { text: 'text', password: 'password', select: 'select' };

function buildManifest() {
  return {
    id: 'community.hebrew.ai.subtitles',
    version: pkg.version,
    name: 'Hebrew AI Subtitles',
    description: 'Generates Hebrew subtitles via AI — translates existing subs, or transcribes audio (MediaFusion + Real-Debrid) when none exist.',
    logo: 'https://dl.strem.io/addon-logo.png',
    resources: ['subtitles'],
    types: ['movie', 'series'],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: true },
    config: FIELDS.map((f) => ({
      key: f.key,
      type: SDK_TYPE_MAP[f.type] || 'text',
      title: f.label,
      ...(f.options ? { options: f.options } : {}),
    })),
  };
}

function baseUrl() {
  return (process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 7700}`).replace(/\/$/, '');
}

// Kick off generation in the background; cache the result by key.
function startJob(key, ctx) {
  const existing = cache.getJob(key);
  if (existing && existing.status === 'pending') return;
  cache.setJob(key, 'pending');
  // Cache each partial result so a reselect mid-job returns whatever's translated
  // so far (beginning first) instead of the placeholder.
  const onPartial = (srt) => { try { cache.putCached(key, srt); } catch (_) {} };
  generateHebrewSrt({ ...ctx, onPartial })
    .then((srt) => { cache.putCached(key, srt); cache.setJob(key, 'done'); })
    .catch((err) => { console.error('[job] failed:', err.message); cache.setJob(key, 'error', err.message); });
}

// Subtitles handler — returns quickly with a URL to our own /sub endpoint.
async function subtitlesHandler(args) {
  const config = normalize(args.config || {});
  const extra = args.extra || {};
  const key = cache.keyFor(args.id, extra, TARGET_LANG, config.mode);

  if (!cache.getCached(key)) {
    startJob(key, { id: args.id, type: args.type, extra, config });
  }

  return {
    subtitles: [
      { id: `heb-ai-${key}`, url: `${baseUrl()}/sub/${key}.srt`, lang: TARGET_LANG },
    ],
    cacheMaxAge: 60, // let Stremio re-ask soon while generation finishes
  };
}

module.exports = { buildManifest, subtitlesHandler, baseUrl };
