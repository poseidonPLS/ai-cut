// Cut.app: turn an editing gesture into ai-cut ops ([op, args] pairs) for POST /api/cut/op.
// Pure (no DOM, no network). Arg names follow lib/ops.mjs (U3). Tested in test/nle-opbuild.test.mjs.

import { trimRange } from '../strip.js';
import { findItem, isDialogue, isV1, itemAtF, itemEnd, neighbourAt, reorderTarget, trackNeighbour, trackRoom, v1Items } from './geom.js';

/** Thrown for a gesture that has nothing to do; `message` is plain English for the toast. */
export class Nothing extends Error {}
const nothing = (msg) => {
  throw new Nothing(msg);
};

const crosses = (i, f) => i.start_f < f && f < itemEnd(i);
const takeLenOf = (tl, item) => {
  const slot = item.slot != null ? tl.slots?.[item.slot] : null;
  const c = slot?.candidates?.[slot.active];
  return Number.isInteger(c?.dur_f) ? c.dur_f : null;
};

/**
 * Blade at frame f (Cmd+B / blade tool): the selected items that cross f, else the V1 clip under f. Narration can be
 * cut (8 Dec 2026); captions follow their line and are not. Returns [[op, args]].
 */
export function bladeOps(tl, f, selectedIds = []) {
  const sel = selectedIds.map((id) => findItem(tl, id)).filter(Boolean).filter(({ item }) => crosses(item, f));
  const picks = sel.length ? sel : [findItem(tl, itemAtF(tl.tracks.find(isV1), f)?.id)].filter(Boolean).filter(({ item }) => crosses(item, f));
  const ops = picks.filter(({ track }) => track.kind !== 'captions').map(({ item }) => ['blade', { item: item.id, at_f: f }]);
  if (!ops.length) nothing(picks.length ? 'Captions follow their line; they are not cut.' : 'Nothing to cut here: put the playhead inside a clip.');
  return ops;
}

/** Blade at f with the blade tool on a given item. */
export function bladeItemOps(tl, id, f) {
  const hit = findItem(tl, id);
  if (!hit) nothing('That clip is gone.');
  if (hit.track.kind === 'captions') nothing('Captions follow their line; they are not cut.');
  if (!crosses(hit.item, f)) nothing('Cut inside the clip, not on its edge.');
  return [['blade', { item: id, at_f: f }]];
}

export const bladeAllOps = (f) => [['blade_all', { at_f: f }]];

/** Delete: ripple (remove) or lift (leave a gap). V1 last-first so later ids are untouched by earlier removes. */
export function deleteOps(tl, ids, { lift = false } = {}) {
  const hits = ids.map((id) => findItem(tl, id)).filter(Boolean);
  if (!hits.length) nothing('Select a clip first.');
  hits.sort((a, b) => b.item.start_f - a.item.start_f);
  return hits.map(({ item }) => (lift ? ['lift', { item: item.id }] : ['remove', { id: item.id }]));
}

/** V: switch picture items on or off (all selected follow the first one's new state). */
export function enableOps(tl, ids) {
  const hits = ids.map((id) => findItem(tl, id)).filter(Boolean).filter(({ track }) => track.kind === 'video' || track.kind === 'gfx');
  if (!hits.length) nothing('Only picture clips can be switched off.');
  const on = hits[0].item.enabled === false;
  return hits.map(({ item }) => ['enable', { item: item.id, on }]);
}

/** Mute / solo / lock / hide toggle on a track header. */
export function trackToggleOp(track, flag) {
  if (!['mute', 'solo', 'lock', 'hidden'].includes(flag)) throw new Error(`unknown flag ${flag}`);
  return ['track_set', { track: track.id, [flag]: !track[flag] }];
}

/**
 * Ripple trim of a V1 clip edge by dt timeline frames (drag or nudge). Limits come from strip.js trimRange (2 s floor,
 * take ends, the narration floor when given). Returns {ops, why, dur_f}.
 */
export function rippleTrimOps(tl, id, edge, dt, { floor = null } = {}) {
  const hit = findItem(tl, id);
  if (!hit || !isV1(hit.track)) nothing('Trimming works on the storyline (V1) clips.');
  const item = hit.item;
  if (!Number.isInteger(item.src_in_f)) nothing('This clip has no source range to trim.');
  // an "in" drag to the right shortens the clip: in moves later by dt; trimRange takes the change in timeline frames
  const r = trimRange(item, edge, dt, { fps: tl.fps || 24, takeLen: takeLenOf(tl, item), floor });
  const same = r.in_f === item.src_in_f && r.out_f === item.src_out_f && r.hold_f === (item.hold_f ?? 0);
  if (same) nothing(r.why || 'No change.');
  return { ops: [['trim', { id, in_f: r.in_f, out_f: r.out_f, hold_f: r.hold_f }]], why: r.why, dur_f: r.dur_f };
}

