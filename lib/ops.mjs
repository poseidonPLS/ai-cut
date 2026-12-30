// ai-cut ops: pure reducer. apply(timeline, {op, args, actor}) -> {timeline, inverse}.
// Every inverse is a `restore` op holding the old value of each entity the op touched,
// so undo is exact (byte-identical) whatever ripple moved.

import {
  MAX_FRAME, TEXT_LIMITS, TEXT_STYLE_MAX, TRACK_FLAGS, VERDICTS, assertBool, assertFrame, assertId, assertJsonSize, assertNumber, assertRelPath, assertText, candidatePathErrors, describe, fail,
  gainPointsErrors, isId, isViewId, validate, viewErrors, VIEW_ID_RULE,
} from './schema.mjs';
import { anchorOf, checkVoRoom, isDialogue, lateByLine, lineOf, moveBy, settleVo } from './vo.mjs';

const clone = structuredClone;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

function trackOf(tl, id) {
  const track = tl.tracks.find((t) => t.id === id);
  if (!track) throw fail('E_NOT_FOUND', `track ${id} not found`);
  return track;
}

function findItem(tl, id) {
  for (const track of tl.tracks) {
    const item = track.items.find((i) => i.id === id);
    if (item) return { track, item };
  }
  throw fail('E_NOT_FOUND', `item ${id} not found`);
}

/** The slot (args.slot) or VO line (args.vo_line) an op addresses. */
function findTarget(tl, args) {
  const [coll, id] = args.vo_line != null ? ['vo_lines', args.vo_line] : ['slots', args.slot];
  if (id == null) throw fail('E_INVALID', 'op needs args.slot or args.vo_line');
  if (!Object.hasOwn(tl[coll], id)) throw fail('E_NOT_FOUND', `${coll === 'slots' ? 'slot' : 'vo line'} ${id} not found`);
  return tl[coll][id];
}

const assertUnlockedTarget = (obj, id) => {
  if (obj.locked) throw fail('E_LOCKED', `${id} is locked`);
};

function assertUnlockedItem(tl, item) {
  const locked = tl.slots[item.slot]?.locked || tl.vo_lines[item.vo_line ?? item.line]?.locked;
  if (locked) throw fail('E_LOCKED', `${item.id} belongs to a locked slot or VO line`);
  const track = tl.tracks.find((t) => t.items.includes(item)) ?? tl.tracks.find((t) => t.items.some((i) => i.id === item.id));
  if (track?.lock) throw fail('E_LOCKED', `${item.id} is on track ${track.id}, which is locked`);
}

function nextId(ids, prefix) {
  const re = new RegExp(`^${prefix}(\\d+)$`);
  const max = ids.reduce((m, id) => Math.max(m, Number(re.exec(id)?.[1] ?? 0)), 0);
  return `${prefix}${max + 1}`;
}

const isMusic = (track) => track.kind === 'audio' && track.role === 'music';
/** Tracks whose items belong to a V1 clip: captions, gfx and dialogue audio. */
const isDependent = (track) => track.kind === 'captions' || track.kind === 'gfx' || (track.kind === 'video' && track.id !== 'V1') || (track.kind === 'audio' && track.role === 'dialogue');

/**
 * Move every item (all tracks except music) starting at or after `from` by `delta` frames. A waiting VO line and its
 * captions are placed by their home (anchorOf), so they travel with the shot they belong to. Shifted items keep their
 * imported float times, shifted by the same time (moveBy), so nothing they did not change goes stale.
 */
function shift(tl, from, delta, skipId) {
  const late = lateByLine(tl);
  for (const track of tl.tracks) {
    if (isMusic(track)) continue;
    for (const item of track.items) if (item.id !== skipId && anchorOf(track, item, late) >= from) moveBy(item, delta, tl.fps);
  }
}

/** Keep V1 sorted and refuse overlaps. */
function settleV1(tl) {
  const v1 = tl.tracks.find((t) => t.id === 'V1');
  if (!v1) return;
  v1.items.sort((a, b) => a.start_f - b.start_f);
  for (let i = 1; i < v1.items.length; i++) {
    const prev = v1.items[i - 1];
    if (v1.items[i].start_f < prev.start_f + prev.dur_f) {
      throw fail('E_OVERLAP', `${v1.items[i].id} would overlap ${prev.id} on V1`);
    }
  }
}

const durationOf = (item) => Math.round((item.src_out_f - item.src_in_f) / item.speed) + (item.hold_f ?? 0);

/** Lines that have an item on a dialogue (VO) audio track: their captions follow the narration, not the picture. */
const voLinesOf = (tl) =>
  new Set(tl.tracks.filter((t) => t.kind === 'audio' && t.role === 'dialogue').flatMap((t) => t.items.map((i) => i.line ?? i.vo_line)));

/**
 * Captions of a V1 clip's own sound (line with no VO item) that start inside [from, end) move by -k frames so they stay
 * on the same picture when the in point moves k timeline frames later (k < 0: earlier). One pushed before `from` is
 * clamped to `from` and shortened by the overshoot; nothing left = dropped. Captions with no line stay put.
 */
function followPicture(tl, from, end, k) {
  if (!k) return;
  const vo = voLinesOf(tl);
  for (const track of tl.tracks) {
    if (track.kind !== 'captions') continue;
    const drop = new Set();
    for (const cap of track.items) {
      if (cap.start_f < from || cap.start_f >= end || cap.line == null || vo.has(cap.line)) continue;
      const start = Math.max(from, cap.start_f - k);
      const cut = start - (cap.start_f - k); // frames pushed before `from`: cut off the caption's start
      moveBy(cap, start - cap.start_f, tl.fps);
      if (cut) {
        cap.dur_f -= cut;
        if (cap.legacy && typeof cap.legacy === 'object' && typeof cap.legacy.z === 'number') cap.legacy.z -= cut / tl.fps; // the end moved by -k
      }
      if (cap.dur_f <= 0) drop.add(cap);
    }
    if (drop.size) track.items = track.items.filter((c) => !drop.has(c));
  }
}

/** trim's limits on the source range, checked only for the edges this trim changes. */
function checkTake(tl, item, wanted) {
  if (wanted.src_in_f !== undefined && wanted.src_in_f !== item.src_in_f && wanted.src_in_f < 0) {
    throw fail('E_INVALID', `${item.id}: in point ${wanted.src_in_f} is before the start of the take`);
  }
  if (wanted.src_out_f === undefined || wanted.src_out_f === item.src_out_f) return;
  const slot = tl.slots[item.slot];
  const len = slot?.candidates?.[slot.active]?.dur_f;
  if (Number.isInteger(len) && wanted.src_out_f > len) {
    throw fail('E_INVALID', `${item.id}: out point ${wanted.src_out_f} is past the end of the take (${len} frames long)`);
  }
}

/** Shared by trim and set-speed: change source range, hold or speed, recompute duration, ripple. */
function retime(tl, args, changes) {
  const { track, item } = findItem(tl, args.id);
  if (track.id !== 'V1' || !Number.isInteger(item.src_in_f)) throw fail('E_INVALID', `${args.id} is not a V1 clip`);
  assertUnlockedItem(tl, item);
  const wanted = defined(changes);
  if (wanted.hold_f !== undefined && !(Number.isInteger(wanted.hold_f) && wanted.hold_f >= 0)) throw fail('E_INVALID', 'hold_f must be a whole number of frames, 0 or more');
  if (Object.entries(wanted).every(([k, v]) => (k === 'hold_f' ? (item.hold_f ?? 0) : item[k]) === v)) return; // no-op: keep imported timings exact
  checkTake(tl, item, wanted);
  const oldDur = item.dur_f;
  const oldIn = item.src_in_f;
  Object.assign(item, wanted);
  delete item.legacy; // the imported float timings no longer describe this item
  if (!(item.src_out_f > item.src_in_f)) throw fail('E_INVALID', 'src_out_f must be greater than src_in_f');
  if (!(item.speed > 0)) throw fail('E_INVALID', 'speed must be positive');
  item.dur_f = durationOf(item);
  if (!(item.dur_f >= 1)) throw fail('E_INVALID', `${item.id} would be shorter than one frame`);
  // in point moved k timeline frames (measured with this op's out, hold and speed): clip-sound captions follow the picture
  if (item.src_in_f !== oldIn) {
    const k = durationOf({ ...item, src_in_f: oldIn }) - item.dur_f;
    followPicture(tl, item.start_f, item.start_f + oldDur, k);
    if (item.audio?.gain_pts) item.audio.gain_pts = shiftPoints(item.audio.gain_pts, k);
  }
  if (args.ripple !== false) {
    const oldEnd = item.start_f + oldDur;
    const newEnd = item.start_f + item.dur_f;
    if (newEnd < oldEnd) {
      // anything of this clip left starting inside the cut-off tail is pulled back to the new end
      const late = lateByLine(tl);
      for (const t of tl.tracks) {
        if (!isDependent(t)) continue;
        for (const i of t.items) {
          const at = anchorOf(t, i, late);
          if (at >= newEnd && at < oldEnd) moveBy(i, newEnd - at, tl.fps);
        }
      }
    }
    shift(tl, oldEnd, item.dur_f - oldDur, item.id);
  }
  settleV1(tl);
}

// ---- P4: volume shapes, slip, views ----

const round2 = (x) => Math.round(x * 100) / 100;

/** dB of a volume shape at frame f: linear between points, flat outside. */
export function dbAt(points, f) {
  if (!points.length) return 0;
  if (f <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [f1, d1] = points[i];
    if (f <= f1) {
      const [f0, d0] = points[i - 1];
      return d0 + ((d1 - d0) * (f - f0)) / (f1 - f0);
    }
  }
  return points.at(-1)[1];
}

/**
 * A volume shape after the picture under it moved k frames earlier (start trim later in the take, or a slip later):
 * every point moves by -k; points pushed before 0 are replaced by one point at 0 holding the level there, so the shape
 * that is left sounds the same. Points past the end are dropped afterwards by clampGainPoints.
 */
function shiftPoints(points, k) {
  if (!k) return points;
  const moved = points.map(([f, db]) => [f - k, db]);
  const keep = moved.filter(([f]) => f >= 0);
  if (keep.length === moved.length) return keep;
  if (keep[0]?.[0] === 0) return keep;
  return [[0, round2(dbAt(moved, 0))], ...keep];
}

/** Drop volume-shape points past the end of their item (it got shorter). Touches only items that have a shape. */
function clampGainPoints(tl) {
  for (const track of tl.tracks) {
    for (const item of track.items) {
      for (const owner of [item, item.audio]) {
        if (!owner || !Array.isArray(owner.gain_pts)) continue;
        if (owner.gain_pts.some(([f]) => f > item.dur_f)) owner.gain_pts = owner.gain_pts.filter(([f]) => f <= item.dur_f);
        if (!owner.gain_pts.length) delete owner.gain_pts; // no points left: no shape (an empty list is never kept)
      }
    }
  }
}

/** Where an item keeps its volume shape: V1 clips in audio, VO and music items on the item. Null for other tracks. */
function gainOwner(track, item) {
  if (track.id === 'V1') {
    if (!item.audio || typeof item.audio !== 'object') throw fail('E_INVALID', `${item.id} has no clip sound`);
    return item.audio;
  }
  if (track.kind === 'audio' && (track.role === 'dialogue' || track.role === 'music')) return item;
  throw fail('E_INVALID', `${item.id}: volume shapes are for music beds, VO lines and clips with sound`);
}

/** The take length (frames) of a V1 clip's active take, when known. */
function takeLength(tl, item) {
  const slot = Object.hasOwn(tl.slots, item.slot ?? '') ? tl.slots[item.slot] : null;
  const len = slot && slot.active != null && Object.hasOwn(slot.candidates ?? {}, slot.active) ? slot.candidates[slot.active].dur_f : null;
  return Number.isInteger(len) ? len : null;
}

/**
 * How far V1 clip `id` can slip in its take, in source frames: {id, slot, earlier_f, later_f, locked}. earlier_f = frames
 * before the in point; later_f = frames after the out point (null when the take length is not known: no limit).
 */
export function slipRangeOf(tl, id) {
  const { track, item } = findItem(tl, id);
  if (track.id !== 'V1' || !Number.isInteger(item.src_in_f)) throw fail('E_INVALID', `${id} is not a V1 clip`);
  const len = takeLength(tl, item);
  const locked = isLockedItem(tl, item);
  return { id, slot: item.slot ?? null, earlier_f: item.src_in_f, later_f: len == null ? null : Math.max(0, len - item.src_out_f), locked };
}

/** Check a view-add / view-set result: shape, and that piece endpoints are V1 items in timeline order. */
function checkView(tl, id, view, changedPieces) {
  const errors = viewErrors(id, view, `view ${id}`);
  if (errors.length) throw fail('E_INVALID', errors[0], { errors });
  if (view.kind !== 'short' || !changedPieces) return;
  const v1 = trackOf(tl, 'V1').items;
  const at = (itemId) => {
    const it = v1.find((i) => i.id === itemId);
    if (!it) throw fail('E_NOT_FOUND', `view ${id}: ${itemId} is not a clip on V1`);
    return it;
  };
  for (const [a, b] of view.pieces) {
    if (at(a).start_f > at(b).start_f) throw fail('E_INVALID', `view ${id}: piece ${a} to ${b} runs backwards (${b} comes first in the cut)`);
  }
}

