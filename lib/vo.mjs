// ai-cut VO re-timing (docs/DESIGN.md "VO re-timing contract"): narration lines never collide, a line with no room waits
// (late_f), an edit that leaves no room at all is refused (E_NO_ROOM). Pure helpers used by ops.mjs apply().

import { fail } from './schema.mjs';

export const isDialogue = (track) => track.kind === 'audio' && track.role === 'dialogue';
export const lineOf = (item) => item.line ?? item.vo_line ?? null;
const lateOf = (item) => item.late_f ?? 0;
const end = (i) => i.start_f + i.dur_f;

/** MIN_GAP_F: the gap a waiting line keeps after the one before it, round(0.15 s). */
export const minGapF = (fps) => Math.round(0.15 * fps);

/** Narration line -> how many frames its VO item sits after its home (only lines that wait). */
export function lateByLine(tl) {
  const out = new Map();
  for (const track of tl.tracks) {
    if (!isDialogue(track)) continue;
    for (const it of track.items) if (lateOf(it) > 0 && lineOf(it) != null) out.set(lineOf(it), lateOf(it));
  }
  return out;
}

/**
 * Where an item belongs in the picture: its start, less the wait of its narration line for VO items and the captions
 * of a waiting line. Ops use it to decide which shot an item travels with, so a waiting line keeps its home shot.
 * `late` = lateByLine(tl), computed once per op.
 */
export function anchorOf(track, item, late) {
  if (!late.size) return item.start_f;
  if (isDialogue(track) || track.kind === 'captions') return item.start_f - (late.get(lineOf(item)) ?? 0);
  return item.start_f;
}

/** Items in home order (start_f - late_f); ties go by `rank` (their order before the op), then their order in the track. */
function byHome(items, rank = null) {
  const r = (it) => rank?.get(it.id) ?? Number.MAX_SAFE_INTEGER;
  return items
    .map((it, k) => ({ it, k }))
    .sort((a, b) => a.it.start_f - lateOf(a.it) - (b.it.start_f - lateOf(b.it)) || r(a.it) - r(b.it) || a.k - b.k)
    .map((x) => x.it);
}

/** Imported float times that place an item (lib/ops.mjs keeps them while an item is only shifted). */
const LEGACY_TIMES = ['start', 'a', 'z'];

/**
 * Move `item` by `delta` frames IN PLACE. Its imported float times (legacy.start of clips, graphics and VO, legacy.a / .z
 * of captions) move by exactly delta / fps, so the sub-frame offsets the importer kept survive a ripple and the compiler
 * keeps using them (cutlib.secs uses a legacy float only while it still rounds to the frame field).
 */
export function moveBy(item, delta, fps) {
  if (!delta) return;
  item.start_f += delta;
  const lg = item.legacy;
  if (!lg || typeof lg !== 'object' || !(fps > 0)) return;
  for (const k of LEGACY_TIMES) if (typeof lg[k] === 'number') lg[k] += delta / fps;
}

/**
 * Settle every dialogue track IN PLACE after an op: per track, lines in home order,
 * start = max(home, prevEnd + gap), gap = min(MIN_GAP_F, the pair's gap before the op) (MIN_GAP_F when they were
 * not neighbours). The before gap is measured between the lines as they sat (start to end), so an imported overlap
 * is kept and never made worse. Then every caption of a narrated line goes back to the same offset from its VO item
 * as before the op (anchorCaptions; `fixed` = caption ids the op placed by hand). Returns [{line, by_f, late_f}].
 */
export function settleVo(tl, before, { fixed = null } = {}) {
  const gapMax = minGapF(tl.fps);
  const moved = [];
  healCaptions(tl);
  for (const track of tl.tracks) {
    if (!isDialogue(track)) continue;
    const old = before?.tracks?.find((t) => t.id === track.id);
    const gapBefore = new Map();
    const rank = new Map();
    if (old) {
      const o = byHome(old.items);
      o.forEach((it, k) => rank.set(it.id, k));
      for (let k = 1; k < o.length; k++) gapBefore.set(`${o[k - 1].id}\0${o[k].id}`, o[k].start_f - end(o[k - 1]));
    }
    let prev = null;
    for (const it of byHome(track.items, rank)) {
      const home = it.start_f - lateOf(it);
      let start = home;
      if (prev) {
        // two pieces of one line (a narration blade, 8 Dec 2026) may keep playing back to back: no gap is forced
        const known = gapBefore.get(`${prev.id}\0${it.id}`) ?? (lineOf(prev) != null && lineOf(prev) === lineOf(it) ? Math.max(0, it.start_f - end(prev)) : gapMax);
        start = Math.max(home, end(prev) + Math.min(gapMax, known));
      }
      const by = start - it.start_f;
      const late = start - home;
      const line = lineOf(it);
      if (by) {
        moveBy(it, by, tl.fps);
        moved.push({ line: line ?? it.id, by_f: by, late_f: late });
      }
      if (late > 0) {
        if (it.late_f !== late) it.late_f = late;
      } else if ('late_f' in it) delete it.late_f;
      prev = it;
    }
  }
  if (before) anchorCaptions(tl, before, fixed);
  cutCaptions(tl);
  return moved;
}