/** Roll the cut between `id` and its neighbour at `edge` by dt frames (trim tool on an edit point). */
export function rollOps(tl, id, edge, dt) {
  const hit = findItem(tl, id);
  if (!hit || !isV1(hit.track)) nothing('Roll works on the storyline (V1).');
  const other = neighbourAt(tl, hit.item, edge);
  if (!other) nothing('There is no clip right next to this edge to roll with.');
  if (!dt) nothing('No change.');
  const [left, right] = edge === 'out' ? [hit.item, other] : [other, hit.item];
  return [['roll', { left: left.id, right: right.id, delta_f: dt }]];
}

/** Trim tool or select tool on an edge: roll when the trim tool grabs an edit point with a neighbour, else ripple trim (V1) or a plain edge trim (other tracks). */
export function edgeOps(tl, id, edge, dt, { tool = 'select', floor = null } = {}) {
  const hit = findItem(tl, id);
  if (hit && !isV1(hit.track)) {
    if (tool === 'trim' && trackNeighbour(hit.track, hit.item, edge)) return { ops: trackRollOps(tl, id, edge, dt), why: '', kind: 'roll' };
    return { ...edgeTrimOps(tl, id, edge, dt), kind: 'edge' };
  }
  if (tool === 'trim' && hit && isV1(hit.track) && neighbourAt(tl, hit.item, edge)) return { ops: rollOps(tl, id, edge, dt), why: '', kind: 'roll' };
  return { ...rippleTrimOps(tl, id, edge, dt, { floor }), kind: 'ripple' };
}

/** Source room of an item off V1, in timeline frames: {early, late} (null = no limit known). */
function sourceRoom(tl, item, track = null) {
  if (Number.isInteger(item.src_in_f) && Number.isInteger(item.src_out_f)) {
    const s = item.speed || 1;
    const len = takeLenOf(tl, item);
    return { early: Math.floor(item.src_in_f / s), late: len == null ? null : Math.max(0, Math.floor((len - item.src_out_f) / s)) };
  }
  if (item.file !== undefined) return { early: item.in_f ?? 0, late: null };
  if (track && isDialogue(track) && item.line != null && tl.vo_lines?.[item.line]) {
    // narration: in_f / out_f are frames into the line's WAV (absent = its start / natural end)
    const l = tl.vo_lines[item.line];
    const c = l.active != null ? l.candidates?.[l.active] : null;
    const len = Number.isInteger(c ? c.dur_f : l.dur_f) ? (c ? c.dur_f : l.dur_f) : null;
    const out = (item.in_f ?? 0) + item.dur_f;
    return { early: item.in_f ?? 0, late: len != null ? Math.max(0, len - out) : item.out_f === undefined ? 0 : null };
  }
  return { early: null, late: null };
}

/**
 * Edge trim off V1 (overlays, gfx, captions, music, sound, narration): no ripple. dt is clamped to the free room
 * on the item's own track, the source it has and a 1-frame minimum. Returns {ops, why, start_f, dur_f}.
 */
export function edgeTrimOps(tl, id, edge, dt) {
  const hit = findItem(tl, id);
  if (!hit) nothing('That clip is gone.');
  const { track, item } = hit;
  if (isV1(track)) return rippleTrimOps(tl, id, edge, dt);
  const room = trackRoom(track, item);
  const src = sourceRoom(tl, item, track);
  let d = Math.round(dt);
  let why = '';
  const lim = (v, lo, hi, w) => {
    if (lo != null && v < lo) {
      why = w;
      return lo;
    }
    if (hi != null && v > hi) {
      why = w;
      return hi;
    }
    return v;
  };
  if (edge === 'in') {
    d = lim(d, -room.before, null, 'It meets the clip before it.');
    if (src.early != null) d = lim(d, -src.early, null, isDialogue(track) ? 'The line starts here.' : 'The take starts here.');
    d = lim(d, null, item.dur_f - 1, 'One frame is the shortest.');
  } else {
    if (room.after != null) d = lim(d, null, room.after, 'It meets the clip after it.');
    if (src.late != null) d = lim(d, null, src.late, isDialogue(track) ? 'The line ends here.' : 'The take ends here.');
    d = lim(d, -(item.dur_f - 1), null, 'One frame is the shortest.');
  }
  if (!d) nothing(why || 'No change.');
  const args = { item: id, ...(edge === 'in' ? { start_delta_f: d } : { end_delta_f: d }) };
  return { ops: [['trim_edge', args]], why, start_f: item.start_f + (edge === 'in' ? d : 0), dur_f: item.dur_f + (edge === 'in' ? -d : d), d };
}