const HIT_TEXT_MAX = 200;
const HIT_KEYS_MAX = 20;

/** A click-to-point hit {id, label?, keys?, cand?} on a comment or mark, checked and copied; null when absent. */
function checkHit(hit) {
  if (hit == null) return null;
  if (typeof hit !== 'object' || Array.isArray(hit)) throw fail('E_INVALID', 'hit must be an object {id, label, keys, cand}');
  const str = (v, what, max = HIT_TEXT_MAX) => {
    if (typeof v !== 'string' || !v || v.length > max) throw fail('E_INVALID', `hit.${what} must be a string of 1 to ${max} characters`);
    return v;
  };
  const out = { id: str(hit.id, 'id', 120) };
  if (hit.label != null) out.label = typeof hit.label === 'string' && hit.label.length <= HIT_TEXT_MAX ? hit.label : str(hit.label, 'label');
  if (hit.keys != null) {
    if (!Array.isArray(hit.keys) || hit.keys.length > HIT_KEYS_MAX) throw fail('E_INVALID', `hit.keys must be an array of at most ${HIT_KEYS_MAX} strings`);
    out.keys = hit.keys.map((k) => str(k, 'keys[]', 120));
  }
  if (hit.cand != null) {
    assertId(hit.cand, 'hit.cand');
    out.cand = hit.cand;
  }
  const extra = Object.keys(hit).filter((k) => !['id', 'label', 'keys', 'cand'].includes(k));
  if (extra.length) throw fail('E_INVALID', `hit has unknown field ${extra[0]}`);
  return out;
}

