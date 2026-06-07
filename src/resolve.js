'use strict';

// Re-resolve the exact file Stremio is playing, since a subtitles addon never
// receives the stream URL. We query the user's MediaFusion stream endpoint for
// the same id, match the file by name/size, then follow the redirect to the
// Real-Debrid direct URL.

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

async function getStreams(base, type, id) {
  const url = `${base}/stream/${type}/${encodeURIComponent(id)}.json`;
  const res = await fetch(url, { headers: { 'User-Agent': 'stremio-hebrew-subs/0.1' } });
  if (!res.ok) return [];
  const data = await res.json().catch(() => null);
  return data && Array.isArray(data.streams) ? data.streams : [];
}

// A "collection"/"pack" entry resolves to a folder, not a single video file —
// transcribing it yields garbage. Detect and avoid these when guessing.
function looksLikePack(s) {
  const label = `${(s.behaviorHints && s.behaviorHints.filename) || ''} ${s.title || ''} ${s.name || ''} ${s.description || ''}`.toLowerCase();
  return /\b(collection|complete|season\s*pack|\bpack\b|all\s*seasons|s\d{2}\s*-\s*s\d{2}|seasons?\s*\d+\s*-\s*\d+)\b/.test(label);
}

function hasVideoFile(s) {
  const label = `${(s.behaviorHints && s.behaviorHints.filename) || ''} ${s.title || ''} ${s.name || ''}`.toLowerCase();
  return /\.(mkv|mp4|avi|m4v|mov|webm|ts)\b/.test(label);
}

function pickStream(streams, extra) {
  if (!streams.length) return null;
  const wantName = norm(extra.filename);
  const wantSize = extra.videoSize ? parseInt(extra.videoSize, 10) : null;

  // 1) exact-ish filename match (check behaviorHints.filename, title, description)
  if (wantName) {
    for (const s of streams) {
      const cand = norm((s.behaviorHints && s.behaviorHints.filename) || s.title || s.name || s.description);
      if (cand && (cand.includes(wantName) || wantName.includes(cand))) return s;
    }
  }
  // 2) size match
  if (wantSize) {
    for (const s of streams) {
      const sz = s.behaviorHints && s.behaviorHints.videoSize;
      if (sz && Math.abs(parseInt(sz, 10) - wantSize) < 5_000_000) return s;
    }
  }
  // 3) best-guess single file: prefer entries that name a video file and are not
  //    packs/collections; only fall back to a pack as a last resort.
  const withUrl = streams.filter((s) => s.url);
  return withUrl.find((s) => hasVideoFile(s) && !looksLikePack(s))
    || withUrl.find((s) => !looksLikePack(s))
    || withUrl[0]
    || null;
}

// Follow redirects to the final direct (Real-Debrid) URL.
async function followToDirect(url) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1', 'User-Agent': 'stremio-hebrew-subs/0.1' },
    });
    // res.url is the final URL after redirects.
    if (res.url && /^https?:/.test(res.url)) return res.url;
  } catch (err) {
    console.error('[resolve] followToDirect failed:', err.message);
  }
  return url;
}

async function resolveStreamUrl(id, type, extra, config) {
  if (!config.mediafusionUrl) {
    console.log('[resolve] no mediafusionUrl configured');
    return null;
  }
  const streams = await getStreams(config.mediafusionUrl, type, id);
  const label = (s) => (s && ((s.behaviorHints && s.behaviorHints.filename) || s.title || s.name)) || '?';
  console.log(`[resolve] ${id}: ${streams.length} streams; wanted filename="${extra.filename || '(none)'}"`);
  const stream = pickStream(streams, extra);
  if (!stream || !stream.url) {
    console.log('[resolve] no usable stream picked');
    return null;
  }
  console.log(`[resolve] picked: "${String(label(stream)).slice(0, 90)}"`);
  const direct = await followToDirect(stream.url);
  try { console.log(`[resolve] direct host: ${new URL(direct).host}`); } catch (_) {}
  return direct;
}

module.exports = { resolveStreamUrl };