/** Roll the cut between two items that meet on the same track (off V1). */
export function trackRollOps(tl, id, edge, dt) {
  const hit = findItem(tl, id);
  if (!hit) nothing('That clip is gone.');
  const other = trackNeighbour(hit.track, hit.item, edge);
  if (!other) nothing('There is no clip right next to this edge to roll with.');
  const [left, right] = edge === 'out' ? [hit.item, other] : [other, hit.item];
  const d = Math.max(-(left.dur_f - 1), Math.min(right.dur_f - 1, Math.round(dt)));
  if (!d) nothing('No change.');
  return [['roll', { left: left.id, right: right.id, delta_f: d }]];
}

/** Slip (trim tool inside a clip): dragging right shows earlier picture, like Final Cut. */
export function slipOps(tl, id, dt) {
  const hit = findItem(tl, id);
  if (!hit || !isV1(hit.track)) nothing('Slip works on the storyline (V1) clips.');
  const by = -Math.round(dt * (hit.item.speed || 1));
  if (!by) nothing('No change.');
  return [['slip', { id, by_f: by }]];
}

/** Slide (Option + trim tool inside a V1 clip): the clip moves along its neighbours. */
export function slideOps(tl, id, dt) {
  const hit = findItem(tl, id);
  if (!hit || !isV1(hit.track)) nothing('Slide works on the storyline (V1) clips.');
  if (!dt) nothing('No change.');
  return [['slide', { item: id, delta_f: dt }]];
}

/**
 * Move by dragging (select or position tool). V1 + select: reorder before the clip under the drop frame. V1 +
 * position: move to the frame (no ripple; the server refuses an overlap). Other tracks: move to the new start (and
 * track, when dropped on another track of the same kind).
 */
export function moveOps(tl, id, dropF, { tool = 'select', toTrack = null, grabOffsetF = 0 } = {}) {
  const hit = findItem(tl, id);
  if (!hit) nothing('That clip is gone.');
  const { track, item } = hit;
  if (isV1(track)) {
    if (tool === 'position') {
      const start = Math.max(0, dropF - grabOffsetF);
      if (start === item.start_f) nothing('No change.');
      return [['move', { id, start_f: start }]];
    }
    const t = reorderTarget(tl, id, dropF);
    if (t.same) nothing('No change.');
    return [['reorder', { id, before: t.before }]];
  }
  const start = Math.max(0, dropF - grabOffsetF);
  const args = { id, start_f: start };
  if (toTrack && toTrack !== track.id) args.track = toTrack;
  if (start === item.start_f && !args.track) nothing('No change.');
  return [['move', args]];
}

/**
 * comma / period: with an edge selected, trim (or roll with the trim tool) by d frames; else move the selected items
 * by d frames (V1 clips slide between their neighbours).
 */
export function nudgeOps(tl, { ids = [], edge = null, tool = 'select', d }) {
  if (edge) return edgeOps(tl, edge.id, edge.side, d, { tool }).ops;
  const hits = ids.map((id) => findItem(tl, id)).filter(Boolean);
  if (!hits.length) nothing('Select a clip or an edge first.');
  return hits.map(({ track, item }) => (isV1(track) ? ['slide', { item: item.id, delta_f: d }] : ['move', { id: item.id, start_f: Math.max(0, item.start_f + d) }]));
}

/**
 * E / W / D / Q with the browser's source: {slot, cand} or {media}, with its range (timeline frames of the take).
 * mode: append | insert | overwrite | connect. Returns [[op, args]].
 */
export function sourceOps(mode, source, atF) {
  if (!source) nothing('Pick a clip in the browser first.');
  if (source.kind === 'audio') nothing('Sound files go to the bin; only picture can go on the storyline for now.');
  const args = source.slot ? { slot: source.slot, ...(source.cand ? { cand: source.cand } : {}) } : { media: source.file };
  if (Number.isInteger(source.in_f) && source.in_f > 0) args.src_in_f = source.in_f;
  if (Number.isInteger(source.out_f)) args.src_out_f = source.out_f;
  else if (source.kind === 'image') args.src_out_f = (source.in_f ?? 0) + Math.round((source.fps || 24) * 5); // a still shows 5 s
  if (args.src_out_f != null && args.src_out_f <= (args.src_in_f ?? 0)) nothing('The range end is before its start.');
  if (mode !== 'append') args.at_f = Math.max(0, Math.round(atF));
  return [[mode, args]];
}

