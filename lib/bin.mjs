// Cut.app media bin, waveform peaks and thumbnails (U3): GET /api/cut/bin, /api/cut/peaks, /api/cut/thumb, /api/cut/source-plan.
// Read-only towards the timeline. ffprobe / ffmpeg are the only tools; results are cached inside the episode under
// edit/cut/ (bin-probe.json, peaks/, thumbs-bin/). Every file is checked to resolve (symlinks included) inside the episode.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './backups.mjs';
import { mediaKindOf } from './ops.mjs';
import { fail, isRelPath } from './schema.mjs';

/** Episode folders searched for loose media (files not yet in the bin). */
export const LOOSE_DIRS = ['h3/clips', 'flow', 'refs', 'broll', 'b-roll', 'music', 'audio', 'sfx', 'edit/media'];
const LOOSE_DEPTH = 3;
const LOOSE_MAX = 2000; // files listed per episode, past this the list is cut and says so
const SKIP = new Set(['node_modules', '.git', 'KIV', 'not-used', 'rejected', 'superseded', 'thumbs', 'posters', '__pycache__']);
const PROBE_FILE = 'edit/cut/bin-probe.json';
const PEAKS_DIR = 'edit/cut/peaks';
const THUMBS_DIR = 'edit/cut/thumbs-bin';
export const PEAKS_PER_S = 50;
const PEAK_RATE = 8000; // Hz of the mono decode the peaks are taken from
const MAX_PEAK_S = 3 * 60 * 60; // 3 h of sound at most
const FFMPEG = fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg';
const FFPROBE = fs.existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe';
const TOOL_TIMEOUT_MS = 60_000;

const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const realOrNull = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

/** A small counting gate: at most `max` ffmpeg / ffprobe children at once (over all episodes). */
function gate(max) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= max || !waiting.length) return;
    active++;
    waiting.shift()();
  };
  return async (fn) => {
    await new Promise((r) => {
      waiting.push(r);
      next();
    });
    try {
      return await fn();
    } finally {
      active--;
      next();
    }
  };
}
const toolGate = gate(4);

/** Run a tool, collect stdout (Buffer) up to maxBytes; rejects on a non-zero exit or the timeout. */
function run(cmd, args, { maxBytes = 8 << 20, onData = null, timeoutMs = TOOL_TIMEOUT_MS } = {}) {
  return toolGate(
    () =>
      new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks = [];
        let size = 0;
        let err = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', (c) => {
          if (onData) return onData(c);
          size += c.length;
          if (size <= maxBytes) chunks.push(c);
        });
        child.stderr.on('data', (c) => {
          if (err.length < 4000) err += c.toString('utf8');
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(fail('E_FFMPEG', `${path.basename(cmd)} could not start: ${e.message}`));
        });
        child.on('close', (code, sig) => {
          clearTimeout(timer);
          if (code === 0) return resolve(Buffer.concat(chunks));
          reject(fail('E_FFMPEG', `${path.basename(cmd)} failed${sig ? ` (${sig})` : ''}: ${err.trim().split('\n').slice(-1)[0] ?? ''}`));
        });
      }),
  );
}

/**
 * A media path relative to the episode, checked: safe relative path, a known media kind, resolving (symlinks included)
 * to a regular file inside the episode. Returns {rel, abs (real path), st, kind}.
 */
export function mediaFile(root, rel) {
  if (!isRelPath(rel)) throw fail('E_INVALID', 'file must be a path relative to the episode');
  if (rel.split('/').some((p) => p.startsWith('.') && p !== '.')) throw fail('E_FORBIDDEN', 'hidden files are not served');
  const kind = mediaKindOf(rel);
  if (!kind) throw fail('E_INVALID', 'file is not a video, audio or image file');
  const abs = path.resolve(root, rel);
  if (!within(abs, root)) throw fail('E_FORBIDDEN', 'path is outside the episode');
  const real = realOrNull(abs);
  if (!real) throw fail('E_NOT_FOUND', 'no such file');
  if (!within(real, root)) throw fail('E_FORBIDDEN', 'path is outside the episode');
  const st = fs.statSync(real);
  if (!st.isFile()) throw fail('E_NOT_FOUND', 'not a file');
  return { rel, abs: real, st, kind };
}

