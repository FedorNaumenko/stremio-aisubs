'use strict';

require('dotenv').config();
const express = require('express');
const { addonBuilder, getRouter } = require('stremio-addon-sdk');

const { buildManifest, subtitlesHandler } = require('./addon');
const cache = require('./lib/cache');
const { configPage } = require('./configPage');

const PORT = parseInt(process.env.PORT || '7700', 10);

const manifest = buildManifest();
const builder = new addonBuilder(manifest);
builder.defineSubtitlesHandler(subtitlesHandler);
const addonInterface = builder.getInterface();

const app = express();
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});

// Addon logo, referenced by the manifest.
app.get('/logo.png', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(require('path').join(__dirname, 'logo.png'));
});

// Serve generated subtitle files. While a job is still running we return a
// placeholder cue so the user knows to reselect in a moment.
app.get('/sub/:file', (req, res) => {
  const key = req.params.file.replace(/\.(srt|vtt)$/i, '');
  res.setHeader('Content-Type', 'application/x-subrip; charset=utf-8');
  const cached = cache.getCached(key);
  if (cached) return res.end(cached);

  // ponytail: English placeholder — this route only has the cache key, not the
  // user's config, so it can't know the target language. Not worth a lang sidecar
  // in the cache for a string that shows for ~20s.
  const job = cache.getJob(key);
  let msg = 'Generating AI subtitles… reselect in a moment';
  if (job && job.status === 'error') msg = 'Subtitle generation failed. Try again.';
  res.end(`1\n00:00:01,000 --> 00:00:08,000\n${msg}\n`);
});

// Custom configuration page.
app.get(['/', '/configure', '/:config/configure'], (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(configPage());
});

// Stremio addon protocol routes (manifest + subtitles), with config in the path.
app.use(getRouter(addonInterface));

app.listen(PORT, () => {
  console.log(`AI Subtitles addon on http://127.0.0.1:${PORT}`);
  console.log(`Configure at http://127.0.0.1:${PORT}/configure`);
});