/** Inspector: in / out / speed / volume / fades / text of the selected item -> ops. field values are numbers or text. */
export function inspectorOps(tl, id, field, value) {
  const hit = findItem(tl, id);
  if (!hit) nothing('That clip is gone.');
  const { track, item } = hit;
  switch (field) {
    case 'src_in_f':
    case 'src_out_f': {
      const n = Math.round(Number(value));
      if (!Number.isFinite(n) || n < 0) nothing('Give a whole number of frames.');
      return [['trim', { id, in_f: field === 'src_in_f' ? n : item.src_in_f, out_f: field === 'src_out_f' ? n : item.src_out_f }]];
    }
    case 'hold_f':
      return [['trim', { id, hold_f: Math.max(0, Math.round(Number(value))) }]];
    case 'speed': {
      const s = Number(value);
      if (!(s > 0 && s <= 8)) nothing('Speed is a number from 0.1 to 8.');
      return [['set-speed', { id, speed: Math.round(s * 1000) / 1000 }]];
    }
    case 'gain': {
      const g = Number(value);
      if (!(g >= 0 && g <= 4)) nothing('Volume is from 0 to 4 (1 = as recorded).');
      return [['set-gain', { id, gain: Math.round(g * 100) / 100 }]];
    }
    case 'gain_db': {
      const g = Number(value);
      if (!(g >= -60 && g <= 12)) nothing('Volume is from -60 to +12 dB.');
      return [['set-gain', { id, gain_db: Math.round(g * 10) / 10 }]];
    }
    case 'fade_in_f':
    case 'fade_out_f': {
      const n = Math.max(0, Math.round(Number(value)));
      return [['fade', { item: id, [field === 'fade_in_f' ? 'in_f' : 'out_f']: n }]];
    }
    case 'text':
      if (!String(value).trim()) nothing('Text cannot be empty.');
      return [['caption_set', { item: id, text: String(value), ...(track.kind === 'captions' && item.zh && !item.en ? { lang: 'zh' } : {}) }]];
    case 'enabled':
      return [['enable', { item: id, on: Boolean(value) }]];
    case 'start_f':
      return [['move', { id, start_f: Math.max(0, Math.round(Number(value))) }]];
    default:
      nothing(`Cannot change ${field} here.`);
  }
  return [];
}

/** Take pill: switch the slot's take. */
export const pickOps = (slot, cand) => [['pick-candidate', { slot, candidate: cand }]];
export const approveOps = (slot) => [['approve', { slot }]];

/**
 * What a keyboard or Stream Deck command acts on (8 Dec 2026): the last selected shot or narration line, else the shot
 * under frame f on the topmost video track, else the narration line under f. Returns {item, target, obj, name} or null;
 * target is {slot} or {vo_line}, obj the slot or line record.
 */
export function feedbackTarget(tl, selIds, f) {
  const of = (item) => {
    if (item?.slot != null && tl.slots?.[item.slot]) return { item, target: { slot: item.slot }, obj: tl.slots[item.slot], name: item.slot };
    if (item?.line != null && tl.vo_lines?.[item.line]) return { item, target: { vo_line: item.line }, obj: tl.vo_lines[item.line], name: `line ${item.line}` };
    return null;
  };
  for (const id of [...selIds].reverse()) {
    const hit = of(findItem(tl, id)?.item);
    if (hit) return hit;
  }
  const under = (tl.tracks ?? []).flatMap((t) => t.items.filter((i) => i.start_f <= f && f < itemEnd(i)));
  const shots = under.filter((i) => i.slot != null).reverse(); // tracks run V1 upward, so the last is on top
  return of(shots[0]) ?? of(under.find((i) => i.line != null)) ?? null;
}

/** Previous / next take (Ctrl+[ / Ctrl+]): the take before or after the active one, wrapping. */
export function takeStepOps(tl, selIds, f, dir) {
  const t = feedbackTarget(tl, selIds, f);
  if (!t) nothing('Select a shot or narration line first.');
  const keys = Object.keys(t.obj.candidates ?? {});
  if (keys.length < 2) nothing(`${t.name} has only one take.`);
  if (t.obj.locked) nothing(`${t.name} is approved and locked. Unlock it to change the take.`);
  const at = Math.max(0, keys.indexOf(t.obj.active));
  const cand = keys[(at + (dir < 0 ? -1 : 1) + keys.length) % keys.length];
  return { ops: [['pick-candidate', { ...t.target, candidate: cand }]], done: `${t.name}: now using ${cand} (${keys.indexOf(cand) + 1} of ${keys.length}).` };
}

/** The next clip an agent changed that the editor has not played (Play What Changed), after frame f, wrapping; or null. */
export function nextTinted(tl, tintIds, f) {
  const items = (tl.tracks ?? []).flatMap((t) => t.items).filter((i) => tintIds.has(i.id)).sort((a, b) => a.start_f - b.start_f);
  return items.find((i) => i.start_f > f) ?? items[0] ?? null;
}

/** Add a text card at f on the lowest free overlay track (3 s). */
export const addTextOps = (f, fps, text = 'Title') => [['add_text', { at_f: Math.max(0, Math.round(f)), dur_f: Math.round((fps || 24) * 3), text }]];

/** All V1 ids in order (Select All). */
export const allIds = (tl) => (tl?.tracks ?? []).flatMap((t) => t.items.map((i) => i.id));
export { v1Items };