const stampOf = (st) => `${st.size}:${Math.floor(st.mtimeMs)}`;
const hashOf = (...parts) => crypto.createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 16);

// ---- probe cache -----------------------------------------------------------------------------

const probeCaches = new Map(); // root -> {data, dirty}

function probeCache(root) {
  let c = probeCaches.get(root);
  if (!c) {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(path.join(root, PROBE_FILE), 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
    } catch {
      /* none yet */
    }
    probeCaches.set(root, (c = { data, dirty: false }));
  }
  return c;
}

function saveProbeCache(root) {
  const c = probeCaches.get(root);
  if (!c?.dirty) return;
  try {
    fs.mkdirSync(path.join(root, 'edit', 'cut'), { recursive: true });
    writeFileAtomic(path.join(root, PROBE_FILE), JSON.stringify(c.data) + '\n');
    c.dirty = false;
  } catch {
    /* a cache only */
  }
}

/** {dur_s, fps, has_audio, has_video, size} of a media file, cached per size+mtime in edit/cut/bin-probe.json. */
export async function probeMedia(root, rel) {
  const f = mediaFile(root, rel);
  const c = probeCache(root);
  const stamp = stampOf(f.st);
  if (c.data[rel]?.stamp === stamp) return c.data[rel];
  let info = { stamp, kind: f.kind, dur_s: null, fps: null, has_audio: false, has_video: f.kind !== 'audio', size: null };
  try {
    const out = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f.abs]);
    const j = JSON.parse(out.toString('utf8'));
    const v = j.streams?.find((s) => s.codec_type === 'video');
    const [n, d] = String(v?.avg_frame_rate ?? '0/1').split('/').map(Number);
    const secs = Number(j.format?.duration);
    info = {
      stamp, kind: f.kind,
      dur_s: f.kind !== 'image' && Number.isFinite(secs) ? Math.round(secs * 1000) / 1000 : null,
      fps: d && n ? Math.round((n / d) * 1000) / 1000 : null,
      has_audio: Boolean(j.streams?.some((s) => s.codec_type === 'audio')),
      has_video: Boolean(v),
      size: v ? [v.width, v.height] : null,
    };
  } catch {
    /* unreadable: keep the empty facts, cached so it is not retried every call */
  }
  c.data[rel] = info;
  c.dirty = true;
  return info;
}

// ---- bin listing ---------------------------------------------------------------------------------

/** Loose media files under the LOOSE_DIRS of the episode (relative paths, name order). */
export function looseMedia(root) {
  const out = [];
  let cut = false;
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    for (const e of entries) {
      if (out.length >= LOOSE_MAX) {
        cut = true;
        return;
      }
      if (e.name.startsWith('.') || SKIP.has(e.name) || e.name.includes('-junk-delete-after-')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < LOOSE_DEPTH) walk(full, depth + 1);
      } else if (e.isFile() && mediaKindOf(e.name)) {
        const rel = toRel(root, full);
        if (isRelPath(rel)) out.push(rel);
      }
    }
  };
  for (const d of LOOSE_DIRS) {
    const abs = path.join(root, d);
    const real = realOrNull(abs);
    if (!real || !within(real, root)) continue;
    walk(abs, 0);
  }
  return { files: [...new Set(out)], cut };
}

const thumbUrl = (root, rel, t = null) => `/api/cut/thumb?root=${encodeURIComponent(root)}&file=${encodeURIComponent(rel)}${t != null ? `&t=${t}` : ''}`;
const mediaUrl = (root, rel) => `/api/cut/media?root=${encodeURIComponent(root)}&p=${encodeURIComponent(rel)}`;

/** The VO take file of a line: active candidate, else wav, else vo/lines/<line>.wav when it exists. */
export function voFileOf(root, id, line) {
  const cand = line?.active != null ? line.candidates?.[line.active]?.file : null;
  if (typeof cand === 'string' && isRelPath(cand)) return cand;
  if (typeof line?.wav === 'string' && isRelPath(line.wav)) return line.wav;
  const guess = `vo/lines/${id}.wav`;
  return fs.existsSync(path.join(root, guess)) ? guess : null;
}

