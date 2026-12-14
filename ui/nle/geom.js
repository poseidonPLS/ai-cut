// Cut.app timeline geometry: frames <-> pixels, zoom, snapping, track order, edit points, timecode.
// Pure functions (no DOM), so Node tests import this file directly (test/nle-geom.test.mjs).

export const MIN_PPF = 0.02; // pixels per frame, zoomed all the way out
export const MAX_PPF = 32; // zoomed all the way in (a frame is 32 px)
export const ZOOM_STEP = 1.5;
export const SNAP_PX = 8;
export const EDGE_PX = 6; // grab distance for clip edges

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const itemEnd = (i) => i.start_f + i.dur_f;

export const fToX = (f, ppf) => f * ppf;
export const xToF = (x, ppf) => Math.max(0, Math.round(x / ppf));
export const clampZoom = (ppf) => clamp(Number.isFinite(ppf) ? ppf : 1, MIN_PPF, MAX_PPF);
export const zoomIn = (ppf) => clampZoom(ppf * ZOOM_STEP);
export const zoomOut = (ppf) => clampZoom(ppf / ZOOM_STEP);
/** Zoom that shows totalF frames in widthPx (with a little room at the end). */
export const fitZoom = (totalF, widthPx) => clampZoom((Math.max(100, widthPx) - 48) / Math.max(1, totalF));

/** Last frame of the cut over every track. */
export const totalOf = (tl) => Math.max(1, ...((tl?.tracks ?? []).flatMap((t) => t.items.map(itemEnd))));

// ---- timecode (Final Cut style HH:MM:SS:FF) ----

export function tc(f, fps) {
  const r = Math.max(1, Math.round(fps || 24));
  const n = Math.max(0, Math.round(f || 0));
  const ff = n % r;
  const s = Math.floor(n / r);
  const p2 = (v) => String(v).padStart(2, '0');
  return `${p2(Math.floor(s / 3600))}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}:${p2(ff)}`;
}

/** "HH:MM:SS:FF", "MM:SS:FF", "SS:FF", "+12" (frames from `from`), "-1:00" or a plain frame count -> frames, or null. */
export function parseTc(text, fps, from = 0) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const r = Math.max(1, Math.round(fps || 24));
  const sign = t[0] === '+' ? 1 : t[0] === '-' ? -1 : 0;
  const body = sign ? t.slice(1) : t;
  if (!/^\d+([:;.]\d+){0,3}$/.test(body)) return null;
  const parts = body.split(/[:;.]/).map(Number);
  let f;
  if (parts.length === 1) f = parts[0];
  else {
    const ff = parts.pop();
    const [s = 0, m = 0, h = 0] = parts.reverse();
    f = ((h * 60 + m) * 60 + s) * r + ff;
  }
  return sign ? Math.max(0, from + sign * f) : f;
}

// ---- tracks ----

const overlayNum = (t) => Number(/^V(\d+)$/.exec(t.id)?.[1] ?? 0);
export const isV1 = (t) => t?.id === 'V1';
export const isDialogue = (t) => t?.kind === 'audio' && t.role === 'dialogue';
export const isMusic = (t) => t?.kind === 'audio' && t.role === 'music';
export const isPictureTrack = (t) => t?.kind === 'video' || t?.kind === 'gfx';