const HANDLERS = {
  insert(tl, args) {
    if (args.item === undefined) return placeSource(tl, args, 'insert'); // U3: a take from the bin, split-and-ripple at at_f
    if (args.item == null || typeof args.item !== 'object' || Array.isArray(args.item)) throw fail('E_INVALID', 'insert needs args.item');
    assertId(args.track, 'insert args.track');
    assertId(args.item.id, 'insert args.item.id');
    assertRelPath(args.item.file, 'insert args.item.file');
    for (const key of ['slot', 'vo_line', 'line']) if (args.item[key] != null) assertId(args.item[key], `insert args.item.${key}`);
    const track = trackOf(tl, args.track);
    if (track.lock) throw fail('E_LOCKED', `track ${track.id} is locked`);
    assertFrame(args.item.start_f, 'insert args.item.start_f');
    assertFrame(args.item.dur_f, 'insert args.item.dur_f');
    const item = clone(args.item);
    assertUnlockedItem(tl, item);
    if (track.id === 'V1' && args.ripple !== false) shift(tl, item.start_f, item.dur_f);
    track.items.push(item);
    settleV1(tl);
  },

  remove(tl, args) {
    const { track, item } = findItem(tl, args.id);
    assertUnlockedItem(tl, item);
    track.items = track.items.filter((i) => i !== item);
    if (isDialogue(track)) clipAfterVoRemove(tl, track, item);
    if (track.id === 'V1' && args.ripple !== false) {
      const end = item.start_f + item.dur_f;
      const late = lateByLine(tl);
      for (const t of tl.tracks) {
        if (!isDependent(t)) continue;
        const inside = t.items.filter((i) => anchorOf(t, i, late) >= item.start_f && anchorOf(t, i, late) < end);
        for (const i of inside) assertUnlockedItem(tl, i);
        t.items = t.items.filter((i) => !inside.includes(i));
      }
      shift(tl, end, -item.dur_f);
    }
  },

  move(tl, args) {
    const { track, item } = findItem(tl, args.id);
    assertUnlockedItem(tl, item);
    if (args.track !== undefined && args.track !== track.id) {
      moveAcross(tl, track, item, args.track);
      item.start_f = args.start_f ?? item.start_f;
      if (isDialogue(track)) delete item.late_f;
      return;
    }
    item.start_f = args.start_f;
    if (isDialogue(track)) delete item.late_f; // placed by hand: that is its new home
    settleV1(tl);
  },

  /**
   * Move V1 item `id` so it sits directly before V1 item `before` (null = to the end). The V1 items from the old to the
   * new position are laid end to end from that span's first start; nothing outside the span moves. Items on every
   * other non-music track travel with the V1 item whose span held their start. Moved items keep their imported float
   * times, shifted by the same time (moveBy); captions of narrated lines then follow their VO item (settleVo).
   */
  reorder(tl, args) {
    assertId(args.id, 'reorder args.id');
    if (args.before != null) assertId(args.before, 'reorder args.before');
    const v1 = trackOf(tl, 'V1');
    const items = [...v1.items].sort((a, b) => a.start_f - b.start_f);
    const from = items.findIndex((i) => i.id === args.id);
    if (from < 0) throw fail('E_NOT_FOUND', `V1 item ${args.id} not found`);
    if (args.before === args.id) throw fail('E_INVALID', 'reorder: an item cannot go before itself');
    const to = args.before == null ? items.length : items.findIndex((i) => i.id === args.before);
    if (to < 0) throw fail('E_NOT_FOUND', `V1 item ${args.before} not found`);
    if (to === from + 1) throw fail('E_INVALID', `reorder: ${args.id} is already ${args.before == null ? 'at the end' : `directly before ${args.before}`}`);
    const moved = items[from];
    assertUnlockedItem(tl, moved);
    const order = items.filter((i) => i !== moved);
    const at = to > from ? to - 1 : to;
    order.splice(at, 0, moved);
    const [lo, hi] = [Math.min(from, at), Math.max(from, at)];
    const delta = new Map();
    let t = items[lo].start_f;
    for (let k = lo; k <= hi; k++) {
      delta.set(order[k], t - order[k].start_f);
      t += order[k].dur_f;
    }
    const span = items.slice(lo, hi + 1); // old positions: owners are looked up before anything moves
    const ownerOf = (start) => span.find((o) => start >= o.start_f && start < o.start_f + o.dur_f);
    const late = lateByLine(tl);
    for (const track of tl.tracks) {
      if (track === v1 || isMusic(track)) continue;
      let changed = false;
      for (const item of track.items) {
        const d = delta.get(ownerOf(anchorOf(track, item, late)));
        if (d) {
          moveBy(item, d, tl.fps);
          changed = true;
        }
      }
      if (changed) track.items.sort((a, b) => a.start_f - b.start_f); // stable: same-start items keep their order
    }
    for (const [item, d] of delta) moveBy(item, d, tl.fps);
    settleV1(tl);
  },

  trim(tl, args) {
    const hit = tl.tracks.flatMap((t) => t.items.map((i) => ({ track: t, item: i }))).find((h) => h.item.id === args.id);
    if (hit && isDialogue(hit.track)) return trimVoRange(tl, hit.track, hit.item, args);
    if (hit && hit.track.id !== 'V1') return trimOffV1(tl, hit.track, hit.item, args);
    if (args.end_f != null) throw fail('E_INVALID', `${args.id} is on V1: give --in / --out (source frames) or --hold, not end_f`);
    return retime(tl, args, { src_in_f: args.in_f, src_out_f: args.out_f, hold_f: args.hold_f });
  },

  /** Several V1 end trims as one op (one undo step): [{id, out_f, hold_f}], as `trim` takes them. All of them or none. */
  trim_many(tl, args) {
    if (!args.trims.length || args.trims.length > TRIMS_MAX) throw fail('E_INVALID', `trim_many args.trims must hold 1 to ${TRIMS_MAX} trims`, { field: 'trim_many args.trims' });
    const seen = new Set();
    args.trims.forEach((t, i) => {
      const f = `trim_many args.trims[${i}]`;
      if (!isPlain(t)) throw fail('E_INVALID', `${f} must be an object {id, out_f, hold_f}`, { field: f });
      const extra = Object.keys(t).find((k) => !['id', 'out_f', 'hold_f'].includes(k));
      if (extra) throw fail('E_INVALID', `${f}: unknown field ${describe(extra)}`, { field: f });
      assertId(t.id, `${f}.id`);
      for (const k of ['out_f', 'hold_f']) if (t[k] != null) assertFrame(t[k], `${f}.${k}`);
      if (seen.has(t.id)) throw fail('E_INVALID', `trim_many names ${t.id} twice`, { field: f });
      seen.add(t.id);
    });
    // last shot first, so a ripple never moves a shot that is still to be trimmed
    const at = new Map(args.trims.map((t) => [t, findItem(tl, t.id).item.start_f]));
    for (const t of [...args.trims].sort((a, b) => at.get(b) - at.get(a))) retime(tl, { id: t.id }, { src_out_f: t.out_f ?? undefined, hold_f: t.hold_f ?? undefined });
  },

  /**
   * A brand-new narration line (9 Dec 2026: a beat added to a finished cut needed a hand-built version file): the
   * vo_lines entry, its item on the VO track at at_f, optional captions, and the V1 clip it belongs to points at it.
   * One undo step. Refused when the line id, item id or a caption id is taken, or the V1 clip already has a line.
   */
  'add-vo-line'(tl, args) {
    const extra = Object.keys(args).filter((k) => !ADD_VO_KEYS.includes(k));
    if (extra.length) throw fail('E_INVALID', `add-vo-line: unknown arg ${describe(extra[0])}`);
    const id = args.id;
    if (id == null) throw fail('E_INVALID', 'add-vo-line needs args.id (the new line id)');
    if (Object.hasOwn(tl.vo_lines, id)) throw fail('E_INVALID', `vo line ${id} already exists (add a take with add-candidate --vo instead)`);
    if (!args.file) throw fail('E_INVALID', 'add-vo-line needs args.file (the line WAV, relative to the episode)');
    assertRelPath(args.file, 'add-vo-line args.file');
    if (typeof args.text !== 'string' || !args.text.trim()) throw fail('E_INVALID', 'add-vo-line needs args.text (the script line)');
    if (args.at_f == null) throw fail('E_INVALID', 'add-vo-line needs args.at_f (where the line starts on the timeline)');
    if (!(Number.isInteger(args.dur_f) && args.dur_f >= 1)) throw fail('E_INVALID', 'add-vo-line needs args.dur_f, the length of the WAV in frames (at least 1)');
    for (const f of ['speaker', 'voice']) if (args[f] != null) assertText(args[f], `add-vo-line args.${f}`, TEXT_LIMITS.label, { nonEmpty: true });
    if (args.gain !== undefined) assertNumber(args.gain, 'add-vo-line args.gain', 0, 100);
    const voTrack = args.track != null ? trackOf(tl, args.track) : tl.tracks.find(isDialogue);
    if (!voTrack || !isDialogue(voTrack)) throw fail('E_INVALID', args.track != null ? `track ${args.track} is not a narration (dialogue audio) track` : 'this timeline has no narration (dialogue audio) track');
    if (voTrack.lock) throw fail('E_LOCKED', `track ${voTrack.id} is locked`);
    const taken = new Set(tl.tracks.flatMap((t) => t.items.map((i) => i.id)));
    const short = String(id).replace(/[^A-Za-z0-9]/g, '').toLowerCase() || 'line';
    const free = (base) => {
      if (!taken.has(base)) return base;
      for (let n = 2; ; n++) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
    };
    const itemId = args.item_id ?? free(`vo_${short}`);
    if (taken.has(itemId)) throw fail('E_INVALID', `item ${itemId} already exists`);
    taken.add(itemId);
    let v1 = null;
    if (args.slot != null) {
      const items = trackOf(tl, 'V1').items;
      v1 = items.find((i) => i.id === args.slot) ?? null;
      if (!v1) {
        const bySlot = items.filter((i) => i.slot === args.slot);
        if (bySlot.length > 1) throw fail('E_INVALID', `slot ${args.slot} is used by ${bySlot.length} V1 clips (${bySlot.map((i) => i.id).join(', ')}): give the item id`);
        v1 = bySlot[0] ?? null;
      }
      if (!v1) throw fail('E_NOT_FOUND', `no V1 clip ${args.slot} (item id or slot)`);
      if (v1.vo_line != null && v1.vo_line !== id) throw fail('E_INVALID', `${v1.id} already belongs to vo line ${v1.vo_line}`);
      assertUnlockedItem(tl, v1);
    }
    let capTrack = null;
    const caps = [];
    if (args.captions != null) {
      if (!Array.isArray(args.captions) || args.captions.length > 200) throw fail('E_INVALID', 'add-vo-line args.captions must be a list of at most 200 captions');
      if (args.captions.length) {
        capTrack = args.cap_track != null ? trackOf(tl, args.cap_track) : tl.tracks.find((t) => t.kind === 'captions');
        if (!capTrack || capTrack.kind !== 'captions') throw fail('E_INVALID', args.cap_track != null ? `track ${args.cap_track} is not a captions track` : 'this timeline has no captions track');
        if (capTrack.lock) throw fail('E_LOCKED', `track ${capTrack.id} is locked`);
      }
      args.captions.forEach((c, k) => {
        const w = `add-vo-line args.captions[${k}]`;
        if (!isPlain(c)) throw fail('E_INVALID', `${w} must be an object {off_f | at_f, dur_f, zh?, en?}`);
        const bad = Object.keys(c).filter((x) => !['id', 'off_f', 'at_f', 'dur_f', 'zh', 'en', 'en_dub', 'pos'].includes(x));
        if (bad.length) throw fail('E_INVALID', `${w}: unknown field ${describe(bad[0])}`);
        if ((c.off_f == null) === (c.at_f == null)) throw fail('E_INVALID', `${w}: give exactly one of off_f (frames from the line's start) or at_f (timeline frame)`);
        if (c.off_f != null) assertFrame(c.off_f, `${w}.off_f`);
        if (c.at_f != null) assertFrame(c.at_f, `${w}.at_f`);
        if (!(Number.isInteger(c.dur_f) && c.dur_f >= 1)) throw fail('E_INVALID', `${w}.dur_f must be a whole number of frames, at least 1`);
        for (const f of ['zh', 'en', 'en_dub']) if (c[f] != null) assertText(c[f], `${w}.${f}`, TEXT_LIMITS.text, { multiline: true });
        if (c.pos != null) assertText(c.pos, `${w}.pos`, 12, { nonEmpty: true });
        if (!c.zh && !c.en) throw fail('E_INVALID', `${w} needs zh or en text`);
        const cid = c.id ?? free(`cap_${short}_${k + 1}`);
        if (c.id != null) assertId(c.id, `${w}.id`);
        if (taken.has(cid)) throw fail('E_INVALID', `item ${cid} already exists`);
        taken.add(cid);
        caps.push(defined({ id: cid, line: id, start_f: c.at_f ?? args.at_f + c.off_f, dur_f: c.dur_f, zh: c.zh, en: c.en, en_dub: c.en_dub ?? c.en, pos: c.pos ?? 'bottom' }));
      });
    }
    tl.vo_lines[id] = { speaker: args.speaker ?? 'VO', voice: args.voice ?? null, text: args.text, wav: args.file, dur_f: args.dur_f, candidates: {}, active: null, review: { verdict: '' }, locked: false };
    if (tl.vo_lines[id].voice === null) delete tl.vo_lines[id].voice;
    addSorted(voTrack, { id: itemId, line: id, start_f: args.at_f, dur_f: args.dur_f, gain: args.gain ?? 1 });
    for (const cap of caps) addSorted(capTrack, cap);
    if (v1) v1.vo_line = id;
  },

  'set-speed': (tl, args) => retime(tl, args, { speed: args.speed }),

  'add-candidate'(tl, args) {
    if (args.vo_line != null) assertId(args.vo_line, 'add-candidate args.vo_line');
    else assertId(args.slot, 'add-candidate args.slot');
    if (args.id != null) assertId(args.id, 'add-candidate args.id');
    if (!args.file) throw fail('E_INVALID', 'add-candidate needs args.file');
    assertRelPath(args.file, 'add-candidate args.file');
    if (args.provenance != null && (typeof args.provenance !== 'object' || Array.isArray(args.provenance))) throw fail('E_INVALID', 'add-candidate args.provenance must be an object');
    const errs = candidatePathErrors({ provenance: args.provenance }, 'add-candidate args');
    if (errs.length) throw fail('E_INVALID', errs[0], { errors: errs });
    const target = findTarget(tl, args);
    const id = args.id ?? nextId(Object.keys(target.candidates), 'c');
    if (Object.hasOwn(target.candidates, id)) throw fail('E_INVALID', `candidate ${id} already exists`);
    target.candidates[id] = {
      file: args.file,
      kind: args.kind ?? null,
      dur_f: args.dur_f ?? null,
      has_audio: args.has_audio ?? null,
      provenance: args.provenance ?? {},
    };
  },

  'pick-candidate'(tl, args) {
    const target = findTarget(tl, args);
    assertUnlockedTarget(target, args.vo_line ?? args.slot);
    if (!Object.hasOwn(target.candidates, args.candidate)) throw fail('E_NOT_FOUND', `candidate ${args.candidate} not found`);
    target.active = args.candidate;
  },

  'set-verdict'(tl, args) {
    if (!VERDICTS.includes(args.verdict)) throw fail('E_INVALID', `illegal verdict "${args.verdict}"`);
    const target = findTarget(tl, args);
    target.review ??= {};
    target.review.verdict = args.verdict;
    if (args.note !== undefined) target.review.note = args.note;
    if (args.tags !== undefined) target.review.tags = args.tags;
  },

  mark(tl, args) {
    if (!Array.isArray(args.marks)) throw fail('E_INVALID', 'mark needs args.marks (array)');
    const hit = checkHit(args.hit);
    const target = findTarget(tl, args);
    target.review ??= {};
    target.review.marks = args.marks;
    target.review.marks_at_f = args.at_f ?? null;
    if (hit) target.review.marks_hit = hit;
    else delete target.review.marks_hit;
  },

  comment(tl, args, actor) {
    if (typeof args.text !== 'string' || !args.text) throw fail('E_INVALID', 'comment needs args.text');
    const hit = checkHit(args.hit);
    const target = findTarget(tl, args);
    target.comments ??= [];
    target.comments.push({ actor, at_f: args.at_f ?? null, text: args.text, ...(hit ? { hit } : {}) });
  },

  /**
   * A draft graphic's full-quality bake (docs/DESIGN.md P3 revision 11): the take's file moves to `file` and draft becomes
   * false. Allowed on a locked slot (the picture is the same settings at full quality); nothing else may change.
   */
  'finalize-candidate'(tl, args) {
    assertId(args.slot, 'finalize-candidate args.slot');
    assertId(args.candidate, 'finalize-candidate args.candidate');
    if (!args.file) throw fail('E_INVALID', 'finalize-candidate needs args.file');
    assertRelPath(args.file, 'finalize-candidate args.file');
    const target = findTarget(tl, { slot: args.slot });
    const cand = Object.hasOwn(target.candidates ?? {}, args.candidate) ? target.candidates[args.candidate] : null;
    if (!cand) throw fail('E_NOT_FOUND', `candidate ${args.candidate} not found`);
    if (cand.provenance?.draft !== true) throw fail('E_INVALID', `${args.slot} ${args.candidate} is not a draft`);
    if (args.dur_f != null && !(Number.isInteger(args.dur_f) && args.dur_f > 0)) throw fail('E_INVALID', 'finalize-candidate args.dur_f must be a whole number of frames above 0');
    if (args.page_hash != null && (typeof args.page_hash !== 'string' || !/^[0-9a-f]{8,64}$/.test(args.page_hash))) throw fail('E_INVALID', 'finalize-candidate args.page_hash must be a hex hash');
    const extra = Object.keys(args).filter((k) => !['slot', 'candidate', 'file', 'dur_f', 'page_hash'].includes(k));
    if (extra.length) throw fail('E_INVALID', `finalize-candidate: unknown arg ${extra[0]}`);
    cand.file = args.file;
    if (args.dur_f != null) cand.dur_f = args.dur_f;
    cand.provenance = { ...cand.provenance, draft: false, ...(args.page_hash != null ? { page_hash: args.page_hash } : {}) };
  },

  lock(tl, args) {
    findTarget(tl, args).locked = true;
  },

  unlock(tl, args) {
    findTarget(tl, args).locked = false;
  },

  /** Verdict approve + lock in one op (one undo step). Refused on a locked target. */
  approve(tl, args) {
    const target = findTarget(tl, args);
    assertUnlockedTarget(target, args.vo_line ?? args.slot);
    target.review ??= {};
    target.review.verdict = 'approve';
    target.locked = true;
  },

  'add-marker'(tl, args, actor) {
    const id = args.id ?? nextId(tl.markers.map((m) => m.id), 'mk_');
    tl.markers.push({ id, at_f: args.at_f, actor, label: args.label ?? '', color: args.color ?? 'yellow' });
  },

  'remove-marker'(tl, args) {
    if (!tl.markers.some((m) => m.id === args.id)) throw fail('E_NOT_FOUND', `marker ${args.id} not found`);
    tl.markers = tl.markers.filter((m) => m.id !== args.id);
  },

  'set-gain'(tl, args) {
    const { item } = findItem(tl, args.id);
    assertUnlockedItem(tl, item);
    const { gain, gain_db: gainDb, enabled } = args;
    if (gain === undefined && gainDb === undefined && enabled === undefined) throw fail('E_INVALID', 'set-gain needs gain, gain_db or enabled');
    if (gainDb !== undefined) {
      if (!('gain_db' in item)) throw fail('E_INVALID', `${item.id} has no gain_db`);
      item.gain_db = gainDb;
    }
    if (gain !== undefined) {
      if (item.audio) item.audio.gain = gain;
      else if ('gain' in item) item.gain = gain;
      else throw fail('E_INVALID', `${item.id} has no gain`);
    }
    if (enabled !== undefined) {
      if (!item.audio) throw fail('E_INVALID', `${item.id} has no audio.enabled`);
      item.audio.enabled = Boolean(enabled);
    }
  },

  'set-seen'(tl, args, actor) {
    if (!Number.isInteger(args.rev) || args.rev < 0) throw fail('E_INVALID', 'set-seen needs integer args.rev');
    tl.seen[args.actor ?? actor] = args.rev;
  },

  /** P4: a volume shape on a music bed, VO item or V1 clip sound. [] removes it. */
  'set-gain-points'(tl, args) {
    const { track, item } = findItem(tl, args.id);
    assertUnlockedItem(tl, item);
    const owner = gainOwner(track, item);
    if (!Array.isArray(args.points)) throw fail('E_INVALID', 'set-gain-points needs points: [[frame, dB], ...] ([] removes the shape)');
    if (!args.points.length) {
      if (!Object.hasOwn(owner, 'gain_pts')) throw fail('E_INVALID', `${item.id} has no volume shape to remove`);
      delete owner.gain_pts;
      return;
    }
    const errors = gainPointsErrors(args.points, item.dur_f, `${item.id} points`);
    if (errors.length) throw fail('E_INVALID', errors[0], { errors });
    owner.gain_pts = args.points.map(([f, db]) => [f, db]);
  },

  /**
   * P4: move what a V1 clip shows inside its take by by_f source frames (positive = later); length and everything
   * after stay put. Clip-sound captions and the clip's volume shape follow the picture.
   */
  slip(tl, args) {
    const { track, item } = findItem(tl, args.id);
    if (track.id !== 'V1' || !Number.isInteger(item.src_in_f) || !Number.isInteger(item.src_out_f)) throw fail('E_INVALID', `${args.id} is not a V1 clip`);
    if (!Number.isInteger(args.by_f) || args.by_f === 0) throw fail('E_INVALID', 'slip needs by_f, a whole number of source frames other than 0');
    assertUnlockedItem(tl, item);
    const wanted = { src_in_f: item.src_in_f + args.by_f, src_out_f: item.src_out_f + args.by_f };
    if (wanted.src_in_f < 0) throw fail('E_INVALID', `${item.id}: can slip at most ${item.src_in_f} frames earlier (the take starts there)`);
    const len = takeLength(tl, item);
    if (len != null && wanted.src_out_f > len) throw fail('E_INVALID', `${item.id}: can slip at most ${Math.max(0, len - item.src_out_f)} frames later (the take is ${len} frames long)`);
    checkTake(tl, item, wanted);
    Object.assign(item, wanted);
    delete item.legacy;
    const k = Math.round(args.by_f / (item.speed || 1));
    followPicture(tl, item.start_f, item.start_f + item.dur_f, k);
    if (item.audio?.gain_pts) item.audio.gain_pts = shiftPoints(item.audio.gain_pts, k);
  },

  /** P4: add a Short or dub view. Removing the last view drops the views key, so add + remove is byte-exact. */
  'view-add'(tl, args) {
    if (!isViewId(args.id)) throw fail('E_INVALID', `view id must be ${VIEW_ID_RULE}, got ${JSON.stringify(args.id)}`);
    if (tl.views && Object.hasOwn(tl.views, args.id)) throw fail('E_INVALID', `view ${args.id} already exists`);
    const view = clone(args.view);
    checkView(tl, args.id, view, true);
    tl.views ??= {};
    tl.views[args.id] = view;
  },

  'view-set'(tl, args) {
    if (!tl.views || !Object.hasOwn(tl.views, args.id ?? '')) throw fail('E_NOT_FOUND', `view ${args.id} not found`);
    if (args.patch == null || typeof args.patch !== 'object' || Array.isArray(args.patch)) throw fail('E_INVALID', 'view-set needs patch, an object');
    const old = tl.views[args.id];
    if (Object.hasOwn(args.patch, 'kind') && args.patch.kind !== old.kind) throw fail('E_INVALID', `view ${args.id}: kind cannot change (it is a ${old.kind})`);
    const view = { ...old, ...clone(args.patch) };
    for (const [k, v] of Object.entries(view)) if (v === null) delete view[k]; // null removes an optional field
    checkView(tl, args.id, view, Object.hasOwn(args.patch, 'pieces'));
    tl.views[args.id] = view;
  },

  'view-remove'(tl, args) {
    if (!tl.views || !Object.hasOwn(tl.views, args.id ?? '')) throw fail('E_NOT_FOUND', `view ${args.id} not found`);
    delete tl.views[args.id];
    if (!Object.keys(tl.views).length) delete tl.views;
  },

  /** Internal: written into every inverse. Puts back the entities listed in args. */
  restore(tl, args) {
    for (const coll of ['slots', 'vo_lines']) {
      for (const [id, old] of Object.entries(args[coll] ?? {})) {
        if (old === null) delete tl[coll][id];
        else tl[coll][id] = clone(old);
      }
      if (args.key_order?.[coll]) {
        const ids = [...new Set([...args.key_order[coll], ...Object.keys(tl[coll])])].filter((id) => Object.hasOwn(tl[coll], id));
        tl[coll] = Object.fromEntries(ids.map((id) => [id, tl[coll][id]]));
      }
    }
    // U3: tracks made or removed by an op, then track flags, then the items of the tracks
    if (args.drop_tracks) tl.tracks = tl.tracks.filter((t) => !args.drop_tracks.includes(t.id));
    for (const { at, track } of args.add_tracks ?? []) tl.tracks.splice(Math.min(at, tl.tracks.length), 0, clone(track));
    for (const [trackId, fields] of Object.entries(args.track_fields ?? {})) {
      const track = trackOf(tl, trackId);
      for (const [k, v] of Object.entries(fields)) {
        if (v === null) delete track[k];
        else track[k] = clone(v);
      }
    }
    for (const [trackId, change] of Object.entries(args.tracks ?? {})) restoreTrack(trackOf(tl, trackId), change);
    if (args.markers) tl.markers = clone(args.markers);
    if (args.seen) tl.seen = clone(args.seen);
    if (args.views) {
      tl.views ??= {};
      for (const [id, old] of Object.entries(args.views)) {
        if (old === null) delete tl.views[id];
        else tl.views[id] = clone(old);
      }
      if (args.views_absent) delete tl.views; // the timeline had no views key: put it back that way
    }
  },
};

