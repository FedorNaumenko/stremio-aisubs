'use strict';

const pkg = require('../package.json');
const { FIELDS, normalize } = require('./config');
const cache = require('./lib/cache');
const { generateSubtitles } = require('./generate');

const SDK_TYPE_MAP = { text: 'text', password: 'password', select: 'select' };

function buildManifest() {
  return {
    // Changing this makes Stremio treat it as a different addon — anyone on the old
    // 'community.hebrew.ai.subtitles' id must remove and re-add it. Cached subtitles
    // are unaffected (keyed by content + language, not by addon id).
    id: 'community.ai.subtitles',
    version: pkg.version,
    name: 'AI Subtitles',
    description: 'Generates subtitles in your language via AI — translates existing subs, or transcribes audio (MediaFusion + Real-Debrid) when none exist.',
    // Served by this addon (src/logo.png) rather than an external host, so it works
    // wherever you deploy it. Needs BASE_URL set before start, same as subtitle URLs.
    logo: `${baseUrl()}/logo.png`,
    // Optional: Stremio shows this for support/abuse contact. Unset -> field omitted,
    // rather than shipping a placeholder address.
    ...(process.env.CONTACT_EMAIL ? { contactEmail: process.env.CONTACT_EMAIL } : {}),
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
  generateSubtitles({ ...ctx, onPartial })
    .then((srt) => { cache.putCached(key, srt); cache.setJob(key, 'done'); })
    .catch((err) => { console.error('[job] failed:', err.message); cache.setJob(key, 'error', err.message); });
}

// Subtitles handler — returns quickly with a URL to our own /sub endpoint.
async function subtitlesHandler(args) {
  const config = normalize(args.config || {});
  const extra = args.extra || {};
  // targetLang is part of the key: two users on different languages must not
  // collide on one cache entry.
  const key = cache.keyFor(args.id, extra, config.targetLang, config.mode);

  if (!cache.getCached(key)) {
    startJob(key, { id: args.id, type: args.type, extra, config });
  }

  return {
    subtitles: [
      { id: `${config.targetLang}-ai-${key}`, url: `${baseUrl()}/sub/${key}.srt`, lang: config.targetLang },
    ],
    cacheMaxAge: 60, // let Stremio re-ask soon while generation finishes
  };
}

module.exports = { buildManifest, subtitlesHandler, baseUrl };
