# TODO

Tracking what's left. Roughly ordered by priority.

## Blocked / needs a workaround

- [ ] **Groq paid/dev account.** Can't create a paid Groq dev account (payment step
  fails), so we're stuck on the **free tier** — a rolling **7200 audio-seconds/hour**
  transcription limit. Long titles or repeated testing hit 429s. Workaround options to
  explore: spread requests / cache audio between runs (`TRANSCRIBE_AUDIO_CACHE`), retry
  later, or get a working payment method onto Groq.
  - Mostly sidestepped by the local whisper.cpp backend — see the tunnel path below.
- [ ] **Oracle Cloud deploy (untested).** Oracle signup failed ("an error occurred while
  creating your account"), so Option A in `DEPLOY.md` is **unverified end to end**.
  Either retry Oracle signup, or use an alternative always-on host.
  - [ ] Once a VM exists: open ports 80/443 (VCN security list **and** iptables), point
    DuckDNS at it, `docker compose up -d --build`, confirm valid TLS on
    `https://<sub>.duckdns.org/manifest.json`.
  - [ ] Test install + playback on **TV/phone** (remote, with the Mac off).
  - [ ] Confirm cache persists across restarts (mounted `./cache` volume).

## Needs a real run to verify

- [ ] **Home + tunnel path — documented, not yet run.** `DEPLOY.md` is now split into
  Option A (cloud VM) and **Option B (home machine + Tailscale Funnel / `cloudflared`)**,
  with the `BASE_URL` gotcha called out. Still to do: actually bring up a Funnel, install
  the manifest on the TV, and confirm playback. This is the best path while the Groq paid
  account and Oracle signup are both blocked — it pairs with local whisper.cpp (free,
  private, no quota).
- [ ] **"The End" hallucination trim — re-run on real media.** Two things changed since
  it was last observed:
  - [x] Found the actual gap: `cleanBoundary` was only applied on the *chunked* path.
    `wholeFileTranscribe` (used whenever `TRANSCRIBE_WHOLE_FILE` /
    `TRANSCRIBE_AUDIO_CACHE` is set, or when chunked fails) returned `segsToCues()`
    untrimmed, so it never stripped hallucinations at all. Now trimmed on both paths.
  - [x] The widened 1500ms → 3000ms window is locked in by `npm test` (a `"The End."`
    cue at 2.4s is dropped; a real line at the same offset survives).
  - [ ] Confirm on a fresh transcription run that the 0:02 cue is actually gone.

## Robustness

- [x] **Transcribe the right audio track.** ffmpeg was invoked with `-vn` and no
  `-map`, so it took whichever audio stream came first. On dubbed releases that's the
  dub: Big Bang Theory S03E08 resolved to a file with `rus "Кураж-Бамбей"`,
  `rus "СТС"`, `eng "English"` and produced fluent nonsense with **no error anywhere**
  ("At the moment, the X-toys have been waiting for us..."). `transcribe.js` now
  ffprobes once per job, prefers a track tagged `AUDIO_LANG` (default `eng`), and falls
  back to the first track when nothing matches or ffprobe is unavailable. Same episode
  now yields "T minus five hours, 37 minutes to onset of meteor shower." Selection
  logic covered by `npm test`.

- [x] **Salvage parser for malformed Gemini JSON.** Root cause was the retry loop
  throwing away partial batches: attempt 1 returns 15/20 lines and throws, attempt 2
  returns 14/20 and throws, and all 20 fall back to English (the ~29 leaked lines around
  3:00). Now `translate.js`:
  - salvages complete `{"i":…,"t":"…"}` pairs out of truncated/malformed JSON (escapes
    decoded properly, so quotes and `\n` inside a cue survive);
  - **accumulates filled lines across the 3 attempts** and re-asks only for the indices
    still missing (cheaper, and far likelier to fit the output budget);
  - stopped `callGemini` throwing on `finishReason=MAX_TOKENS`. That check ran *before*
    the body was returned, so on the exact failure mode being fixed the truncated JSON
    never reached the parser — it now warns and returns the partial body to be salvaged;
  - ignores response indices that weren't asked for, so a model that renumbers a
    one-line retry to `i:0` can't overwrite an already-correct line;
  - throws only when **zero lines** got translated (was: only when every batch failed
    outright, which let 1-of-20 batches cache near-total English as a "translation");
  - falls back to source text only per-line, for whatever is still missing at the end.
  - Covered by `npm test` (stubbed model: `MAX_TOKENS` truncation + follow-up → no
    English; renumbered retry → correct line preserved; total failure → throws).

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
- [x] **Language selector in configure.** `targetLang` is now a config field (27
  languages, default Hebrew) instead of a hardcoded constant. Plumbed through the prompt
  in `translate.js`, the Stremio track label, and the **cache key** (two users on
  different languages used to collide on one cache entry). Unknown codes fall back to
  Hebrew, so install URLs created before the field keep working and keep their cache.
  English is deliberately not an option — the source is already English.
  - The `/sub/:file` "generating…" placeholder is English for everyone: that route only
    has a cache key, not the user's config, so it can't know the language.

## Polish

- [ ] **Demo GIF.** Record a short screen capture (play → pick AI Subtitles →
  reselect → subtitles appear), convert to an optimized GIF, embed at `docs/demo.gif`
  (placeholder already in `README.md`).
- [ ] **Subtitle-display glitch** the user noticed during playback — deferred, needs a
  proper repro + fix.

## Security (do before going public)

- [x] Keep `test-config.json` / `.env` out of git — both gitignored and in
  `.dockerignore`; nothing secret is tracked. The MediaFusion URL embeds the Real-Debrid
  token and must stay private.

## Done

- [x] Core addon: resolve → ffmpeg → Groq Whisper → translate → SRT, green end to end.
- [x] Progressive/batched translation (partial SRT served as batches finish).
- [x] Chunked transcription (segment muxer) — first cues in seconds instead of ~220s.
- [x] Fix silent English-passthrough translation bug.
- [x] `Dockerfile` + `docker-compose.yml` + `Caddyfile` + `DEPLOY.md`.
- [x] `README.md` + `LICENSE` (AGPL-3.0).
- [x] `express` was imported by `src/server.js` but missing from `package.json` — it only
  resolved as a transitive dep of `stremio-addon-sdk`. Declared explicitly.
- [x] `npm test` — offline self-check (`tools/selftest.js`), no keys/network/media.