/**
 * The VO item (of one line, sorted by start) a caption starting at `at` belongs to: the one whose span holds `at`
 * (the later one when two do), else the one whose start is nearest (ties: the earlier one).
 */
function ownerOf(list, at) {
  const holding = list.findLast((o) => o.start_f <= at && at < end(o));
  if (holding) return holding;
  return list.reduce((best, o) => (Math.abs(o.start_f - at) < Math.abs(best.start_f - at) ? o : best));
}

/**
 * The one place where captions of narrated lines are placed (Trial follow-up, 7 Dec 2026): a caption whose line had a
 * VO item before the op keeps the offset it had from that VO item (ownerOf: the item of its line whose span holds it, else the
 * nearest), whatever the op and the VO settle did to either. Captions the op placed by hand (`fixed`),
 * captions new in this op, and captions whose VO item is gone are left where the op put them. Clip-sound captions
 * (no VO item) are not touched: they follow the picture (ops.mjs followPicture).
 */
export function anchorCaptions(tl, before, fixed = null) {
  const owners = new Map(); // line -> its VO items before the op, by start
  for (const track of before.tracks) {
    if (!isDialogue(track)) continue;
    for (const it of track.items) {
      const line = lineOf(it);
      if (line == null) continue;
      if (!owners.has(line)) owners.set(line, []);
      owners.get(line).push(it);
    }
  }
  if (!owners.size) return;
  for (const list of owners.values()) list.sort((a, b) => a.start_f - b.start_f);
  const voNow = new Map(tl.tracks.filter(isDialogue).flatMap((t) => t.items.map((i) => [i.id, i])));
  for (const track of tl.tracks) {
    if (track.kind !== 'captions') continue;
    const old = before.tracks.find((t) => t.id === track.id);
    if (!old) continue;
    const was = new Map(old.items.map((c) => [c.id, c]));
    let changed = false;
    for (const cap of track.items) {
      const w = was.get(cap.id);
      const list = w ? owners.get(w.line) : null;
      if (!list || fixed?.has(cap.id)) continue;
      const owner = ownerOf(list, w.start_f);
      const now = voNow.get(owner.id);
      if (!now) continue;
      const want = Math.max(0, now.start_f + (w.start_f - owner.start_f));
      if (want !== cap.start_f) {
        moveBy(cap, want - cap.start_f, tl.fps);
        changed = true;
      }
    }
    if (changed) track.items.sort((a, b) => a.start_f - b.start_f);
  }
}

/** Captions never shortened below this by cutCaptions: an overlap that would need more is left for lint. */
export const CAPTION_MIN_F = 12;

/** Undo every caption cut (dur_f + cut_f) so each settle pass starts from the captions' own lengths. */
function healCaptions(tl) {
  for (const track of tl.tracks) {
    if (track.kind !== 'captions') continue;
    for (const cap of track.items) {
      if (!Object.hasOwn(cap, 'cut_f')) continue;
      cap.dur_f += cap.cut_f;
      delete cap.cut_f;
    }
  }
}

/**
 * Two captions at the same pos never run into each other (Trial follow-up, 7 Dec 2026; before, only next to a waiting
 * line): the earlier one ends where the later one starts. The frames removed are kept in cut_f, so healCaptions gives
 * them back on the next pass (the line went home, the shot got longer again). Never below CAPTION_MIN_F frames: then
 * the overlap stays for lint, except for a caption whose speech was trimmed away (an on-camera line whose clip no
 * longer reaches it, pulled back to the clip's new end): that one is hidden (dur_f 0, all frames in cut_f; it shows
 * again once nothing at its pos starts on top of it; undo restores it exactly). A cut that does not overlap anything (a
 * healthy cut) changes nothing.
 */