// ---- U3: NLE editing ops (blade, lift, source edits, roll, slide, enable, tracks, text, captions, fades, media) ----

const ADD_VO_KEYS = ['id', 'file', 'text', 'speaker', 'voice', 'at_f', 'dur_f', 'slot', 'captions', 'track', 'cap_track', 'item_id', 'gain'];

/**
 * trim on an item off V1 (captions, music, other sound, overlays, gfx, text; narration has its own, trimVoRange), no ripple:
 * start_f = new start, end_f = new end, dur_f = new length from the start (timeline frames); in_f / out_f = points in
 * the item's file or take (sound files: in_f and in_f + dur_f; clips: source frames at x speed), the sound or picture
 * at each timeline frame staying put. Lengthening a music bed: trim mus_a --out <frame in the file> or --dur.
 */
function trimOffV1(tl, track, item, args) {
  if (args.hold_f) throw fail('E_INVALID', `${item.id} is on ${track.id}: only V1 clips have a frozen frame (hold)`);
  const byTime = args.start_f != null || args.end_f != null || args.dur_f != null;
  const bySource = args.in_f != null || args.out_f != null;
  if (byTime && bySource) throw fail('E_INVALID', `${item.id}: give start/end/dur (timeline) or in/out (points in the file), not both`);
  if (args.end_f != null && args.dur_f != null) throw fail('E_INVALID', `${item.id}: give end_f or dur_f, not both`);
  let sd = 0;
  let ed = 0;
  if (byTime) {
    const start = args.start_f ?? item.start_f;
    const end = args.end_f ?? (args.dur_f != null ? start + args.dur_f : itemEnd(item));
    sd = start - item.start_f;
    ed = end - itemEnd(item);
  } else if (bySource) {
    if (hasSrc(item)) {
      const s = item.speed || 1;
      if (args.in_f != null) sd = Math.round((args.in_f - item.src_in_f) / s);
      if (args.out_f != null) ed = Math.round((args.out_f - item.src_out_f) / s);
    } else if (item.file !== undefined && track.kind === 'audio') {
      const curIn = item.in_f ?? 0;
      if (args.in_f != null) sd = args.in_f - curIn;
      if (args.out_f != null) ed = args.out_f - (curIn + item.dur_f);
    } else throw fail('E_INVALID', `${item.id} has no file to trim into: give start_f, end_f or dur_f (timeline frames)`);
  } else throw fail('E_INVALID', `trim ${item.id} needs a new start, end or length (or in/out points in its file)`);
  if (!sd && !ed) return;
  trimEdge(tl, track, item, sd, ed);
}

const hasSrc = (item) => Number.isInteger(item.src_in_f) && Number.isInteger(item.src_out_f);
const itemEnd = (i) => i.start_f + i.dur_f;
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

/** A new item id in the style of `base` ("v1_047" -> "v1_048", "cap" -> "cap_1"), unused by every item on every track. */
function freshId(tl, base) {
  const m = /^(.*?)(\d+)$/.exec(base);
  let prefix = m ? m[1] : `${base}_`;
  const pad = m ? m[2].length : 1;
  if (prefix.length > 60) prefix = 'x_';
  const used = new Set(tl.tracks.flatMap((t) => t.items.map((i) => i.id)));
  const re = new RegExp(`^${escRe(prefix)}(\\d+)$`);
  let n = 0;
  for (const id of used) {
    const k = re.exec(id);
    if (k) n = Math.max(n, Number(k[1]));
  }
  for (;;) {
    n += 1;
    const id = `${prefix}${String(n).padStart(pad, '0')}`;
    if (!used.has(id)) return id;
  }
}

/** A volume shape split at frame L of its item: the left item keeps the level at the cut, the right one starts there. */
function splitGain(owner, rightOwner, L) {
  const pts = owner?.gain_pts;
  if (!Array.isArray(pts)) return;
  rightOwner.gain_pts = shiftPoints(pts, L).map(([f, db]) => [f, db]);
  if (pts.some(([f]) => f >= L)) owner.gain_pts = [...pts.filter(([f]) => f < L), [L, round2(dbAt(pts, L))]];
}

/** Split a clip's source at timeline frame L of its length: `left` keeps the front, `right` (a copy) gets the rest. */
function splitClip(left, right, L, R) {
  const s = left.speed || 1;
  const hold = left.hold_f ?? 0;
  const moving = L + R - hold;
  if (L >= moving) throw fail('E_INVALID', `${left.slot ?? left.id}: that point is inside the frozen last frame; trim the hold instead of cutting it`);
  const T = left.src_out_f - left.src_in_f;
  const base = Math.round(L * s);
  const fits = [0, -1, 1, -2, 2].map((d) => base + d).filter((c) => c >= 1 && c <= T - 1 && Math.round(c / s) === L);
  const m = fits.find((c) => Math.round((T - c) / s) + hold === R) ?? fits[0];
  if (m === undefined) throw fail('E_INVALID', `${left.slot ?? left.id}: cannot cut the source there (it is too short at x${s})`);
  right.src_in_f = left.src_in_f + m;
  left.src_out_f = left.src_in_f + m;
  if (Object.hasOwn(left, 'hold_f')) left.hold_f = 0;
  if (Object.hasOwn(right, 'transition')) right.transition = 'cut';
  if (left.audio && typeof left.audio === 'object') {
    splitGain(left.audio, right.audio, L);
    delete left.audio.fade_out_f;
    delete right.audio.fade_in_f;
  }
}

/**
 * Cut `item` (on `track`) in two at timeline frame `at` (strictly inside it). The left half keeps the id; the right half
 * is a copy with a new id, placed right after it in the track. Both keep slot, take, sound settings; the imported float
 * timings are dropped (they described the whole item); a volume shape is split; the fade out stays on the right half.
 */
function bladeItem(tl, track, item, at) {
  assertUnlockedItem(tl, item);
  if (!(at > item.start_f && at < itemEnd(item))) throw fail('E_INVALID', `at_f ${at} must be inside ${item.id} (${item.start_f} to ${itemEnd(item)}), not on its edge`);
  const L = at - item.start_f;
  const R = item.dur_f - L;
  const right = clone(item);
  right.id = freshId(tl, item.id);
  delete item.legacy;
  delete right.legacy;
  item.dur_f = L;
  right.start_f = at;
  right.dur_f = R;
  if (hasSrc(item)) splitClip(item, right, L, R);
  else if (isDialogue(track)) {
    // a narration line cut in two: both halves play their own part of the same WAV (in_f / out_f, frames into it)
    const inF = item.in_f ?? 0;
    if (inF + L > 0) right.in_f = inF + L;
    item.out_f = inF + L;
    delete item.fade_out_f;
    delete right.fade_in_f;
    delete right.late_f; // the right half's home is where it sits now
    splitGain(item, right, L);
  } else if (item.file !== undefined) {
    right.in_f = (item.in_f ?? 0) + L;
    delete item.fade_out_f;
    delete right.fade_in_f;
    splitGain(item, right, L);
  }
  if (track.kind === 'captions') delete item.cut_f;
  track.items.splice(track.items.indexOf(item) + 1, 0, right);
  return right;
}

const MEDIA_EXT = {
  video: ['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi'],
  audio: ['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.aif', '.aiff'],
  image: ['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.heic'],
};
/** 'video' | 'audio' | 'image' from a file name, or null. */
export function mediaKindOf(file) {
  const ext = /\.[A-Za-z0-9]+$/.exec(file)?.[0].toLowerCase();
  return Object.keys(MEDIA_EXT).find((k) => MEDIA_EXT[k].includes(ext)) ?? null;
}
const CAND_KIND = { video: 'CLIP', image: 'STILL', audio: 'AUDIO' };

/** A slot id from a file name: [A-Za-z0-9._-] only, at most 60 characters, never "." or "..", unique among `taken`. */
function slotIdFor(file, taken) {
  const stem = file.split('/').pop().replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 56) || 'media';
  let id = stem;
  for (let n = 2; taken.has(id); n++) id = `${stem}-${n}`;
  return id;
}

/** The bin slot for a media file: one take, no placement. */
function mediaSlot(file, kind, durF, hasAudio) {
  return {
    kind, chapter: '', medium: 'import', active: 'c1', locked: false,
    review: { verdict: '', tags: [], note: '', marks: [], marks_at_f: null }, comments: [],
    candidates: { c1: { file, kind: CAND_KIND[kind], dur_f: durF ?? null, has_audio: hasAudio ?? (kind === 'image' ? false : null), provenance: { engine: 'import', prompt_file: null, refs: [], job_id: null, licence: null, credit: null } } },
  };
}

const activeFileOf = (slot) => (slot?.active != null ? slot.candidates?.[slot.active]?.file : undefined);

/**
 * Resolve a source for insert/append/overwrite/connect: {slot, cand} (a take already in the bin) or {media} (a file; a
 * bin slot is made for it, or the one that already holds it is used). Returns {slotId, cand, in, out, still, hasAudio,
 * create (a new slot or null), activate (a take to make active or null)}.
 */
function resolveSource(tl, args) {
  if ((args.media != null) === (args.slot != null)) throw fail('E_INVALID', 'give one source: slot (with cand) for a take in the bin, or media (a file path inside the episode)');
  let slotId;
  let candId;
  let create = null;
  if (args.slot != null) {
    if (!Object.hasOwn(tl.slots, args.slot)) throw fail('E_NOT_FOUND', `slot ${args.slot} not found`);
    slotId = args.slot;
    const slot = tl.slots[slotId];
    candId = args.cand ?? slot.active;
    if (candId == null) throw fail('E_INVALID', `slot ${slotId} has no active take: name one with cand`);
  } else {
    const have = Object.entries(tl.slots).find(([, s]) => activeFileOf(s) === args.media);
    if (have) [slotId] = have;
    else {
      const kind = args.kind ?? mediaKindOf(args.media);
      if (!['video', 'image', 'audio'].includes(kind)) throw fail('E_INVALID', `cannot tell what ${args.media} is: give kind video, image or audio`);
      slotId = slotIdFor(args.media, new Set(Object.keys(tl.slots)));
      create = mediaSlot(args.media, kind, args.dur_f ?? null, args.has_audio);
    }
    candId = create ? 'c1' : tl.slots[slotId].active;
  }
  const slot = create ?? tl.slots[slotId];
  if (!Object.hasOwn(slot.candidates ?? {}, candId)) throw fail('E_NOT_FOUND', `slot ${slotId} has no take ${candId}`);
  const cand = slot.candidates[candId];
  if (slot.kind === 'audio' || cand.kind === 'AUDIO') throw fail('E_INVALID', `${slotId} is sound only: it cannot go on a picture track`);
  const still = slot.kind === 'image' || cand.kind === 'STILL';
  const inF = args.src_in_f ?? 0;
  const outF = args.src_out_f ?? cand.dur_f;
  if (!Number.isInteger(outF)) throw fail('E_INVALID', `${slotId}: the length of the take is not known: give src_out_f${still ? ' (how long the still shows)' : ''}`);
  if (!(outF > inF)) throw fail('E_INVALID', `src_out_f ${outF} must be after src_in_f ${inF}`);
  if (!still && Number.isInteger(cand.dur_f) && outF > cand.dur_f) throw fail('E_INVALID', `src_out_f ${outF} is past the end of the take (${cand.dur_f} frames)`);
  let activate = null;
  if (!create && candId !== slot.active) {
    if (slot.locked) throw fail('E_LOCKED', `${slotId} is locked, so its take cannot change`);
    if (tl.tracks.some((t) => t.items.some((i) => i.slot === slotId))) {
      throw fail('E_INVALID', `${slotId} is already in the cut with take ${slot.active}: pick the take first (ai-cut pick), or use another slot`);
    }
    activate = candId;
  }
  return { slotId, cand, in: inF, out: outF, create, activate, still, hasAudio: !still && cand.has_audio !== false };
}

