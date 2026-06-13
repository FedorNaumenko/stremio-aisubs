# TODO

Tracking what's left. Roughly ordered by priority.

## Blocked / needs a workaround

- [ ] **Groq paid/dev account.** Can't create a paid Groq dev account (payment step
  fails), so we're stuck on the **free tier** — a rolling **7200 audio-seconds/hour**
  transcription limit. Long titles or repeated testing hit 429s. Workaround options to
  explore: spread requests / cache audio between runs (`TRANSCRIBE_AUDIO_CACHE`), retry
  later, or get a working payment method onto Groq.
- [ ] **Oracle Cloud deploy (untested).** Oracle signup failed ("an error occurred while
  creating your account"), so the whole deploy path in `DEPLOY.md` is **unverified end to
  end**. Either retry Oracle signup, or use an alternative always-on host. Until then the
  addon only runs locally.
  - [ ] Once a VM exists: open ports 80/443 (VCN security list **and** iptables), point
    DuckDNS at it, `docker compose up -d --build`, confirm valid TLS on
    `https://<sub>.duckdns.org/manifest.json`.
  - [ ] Test install + playback on **TV/phone** (remote, with the Mac off).
  - [ ] Confirm cache persists across restarts (mounted `./cache` volume).
- [ ] **Run at home + tunnel (alternative to Oracle).** Instead of a cloud VM, run the
  addon on a home machine and expose it over HTTPS with **`cloudflared`** or **Tailscale
  Funnel**, then install that manifest URL on the TV/phone. Pairs perfectly with the new
  local Whisper backend (free + private + no Groq quota). Only caveat: the machine must
  be on while watching. Likely the best path while the Groq paid account and Oracle
  signup are both blocked.

## Robustness

- [ ] **Salvage parser for malformed Gemini JSON.** When one translation batch returns
  unparseable JSON and all retries fail, we currently keep the English source for that
  batch (seen as ~29 English lines leaking around 3:00). Add a tolerant parser /
  re-prompt so a single bad batch doesn't leak source text.
- [ ] **Re-test "The End" hallucination trim.** Boundary trim window was widened
  1500ms → 3000ms (`cleanBoundary` in `src/transcribe.js`) but not re-verified since
  (saving Groq quota). Confirm the 0:02 "The End" cue is gone on a fresh run.

## Features

- [x] **Local Whisper transcription backend.** Added a `local` transcription provider
  (`transcribeProvider=local`) that runs [`whisper.cpp`](https://github.com/ggerganov/whisper.cpp)
  on the host instead of Groq — free, private, no rate limit. Pluggable in
  `src/transcribe.js`; audio is muxed to 16kHz PCM WAV for local, opus for Groq. Configure
  via `WHISPER_BIN` / `WHISPER_MODEL` env (see `.env.example`).
  - [x] **Verified end to end** on Clarkson's Farm S04E02 (Intel Mac, `base` model):
    571 cues, full episode transcribed locally in ~176s, Hebrew output correct, no Groq
    key used. Fixed env-precedence bug (config default was beating `TRANSCRIBE_PROVIDER`)
    and added a non-speech-tag filter (`[music]`/`(laughs)`/`♪`) for the smaller models.
- [ ] **Language selector in configure.** Currently the target language is hardcoded to
  Hebrew (`TARGET_LANG='heb'` in `src/config.js`). Add a target-language field to the
  configure page and plumb it through `translate.js` so users can pick any output
  language (the README is already written language-agnostically).

## Polish

- [ ] **Demo GIF.** Record a short screen capture (play → pick Hebrew AI Subtitles →
  reselect → Hebrew appears), convert to an optimized GIF, embed at `docs/demo.gif`
  (placeholder already in `README.md`).
- [ ] **Subtitle-display glitch** the user noticed during playback — deferred, needs a
  proper repro + fix.

## Security (do before going public)

- [ ] Keep `test-config.json` / `.env` out of git (already gitignored) — the MediaFusion
  URL embeds the Real-Debrid token and must stay private.

## Done

- [x] Core addon: resolve → ffmpeg → Groq Whisper → Hebrew translate → SRT, green
  end to end.
- [x] Progressive/batched translation (partial SRT served as batches finish).
- [x] Chunked transcription (segment muxer) — first cues in seconds instead of ~220s.
- [x] Fix silent English-passthrough translation bug.
- [x] `Dockerfile` + `docker-compose.yml` + `Caddyfile` + `DEPLOY.md`.
- [x] `README.md` + `LICENSE` (AGPL-3.0).
