'use strict';

// Minimal SRT/VTT parsing and building. A cue = { index, start, end, text }.
// Times are kept as milliseconds internally.

function tsToMs(ts) {
  // Accepts SRT "00:01:02,500" or VTT "00:01:02.500" (hours optional).
  const m = ts.trim().match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/);
  if (!m) return null;
  const h = parseInt(m[1] || '0', 10);
  const min = parseInt(m[2], 10);
  const sec = parseInt(m[3], 10);
  const ms = parseInt(m[4].padEnd(3, '0'), 10);
  return ((h * 60 + min) * 60 + sec) * 1000 + ms;
}

function msToSrtTs(ms) {
  const h = Math.floor(ms / 3600000);
  const min = Math.floor((ms % 3600000) / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  const millis = ms % 1000;
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(h)}:${p(min)}:${p(sec)},${p(millis, 3)}`;
}

function parseSrt(content) {
  const text = content.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = text.split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (lines.length < 2) continue;
    let i = 0;
    if (/^\d+$/.test(lines[0].trim())) i = 1; // optional numeric index
    const timeLine = lines[i];
    const tm = timeLine.match(/(.+?)\s*-->\s*(.+)/);
    if (!tm) continue;
    const start = tsToMs(tm[1]);
    const end = tsToMs(tm[2]);
    if (start == null || end == null) continue;
    const body = lines.slice(i + 1).join('\n');
    cues.push({ index: cues.length + 1, start, end, text: body });
  }
  return cues;
}

function buildSrt(cues) {
  return cues
    .map((c, idx) => `${idx + 1}\n${msToSrtTs(c.start)} --> ${msToSrtTs(c.end)}\n${c.text}`)
    .join('\n\n') + '\n';
}

function buildVtt(cues) {
  const body = cues
    .map((c) => `${msToSrtTs(c.start).replace(',', '.')} --> ${msToSrtTs(c.end).replace(',', '.')}\n${c.text}`)
    .join('\n\n');
  return `WEBVTT\n\n${body}\n`;
}

module.exports = { parseSrt, buildSrt, buildVtt, tsToMs, msToSrtTs };