/** Final Cut order, top to bottom: overlays and graphics (highest first), V1, captions, VO, music, other sound. */
export function trackOrder(tl) {
  const tracks = tl?.tracks ?? [];
  const rank = (t) => {
    if (isV1(t)) return 3000;
    if (t.kind === 'video') return 2000 + (100 - overlayNum(t)); // V9 on top
    if (t.kind === 'gfx') return 1000;
    if (t.kind === 'captions') return 4000;
    if (isDialogue(t)) return 5000;
    if (isMusic(t)) return 6000;
    return 7000;
  };
  return tracks
    .map((t, i) => ({ t, i, r: rank(t) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map(({ t }) => t);
}

export const TRACK_H = { V1: 64, video: 44, gfx: 40, captions: 26, dialogue: 40, music: 40, audio: 36 };
export function trackHeight(t) {
  if (isV1(t)) return TRACK_H.V1;
  if (t.kind === 'video') return TRACK_H.video;
  if (t.kind === 'gfx') return TRACK_H.gfx;
  if (t.kind === 'captions') return TRACK_H.captions;
  if (isDialogue(t)) return TRACK_H.dialogue;
  if (isMusic(t)) return TRACK_H.music;
  return TRACK_H.audio;
}

/** Plain track name for the header. */
export function trackLabel(t) {
  if (isV1(t)) return 'V1 Storyline';
  if (t.kind === 'video') return `${t.id} Overlay`;
  if (t.kind === 'gfx') return `${t.id} Graphics`;
  if (t.kind === 'captions') return 'Captions';
  if (isDialogue(t)) return 'Narration';
  if (isMusic(t)) return 'Music';
  return `${t.id} Sound`;
}

/** {track, item} for an id, or null. */
export function findItem(tl, id) {
  for (const t of tl?.tracks ?? []) {
    const item = t.items.find((i) => i.id === id);
    if (item) return { track: t, item };
  }
  return null;
}

export const v1Items = (tl) => [...((tl?.tracks ?? []).find(isV1)?.items ?? [])].sort((a, b) => a.start_f - b.start_f);

/** The item of `track` that holds frame f (start inclusive, end exclusive), or null. */
export const itemAtF = (track, f) => track?.items.find((i) => i.start_f <= f && f < itemEnd(i)) ?? null;

// ---- edit points, snapping ----

/** Sorted unique frames where something starts or ends on any track, plus markers and extra frames. */
export function editPoints(tl, { exclude = [], extra = [] } = {}) {
  const skip = new Set(exclude);
  const set = new Set([0, ...extra.filter(Number.isFinite)]);
  for (const t of tl?.tracks ?? []) {
    for (const i of t.items) {
      if (skip.has(i.id)) continue;
      set.add(i.start_f);
      set.add(itemEnd(i));
    }
  }
  for (const m of tl?.markers ?? []) if (Number.isFinite(m.at_f)) set.add(m.at_f);
  return [...set].sort((a, b) => a - b);
}

/** Snap f to the nearest point within thresholdPx; returns {f, snapped, to}. */
export function snapFrame(f, points, ppf, thresholdPx = SNAP_PX) {
  let best = null;
  let bestD = Infinity;
  for (const p of points) {
    const d = Math.abs(p - f);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  if (best != null && bestD * ppf <= thresholdPx) return { f: best, snapped: true, to: best };
  return { f, snapped: false, to: null };
}

/** V1 cut points (starts and the last end), sorted. */
export function v1Edits(tl) {
  const set = new Set();
  for (const i of v1Items(tl)) {
    set.add(i.start_f);
    set.add(itemEnd(i));
  }
  return [...set].sort((a, b) => a - b);
}
export const prevEdit = (tl, f) => [...v1Edits(tl)].reverse().find((p) => p < f) ?? 0;
export const nextEdit = (tl, f) => v1Edits(tl).find((p) => p > f) ?? totalOf(tl);

// ---- hit testing ----

/** 'in' | 'out' | null: which edge of `item` the lane x (px) is near. Narrow clips: the nearer edge wins. */
export function hitEdge(item, x, ppf, tol = EDGE_PX) {
  const a = fToX(item.start_f, ppf);
  const b = fToX(itemEnd(item), ppf);
  const t = Math.min(tol, Math.max(2, (b - a) / 4));
  if (Math.abs(x - a) <= t && x - a <= (b - a) / 2) return 'in';
  if (Math.abs(x - b) <= t) return 'out';
  return null;
}

/** For the trim tool on V1: the clip that meets `item` at that edge (a roll needs one), or null. */
export function neighbourAt(tl, item, edge) {
  const v1 = v1Items(tl);
  if (edge === 'out') return v1.find((i) => i.start_f === itemEnd(item) && i.id !== item.id) ?? null;
  return v1.find((i) => itemEnd(i) === item.start_f && i.id !== item.id) ?? null;
}

/** Any track: the item of the same track that meets `item` at that edge, or null. */
export function trackNeighbour(track, item, edge) {
  const items = track?.items ?? [];
  if (edge === 'out') return items.find((i) => i.start_f === itemEnd(item) && i.id !== item.id) ?? null;
  return items.find((i) => itemEnd(i) === item.start_f && i.id !== item.id) ?? null;
}

/** Any track: the free room around `item` on its own track, {before, after} in frames (after is null at the end; 0 on a side that already overlaps). */
export function trackRoom(track, item) {
  let before = item.start_f;
  let after = null;
  for (const o of track?.items ?? []) {
    if (o.id === item.id) continue;
    if (itemEnd(o) <= item.start_f) before = Math.min(before, item.start_f - itemEnd(o));
    else if (o.start_f >= itemEnd(item)) after = after == null ? o.start_f - itemEnd(item) : Math.min(after, o.start_f - itemEnd(item));
    else if (o.start_f < item.start_f) before = 0; // already overlaps (an imported crossfade): no growing into it
    else after = 0;
  }
  return { before, after };
}

/**
 * Where a dragged V1 clip lands: the id of the V1 clip it will sit before (null = the end), from the frame under the
 * pointer. Dropping on its own place answers {same: true}.
 */
export function reorderTarget(tl, draggedId, f) {
  const v1 = v1Items(tl);
  const others = v1.filter((i) => i.id !== draggedId);
  let before = null;
  for (const i of others) {
    if (f < i.start_f + i.dur_f / 2) {
      before = i.id;
      break;
    }
  }
  const at = v1.findIndex((i) => i.id === draggedId);
  const nextId = v1[at + 1]?.id ?? null;
  return { before, same: before === nextId, at_f: before ? v1.find((i) => i.id === before).start_f : totalOf({ tracks: [{ items: v1 }] }) };
}

/**
 * Live ripple ghost while an edge of a V1 clip is dragged: the clip's new start/length and how far everything after
 * its old end moves. edge 'out': later items move by newDur - oldDur; edge 'in' (ripple): the start stays put on the
 * timeline, the content changes, later items move by the same amount.
 */
export function rippleGhost(item, newDur) {
  const delta = newDur - item.dur_f;
  return { start_f: item.start_f, dur_f: newDur, shiftFrom: itemEnd(item), shift: delta };
}

// ---- preview file <-> timeline (plain browsers play the rendered preview, which may lag a rev behind) ----

/** Map a frame of the preview file to the timeline using the preview manifest items (id, start_f, dur_f). */
export function previewToTimeline(pf, manifestItems, tl, stale) {
  if (!stale) return pf;
  const m = manifestItems.find((i) => pf >= i.start_f && pf < i.start_f + i.dur_f);
  const t = m && findItem(tl, m.id)?.item;
  return t ? t.start_f + clamp(pf - m.start_f, 0, t.dur_f - 1) : pf;
}
export function timelineToPreview(tf, manifestItems, tl, stale) {
  if (!stale) return tf;
  const t = itemAtF((tl?.tracks ?? []).find(isV1), tf);
  const m = t && manifestItems.find((i) => i.id === t.id);
  return m ? m.start_f + clamp(tf - t.start_f, 0, m.dur_f - 1) : tf;
}

/** Ruler ticks for the visible range: {major: [frames], minor: [frames], label(f)} with major ticks >= 80 px apart. */
export function rulerTicks(f0, f1, ppf, fps) {
  const r = Math.max(1, Math.round(fps || 24));
  const steps = [1, 2, 5, 10, r / 2, r, 2 * r, 5 * r, 10 * r, 15 * r, 30 * r, 60 * r, 120 * r, 300 * r, 600 * r, 1800 * r];
  const major = steps.find((s) => s * ppf >= 80) ?? steps.at(-1);
  const minor = steps.slice().reverse().find((s) => s < major && s * ppf >= 10 && major % s === 0) ?? null;
  const out = { major: [], minor: [], step: major };
  const start = Math.max(0, Math.floor(f0 / major) * major);
  for (let f = start; f <= f1; f += major) out.major.push(f);
  if (minor) for (let f = Math.max(0, Math.floor(f0 / minor) * minor); f <= f1; f += minor) if (f % major) out.minor.push(f);
  return out;
}