/**
 * The bin of an episode: {rev, fps, slots, vo, music, media, loose, loose_cut}. Durations are timeline frames
 * (dur_f) when known; loose files are probed (cached) so they also carry dur_f.
 */
export async function binListing(root, tl) {
  const fps = tl.fps || 24;
  const inCut = new Map(); // slot -> [item ids]
  const filesInCut = new Set();
  for (const t of tl.tracks ?? []) {
    for (const i of t.items ?? []) {
      if (i.slot) inCut.set(i.slot, [...(inCut.get(i.slot) ?? []), i.id]);
      if (typeof i.file === 'string') filesInCut.add(i.file);
    }
  }
  const binFiles = new Set();
  const slots = Object.entries(tl.slots ?? {}).map(([id, s]) => {
    const takes = Object.entries(s.candidates ?? {}).map(([cid, c]) => {
      if (typeof c.file === 'string') binFiles.add(c.file);
      const kind = c.kind === 'AUDIO' ? 'audio' : c.kind === 'STILL' ? 'image' : (mediaKindOf(c.file ?? '') ?? s.kind ?? 'video');
      return {
        id: cid, file: c.file ?? null, kind, engine: c.kind ?? null, dur_f: Number.isInteger(c.dur_f) ? c.dur_f : null,
        has_audio: c.has_audio ?? null, draft: Boolean(c.draft),
        thumb: c.file && kind !== 'audio' ? thumbUrl(root, c.file) : null,
        url: c.file ? mediaUrl(root, c.file) : null,
      };
    });
    return {
      id, kind: s.kind ?? 'video', medium: s.medium ?? '', chapter: s.chapter ?? '', active: s.active ?? null,
      locked: Boolean(s.locked), verdict: s.review?.verdict ?? '', in_cut: inCut.get(id) ?? [], takes,
    };
  });
  const capText = new Map();
  for (const t of tl.tracks ?? []) {
    if (t.kind !== 'captions') continue;
    for (const c of t.items ?? []) {
      if (!c.line) continue;
      const txt = c.en || c.zh || '';
      if (txt) capText.set(c.line, `${capText.get(c.line) ?? ''}${capText.has(c.line) ? ' ' : ''}${txt}`);
    }
  }
  const voItems = new Map();
  for (const t of tl.tracks ?? []) {
    if (t.kind === 'audio' && t.role === 'dialogue') for (const i of t.items ?? []) if (i.line) voItems.set(i.line, i.id);
  }
  const vo = Object.entries(tl.vo_lines ?? {}).map(([id, l]) => {
    const file = voFileOf(root, id, l);
    if (file) binFiles.add(file);
    return {
      id, text: l.text || capText.get(id) || '', speaker: l.speaker ?? null, dur_f: Number.isInteger(l.dur_f) && l.dur_f > 0 ? l.dur_f : null,
      file, url: file ? mediaUrl(root, file) : null, item: voItems.get(id) ?? null, verdict: l.review?.verdict ?? '', locked: Boolean(l.locked),
      takes: Object.keys(l.candidates ?? {}), active: l.active ?? null,
    };
  });
  const music = [];
  for (const t of tl.tracks ?? []) {
    if (t.kind !== 'audio' || t.role === 'dialogue') continue;
    for (const i of t.items ?? []) {
      if (typeof i.file !== 'string') continue;
      binFiles.add(i.file);
      music.push({ item: i.id, track: t.id, role: t.role ?? 'audio', file: i.file, dur_f: i.dur_f, url: mediaUrl(root, i.file) });
    }
  }
  const { files: looseAll, cut } = looseMedia(root);
  const loose = [];
  const media = [];
  for (const rel of looseAll) {
    if (binFiles.has(rel) || filesInCut.has(rel)) continue;
    const kind = mediaKindOf(rel);
    let p = null;
    try {
      p = await probeMedia(root, rel);
    } catch {
      continue; // vanished or outside: not listed
    }
    const row = {
      file: rel, kind, dur_f: p?.dur_s != null ? Math.round(p.dur_s * fps) : null, has_audio: p?.has_audio ?? null,
      thumb: kind !== 'audio' ? thumbUrl(root, rel) : null, url: mediaUrl(root, rel),
    };
    (rel.startsWith('edit/media/') ? media : loose).push(row);
  }
  saveProbeCache(root);
  return { rev: tl.rev, fps, slots, vo, music, media, loose, loose_cut: cut };
}