/** The picture item for a resolved source (sound settings only when the take can have sound). */
function clipFor(tl, src, trackId, startF) {
  return {
    id: freshId(tl, `${trackId.toLowerCase()}_000`), slot: src.slotId, start_f: startF, dur_f: src.out - src.in,
    src_in_f: src.in, src_out_f: src.out, speed: 1, hold_f: 0, ...(trackId === 'V1' ? { transition: 'cut' } : {}),
    ...(src.hasAudio ? { audio: { enabled: true, gain: 1 } } : {}),
  };
}

function commitSource(tl, src) {
  if (src.create) tl.slots[src.slotId] = src.create;
  if (src.activate) tl.slots[src.slotId].active = src.activate;
}

const overlayNum = (t) => Number(/^V(\d+)$/.exec(t.id)?.[1] ?? 0);
const busyIn = (track, start, dur) => track.items.some((i) => i.start_f < start + dur && start < itemEnd(i));

/** The overlay video track for an item at [start, start+dur): the named one, else the lowest free one above V1 (made when none is free). */
function overlayTrackFor(tl, start, dur, explicit) {
  if (explicit != null) {
    const t = trackOf(tl, explicit);
    if (t.kind !== 'video' || t.id === 'V1') throw fail('E_INVALID', `${explicit} is not an overlay video track (V2 and up)`);
    if (t.lock) throw fail('E_LOCKED', `track ${t.id} is locked`);
    if (busyIn(t, start, dur)) throw fail('E_OVERLAP', `track ${t.id} already has something there`);
    return t;
  }
  const overlays = tl.tracks.filter((t) => t.kind === 'video' && t.id !== 'V1' && overlayNum(t) > 0).sort((a, b) => overlayNum(a) - overlayNum(b));
  const free = overlays.find((t) => !t.lock && !busyIn(t, start, dur));
  if (free) return free;
  const n = Math.max(1, ...overlays.map(overlayNum)) + 1;
  if (n > 9) throw fail('E_INVALID', 'there are already 8 overlay tracks');
  const track = { id: `V${n}`, kind: 'video', items: [] };
  const at = tl.tracks.findLastIndex((t) => t.kind === 'video') + 1;
  tl.tracks.splice(at, 0, track);
  return track;
}

/** Put `item` in `track` before the first item that starts after it (the track's own order is otherwise kept). */
function addSorted(track, item) {
  const at = track.items.findIndex((i) => i.start_f > item.start_f);
  if (at < 0) track.items.push(item);
  else track.items.splice(at, 0, item);
}

/** insert / append / overwrite / connect with a take from the bin or a media file. */
function placeSource(tl, args, mode) {
  const v1 = trackOf(tl, 'V1');
  if (mode !== 'connect') {
    if (args.track != null && args.track !== 'V1') throw fail('E_INVALID', `${mode} places on V1 only: use connect for ${args.track}`);
    if (v1.lock) throw fail('E_LOCKED', 'track V1 is locked');
  }
  if (mode === 'append' && args.at_f != null) throw fail('E_INVALID', 'append goes to the end of V1: use insert or overwrite to choose a frame');
  if (mode !== 'append' && args.at_f == null) throw fail('E_INVALID', `${mode} needs at_f`);
  const src = resolveSource(tl, args);
  const dur = src.out - src.in;
  const at = mode === 'append' ? Math.max(0, ...v1.items.map(itemEnd)) : args.at_f;
  commitSource(tl, src);
  if (mode === 'connect') {
    const track = overlayTrackFor(tl, at, dur, args.track);
    addSorted(track, clipFor(tl, src, track.id, at));
    return;
  }
  if (mode === 'insert') {
    const hit = v1.items.find((i) => i.start_f < at && at < itemEnd(i));
    if (hit) bladeItem(tl, v1, hit, at);
    if (args.ripple !== false) shift(tl, at, dur);
  } else if (mode === 'overwrite') {
    for (const edge of [at, at + dur]) {
      const hit = v1.items.find((i) => i.start_f < edge && edge < itemEnd(i));
      if (hit) bladeItem(tl, v1, hit, edge);
    }
    const gone = v1.items.filter((i) => i.start_f >= at && itemEnd(i) <= at + dur);
    for (const i of gone) assertUnlockedItem(tl, i);
    v1.items = v1.items.filter((i) => !gone.includes(i));
  }
  v1.items.push(clipFor(tl, src, 'V1', at)); // after any cut: the new id must not collide with a half
  settleV1(tl);
}

const SOURCE_SPEC = { slot: 'id', cand: 'id', media: 'path', kind: 'text', has_audio: 'bool', dur_f: 'frame', src_in_f: 'frame', src_out_f: 'frame', at_f: 'frame', track: 'id', ripple: 'bool' };
const TRIMS_MAX = 2000;
const SPECS = {
  trim_many: { trims: 'list!' },
  blade: { item: 'id!', at_f: 'frame!' },
  blade_all: { at_f: 'frame!' },
  lift: { item: 'id!' },
  roll: { left: 'id!', right: 'id!', delta_f: 'sframe!' },
  slide: { item: 'id!', delta_f: 'sframe!' },
  trim_edge: { item: 'id!', start_delta_f: 'sframe', end_delta_f: 'sframe' },
  enable: { item: 'id!', on: 'bool!' },
  track_set: { track: 'id!', mute: 'bool', solo: 'bool', lock: 'bool', hidden: 'bool' },
  add_text: { track: 'id', at_f: 'frame!', dur_f: 'frame!', text: 'text!', style: 'style' },
  caption_set: { item: 'id!', text: 'text!', lang: 'lang' },
  fade: { item: 'id!', in_f: 'frame', out_f: 'frame' },
  add_media: { files: 'list!' },
  append: SOURCE_SPEC,
  overwrite: SOURCE_SPEC,
  connect: SOURCE_SPEC,
};

/** Argument checks of the U3 ops: known keys only, each field of its type, required ones present. */
function checkSpec(op, args, spec) {
  for (const k of Object.keys(args)) {
    if (!Object.hasOwn(spec, k)) throw fail('E_INVALID', `${op}: unknown arg ${describe(k)}`, { field: `${op} args.${k}` });
  }
  for (const [k, t] of Object.entries(spec)) {
    const required = t.endsWith('!');
    const type = t.replace('!', '');
    const v = args[k];
    const f = `${op} args.${k}`;
    if (v === undefined || v === null) {
      if (required) throw fail('E_INVALID', `${op} needs args.${k}`, { field: f });
      continue;
    }
    if (type === 'id') assertId(v, f);
    else if (type === 'frame') assertFrame(v, f);
    else if (type === 'sframe') assertFrame(v, f, { min: -MAX_FRAME });
    else if (type === 'bool') assertBool(v, f);
    else if (type === 'text') assertText(v, f, TEXT_LIMITS.text, { multiline: true });
    else if (type === 'style') assertText(v, f, TEXT_STYLE_MAX, { nonEmpty: true });
    else if (type === 'lang') assertText(v, f, 12, { nonEmpty: true });
    else if (type === 'path') {
      assertText(v, f, 1024, { nonEmpty: true });
      assertRelPath(v, f);
    } else if (type === 'list' && !Array.isArray(v)) throw fail('E_INVALID', `${f} must be a list`, { field: f });
  }
}

/**
 * Change a V1 clip's edges: `startDelta` timeline frames later (negative: earlier) at the start, `endDelta` at the end.
 * The picture at every timeline frame inside stays what it was, so nothing needs to follow. Source edges are rounded at
 * x speed so the length lands exactly (one of the edges is nudged by a frame when it cannot).
 */
function retarget(tl, item, { startDelta = 0, endDelta = 0 }) {
  if (!hasSrc(item)) throw fail('E_INVALID', `${item.id} is not a clip with a source range`);
  const s = item.speed || 1;
  const hold = item.hold_f ?? 0;
  const want = item.dur_f - startDelta + endDelta;
  const name = item.slot ?? item.id;
  if (want < 1) throw fail('E_INVALID', `${name} would be shorter than one frame`);
  let inN = item.src_in_f + Math.round(startDelta * s);
  let outN = item.src_out_f + Math.round(endDelta * s);
  const ok = (a, b) => b > a && Math.round((b - a) / s) + hold === want;
  if (!ok(inN, outN)) {
    const nudge = [0, 1, -1, 2, -2].find((d) => (endDelta ? ok(inN, outN + d) : ok(inN + d, outN)));
    if (nudge === undefined) throw fail('E_INVALID', `${name}: cannot make that length from the source at x${s}`);
    if (endDelta) outN += nudge;
    else inN += nudge;
  }
  if (inN < 0) throw fail('E_INVALID', `${name}: the take starts ${item.src_in_f} frames before this point; it cannot start earlier`);
  const len = takeLength(tl, item);
  if (len != null && outN > len) throw fail('E_INVALID', `${name}: the take ends ${Math.max(0, len - item.src_out_f)} frames after this point; it cannot run longer`);
  item.src_in_f = inN;
  item.src_out_f = outN;
  item.start_f += startDelta;
  item.dur_f = want;
  delete item.legacy;
  if (startDelta && item.audio?.gain_pts) item.audio.gain_pts = shiftPoints(item.audio.gain_pts, startDelta);
}

const v1Item = (tl, id, what) => {
  const it = trackOf(tl, 'V1').items.find((i) => i.id === id);
  if (!it) throw fail('E_NOT_FOUND', `${what} ${id} is not a clip on V1`);
  return it;
};

function moveAcross(tl, track, item, destId) {
  const dest = trackOf(tl, destId);
  if (track.id === 'V1' || dest.id === 'V1') throw fail('E_INVALID', 'V1 clips are placed with reorder, slide or roll, not moved between tracks');
  if (dest.kind !== track.kind || (dest.role ?? null) !== (track.role ?? null)) throw fail('E_INVALID', `${item.id} is on a ${track.kind} track: it can only move to another ${track.kind}${track.role ? ` (${track.role})` : ''} track`);
  if (dest.lock) throw fail('E_LOCKED', `track ${dest.id} is locked`);
  track.items = track.items.filter((i) => i !== item);
  dest.items.push(item);
}

/** Where fades live: V1 and overlay picture clips in their sound settings, audio-track items on themselves. */
function fadeOwner(track, item) {
  if (track.kind === 'video') {
    if (!item.audio || typeof item.audio !== 'object') throw fail('E_INVALID', `${item.id} has no clip sound`);
    return item.audio;
  }
  if (track.kind === 'audio') return item;
  throw fail('E_INVALID', `${item.id}: fades are for sound (music, VO and clip sound)`);
}

/** Fades that no longer fit their item (it got shorter): fade out gives way first, then fade in. */
function clampFades(tl) {
  for (const track of tl.tracks) {
    for (const item of track.items) {
      for (const owner of [item, item.audio]) {
        if (!owner || typeof owner !== 'object') continue;
        const fi = owner.fade_in_f ?? 0;
        const fo = owner.fade_out_f ?? 0;
        if (fi + fo <= item.dur_f) continue;
        const out = Math.max(0, Math.min(fo, item.dur_f - fi));
        const inn = Math.min(fi, item.dur_f);
        for (const [k, v] of [['fade_in_f', inn], ['fade_out_f', out]]) {
          if (owner[k] === undefined) continue;
          if (v > 0) owner[k] = v;
          else delete owner[k];
        }
      }
    }
  }
}

