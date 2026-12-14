// ai-cut P4 .otio export (docs/DESIGN.md "P4 contract" section 5): one-way OpenTimelineIO JSON written by hand, no library.
// Timeline.1 > Stack.1 > tracks. Every RationalTime is at the project fps. Pure toOtio() plus a small writer.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { activeTake, voFile } from './lint.mjs';
import { fail, isId, isRelPath } from './schema.mjs';

const end = (i) => i.start_f + i.dur_f;
const isDialogue = (t) => t.kind === 'audio' && t.role === 'dialogue';
const isMusic = (t) => t.kind === 'audio' && t.role === 'music';
const OTIO_COLOURS = ['PINK', 'RED', 'ORANGE', 'YELLOW', 'GREEN', 'CYAN', 'BLUE', 'PURPLE', 'MAGENTA', 'BLACK', 'WHITE'];

const rt = (value, fps) => ({ OTIO_SCHEMA: 'RationalTime.1', rate: fps, value });
const range = (start, dur, fps) => ({ OTIO_SCHEMA: 'TimeRange.1', start_time: rt(start, fps), duration: rt(dur, fps) });

function mediaRef(root, rel) {
  if (!isRelPath(rel)) return { OTIO_SCHEMA: 'MissingReference.1', name: String(rel ?? ''), available_range: null, available_image_bounds: null, metadata: {} };
  return {
    OTIO_SCHEMA: 'ExternalReference.1',
    name: path.posix.basename(rel),
    target_url: pathToFileURL(path.join(root, rel)).href,
    available_range: null,
    available_image_bounds: null,
    metadata: { ai_cut: { file: rel } },
  };
}

function clip(name, root, file, sourceRange, meta, effects = []) {
  return {
    OTIO_SCHEMA: 'Clip.2',
    name,
    source_range: sourceRange,
    effects,
    markers: [],
    enabled: true,
    metadata: { ai_cut: meta },
    media_references: { DEFAULT_MEDIA: mediaRef(root, file) },
    active_media_reference_key: 'DEFAULT_MEDIA',
  };
}

const gap = (dur, fps, meta = null) => ({
  OTIO_SCHEMA: 'Gap.1', name: '', source_range: range(0, dur, fps), effects: [], markers: [], enabled: true, metadata: meta ? { ai_cut: meta } : {},
});

const track = (name, kind, children, meta = {}) => ({
  OTIO_SCHEMA: 'Track.1', name, kind, source_range: null, effects: [], markers: [], enabled: true, metadata: { ai_cut: meta }, children,
});

/**
 * Lay pieces [{start_f, dur_f, node}] end to end with gaps, padded to `total`. Pieces must not overlap (callers split
 * overlapping items over lanes first).
 */
function laidOut(pieces, total, fps) {
  const out = [];
  let at = 0;
  for (const p of [...pieces].sort((a, b) => a.start_f - b.start_f)) {
    if (p.start_f > at) out.push(gap(p.start_f - at, fps));
    out.push(...p.nodes);
    at = p.start_f + p.dur_f;
  }
  if (total > at) out.push(gap(total - at, fps));
  return out;
}

/** Split items over the fewest lanes so no two in one lane overlap (greedy by start). */
function lanes(items) {
  const out = [];
  for (const it of [...items].sort((a, b) => a.start_f - b.start_f)) {
    const lane = out.find((l) => end(l.at(-1)) <= it.start_f);
    if (lane) lane.push(it);
    else out.push([it]);
  }
  return out;
}

/**
 * The timeline as an OTIO document (a plain object). root = the episode folder (media URLs are file:// URLs of files
 * inside it). Tracks: V1 (picture), G1 overlays when present, VO (a second VO track when lines overlap), music.
 * Captions and markers are Marker.2 on the stack. Every track is as long as the cut.
 */
