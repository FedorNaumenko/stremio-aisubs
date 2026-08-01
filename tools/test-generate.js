'use strict';

// Quick CLI test for the generation pipeline — no Stremio needed.
//
// 1) Copy your keys into a JSON file (gitignored), e.g. test-config.json:
//    {
//      "mode": "transcribe",
//      "targetLang": "heb",
//      "translateProvider": "gemini",
//      "geminiKey": "...",
//      "groqKey": "...",
//      "mediafusionUrl": "https://mediafusion.elfhosted.com/D-.../manifest.json"
//    }
// 2) Run:
//    node tools/test-generate.js test-config.json tt10541088:4:1 series
//
// Writes out.srt and prints the first few cues.

const fs = require('fs');
const { generateSubtitles } = require('../src/generate');
const { normalize } = require('../src/config');

(async () => {
  const [cfgPath, id, type = 'series', filename = ''] = process.argv.slice(2);
  if (!cfgPath || !id) {
    console.error('usage: node tools/test-generate.js <config.json> <id> [movie|series] [filename]');
    process.exit(1);
  }
  const config = normalize(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
  const extra = filename ? { filename } : {};
  console.log(`Generating ${id} (${type}) mode=${config.mode} lang=${config.targetLang} ...`);
  const t0 = Date.now();
  const srt = await generateSubtitles({ id, type, extra, config });
  fs.writeFileSync('out.srt', srt);
  console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s -> out.srt`);
  console.log('--- first cues ---');
  console.log(srt.split('\n\n').slice(0, 8).join('\n\n'));
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