/** Frames in a narration line's file (the active take's dur_f, else the line's), or null when not known. */
function voLineLen(tl, item) {
  const line = tl.vo_lines?.[lineOf(item)];
  const cand = line?.active != null ? line.candidates?.[line.active] : null;
  const n = cand ? cand.dur_f : line?.dur_f;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** How long captions of a narrated line may stay up after its last word: kept as they were, at most 0.5 s. */
const captionTail = (tl, line, endF) => {
  const ends = tl.tracks.filter((t) => t.kind === 'captions').flatMap((t) => t.items.filter((c) => c.line === line).map((c) => c.start_f + c.dur_f + (c.cut_f ?? 0)));
  return ends.length ? Math.max(0, Math.min(Math.max(...ends) - endF, Math.round(0.5 * tl.fps))) : 0;
};

/**
 * Captions of narration line `line` clipped to [lo, hi) (null = that side is left alone): a caption starting before lo
 * starts at lo, one ending after hi ends there, one with nothing left is dropped. Cuts made by an earlier settle
 * (cut_f) are given back first, so the next settle starts from the clipped length.
 */
function clipLineCaptions(tl, line, lo, hi) {
  if (line == null || (lo == null && hi == null)) return;
  for (const track of tl.tracks) {
    if (track.kind !== 'captions') continue;
    const drop = new Set();
    for (const cap of track.items) {
      if (cap.line !== line) continue;
      const s0 = cap.start_f;
      const e0 = cap.start_f + cap.dur_f + (cap.cut_f ?? 0);
      const s = lo == null ? s0 : Math.max(s0, lo);
      const e = hi == null ? e0 : Math.min(e0, hi);
      if (s === s0 && e === e0) continue;
      if (e - s <= 0) {
        drop.add(cap);
        continue;
      }
      cap.start_f = s;
      cap.dur_f = e - s;
      delete cap.cut_f;
      delete cap.legacy;
    }
    if (drop.size) track.items = track.items.filter((c) => !drop.has(c));
  }
}

/**
 * Edge trim of a narration item : the words stay where they
 * are in time, the item plays a shorter (or longer) part of its line's WAV. in_f / out_f are frames into that file
 * (in_f absent = from its start; out_f absent = to its natural end), dur_f = out_f - in_f. Captions of the line are
 * clipped at the edge that moved; lines after it settle by its new length (vo.mjs settleVo).
 */
function trimVo(tl, track, item, sd, ed) {
  const name = lineOf(item) ?? item.id;
  const inF = (item.in_f ?? 0) + sd;
  const outF = (item.in_f ?? 0) + item.dur_f + ed;
  if (inF < 0) throw fail('E_INVALID', `${name}: the line starts here; its in point cannot go earlier`);
  const len = voLineLen(tl, item);
  const natural = item.out_f === undefined ? (item.in_f ?? 0) + item.dur_f : null; // end of the file as placed
  const maxOut = len ?? natural;
  if (ed > 0 && maxOut != null && outF > maxOut) throw fail('E_INVALID', `${name}: the line ends ${maxOut - (outF - ed)} frames after this point; it cannot run longer`);
  const line = lineOf(item);
  const oldEnd = itemEnd(item);
  const tail = captionTail(tl, line, oldEnd);
  item.start_f += sd;
  item.dur_f = outF - inF;
  if (inF > 0) item.in_f = inF;
  else delete item.in_f;
  if ((len != null && outF >= len) || (len == null && natural != null && outF >= natural)) delete item.out_f;
  else item.out_f = outF;
  if (sd && Array.isArray(item.gain_pts)) item.gain_pts = shiftPoints(item.gain_pts, sd);
  delete item.legacy;
  if (item.late_f && item.start_f - item.late_f < 0) delete item.late_f;
  clipLineCaptions(tl, line, sd > 0 ? item.start_f : null, ed < 0 ? itemEnd(item) + tail : null);
}

/** trim on a narration item: in_f / out_f are frames into the line's WAV (as the V1 source range). */
function trimVoRange(tl, track, item, args) {
  if (args.hold_f) throw fail('E_INVALID', `${item.id} is narration: it has no frozen frame (hold) to trim`);
  if (track.lock) throw fail('E_LOCKED', `track ${track.id} is locked`);
  assertUnlockedItem(tl, item);
  const curIn = item.in_f ?? 0;
  const curOut = curIn + item.dur_f;
  const sd = (args.in_f ?? curIn) - curIn;
  const ed = (args.out_f ?? curOut) - curOut;
  if (!sd && !ed) return;
  if ((args.out_f ?? curOut) - (args.in_f ?? curIn) < 1) throw fail('E_INVALID', `${item.id}: out point must be after the in point`);
  trimEdge(tl, track, item, sd, ed);
}

/** After a narration piece is removed: captions of its line no longer reach past the pieces left (none left: kept). */
function clipAfterVoRemove(tl, track, item) {
  const line = lineOf(item);
  const left = track.items.filter((i) => lineOf(i) === line);
  if (line == null || !left.length) return;
  const lo = Math.min(...left.map((i) => i.start_f));
  const hi = Math.max(...left.map(itemEnd));
  clipLineCaptions(tl, line, item.start_f < lo ? lo : null, itemEnd(item) > hi ? hi + captionTail(tl, line, itemEnd(item)) : null);
}

/**
 * Edge trim of one item off V1 (overlays V2+, gfx, captions, music and other sound; narration too, see trimVo): its start moves
 * `startDelta` frames later (negative: earlier) and its end `endDelta` later. Clips with a source range keep the
 * picture at every timeline frame (retarget); sound files move their in_f with the start; items without a source
 * (captions, gfx cards, text) only change their place and length. Nothing else moves (no ripple), and the item may not
 * run into its neighbours on its own track.
 */
function trimEdge(tl, track, item, startDelta, endDelta) {
  if (track.id === 'V1') throw fail('E_INVALID', `${item.id} is on V1: trim it with trim (ripple) or roll`);
  if (track.lock) throw fail('E_LOCKED', `track ${track.id} is locked`);
  assertUnlockedItem(tl, item);
  const name = item.slot ?? item.id;
  const start = item.start_f + startDelta;
  const end = itemEnd(item) + endDelta;
  if (start < 0) throw fail('E_INVALID', `${name} cannot start before the beginning of the cut`);
  if (end - start < 1) throw fail('E_INVALID', `${name} would be shorter than one frame`);
  // an overlap that is already there (an imported crossfade) is tolerated; the edit may never make one grow
  const overlap = (s, e, o) => Math.max(0, Math.min(e, itemEnd(o)) - Math.max(s, o.start_f));
  for (const o of track.items) {
    if (o === item) continue;
    if (overlap(start, end, o) > overlap(item.start_f, itemEnd(item), o)) throw fail('E_INVALID', `${name} would run into ${o.id} on ${track.id}`);
  }
  if (hasSrc(item)) {
    retarget(tl, item, { startDelta, endDelta });
    return;
  }
  if (isDialogue(track)) {
    trimVo(tl, track, item, startDelta, endDelta);
    return;
  }
  if (item.file !== undefined && track.kind === 'audio') {
    const inF = (item.in_f ?? 0) + startDelta;
    if (inF < 0) throw fail('E_INVALID', `${name}: the sound file starts ${item.in_f ?? 0} frames before this point; it cannot start earlier`);
    if (inF || item.in_f !== undefined) item.in_f = inF;
    if (startDelta && Array.isArray(item.gain_pts)) item.gain_pts = shiftPoints(item.gain_pts, startDelta);
  }
  item.start_f = start;
  item.dur_f = end - start;
  delete item.legacy;
  if (track.kind === 'captions') delete item.cut_f;
}

const U3_HANDLERS = {
  append: (tl, args) => placeSource(tl, args, 'append'),
  overwrite: (tl, args) => placeSource(tl, args, 'overwrite'),
  connect: (tl, args) => placeSource(tl, args, 'connect'),

  blade(tl, args) {
    const { track, item } = findItem(tl, args.item);
    bladeItem(tl, track, item, args.at_f);
    settleV1(tl);
  },

  blade_all(tl, args) {
    let n = 0;
    for (const track of tl.tracks) {
      if (track.kind !== 'video' || track.lock) continue;
      for (const item of [...track.items]) {
        if (item.start_f < args.at_f && args.at_f < itemEnd(item) && !isLockedItem(tl, item)) {
          bladeItem(tl, track, item, args.at_f);
          n++;
        }
      }
    }
    if (!n) throw fail('E_INVALID', `nothing to cut at frame ${args.at_f}: no unlocked picture clip crosses it`);
    settleV1(tl);
  },

  /** Remove and leave a gap: nothing after it moves, connected clips stay where they are. */
  lift: (tl, args) => HANDLERS.remove(tl, { id: args.item, ripple: false }),

  /** Move the cut between two neighbouring V1 clips; the total length and everything else stay. */
  roll(tl, args) {
    const lh = findItem(tl, args.left);
    if (lh.track.id !== 'V1') {
      // off V1 (overlays, gfx, captions, music): two items that meet on the same track trade frames at their cut
      const rh = findItem(tl, args.right);
      if (rh.track !== lh.track) throw fail('E_INVALID', `${args.left} and ${args.right} are not on the same track`);
      if (itemEnd(lh.item) !== rh.item.start_f) throw fail('E_INVALID', `${args.left} and ${args.right} are not neighbours (they do not meet on ${lh.track.id})`);
      if (args.delta_f === 0) throw fail('E_INVALID', 'roll needs a delta_f other than 0');
      const [first, second] = args.delta_f > 0 ? [rh.item, lh.item] : [lh.item, rh.item]; // shrink first, so they never overlap
      if (first === rh.item) trimEdge(tl, rh.track, rh.item, args.delta_f, 0);
      else trimEdge(tl, lh.track, lh.item, 0, args.delta_f);
      if (second === lh.item) trimEdge(tl, lh.track, lh.item, 0, args.delta_f);
      else trimEdge(tl, rh.track, rh.item, args.delta_f, 0);
      return;
    }
    const left = v1Item(tl, args.left, 'left');
    const right = v1Item(tl, args.right, 'right');
    if (itemEnd(left) !== right.start_f) throw fail('E_INVALID', `${left.id} and ${right.id} are not neighbours (they do not meet on V1)`);
    if (args.delta_f === 0) throw fail('E_INVALID', 'roll needs a delta_f other than 0');
    assertUnlockedItem(tl, left);
    assertUnlockedItem(tl, right);
    retarget(tl, left, { endDelta: args.delta_f });
    retarget(tl, right, { startDelta: args.delta_f });
    settleV1(tl);
  },

  /** Move a V1 clip along its neighbours: the one before ends later, the one after starts later; the clip's own picture and its connected items travel. */
  trim_edge(tl, args) {
    const { track, item } = findItem(tl, args.item);
    const sd = args.start_delta_f ?? 0;
    const ed = args.end_delta_f ?? 0;
    if (!sd && !ed) throw fail('E_INVALID', 'trim_edge needs start_delta_f or end_delta_f other than 0');
    trimEdge(tl, track, item, sd, ed);
  },

  slide(tl, args) {
    const x = v1Item(tl, args.item, 'item');
    const v1 = trackOf(tl, 'V1').items;
    const left = v1.find((i) => itemEnd(i) === x.start_f);
    const right = v1.find((i) => i.start_f === itemEnd(x));
    if (!left || !right) throw fail('E_INVALID', `${x.id} needs a neighbour on both sides with no gap to slide between them`);
    if (args.delta_f === 0) throw fail('E_INVALID', 'slide needs a delta_f other than 0');
    for (const i of [x, left, right]) assertUnlockedItem(tl, i);
    const late = lateByLine(tl);
    const travelling = [];
    for (const t of tl.tracks) {
      if (t.id === 'V1' || isMusic(t)) continue;
      for (const i of t.items) {
        const at = anchorOf(t, i, late);
        if (at >= x.start_f && at < itemEnd(x)) travelling.push(i);
      }
    }
    for (const i of travelling) assertUnlockedItem(tl, i);
    retarget(tl, left, { endDelta: args.delta_f });
    retarget(tl, right, { startDelta: args.delta_f });
    moveBy(x, args.delta_f, tl.fps);
    for (const i of travelling) moveBy(i, args.delta_f, tl.fps);
    for (const t of tl.tracks) if (t.id !== 'V1' && !isMusic(t)) t.items.sort((a, b) => a.start_f - b.start_f);
    settleV1(tl);
  },

  enable(tl, args) {
    const { track, item } = findItem(tl, args.item);
    if (track.kind !== 'video' && track.kind !== 'gfx') throw fail('E_INVALID', `${item.id}: only picture items (video and graphics) can be switched off`);
    assertUnlockedItem(tl, item);
    if (args.on) delete item.enabled;
    else item.enabled = false;
  },

  track_set(tl, args) {
    const track = trackOf(tl, args.track);
    const given = TRACK_FLAGS.filter((f) => args[f] !== undefined && args[f] !== null);
    if (!given.length) throw fail('E_INVALID', `track_set needs at least one of ${TRACK_FLAGS.join(', ')}`);
    for (const f of given) {
      if (args[f]) track[f] = true;
      else delete track[f];
    }
  },

  add_text(tl, args) {
    if (!(args.dur_f >= 1)) throw fail('E_INVALID', 'add_text args.dur_f must be at least 1 frame');
    if (!args.text.trim()) throw fail('E_INVALID', 'add_text args.text must not be empty');
    const track = overlayTrackFor(tl, args.at_f, args.dur_f, args.track);
    addSorted(track, { id: freshId(tl, 't_000'), kind: 'text', text: args.text, ...(args.style ? { style: args.style } : {}), start_f: args.at_f, dur_f: args.dur_f });
  },

  caption_set(tl, args) {
    const { track, item } = findItem(tl, args.item);
    assertUnlockedItem(tl, item);
    if (track.kind === 'captions') {
      const field = args.lang ?? (String(tl.lang ?? '').startsWith('zh') ? 'zh' : 'en');
      if (!['en', 'zh'].includes(field)) throw fail('E_INVALID', `caption_set args.lang must be en or zh, got ${describe(field)}`);
      if (field === 'en' && item.en_dub === item.en) item.en_dub = args.text; // a dub caption that matched the text keeps matching
      item[field] = args.text;
    } else if (item.kind === 'text') {
      if (!args.text.trim()) throw fail('E_INVALID', 'a text item cannot be empty');
      item.text = args.text;
    } else throw fail('E_INVALID', `${item.id} is not a caption or a text item`);
  },

  fade(tl, args) {
    const { track, item } = findItem(tl, args.item);
    if (args.in_f == null && args.out_f == null) throw fail('E_INVALID', 'fade needs in_f and/or out_f (0 removes a fade)');
    assertUnlockedItem(tl, item);
    const owner = fadeOwner(track, item);
    for (const [k, v] of [['fade_in_f', args.in_f], ['fade_out_f', args.out_f]]) {
      if (v == null) continue;
      if (v === 0) delete owner[k];
      else owner[k] = v;
    }
    if ((owner.fade_in_f ?? 0) + (owner.fade_out_f ?? 0) > item.dur_f) throw fail('E_INVALID', `${item.id}: the fades add up to more than the item (${item.dur_f} frames)`);
  },

  /** Register media files as bin slots with one take each (no placement). A file the bin already holds is skipped. */
  add_media(tl, args) {
    if (!args.files.length || args.files.length > 500) throw fail('E_INVALID', 'add_media args.files must hold 1 to 500 files');
    let added = 0;
    for (const [k, f] of args.files.entries()) {
      const w = `add_media args.files[${k}]`;
      if (!isPlain(f)) throw fail('E_INVALID', `${w} must be an object {file, kind, dur_f, has_audio}`);
      const extra = Object.keys(f).filter((x) => !['file', 'kind', 'dur_f', 'has_audio', 'slot'].includes(x));
      if (extra.length) throw fail('E_INVALID', `${w}: unknown field ${describe(extra[0])}`);
      assertText(f.file, `${w}.file`, 1024, { nonEmpty: true });
      assertRelPath(f.file, `${w}.file`);
      const kind = f.kind ?? mediaKindOf(f.file);
      if (!['video', 'image', 'audio'].includes(kind)) throw fail('E_INVALID', `${w}: cannot tell what ${f.file} is: give kind video, image or audio`);
      if (f.dur_f != null) assertFrame(f.dur_f, `${w}.dur_f`);
      if (f.has_audio != null) assertBool(f.has_audio, `${w}.has_audio`);
      if (f.slot != null) assertId(f.slot, `${w}.slot`);
      if (Object.values(tl.slots).some((s) => activeFileOf(s) === f.file)) continue;
      const id = f.slot ?? slotIdFor(f.file, new Set(Object.keys(tl.slots)));
      if (Object.hasOwn(tl.slots, id)) throw fail('E_INVALID', `slot ${id} already exists`);
      tl.slots[id] = mediaSlot(f.file, kind, f.dur_f, f.has_audio);
      added++;
    }
    if (!added) throw fail('E_INVALID', 'nothing new: the bin already holds these files');
  },
};
Object.assign(HANDLERS, U3_HANDLERS);

function restoreTrack(track, { items, order }) {
  const byId = new Map(track.items.map((i) => [i.id, i]));
  for (const [id, old] of Object.entries(items)) {
    if (old === null) byId.delete(id);
    else byId.set(id, clone(old));
  }
  track.items = order ? order.map((id) => byId.get(id)) : track.items.map((i) => byId.get(i.id));
}

/** Entries of `old` that differ from `now`; absent in `old` becomes null. */
function changedEntries(now, old) {
  const out = {};
  for (const id of new Set([...Object.keys(old), ...Object.keys(now)])) {
    if (!same(old[id], now[id])) out[id] = old[id] === undefined ? null : clone(old[id]);
  }
  return out;
}

const itemsById = (track) => Object.fromEntries(track.items.map((i) => [i.id, i]));

/** Track fields other than items (flags and any other), old value or null when the track did not have the field. */
function trackFieldChanges(before, after) {
  const out = {};
  for (const oldTrack of before.tracks) {
    const newTrack = after.tracks.find((t) => t.id === oldTrack.id);
    if (!newTrack) continue;
    const fields = {};
    for (const k of new Set([...Object.keys(oldTrack), ...Object.keys(newTrack)])) {
      if (k !== 'items' && !same(oldTrack[k], newTrack[k])) fields[k] = oldTrack[k] === undefined ? null : clone(oldTrack[k]);
    }
    if (Object.keys(fields).length) out[oldTrack.id] = fields;
  }
  return out;
}

function trackChanges(before, after) {
  const out = {};
  for (const oldTrack of before.tracks) {
    const newTrack = after.tracks.find((t) => t.id === oldTrack.id);
    if (!newTrack) continue; // a track an op removed comes back whole through add_tracks
    const items = changedEntries(itemsById(newTrack), itemsById(oldTrack));
    const oldOrder = oldTrack.items.map((i) => i.id);
    const sameOrder = same(oldOrder, newTrack.items.map((i) => i.id));
    if (Object.keys(items).length || !sameOrder) out[oldTrack.id] = sameOrder ? { items } : { items, order: oldOrder };
  }
  return out;
}

/** The restore op that takes `after` back to `before`. */
/**
 * Key order for `restore`: entries it puts back land at the end of their collection. The ids of `before` in order when
 * that would differ from how they were, else null (the usual case: nothing extra in the log).
 */
function restoredOrder(before, after, changes) {
  const want = Object.keys(before);
  const got = Object.keys(after).filter((id) => changes[id] !== null);
  got.push(...Object.keys(changes).filter((id) => changes[id] !== null && !Object.hasOwn(after, id)));
  return want.some((id, i) => id !== got[i]) ? want : null;
}

function inverseOf(before, after) {
  const args = {};
  const slots = changedEntries(after.slots, before.slots);
  const voLines = changedEntries(after.vo_lines, before.vo_lines);
  const tracks = trackChanges(before, after);
  if (Object.keys(slots).length) args.slots = slots;
  if (Object.keys(voLines).length) args.vo_lines = voLines;
  const slotOrder = restoredOrder(before.slots, after.slots, slots);
  const lineOrder = restoredOrder(before.vo_lines, after.vo_lines, voLines);
  if (slotOrder || lineOrder) args.key_order = { ...(slotOrder ? { slots: slotOrder } : {}), ...(lineOrder ? { vo_lines: lineOrder } : {}) };
  if (Object.keys(tracks).length) args.tracks = tracks;
  const dropped = after.tracks.filter((t) => !before.tracks.some((o) => o.id === t.id)).map((t) => t.id);
  const gone = before.tracks.map((track, at) => ({ at, track })).filter(({ track }) => !after.tracks.some((t) => t.id === track.id));
  const fields = trackFieldChanges(before, after);
  if (dropped.length) args.drop_tracks = dropped;
  if (gone.length) args.add_tracks = clone(gone);
  if (Object.keys(fields).length) args.track_fields = fields;
  if (!same(before.markers, after.markers)) args.markers = clone(before.markers);
  if (!same(before.seen, after.seen)) args.seen = clone(before.seen);
  if (Object.hasOwn(before, 'views') || Object.hasOwn(after, 'views')) {
    const views = changedEntries(after.views ?? {}, before.views ?? {});
    if (Object.keys(views).length) {
      args.views = views;
      if (!Object.hasOwn(before, 'views')) args.views_absent = true;
    }
  }
  return { op: 'restore', args };
}

/**
 * P4 versions: the restore args that take `current` to `target`'s content (slots, VO lines, tracks, markers, views;
 * never seen). Refused when the two do not have the same tracks.
 */
export function restoreArgsTo(current, target) {
  const ids = (tl) => tl.tracks.map((t) => t.id).sort().join(',');
  if (ids(current) !== ids(target)) throw fail('E_INVALID', `that version has other tracks (${ids(target)}) than the cut (${ids(current)})`);
  const { args } = inverseOf(target, current);
  delete args.seen;
  return args;
}

/**
 * Apply a `restore` op's args to `tl` IN PLACE: no clone of the timeline, no inverse, no validation.
 * For walking the log back (history.mjs); the caller owns `tl` and validates once at the end.
 */
export const restoreInPlace = (tl, args) => HANDLERS.restore(tl, args ?? {});

// ---- argument checks (Robustness, 7 Dec 2026): every field an op reads is checked here, with its name in the message ----

const ARG_JSON_MAX = 64 * 1024; // marks, provenance, an inserted item, a view or its patch
const MAX_REV = 1e9;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isPlain = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** The actor of an op: 1 to 64 characters of plain text, never a reserved object key (it becomes a key of seen). */
export function assertActor(v, field = 'actor') {
  assertText(v, field, TEXT_LIMITS.actor, { nonEmpty: true });
  if (RESERVED_KEYS.has(v)) throw fail('E_INVALID', `${field} cannot be ${JSON.stringify(v)}`, { field });
  return v;
}

/** Shape of a restore op's args sent from outside (undo writes trusted ones): named errors instead of a crash. */
function checkRestoreArgs(tl, args) {
  for (const coll of ['slots', 'vo_lines', 'views']) {
    if (args[coll] === undefined) continue;
    if (!isPlain(args[coll])) throw fail('E_INVALID', `restore args.${coll} must be an object`, { field: `args.${coll}` });
    for (const [id, v] of Object.entries(args[coll])) {
      if (coll === 'views' ? !isViewId(id) : !isId(id)) throw fail('E_INVALID', `restore args.${coll}: ${describe(id)} is not a valid id`, { field: `args.${coll}` });
      if (v !== null && !isPlain(v)) throw fail('E_INVALID', `restore args.${coll}.${id} must be an object or null`, { field: `args.${coll}` });
    }
  }
  if (args.key_order !== undefined) {
    const ok = isPlain(args.key_order) && Object.entries(args.key_order).every(([coll, ids]) => ['slots', 'vo_lines'].includes(coll) && Array.isArray(ids) && ids.every(isId));
    if (!ok) throw fail('E_INVALID', 'restore args.key_order must be {slots?: [ids], vo_lines?: [ids]}', { field: 'args.key_order' });
  }
  if (args.tracks !== undefined) {
    if (!isPlain(args.tracks)) throw fail('E_INVALID', 'restore args.tracks must be an object', { field: 'args.tracks' });
    for (const [trackId, change] of Object.entries(args.tracks)) {
      const track = tl.tracks.find((t) => t.id === trackId);
      if (!track) throw fail('E_NOT_FOUND', `restore: track ${describe(trackId)} not found`, { field: 'args.tracks' });
      if (!isPlain(change) || !isPlain(change.items)) throw fail('E_INVALID', `restore args.tracks.${trackId} must be {items: {id: item or null}, order?}`, { field: 'args.tracks' });
      for (const [id, v] of Object.entries(change.items)) {
        if (!isId(id) || (v !== null && !(isPlain(v) && v.id === id))) throw fail('E_INVALID', `restore args.tracks.${trackId}.items.${describe(id)} must be an item with that id, or null`, { field: 'args.tracks' });
      }
      if (change.order !== undefined) {
        if (!Array.isArray(change.order) || !change.order.every(isId)) throw fail('E_INVALID', `restore args.tracks.${trackId}.order must be a list of item ids`, { field: 'args.tracks' });
        const known = new Set([...track.items.map((i) => i.id), ...Object.keys(change.items)]);
        const gone = new Set(Object.entries(change.items).filter(([, v]) => v === null).map(([id]) => id));
        const bad = change.order.find((id) => !known.has(id) || gone.has(id));
        if (bad) throw fail('E_INVALID', `restore args.tracks.${trackId}.order names ${bad}, which would not exist`, { field: 'args.tracks' });
      }
    }
  }
  if (args.drop_tracks !== undefined && !(Array.isArray(args.drop_tracks) && args.drop_tracks.every(isId))) throw fail('E_INVALID', 'restore args.drop_tracks must be a list of track ids', { field: 'args.drop_tracks' });
  if (args.add_tracks !== undefined) {
    const ok = Array.isArray(args.add_tracks) && args.add_tracks.every((a) => isPlain(a) && Number.isInteger(a.at) && a.at >= 0 && isPlain(a.track) && isId(a.track.id) && Array.isArray(a.track.items));
    if (!ok) throw fail('E_INVALID', 'restore args.add_tracks must be a list of {at, track: {id, kind, items}}', { field: 'args.add_tracks' });
  }
  if (args.track_fields !== undefined) {
    if (!isPlain(args.track_fields)) throw fail('E_INVALID', 'restore args.track_fields must be an object', { field: 'args.track_fields' });
    for (const [trackId, fields] of Object.entries(args.track_fields)) {
      if (!tl.tracks.some((t) => t.id === trackId) && !(args.add_tracks ?? []).some((a) => a.track?.id === trackId)) throw fail('E_NOT_FOUND', `restore: track ${describe(trackId)} not found`, { field: 'args.track_fields' });
      if (!isPlain(fields) || Object.keys(fields).some((k) => k === 'items' || RESERVED_KEYS.has(k))) throw fail('E_INVALID', `restore args.track_fields.${trackId} must be an object of track fields (not items)`, { field: 'args.track_fields' });
    }
  }
  if (args.markers !== undefined && !Array.isArray(args.markers)) throw fail('E_INVALID', 'restore args.markers must be a list', { field: 'args.markers' });
  if (args.seen !== undefined && !isPlain(args.seen)) throw fail('E_INVALID', 'restore args.seen must be an object', { field: 'args.seen' });
  if (args.label !== undefined) assertText(args.label, 'restore args.label', TEXT_LIMITS.label);
}

/**
 * Check every argument an op reads, before it touches the timeline: ids against the id pattern, frames as whole numbers
 * in range, numbers finite and in range, text without control characters and not too long, sizes bounded. E_INVALID
 * names the field. Values the handler checks itself in more detail (verdict, hit, points, view) are left to it.
 */
function checkArgs(tl, op, args) {
  const a = `${op} args`;
  for (const f of ['slot', 'vo_line', 'candidate', 'before', 'track']) if (args[f] != null) assertId(args[f], `${a}.${f}`);
  if (args.id != null && !op.startsWith('view-')) assertId(args.id, `${a}.id`);
  for (const f of ['in_f', 'out_f', 'hold_f', 'start_f', 'end_f', 'at_f', 'dur_f']) if (args[f] != null) assertFrame(args[f], `${a}.${f}`);
  for (const f of ['item_id', 'cap_track']) if (args[f] != null) assertId(args[f], `${a}.${f}`);
  if (args.by_f !== undefined) assertFrame(args.by_f, `${a}.by_f`, { min: -MAX_FRAME });
  if (args.rev !== undefined) assertFrame(args.rev, `${a}.rev`, { max: MAX_REV });
  if (args.speed !== undefined) assertNumber(args.speed, `${a}.speed`, 0.01, 100);
  if (args.gain !== undefined) assertNumber(args.gain, `${a}.gain`, 0, 100);
  if (args.gain_db !== undefined) assertNumber(args.gain_db, `${a}.gain_db`, -60, 24);
  for (const f of ['enabled', 'ripple']) if (args[f] !== undefined) assertBool(args[f], `${a}.${f}`);
  if (args.has_audio != null) assertBool(args.has_audio, `${a}.has_audio`);
  if (args.text !== undefined) assertText(args.text, `${a}.text`, TEXT_LIMITS.text, { multiline: true });
  if (args.note !== undefined) assertText(args.note, `${a}.note`, TEXT_LIMITS.note, { multiline: true });
  if (args.label != null) assertText(args.label, `${a}.label`, TEXT_LIMITS.label);
  if (args.color != null) assertText(args.color, `${a}.color`, TEXT_LIMITS.color);
  if (args.kind != null) assertText(args.kind, `${a}.kind`, TEXT_LIMITS.kind);
  if (args.file != null) assertText(args.file, `${a}.file`, 1024);
  if (args.page_hash != null && typeof args.page_hash !== 'string') throw fail('E_INVALID', `${a}.page_hash must be a hex hash`, { field: `${a}.page_hash` });
  if (args.actor !== undefined) assertActor(args.actor, `${a}.actor`);
  if (args.tags !== undefined) {
    if (!Array.isArray(args.tags) || args.tags.length > 20) throw fail('E_INVALID', `${a}.tags must be a list of at most 20 tags`, { field: `${a}.tags` });
    args.tags.forEach((t, i) => assertText(t, `${a}.tags[${i}]`, TEXT_LIMITS.tag));
  }
  if (args.marks !== undefined) {
    if (!Array.isArray(args.marks) || args.marks.length > 500) throw fail('E_INVALID', `${a}.marks must be a list of at most 500 marks`, { field: `${a}.marks` });
    if (!args.marks.every(isPlain)) throw fail('E_INVALID', `${a}.marks must hold objects`, { field: `${a}.marks` });
  }
  for (const f of ['marks', 'provenance', 'item', 'view', 'patch', 'hit', 'captions']) if (args[f] != null) assertJsonSize(args[f], `${a}.${f}`, ARG_JSON_MAX);
  if (op === 'restore') checkRestoreArgs(tl, args);
  if (op === 'insert' && args.item === undefined) checkSpec(op, args, SOURCE_SPEC);
  else if (Object.hasOwn(SPECS, op)) checkSpec(op, args, SPECS[op]);
}

/**
 * Apply one op without touching the input. Throws an Error with .code on refusal (E_NO_ROOM: the narration has no
 * room left). Every op but `restore` (undo, exact by construction) ends with settleVo; `vo_moved` lists the lines
 * settle moved ([{line, by_f, late_f}], present only when it moved something). Arguments are checked first
 * (checkArgs); an unexpected error inside an op becomes E_INVALID with internal: true, so no input can crash a caller.
 */
/** Items an op placed by hand, so the VO settle does not re-anchor them (captions of narrated lines). */
function fixedBy(tl, op, args) {
  let ids = null;
  if (op === 'move' && args.id != null) ids = [args.id];
  if (op === 'trim_edge' && args.item != null) ids = [args.item];
  if (op === 'roll' && args.left != null) ids = [args.left, args.right];
  if (op === 'trim' && args.id != null) ids = tl.tracks.some((t) => t.kind === 'captions' && t.items.some((c) => c.id === args.id)) ? [args.id] : [];
  if (!ids) return null;
  // a narration item trimmed at its edges: the words stay put, so its line's captions were placed by the op (trimVo)
  const voIds = op === 'trim' ? [args.id] : ids;
  const lines = new Set(tl.tracks.filter(isDialogue).flatMap((t) => t.items.filter((i) => voIds.includes(i.id)).map(lineOf)));
  lines.delete(null);
  if (lines.size) ids.push(...tl.tracks.filter((t) => t.kind === 'captions').flatMap((t) => t.items.filter((c) => lines.has(c.line)).map((c) => c.id)));
  return ids.length ? new Set(ids) : null;
}

export function apply(timeline, { op, args = {}, actor = 'agent' }) {
  const handler = typeof op === 'string' && Object.hasOwn(HANDLERS, op) ? HANDLERS[op] : null;
  if (!handler) throw fail('E_INVALID', `unknown op ${describe(op)}`);
  if (!isPlain(args)) throw fail('E_INVALID', `${op} args must be an object`, { field: 'args' });
  assertActor(actor);
  try {
    checkArgs(timeline, op, args);
    const next = clone(timeline);
    handler(next, args, actor);
    let moved = [];
    if (op !== 'restore') {
      moved = settleVo(next, timeline, { fixed: fixedBy(timeline, op, args) });
      checkVoRoom(next, timeline, { op, args });
      clampGainPoints(next);
      clampFades(next);
    }
    const { ok, errors } = validate(next);
    if (!ok) throw fail('E_INVALID', errors[0], { errors });
    return { timeline: next, inverse: inverseOf(timeline, next), ...(moved.length ? { vo_moved: moved } : {}) };
  } catch (e) {
    if (typeof e?.code === 'string' && e.code.startsWith('E_')) throw e;
    throw fail('E_INVALID', `${op} could not be applied to these arguments (${e?.message ?? e})`, { internal: true });
  }
}

/** The trim args that make V1 item `it` last `d` frames from its end edge: frozen frames go first, then picture. */
function endTrimArgs(it, d) {
  const hold = it.hold_f ?? 0;
  const moving = it.dur_f - hold;
  if (d >= moving) return { id: it.id, hold_f: d - moving };
  return { id: it.id, out_f: it.src_in_f + Math.max(1, Math.round(d * (it.speed || 1))), hold_f: 0 };
}

/** True when V1 item `item` belongs to a locked slot or VO line (trims are refused, read-only ranges still answer). */
const isLockedItem = (tl, item) => Boolean(tl.slots[item.slot]?.locked || tl.vo_lines[item.vo_line ?? item.line]?.locked);

/** A copy of `tl` with the slot and VO line of `item` unlocked: read-only range questions on a locked shot. */
function unlockedFor(tl, item) {
  const out = clone(tl);
  for (const [coll, key] of [['slots', item.slot], ['vo_lines', item.vo_line ?? item.line]]) {
    if (key != null && Object.hasOwn(out[coll], key)) delete out[coll][key].locked;
  }
  return out;
}

/**
 * The shortest dur_f V1 item `id` can take (end-edge trim, the real op on a clone, binary search) before a trim is
 * refused: by the narration (E_NO_ROOM) or by any other check (its message is the why). Returns {min_dur_f, why,
 * vo_push: [{line, by_f, late_f}] at that floor, locked}; min_dur_f = 1 and why = '' when nothing stops it. A locked shot
 * answers too (computed as if unlocked, locked: true): it is a question, not a trim.
 */
export function voFloor(tl, id) {
  const { track, item: it } = findItem(tl, id);
  if (track.id !== 'V1' || !Number.isInteger(it.src_in_f)) throw fail('E_INVALID', `${id} is not a V1 clip`);
  const locked = isLockedItem(tl, it);
  const base = locked ? unlockedFor(tl, it) : tl;
  const waiting = (moved) => moved.filter((m) => m.late_f > 0);
  const tryDur = (d) => {
    try {
      const r = apply(base, { op: 'trim', args: endTrimArgs(it, d) });
      const now = r.timeline.tracks.find((t) => t.id === 'V1').items.find((i) => i.id === id);
      return { ok: true, dur: now.dur_f, moved: r.vo_moved ?? [] };
    } catch (e) {
      if (!e.code) throw e; // a bug, not a refusal
      return { ok: false, err: e }; // E_NO_ROOM, or another check refused this length: the floor is above it
    }
  };
  const first = tryDur(1);
  if (first.ok) return { min_dur_f: first.dur, why: '', vo_push: waiting(first.moved), locked };
  let lo = 1; // fails
  let hi = it.dur_f; // the current length is always fine (no change)
  let err = first.err;
  let best = { ok: true, dur: it.dur_f, moved: [] };
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const r = tryDur(mid);
    if (r.ok) [hi, best] = [mid, r];
    else [lo, err] = [mid, r.err];
  }
  return { min_dur_f: best.dur, why: err.message, vo_push: waiting(best.moved), locked };
}

