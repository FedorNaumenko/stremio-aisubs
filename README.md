# AI Subtitles — Stremio addon

Generates **subtitles on the fly** for Stremio in your target language (27 to choose
from — Hebrew, Spanish, Arabic, Japanese, …). When a title has no subtitles you want,
this addon either translates an existing subtitle or — for true zero-subtitle content —
**transcribes your actual stream's audio** (Groq Whisper, or whisper.cpp locally) and
translates it (Gemini). Built for a MediaFusion + Real-Debrid setup.

Unlike subtitle-translator addons that need you to paste the stream URL by hand, this
one **auto-resolves the file you're playing** via your MediaFusion + Real-Debrid, so it
works hands-free — and it transcribes the real audio, guaranteeing correct content and
perfect sync.

<!-- Demo GIF goes here once recorded:
![demo](docs/demo.gif)
-->

## How it works

1. Stremio asks for subtitles (it only sends the title id + filename, never the stream URL).
2. **auto mode:** look up an existing subtitle (OpenSubtitles) → translate to your language.
3. **transcribe mode** (or when no subtitle exists):
   - Re-resolve the exact file via your MediaFusion stream endpoint → follow the
     Real-Debrid redirect to a direct, range-requestable URL.
   - Stream the audio through `ffmpeg` in time-windowed **chunks** (segment muxer).
   - Transcribe each chunk with **Groq Whisper** (`whisper-large-v3-turbo`).
   - Translate each chunk with **Gemini** and append to a growing subtitle file.
4. The subtitle file is cached and served at the addon's URL.

Because it's chunked, the **start of a title is subtitled within seconds** and the rest
fills in — reselect the subtitle in Stremio to fetch the latest version.

## Requirements

- Node.js 22+ and **`ffmpeg`** on the host (transcription needs it).
- API keys (bring your own — pay-per-use, no subscription):
  - **Groq** — transcription (`console.groq.com/keys`). Free tier available.
    *Or* run transcription locally with **whisper.cpp** (free, private, no API key — set
    `transcribeProvider=local` + `WHISPER_BIN`/`WHISPER_MODEL`; needs a capable CPU/GPU).
  - **Gemini** — translation (`aistudio.google.com/app/api-keys`). Free tier available.
    (OpenAI `gpt-4o-mini` is supported as an alternative.)
  - Your **MediaFusion** addon base URL (it embeds your Real-Debrid token).

Typical cost: most titles ~1–5¢ (translation only); true zero-subtitle titles ~$0.13
(adds Groq transcription at $0.04/hr of audio).

## Run locally

```bash
npm install
npm start                  # serves on http://127.0.0.1:7700
```

1. Open <http://127.0.0.1:7700/configure>.
2. Pick your **subtitle language**, fill in your MediaFusion URL, Groq key, Gemini key,
   and pick a mode (`transcribe` = always transcribe your stream's audio).
3. Click the generated `stremio://` link (or copy the manifest URL) to install.
4. Play something, pick **AI Subtitles**, then **reselect** (Off → AI Subtitles)
   after a moment to fetch the generated file.

> Local install uses `http://127.0.0.1:7700`, so Stremio must run on the same machine.
> To use it on a TV/phone, deploy it (below) so it has a public HTTPS URL.

### Quick CLI test (no Stremio)

```bash
# put your keys in test-config.json (gitignored), then:
node tools/test-generate.js test-config.json tt10541088:4:2 series "<filename>"
# writes out.srt and prints the first cues
```

`npm test` runs an offline self-check (no keys, no network, no media) over the
subtitle/parsing logic.

## Deploy (for TV/phone)

See **[DEPLOY.md](DEPLOY.md)**. Two options:

- **Home machine + tunnel** — one command with Tailscale Funnel or `cloudflared`; the
  only option fast enough for local whisper.cpp, but your machine must be awake.
- **Always-on cloud VM** — Docker + Caddy (automatic HTTPS) behind a free DuckDNS
  subdomain. `docker-compose.yml` and `Caddyfile` are included.

## Status & roadmap

Core flow (resolve → transcribe → translate → serve) works end to end locally. Remote
deploy is not yet verified end to end — see [`TODO.md`](TODO.md).

## Configuration fields

| Field | Required | Purpose |
|---|---|---|
| Subtitle language | yes | Output language (default Hebrew) — 27 options |
| MediaFusion base URL | for transcription | Re-resolve the stream you're playing |
| Real-Debrid API key | optional | Direct file URL (often already in the MediaFusion URL) |
| Translation provider | yes | `gemini` (default) or `openai` |
| Source mode | yes | `auto` (existing subs → fallback) or `transcribe` (always transcribe audio) |
| Transcription provider | yes | `groq` (cloud Whisper) or `local` (whisper.cpp on the host — set `WHISPER_BIN`/`WHISPER_MODEL`) |
| Gemini / OpenAI key | one of | Translation |
| Groq key | for `groq` transcription | Whisper transcription (not needed for `local`) |
| OpenSubtitles / SubDL key | optional | Extra subtitle lookup sources |

Keys are encoded into your personal install URL (BYOK) — the **server stores no secrets**.

## Privacy & security

- Your **MediaFusion URL embeds your Real-Debrid token** — treat it like a password and
  keep your install/manifest URL private.
- The server holds no credentials; each request carries its own config.
- For personal use. You are responsible for the content sources you configure.

## License

Released under the **GNU AGPL-3.0** — see the [`LICENSE`](LICENSE) file. AGPL is a strong
copyleft: if you run a modified version as a network service, you must make your modified
source available to its users. If you prefer a permissive license (e.g. MIT) for your fork,
change the `license` field in `package.json` and replace the `LICENSE` file.

## Acknowledgements

- [`stremio-addon-sdk`](https://github.com/Stremio/stremio-addon-sdk)
- [Groq](https://groq.com) Whisper, [Google Gemini](https://ai.google.dev)
- Inspired by `xtremexq/StremioSubMaker` (which translates/re-syncs existing subs; this
  project adds hands-free stream resolution and true transcription).
