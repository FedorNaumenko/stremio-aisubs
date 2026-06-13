'use strict';

const { fetchExistingSubtitle } = require('./sources');
const { resolveStreamUrl } = require('./resolve');
const { transcribeFromStream } = require('./transcribe');
const { translateToHebrew } = require('./translate');
const { buildSrt } = require('./lib/srt');

// Produce a Hebrew SRT string for a given content item.
// 1) Use an existing (English) subtitle if one exists -> translate.
// 2) Otherwise re-resolve the stream, transcribe the audio -> translate.
async function generateHebrewSrt({ id, type, extra, config, onPartial }) {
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
    const onProgress = emit ? (partial) => { if (partial.length) emit(buildSrt(partial)); } : undefined;
    const hebrew = await translateToHebrew(cues, config, onProgress);
    console.log(`[generate] ${id} via translate(${existing.source}): ${hebrew.length} cues. Sample (source -> hebrew):`);
    for (let i = 0; i < Math.min(3, hebrew.length); i++) {
      console.log(`   [${fmt(cues[i].start)}] "${cues[i].text}" -> "${hebrew[i].text}"`);
    }
    return buildSrt(hebrew);
  }

  // Transcription path: resolve the stream, then transcribe+translate chunk by
  // chunk so the start of the title is subtitled within seconds and the rest
  // fills in (each chunk's Hebrew is appended and re-emitted).
  const streamUrl = await resolveStreamUrl(id, type, extra, config);
  if (!streamUrl) {
    throw new Error(config.mode === 'transcribe'
      ? 'transcribe mode: could not resolve stream (check MediaFusion URL)'
      : 'no existing subtitle and could not resolve stream for transcription');
  }

  const hebrewSoFar = [];
  let firstSample = null;
  const onChunkCues = async (chunkCues) => {
    if (!chunkCues || !chunkCues.length) return;
    const heb = await translateToHebrew(chunkCues, config);
    if (!firstSample) firstSample = { src: chunkCues.slice(0, 3), heb: heb.slice(0, 3) };
    hebrewSoFar.push(...heb);
    if (emit) emit(buildSrt(hebrewSoFar));
  };

  await transcribeFromStream(streamUrl, config, { onChunkCues });
  if (!hebrewSoFar.length) throw new Error('no cues produced');

  const transcribeProvider = (config.transcribeProvider || process.env.TRANSCRIBE_PROVIDER || 'groq').toLowerCase();
  console.log(`[generate] ${id} via transcribe(${transcribeProvider}): ${hebrewSoFar.length} cues. Sample (source -> hebrew):`);
  if (firstSample) {
    for (let i = 0; i < firstSample.heb.length; i++) {
      console.log(`   [${fmt(firstSample.src[i].start)}] "${firstSample.src[i].text}" -> "${firstSample.heb[i].text}"`);
    }
  }
  return buildSrt(hebrewSoFar);
}

module.exports = { generateHebrewSrt };