/**
 * Everything that limits a trim of V1 item `id`: {id, slot, dur_f, min_dur_f, max_dur_f?, why, vo_push, slip, locked}.
 * min = the 2 s floor (or the current length when already shorter) and the narration floor, whichever is longer;
 * max = the end of the take, when its length is known (extending the end, frozen frames kept). A locked shot answers
 * as if unlocked, with locked: true (the Director shows the range but a trim is still refused).
 */
export function trimRangeOf(tl, id) {
  const { track, item: it } = findItem(tl, id);
  if (track.id !== 'V1' || !Number.isInteger(it.src_in_f)) throw fail('E_INVALID', `${id} is not a V1 clip`);
  const twoSec = Math.min(it.dur_f, Math.round(2 * tl.fps));
  const vo = voFloor(tl, id);
  const base = vo.locked ? unlockedFor(tl, it) : tl;
  const out = { id, slot: it.slot ?? null, dur_f: it.dur_f };
  if (vo.min_dur_f > twoSec) Object.assign(out, { min_dur_f: vo.min_dur_f, why: vo.why, vo_push: vo.vo_push });
  else {
    let push = [];
    try {
      push = (apply(base, { op: 'trim', args: endTrimArgs(it, twoSec) }).vo_moved ?? []).filter((m) => m.late_f > 0);
    } catch {
      /* another limit: nothing to report */
    }
    Object.assign(out, { min_dur_f: twoSec, why: 'Clips stay at least 2 s', vo_push: push });
  }
  const slot = tl.slots[it.slot];
  const len = slot?.candidates?.[slot.active]?.dur_f;
  if (Number.isInteger(len)) out.max_dur_f = Math.max(it.dur_f, durationOf({ ...it, src_out_f: Math.max(len, it.src_out_f) }));
  const slip = slipRangeOf(tl, id);
  out.slip = { earlier_f: slip.earlier_f, later_f: slip.later_f };
  out.locked = vo.locked;
  return out;
}

/**
 * What a log line changed, as keys, read from its inverse: slot:<id>, vo:<id>, item:<id>, order:<track>, track:<id>,
 * trackfield:<id>, markers, view:<id>. Per-actor undo compares these between the line it undoes and later lines.
 */
export function touchedKeys(line) {
  const a = line?.inverse?.args ?? {};
  const keys = new Set();
  for (const id of Object.keys(a.slots ?? {})) keys.add(`slot:${id}`);
  for (const id of Object.keys(a.vo_lines ?? {})) keys.add(`vo:${id}`);
  for (const [t, c] of Object.entries(a.tracks ?? {})) {
    for (const id of Object.keys(c?.items ?? {})) keys.add(`item:${id}`);
    if (c?.order) keys.add(`order:${t}`);
  }
  for (const id of a.drop_tracks ?? []) keys.add(`track:${id}`);
  for (const x of a.add_tracks ?? []) keys.add(`track:${x.track?.id}`);
  for (const id of Object.keys(a.track_fields ?? {})) keys.add(`trackfield:${id}`);
  if (a.markers) keys.add('markers');
  for (const id of Object.keys(a.views ?? {})) keys.add(`view:${id}`);
  return keys;
}
