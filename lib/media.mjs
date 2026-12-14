// ai-cut media: import files into an episode's bin and start a timeline from a folder of media (U3).
// ffprobe and cp -c (APFS clone) are the only tools used; nothing is downloaded or rendered.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mediaKindOf } from './ops.mjs';
import { SCHEMA_VERSION, fail, isRelPath } from './schema.mjs';
import { paths, serialize, withLock } from './store.mjs';

export const MEDIA_DIR = 'edit/media';

/** {kind, dur_f, has_audio, fps, size} of a media file by ffprobe; dur_f at timeline fps (null for a still or unknown length). */
export function probe(file, tlFps = null) {
  const kind = mediaKindOf(file);
  if (!kind) throw fail('E_INVALID', `${file}: not a video, audio or image file`);
  const r = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { encoding: 'utf8' });
  if (r.error || r.status !== 0) {
    if (kind === 'image') return { kind, dur_f: null, has_audio: false, fps: null, size: null };
    throw fail('E_INVALID', `ffprobe could not read ${file}${r.error ? `: ${r.error.message}` : ''}`);
  }
  const info = JSON.parse(r.stdout);
  const v = info.streams?.find((s) => s.codec_type === 'video');
  const a = info.streams?.some((s) => s.codec_type === 'audio');
  const [n, d] = String(v?.avg_frame_rate ?? '0/1').split('/').map(Number);
  const fps = d ? n / d : null;
  const secs = Number(info.format?.duration);
  const dur_f = kind !== 'image' && Number.isFinite(secs) && tlFps ? Math.round(secs * tlFps) : null;
  return { kind, dur_f, has_audio: kind === 'image' ? false : Boolean(a), fps: fps || null, size: v ? [v.width, v.height] : null };
}

const within = (real, root) => real === root || real.startsWith(root + path.sep);

/** Make `file` part of the episode: inside it (kept where it is) or APFS-cloned into edit/media/. Returns the relative path. */
export function bringIn(root, file) {
  const realRoot = fs.realpathSync(root);
  let abs;
  try {
    abs = fs.realpathSync(path.resolve(file));
  } catch {
    throw fail('E_NOT_FOUND', `${file} does not exist`);
  }
  if (within(abs, realRoot)) {
    const rel = path.relative(realRoot, abs).split(path.sep).join('/');
    if (!isRelPath(rel)) throw fail('E_INVALID', `${file}: not a usable path inside the episode`);
    return rel;
  }
  const dir = path.join(realRoot, MEDIA_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(abs).replace(/[^A-Za-z0-9._ -]+/g, '_');
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length) || 'media';
  let name = base;
  for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `${stem}-${n}${ext}`;
  try {
    // a copy-on-write clone where the filesystem has one (APFS, Btrfs, XFS), a plain copy elsewhere
    fs.copyFileSync(abs, path.join(dir, name), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  } catch (e) {
    throw fail('E_INVALID', `could not copy ${file} into ${MEDIA_DIR}: ${e.message}`);
  }
  return `${MEDIA_DIR}/${name}`;
}

/** Media files under `p` (a file, or a folder walked 3 deep; dot folders and edit/ skipped except edit/media), in name order. */
export function listMedia(p, { skipEdit = false } = {}) {
  const st = fs.statSync(p);
  if (st.isFile()) return mediaKindOf(p) ? [p] : [];
  const out = [];
  const walk = (dir, depth) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (skipEdit && depth === 0 && e.name === 'edit') {
          if (fs.existsSync(path.join(full, 'media'))) walk(path.join(full, 'media'), depth + 1);
        } else if (depth < 3) walk(full, depth + 1);
      } else if (e.isFile() && mediaKindOf(e.name)) out.push(full);
    }
  };
  walk(p, 0);
  return out;
}

/** The add_media op args for `target` (file or folder): files are brought into the episode and probed at the timeline's fps. */
export function importArgs(root, target, fps) {
  const files = listMedia(path.resolve(target));
  if (!files.length) throw fail('E_INVALID', `no media files (video, audio or image) found in ${target}`);
  return {
    files: files.map((f) => {
      const rel = bringIn(root, f);
      const p = probe(path.join(root, rel), fps);
      return { file: rel, kind: p.kind, ...(p.dur_f != null ? { dur_f: p.dur_f } : {}), has_audio: p.has_audio };
    }),
  };
}

/** A new timeline.json from a folder of media: videos on V1 in name order, sound and stills in the bin. Written through the store. */
export function newTimeline(rootIn) {
  const root = path.resolve(rootIn);
  const p = paths(root);
  if (fs.existsSync(p.timeline)) throw fail('E_INVALID', `${p.timeline} already exists: this episode has a timeline`);
  const files = listMedia(root, { skipEdit: true }).map((f) => path.relative(root, f).split(path.sep).join('/'));
  const videos = files.filter((f) => mediaKindOf(f) === 'video');
  const first = videos.length ? probe(path.join(root, videos[0]), null) : null;
  const fps = first?.fps ? Math.round(first.fps * 1000) / 1000 : 24;
  const used = new Set();
  const slotId = (f) => {
    const stem = f.split('/').pop().replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 56) || 'media';
    let id = stem;
    for (let n = 2; used.has(id); n++) id = `${stem}-${n}`;
    used.add(id);
    return id;
  };
  const slots = {};
  const v1 = [];
  let at = 0;
  for (const f of files) {
    const kind = mediaKindOf(f);
    const pr = probe(path.join(root, f), fps);
    const id = slotId(f);
    slots[id] = {
      kind, chapter: '', medium: 'import', active: 'c1', locked: false,
      review: { verdict: '', tags: [], note: '', marks: [], marks_at_f: null }, comments: [],
      candidates: { c1: { file: f, kind: { video: 'CLIP', image: 'STILL', audio: 'AUDIO' }[kind], dur_f: pr.dur_f, has_audio: pr.has_audio, provenance: { engine: 'import', prompt_file: null, refs: [], job_id: null, licence: null, credit: null } } },
    };
    if (kind === 'video' && pr.dur_f > 0) {
      v1.push({ id: `v1_${String(v1.length + 1).padStart(3, '0')}`, slot: id, start_f: at, dur_f: pr.dur_f, src_in_f: 0, src_out_f: pr.dur_f, speed: 1, hold_f: 0, transition: 'cut', ...(pr.has_audio ? { audio: { enabled: true, gain: 1 } } : {}) });
      at += pr.dur_f;
    }
  }
  const name = path.basename(root);
  const tl = {
    schema_version: SCHEMA_VERSION, rev: 0, episode_id: name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 60) || 'episode', title: name, lang: 'en', fps,
    size: first?.size ?? [1920, 1080], audio_master: { lufs: -14.0, tp_db: -1.5, sample_rate: 48000 },
    vo_lines: {}, slots,
    tracks: [
      { id: 'V1', kind: 'video', items: v1 },
      { id: 'CAP', kind: 'captions', items: [] },
      { id: 'A_VO', kind: 'audio', role: 'dialogue', items: [] },
      { id: 'A_MUS', kind: 'audio', role: 'music', duck: { under: ['A_VO', 'V1'] }, items: [] },
    ],
    markers: [], seen: {},
  };
  fs.mkdirSync(p.dir, { recursive: true });
  withLock(root, {}, () => {
    if (fs.existsSync(p.timeline)) throw fail('E_INVALID', 'a timeline appeared while creating this one');
    fs.writeFileSync(`${p.timeline}.tmp`, serialize(tl));
    fs.renameSync(`${p.timeline}.tmp`, p.timeline);
  });
  return { tl, video: v1.length, bin: files.length - v1.length };
}
