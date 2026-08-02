'use strict';

const { fetchExistingSubtitle } = require('./sources');
const { resolveStreamUrl } = require('./resolve');
const { transcribeFromStream } = require('./transcribe');
const { translateCues } = require('./translate');
const { isRtl } = require('./config');
const { buildSrt } = require('./lib/srt');

// Hebrew/Arabic lines are stored in logical order (the model is told to do that), but
// a player that assumes an LTR paragraph puts the trailing "." at the wrong end of the
// sentence. U+202B/U+202C pin each line to RTL so punctuation lands correctly whatever
// the player defaults to. Applied per line, so multi-line cues each get their own run.
function srtFor(cues, lang) {
  if (!isRtl(lang)) return buildSrt(cues);
  const wrap = (t) => String(t).split('\n').map((l) => `‫${l}‬`).join('\n');
  return buildSrt(cues.map((c) => ({ ...c, text: wrap(c.text) })));
}

// Produce an SRT string in config.targetLang for a given content item.
// 1) Use an existing (English) subtitle if one exists -> translate.
// 2) Otherwise re-resolve the stream, transcribe the audio -> translate.
async function generateSubtitles({ id, type, extra, config, onPartial }) {
  const emit = typeof onPartial === 'function' ? onPartial : null;
  const fmt = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;

  // 'transcribe' mode skips existing subs entirely and always transcribes the
  // user's actual stream audio — guarantees correct content and perfect sync.
  const existing = config.mode === 'transcribe'
    ? null
    : await fetchExistingSubtitle(id, type, extra, config, 'en');

  if (existing) {
    // Translate-only path: translate the whole cue list, emitting progressively.
    const cues = existing.cues;
    if (!cues || !cues.length) throw new Error('no cues produced');
    const onProgress = emit ? (partial) => { if (partial.length) emit(srtFor(partial, config.targetLang)); } : undefined;
    const translated = await translateCues(cues, config, onProgress);
    console.log(`[generate] ${id} via translate(${existing.source}): ${translated.length} cues -> ${config.targetLang}. Sample:`);
    for (let i = 0; i < Math.min(3, translated.length); i++) {
      console.log(`   [${fmt(cues[i].start)}] "${cues[i].text}" -> "${translated[i].text}"`);
    }
    return srtFor(translated, config.targetLang);
  }

  // Transcription path: resolve the stream, then transcribe+translate chunk by
  // chunk so the start of the title is subtitled within seconds and the rest
  // fills in (each chunk's translation is appended and re-emitted).
  const streamUrl = await resolveStreamUrl(id, type, extra, config);
  if (!streamUrl) {
    throw new Error(config.mode === 'transcribe'
      ? 'transcribe mode: could not resolve stream (check MediaFusion URL)'
      : 'no existing subtitle and could not resolve stream for transcription');
  }

  const soFar = [];
  let firstSample = null;
  const onChunkCues = async (chunkCues) => {
    if (!chunkCues || !chunkCues.length) return;
    const out = await translateCues(chunkCues, config);
    if (!firstSample) firstSample = { src: chunkCues.slice(0, 3), out: out.slice(0, 3) };
    soFar.push(...out);
    if (emit) emit(srtFor(soFar, config.targetLang));
  };

  await transcribeFromStream(streamUrl, config, { onChunkCues });
  if (!soFar.length) throw new Error('no cues produced');

  const transcribeProvider = (config.transcribeProvider || process.env.TRANSCRIBE_PROVIDER || 'groq').toLowerCase();
  console.log(`[generate] ${id} via transcribe(${transcribeProvider}): ${soFar.length} cues -> ${config.targetLang}. Sample:`);
  if (firstSample) {
    for (let i = 0; i < firstSample.out.length; i++) {
      console.log(`   [${fmt(firstSample.src[i].start)}] "${firstSample.src[i].text}" -> "${firstSample.out[i].text}"`);
    }
  }
  return srtFor(soFar, config.targetLang);
}

module.exports = { generateSubtitles };
