'use strict';

// Config fields are encoded as a JSON object into the addon install URL path
// segment (BYOK pattern). The Stremio SDK router JSON.parses that segment into
// `config`, which is handed to the subtitles handler.

const TARGET_LANG = 'heb'; // default when an install URL predates the language field

// Output languages: ISO 639-2 code (what Stremio wants on the track) -> display name
// (what the translation prompt says). English is absent on purpose: the source
// subtitle/transcript is already English, so it would be a no-op translation.
// Key order is the dropdown order, so the default (heb) sits first.
const LANGS = {
  heb: 'Hebrew',
  ara: 'Arabic', ces: 'Czech', dan: 'Danish', deu: 'German', ell: 'Greek',
  fin: 'Finnish', fra: 'French', hin: 'Hindi', hun: 'Hungarian', ind: 'Indonesian',
  ita: 'Italian', jpn: 'Japanese', kor: 'Korean', nld: 'Dutch', nor: 'Norwegian',
  pol: 'Polish', por: 'Portuguese', ron: 'Romanian', rus: 'Russian', spa: 'Spanish',
  swe: 'Swedish', tha: 'Thai', tur: 'Turkish', ukr: 'Ukrainian', vie: 'Vietnamese',
  zho: 'Chinese',
};

const langName = (code) => LANGS[code] || LANGS[TARGET_LANG];

// Right-to-left scripts. Their SRT lines need an explicit bidi direction, or players
// that assume LTR put trailing punctuation on the wrong end of the sentence.
const RTL_LANGS = new Set(['heb', 'ara']);
const isRtl = (code) => RTL_LANGS.has(code);

// Field metadata drives the custom /configure form.
const FIELDS = [
  { key: 'targetLang', label: 'Subtitle language', type: 'select',
    options: Object.keys(LANGS), labels: LANGS,
    help: 'Language the subtitles are generated in.' },
  { key: 'mediafusionUrl', label: 'MediaFusion base URL', type: 'text',
    placeholder: 'https://mediafusion.elfhosted.com/<your-config>',
    help: 'Your installed MediaFusion addon URL (the part before /manifest.json). Used to auto-resolve the stream for transcription.' },
  { key: 'realDebridKey', label: 'Real-Debrid API key', type: 'password',
    help: 'From real-debrid.com/apitoken. Used to turn a torrent into a direct file URL.' },
  { key: 'translateProvider', label: 'Translation provider', type: 'select',
    options: ['gemini', 'openai'], help: 'Which AI translates the subtitles.' },
  { key: 'mode', label: 'Source mode', type: 'select',
    options: ['auto', 'transcribe'],
    help: 'auto = use existing English subtitles, fall back to transcription. transcribe = ALWAYS transcribe your stream\'s audio (perfect sync, ignores existing subs; needs MediaFusion + Groq + ffmpeg).' },
  { key: 'transcribeProvider', label: 'Transcription provider', type: 'select',
    options: ['groq', 'local'],
    help: 'groq = Groq cloud Whisper (needs a Groq key, fast on any host). local = run Whisper on this server with whisper.cpp (free, private, no rate limit; set WHISPER_BIN + WHISPER_MODEL env. Needs a capable CPU/GPU — not the free VM).' },
  { key: 'geminiKey', label: 'Gemini API key', type: 'password',
    help: 'From aistudio.google.com/app/api-keys. Free tier available.' },
  { key: 'openaiKey', label: 'OpenAI API key', type: 'password',
    help: 'Only needed if provider = openai.' },
  { key: 'groqKey', label: 'Groq API key', type: 'password',
    help: 'From console.groq.com/keys. Used for Whisper transcription when no subtitle exists.' },
  { key: 'openSubtitlesKey', label: 'OpenSubtitles API key (optional)', type: 'password',
    help: 'Improves subtitle lookups. Optional.' },
  { key: 'subdlKey', label: 'SubDL API key (optional)', type: 'password',
    help: 'Extra subtitle source. Optional.' },
];

// Subset of fields that must not be empty for the addon to function.
function validate(config) {
  const c = config || {};
  const errors = [];
  const provider = c.translateProvider || 'gemini';
  if (provider === 'gemini' && !c.geminiKey) errors.push('geminiKey required when provider=gemini');
  if (provider === 'openai' && !c.openaiKey) errors.push('openaiKey required when provider=openai');
  return errors;
}

function normalize(config) {
  const c = Object.assign({}, config);
  c.translateProvider = c.translateProvider || 'gemini';
  // env wins over the bare default so TRANSCRIBE_PROVIDER=local works without editing config
  c.transcribeProvider = c.transcribeProvider || process.env.TRANSCRIBE_PROVIDER || 'groq';
  c.mode = c.mode || 'auto';
  // Unknown/absent code -> default. Also guards junk pasted into the install URL,
  // which would otherwise reach the prompt and the Stremio track label.
  c.targetLang = LANGS[c.targetLang] ? c.targetLang : TARGET_LANG;
  // strip trailing /manifest.json or slash from mediafusion url
  if (c.mediafusionUrl) {
    c.mediafusionUrl = c.mediafusionUrl.replace(/\/manifest\.json\/?$/, '').replace(/\/$/, '');
  }
  return c;
}

// Encode/decode config for the URL path. The SDK router JSON.parses the segment,
// so we must store URL-encoded JSON (not base64).
function encode(config) {
  return encodeURIComponent(JSON.stringify(config));
}
function decode(segment) {
  try { return JSON.parse(decodeURIComponent(segment)); }
  catch (_) { try { return JSON.parse(segment); } catch (_) { return null; } }
}

module.exports = { TARGET_LANG, LANGS, langName, isRtl, FIELDS, validate, normalize, encode, decode };