function cutCaptions(tl) {
  const voLines = new Set(tl.tracks.filter(isDialogue).flatMap((t) => t.items.map(lineOf)));
  const v1 = tl.tracks.find((t) => t.id === 'V1')?.items ?? [];
  /** An on-camera line's caption that starts at or after the end of every V1 clip of its line: its speech is gone. */
  const gone = (cap) => {
    if (cap.line == null || voLines.has(cap.line)) return false;
    const clips = v1.filter((i) => lineOf(i) === cap.line);
    return clips.length > 0 && clips.every((i) => end(i) <= cap.start_f);
  };
  for (const track of tl.tracks) {
    if (track.kind !== 'captions') continue;
    const byPos = new Map();
    for (const cap of track.items) {
      if (!(cap.dur_f > 0)) continue;
      const pos = cap.pos ?? 'bottom';
      if (!byPos.has(pos)) byPos.set(pos, []);
      byPos.get(pos).push(cap);
    }
    for (const all of byPos.values()) {
      const isGone = new Map(all.map((c) => [c, gone(c)]));
      all.sort((x, y) => x.start_f - y.start_f || isGone.get(y) - isGone.get(x)); // at one frame, the gone one first
      // 1. hide gone captions that would be left under the floor, against the next caption still shown; a hidden one
      //    drops out of the list, so go round again until nothing more hides
      for (let hid = true; hid;) {
        hid = false;
        const caps = all.filter((c) => c.dur_f > 0);
        for (let i = 0; i + 1 < caps.length; i++) {
          const cap = caps[i];
          const next = caps[i + 1];
          if (!isGone.get(cap) || next.start_f >= end(cap) || next.start_f - cap.start_f >= CAPTION_MIN_F) continue;
          cap.cut_f = cap.dur_f;
          cap.dur_f = 0;
          hid = true;
        }
      }
      // 2. each shown caption ends where the next shown one starts (never under the floor)
      const caps = all.filter((c) => c.dur_f > 0);
      for (let i = 0; i + 1 < caps.length; i++) {
        const cap = caps[i];
        const next = caps[i + 1]; // sorted: the first shown caption starting at or after this one
        if (next.start_f >= end(cap)) continue;
        const dur = next.start_f - cap.start_f;
        if (dur < CAPTION_MIN_F) continue;
        cap.cut_f = cap.dur_f - dur;
        cap.dur_f = dur;
      }
    }
  }
}

const overlap = (a, b) => Math.max(0, Math.min(end(a), end(b)) - Math.max(a.start_f, b.start_f));

/** V1 clips that carry their own voice: sound on, line with captions, no VO item for that line. */
function talkingClips(tl) {
  const voLines = new Set(tl.tracks.filter(isDialogue).flatMap((t) => t.items.map(lineOf)));
  const capLines = new Set(tl.tracks.filter((t) => t.kind === 'captions').flatMap((t) => t.items.map((c) => c.line)));
  const v1 = tl.tracks.find((t) => t.id === 'V1')?.items ?? [];
  return v1.filter((i) => {
    const line = lineOf(i);
    return i.audio?.enabled !== false && line != null && capLines.has(line) && !voLines.has(line);
  });
}

const v1EndOf = (tl) => Math.max(0, ...(tl.tracks.find((t) => t.id === 'V1')?.items ?? []).map(end));

/** The clip being shortened by a trim / speed op, for the refusal message; null for other ops. */
function shortened(tl, before, op) {
  if (op?.op !== 'trim' && op?.op !== 'set-speed') return null;
  const now = tl.tracks.find((t) => t.id === 'V1')?.items.find((i) => i.id === op.args?.id);
  const was = before.tracks.find((t) => t.id === 'V1')?.items.find((i) => i.id === op.args?.id);
  return now && was && now.dur_f < was.dur_f ? now : null;
}

/**
 * Refuse (E_NO_ROOM) when a VO line, compared with `before`, newly overlaps or overlaps more (a) a talking clip or
 * (b) the end of V1. Plain message naming the shot and the line.
 */
export function checkVoRoom(tl, before, op) {
  const beforeItems = new Map(before.tracks.flatMap((t) => t.items.map((i) => [i.id, i])));
  const talking = talkingClips(tl);
  const v1End = v1EndOf(tl);
  const v1EndBefore = v1EndOf(before);
  let hit = null;
  for (const track of tl.tracks) {
    if (!isDialogue(track) || hit) continue;
    for (const vo of [...track.items].sort((a, b) => a.start_f - b.start_f)) {
      const was = beforeItems.get(vo.id);
      for (const clip of talking) {
        const now = overlap(vo, clip);
        if (!now) continue;
        const clipWas = beforeItems.get(clip.id);
        const then = was && clipWas ? overlap(was, clipWas) : 0;
        if (now > then) {
          hit = { vo, into: `${clip.slot ?? clip.id}, which has its own sound` };
          break;
        }
      }
      if (hit) break;
      const past = end(vo) - v1End;
      const pastBefore = was ? end(was) - v1EndBefore : 0;
      if (past > 0 && past > pastBefore) {
        hit = { vo, into: null };
        break;
      }
    }
  }
  if (!hit) return;
  const line = lineOf(hit.vo) ?? hit.vo.id;
  const clash = hit.into ? `line ${line} would run into ${hit.into}` : `line ${line} would run past the end of the picture`;
  const shot = shortened(tl, before, op);
  const after = shot && hit.vo.start_f - lateOf(hit.vo) >= end(shot);
  const message = shot
    ? `${shot.slot ?? shot.id} cannot be that short: the narration ${after ? 'after it ' : ''}has no room (${clash})`
    : `That change leaves the narration no room (${clash})`;
  throw fail('E_NO_ROOM', message, { line, shot: shot?.id ?? null });
}