// ---- waveform peaks ---------------------------------------------------------------------------

/**
 * Waveform peaks of a file's sound: {file, pps, dur_s, peaks: [0..255]} (max |sample| per 1/pps s, mono). Cached in
 * edit/cut/peaks/<hash>.json per size+mtime. A file with no sound answers peaks: [].
 */
export async function peaksOf(root, rel) {
  const f = mediaFile(root, rel);
  if (f.kind === 'image') throw fail('E_INVALID', 'an image has no sound');
  const key = hashOf(rel, stampOf(f.st), PEAKS_PER_S);
  const cacheFile = path.join(root, PEAKS_DIR, `${key}.json`);
  try {
    return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch {
    /* compute */
  }
  const per = Math.round(PEAK_RATE / PEAKS_PER_S);
  const peaks = [];
  let cur = 0;
  let n = 0;
  let carry = null;
  const maxSamples = MAX_PEAK_S * PEAK_RATE;
  let total = 0;
  const onData = (chunk) => {
    let buf = carry ? Buffer.concat([carry, chunk]) : chunk;
    const even = buf.length - (buf.length % 2);
    carry = even < buf.length ? buf.subarray(even) : null;
    for (let i = 0; i < even && total < maxSamples; i += 2, total++) {
      const v = Math.abs(buf.readInt16LE(i));
      if (v > cur) cur = v;
      if (++n === per) {
        peaks.push(Math.min(255, Math.round((cur / 32768) * 255)));
        cur = 0;
        n = 0;
      }
    }
  };
  let hasSound = true;
  try {
    await run(FFMPEG, ['-v', 'error', '-nostdin', '-i', f.abs, '-map', '0:a:0', '-ac', '1', '-ar', String(PEAK_RATE), '-t', String(MAX_PEAK_S), '-f', 's16le', '-'], { onData, timeoutMs: 5 * 60_000 });
  } catch (e) {
    if (/matches no streams|does not contain any stream|Output file #0 does not contain/i.test(e.message)) hasSound = false;
    else throw e;
  }
  if (n > 0) peaks.push(Math.min(255, Math.round((cur / 32768) * 255)));
  const out = { file: rel, pps: PEAKS_PER_S, dur_s: Math.round((total / PEAK_RATE) * 1000) / 1000, has_sound: hasSound, peaks: hasSound ? peaks : [] };
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileAtomic(cacheFile, JSON.stringify(out));
  } catch {
    /* a cache only */
  }
  return out;
}

// ---- thumbnails ---------------------------------------------------------------------------------

/**
 * A small JPEG of a video or image at t seconds (rounded to 0.5 s; default a third in, at most 2 s), height h (36..240,
 * default 90). Cached in edit/cut/thumbs-bin/. Returns the absolute path of the JPEG.
 */
export async function thumbOf(root, rel, { t = null, h = 90 } = {}) {
  const f = mediaFile(root, rel);
  if (f.kind === 'audio') throw fail('E_INVALID', 'sound files have no picture');
  const height = Math.max(36, Math.min(240, Math.round(Number(h) || 90) & ~1));
  let at = 0;
  if (f.kind === 'video') {
    if (t != null && Number.isFinite(Number(t))) at = Math.max(0, Math.round(Number(t) * 2) / 2);
    else {
      const p = await probeMedia(root, rel);
      at = p.dur_s ? Math.min(2, Math.round((p.dur_s / 3) * 2) / 2) : 0;
      saveProbeCache(root);
    }
  }
  const key = hashOf(rel, stampOf(f.st), at, height);
  const out = path.join(root, THUMBS_DIR, `${key}.jpg`);
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.jpg`;
  const args = ['-v', 'error', '-nostdin', ...(f.kind === 'video' ? ['-ss', String(at)] : []), '-i', f.abs, '-frames:v', '1', '-vf', `scale=-2:${height}`, '-q:v', '5', '-y', tmp];
  try {
    await run(FFMPEG, args);
    if (!fs.existsSync(tmp) || !fs.statSync(tmp).size) {
      // past the end of a short clip: the first frame instead
      await run(FFMPEG, ['-v', 'error', '-nostdin', '-i', f.abs, '-frames:v', '1', '-vf', `scale=-2:${height}`, '-q:v', '5', '-y', tmp]);
    }
    fs.renameSync(tmp, out);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return out;
}

// ---- a one-clip playback plan for the source viewer -----------------------------------------------

/** The U2 plan format holding one file from frame 0 (Cut.app's viewer shows a bin take this way). */
export async function sourcePlan(root, rel, tl) {
  const f = mediaFile(root, rel);
  const fps = tl.fps || 24;
  const p = await probeMedia(root, rel);
  saveProbeCache(root);
  const durS = p.dur_s ?? (f.kind === 'image' ? 5 : 0);
  const durF = Math.max(1, Math.round(durS * fps));
  const plan = { rev: tl.rev, source: rel, fps, size: tl.size ?? [1920, 1080], title: rel, duration_f: durF, video: [], audio: [], captions: [], texts: [], warnings: [] };
  if (f.kind !== 'audio') {
    plan.video.push({ id: 'src', item: 'src', track: 'SRC', z: 0, file: f.abs, src_in_f: 0, src_in_s: 0, src_out_s: durS, dur_f: durF, tl_start_f: 0, speed: 1, hold_f: 0, src_fps: p.fps ?? fps, fit: 'fit', enabled: true, still: f.kind === 'image' });
  }
  if (f.kind === 'audio' || p.has_audio) {
    plan.audio.push({ id: 'src.a', item: 'src', track: 'SRC', kind: f.kind === 'audio' ? 'music' : 'clip', file: f.abs, src_in_s: 0, tl_start_s: 0, dur_s: durS, speed: 1, gain_db: 0, env: [], muted: false });
  }
  return plan;
}

/** Size + sha1 of the first and last MiB: cheap identity for "is this the same file". */
function quickId(abs) {
  const st = fs.statSync(abs);
  const h = crypto.createHash('sha1').update(String(st.size));
  const fd = fs.openSync(abs, 'r');
  try {
    const n = Math.min(st.size, 1 << 20);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, 0);
    h.update(buf);
    if (st.size > n) {
      const m = Math.min(st.size - n, 1 << 20);
      const tail = Buffer.alloc(m);
      fs.readSync(fd, tail, 0, m, st.size - m);
      h.update(tail);
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * Import-media dedupe: the episode-relative path of a copy of `abs` already in edit/media/ (same name stem, maybe
 * "-2", same size and content) that the bin holds as a slot's active take, else null. A second drop of the same file
 * then neither clones it again nor adds a slot.
 */
export function heldCopyOf(root, tl, abs) {
  const dir = path.join(root, 'edit', 'media');
  if (!fs.existsSync(dir)) return null;
  const base = path.basename(abs).replace(/[^A-Za-z0-9._ -]+/g, '_');
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const held = new Set(Object.values(tl.slots ?? {}).map((s) => s.candidates?.[s.active]?.file).filter(Boolean));
  let size;
  let id = null;
  try {
    size = fs.statSync(abs).size;
  } catch {
    return null;
  }
  for (const name of fs.readdirSync(dir)) {
    if (name !== base && !(name.startsWith(`${stem}-`) && name.endsWith(ext) && /^\d+$/.test(name.slice(stem.length + 1, name.length - ext.length)))) continue;
    const rel = `edit/media/${name}`;
    if (!held.has(rel)) continue;
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).size !== size) continue;
      id ??= quickId(abs);
      if (quickId(p) === id) return rel;
    } catch {
      /* unreadable: not a match */
    }
  }
  return null;
}