export function toOtio(tl, root) {
  const fps = tl.fps;
  const abs = path.resolve(root);
  const v1 = tl.tracks.find((t) => t.id === 'V1')?.items ?? [];
  const g1 = tl.tracks.find((t) => t.kind === 'gfx')?.items ?? [];
  const vo = tl.tracks.filter(isDialogue).flatMap((t) => t.items);
  const music = tl.tracks.filter(isMusic).flatMap((t) => t.items);
  const total = Math.max(0, ...[...v1, ...g1, ...vo, ...music].map(end));

  const v1Pieces = v1.map((it) => {
    const slot = Object.hasOwn(tl.slots, it.slot ?? '') ? tl.slots[it.slot] : null;
    const file = activeTake(slot)?.file ?? it.file ?? null;
    const hold = it.hold_f ?? 0;
    const moving = it.dur_f - hold;
    const speed = it.speed ?? 1;
    const meta = { id: it.id, slot: it.slot ?? null, take: slot?.active ?? null, src_in_f: it.src_in_f ?? null, src_out_f: it.src_out_f ?? null, speed };
    const effects = speed !== 1 ? [{ OTIO_SCHEMA: 'LinearTimeWarp.1', name: '', effect_name: 'LinearTimeWarp', time_scalar: speed, metadata: {} }] : [];
    const nodes = [clip(it.slot ?? it.id, abs, file, range(it.src_in_f ?? 0, moving, fps), meta, effects)];
    if (hold > 0) nodes.push(gap(hold, fps, { hold_f: hold, id: it.id, slot: it.slot ?? null }));
    return { start_f: it.start_f, dur_f: it.dur_f, nodes };
  });
  const tracks = [track('V1', 'Video', laidOut(v1Pieces, total, fps), { id: 'V1' })];
  if (g1.length) {
    lanes(g1).forEach((lane, k) => {
      const pieces = lane.map((it) => ({ start_f: it.start_f, dur_f: it.dur_f, nodes: [clip(it.slot ?? it.id, abs, it.file ?? null, range(it.in_f ?? 0, it.dur_f, fps), { id: it.id, slot: it.slot ?? null })] }));
      tracks.push(track(k ? `G1 overlays ${k + 1}` : 'G1 overlays', 'Video', laidOut(pieces, total, fps), { id: 'G1', lane: k + 1 }));
    });
  }
  lanes(vo).forEach((lane, k) => {
    const pieces = lane.map((it) => {
      const line = it.line ?? it.vo_line ?? null;
      const lineObj = line != null && Object.hasOwn(tl.vo_lines, line) ? tl.vo_lines[line] : null;
      const meta = { id: it.id, line, late_f: it.late_f ?? 0, ...(it.gain_pts ? { gain_pts: it.gain_pts } : {}) };
      return { start_f: it.start_f, dur_f: it.dur_f, nodes: [clip(line ?? it.id, abs, voFile(lineObj) ?? it.file ?? null, range(it.in_f ?? 0, it.dur_f, fps), meta)] };
    });
    tracks.push(track(k ? `VO ${k + 1}` : 'VO', 'Audio', laidOut(pieces, total, fps), { id: 'A_VO', lane: k + 1 }));
  });
  lanes(music).forEach((lane, k) => {
    const pieces = lane.map((it) => {
      const meta = { id: it.id, gain_db: it.gain_db ?? null, fade_in_f: it.fade_in_f ?? null, fade_out_f: it.fade_out_f ?? null, ...(it.gain_pts ? { gain_pts: it.gain_pts } : {}) };
      return { start_f: it.start_f, dur_f: it.dur_f, nodes: [clip(it.id, abs, it.file ?? null, range(it.in_f ?? 0, it.dur_f, fps), meta)] };
    });
    tracks.push(track(k ? `Music ${k + 1}` : 'Music', 'Audio', laidOut(pieces, total, fps), { id: 'A_MUS', lane: k + 1 }));
  });

  const markers = [];
  for (const t of tl.tracks.filter((x) => x.kind === 'captions')) {
    for (const c of t.items) {
      const text = c.en || c.zh || c.text || '';
      markers.push({ OTIO_SCHEMA: 'Marker.2', name: text, marked_range: range(c.start_f, c.dur_f, fps), color: 'CYAN', comment: '', metadata: { ai_cut: { id: c.id, kind: 'caption', line: c.line ?? null, pos: c.pos ?? null } } });
    }
  }
  for (const m of tl.markers ?? []) {
    const colour = String(m.color ?? 'yellow').toUpperCase();
    markers.push({ OTIO_SCHEMA: 'Marker.2', name: m.label ?? '', marked_range: range(m.at_f ?? 0, 0, fps), color: OTIO_COLOURS.includes(colour) ? colour : 'YELLOW', comment: '', metadata: { ai_cut: { id: m.id, kind: 'marker', actor: m.actor ?? null } } });
  }
  markers.sort((a, b) => a.marked_range.start_time.value - b.marked_range.start_time.value);

  return {
    OTIO_SCHEMA: 'Timeline.1',
    name: tl.title ?? tl.episode_id ?? 'ai-cut',
    global_start_time: rt(0, fps),
    metadata: { ai_cut: { episode_id: tl.episode_id ?? null, rev: tl.rev, fps, total_f: total } },
    tracks: { OTIO_SCHEMA: 'Stack.1', name: 'tracks', source_range: null, effects: [], markers, enabled: true, metadata: {}, children: tracks },
  };
}

/** Frames a track (or stack child list) lasts: the sum of its children's source_range durations. */
export const trackLength = (t) => t.children.reduce((s, c) => s + c.source_range.duration.value, 0);

/** Default file: edit/cut/<episode_id>.otio (episode-relative). */
export const defaultOtioFile = (tl) => `edit/cut/${isId(tl.episode_id) ? tl.episode_id : 'timeline'}.otio`;

/**
 * Write the export. out = an episode-relative (or absolute, inside the episode) path ending in .otio; default
 * edit/cut/<episode_id>.otio. Refused outside the episode (symlinks resolved). Returns the absolute path.
 */
export function writeOtio(root, tl, out = null) {
  const abs = path.resolve(root);
  const real = fs.realpathSync(abs);
  if (typeof out === 'string' && out.includes('\0')) throw fail('E_INVALID', 'out must be a path');
  const file = out ? path.resolve(abs, out) : path.join(abs, defaultOtioFile(tl));
  const inside = (p, base) => p.startsWith(base + path.sep);
  if (!(inside(file, abs) || inside(file, real)) || !file.endsWith('.otio')) throw fail('E_FORBIDDEN', 'the .otio file must be inside the episode and end in .otio');
  let near = path.dirname(file);
  while (!fs.existsSync(near)) near = path.dirname(near);
  if (!inside(fs.realpathSync(near) + path.sep + 'x', real)) throw fail('E_FORBIDDEN', 'the .otio folder resolves outside the episode');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && (fs.lstatSync(file).isSymbolicLink() || !fs.statSync(file).isFile())) throw fail('E_FORBIDDEN', 'the .otio path is not a plain file');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(toOtio(tl, abs), null, 2) + '\n');
  fs.renameSync(tmp, file);
  return file;
}
