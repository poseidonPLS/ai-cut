// ai-cut P4 views (docs/DESIGN.md "P4 contract"): Shorts and dubs cut from the main timeline. Pure helpers shared by lint,
// the CLI, the MCP server and the daemon routes. A view names V1 item ids, so trims and reorders follow by themselves.

import fs from 'node:fs';
import { fail, isId, isViewId, SHORT_LIMITS, VIEW_COLOURS } from './schema.mjs';

const end = (i) => i.start_f + i.dur_f;
const v1Of = (tl) => tl.tracks.find((t) => t.id === 'V1')?.items ?? [];
const isDialogue = (t) => t.kind === 'audio' && t.role === 'dialogue';
const lineOf = (i) => i.line ?? i.vo_line ?? null;

/** The views of a timeline as [id, view] pairs ([] when it has none). */
export const viewEntries = (tl) => Object.entries(tl.views ?? {});

/** One view by id, or E_NOT_FOUND. */
export function viewOf(tl, id) {
  if (!tl.views || !Object.hasOwn(tl.views, id ?? '')) throw fail('E_NOT_FOUND', `view ${id} not found`);
  return tl.views[id];
}

/** Plain name for a view in sentences: "Short s1", "Dub zh". */
export const viewName = (id, view) => `${view?.kind === 'dub' ? 'Dub' : 'Short'} ${id}`;

/**
 * A Short's pieces resolved on V1: [{from, to, start_f, end_f, ok, why}]. ok=false when an endpoint is gone or the piece
 * runs backwards (to before from).
 */
export function shortPieces(tl, view) {
  const byId = new Map(v1Of(tl).map((i) => [i.id, i]));
  return (view.pieces ?? []).map(([from, to]) => {
    const a = byId.get(from);
    const b = byId.get(to);
    if (!a || !b) return { from, to, start_f: null, end_f: null, ok: false, why: `${!a ? from : to} is no longer in the cut` };
    if (a.start_f > b.start_f) return { from, to, start_f: a.start_f, end_f: end(b), ok: false, why: `${to} now comes before ${from}` };
    return { from, to, start_f: a.start_f, end_f: end(b), ok: true, why: '' };
  });
}

/** Frames of picture a Short plays before its end card (its good pieces only). */
export const shortLengthF = (tl, view) => shortPieces(tl, view).filter((p) => p.ok).reduce((s, p) => s + p.end_f - p.start_f, 0);

/** Lines with narration in the cut (an item on a dialogue track), in cut order. */
export function narratedLines(tl) {
  const seen = new Map();
  for (const t of tl.tracks.filter(isDialogue)) {
    for (const i of t.items) {
      const l = lineOf(i);
      if (l != null && (!seen.has(l) || i.start_f < seen.get(l))) seen.set(l, i.start_f);
    }
  }
  return [...seen].sort((a, b) => a[1] - b[1]).map(([l]) => l);
}

/** Where a dub line starts in the cut: its VO item, else the V1 clip whose vo_line it is; null when not placed. */
export function lineStart(tl, line) {
  const vo = tl.tracks.filter(isDialogue).flatMap((t) => t.items).filter((i) => lineOf(i) === line).sort((a, b) => a.start_f - b.start_f)[0];
  if (vo) return vo.start_f;
  const clip = v1Of(tl).filter((i) => i.vo_line === line).sort((a, b) => a.start_f - b.start_f)[0];
  return clip ? clip.start_f : null;
}

/**
 * Each dub take placed in the cut (python mixes the same way): [{line, start_f, dur_f, window_f, speed, over_f}] in cut
 * order. window = up to 2 frames before the next placed take (or the end of the picture); speed = clamp(take / window,
 * 1, max_speed); over_f = frames the take still runs past its window at that speed, and the next take then starts
 * late_f frames after its line (2 frames after this one ends). Unplaced takes are left out.
 */
export function dubPlacement(tl, view) {
  const maxSpeed = view.max_speed ?? 1.2;
  const cutEnd = Math.max(0, ...v1Of(tl).map(end));
  const placed = Object.entries(view.takes ?? {})
    .map(([line, take]) => ({ line, take, start_f: lineStart(tl, line) }))
    .filter((p) => p.start_f != null)
    .sort((a, b) => a.start_f - b.start_f || (a.line < b.line ? -1 : 1));
  let free = 0; // a take still too long at max_speed pushes the next one later (late_f), never over it
  return placed.map((p, k) => {
    const next = placed[k + 1];
    const start = Math.max(p.start_f, free);
    const window = Math.max(0, (next ? next.start_f - 2 : cutEnd) - start);
    const speed = window > 0 ? Math.min(Math.max(p.take.dur_f / window, 1), maxSpeed) : maxSpeed;
    const over = Math.max(0, Math.ceil(p.take.dur_f / speed - window));
    free = start + Math.ceil(p.take.dur_f / speed) + 2;
    return { line: p.line, start_f: start, late_f: start - p.start_f, dur_f: p.take.dur_f, window_f: window, speed: Math.round(speed * 1000) / 1000, over_f: over };
  });
}

/**
 * "Text|More text" -> [[text, colour], ...]. A line may end in ":COLOUR" (WHITE, YELLOW, CYAN, RED); otherwise colours
 * alternate WHITE, YELLOW. At most 3 lines of 60 characters.
 */
export function parseTextLines(text, what = 'hook') {
  if (text == null) return undefined;
  const parts = String(text).split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length > SHORT_LIMITS.hook) throw fail('E_INVALID', `${what}: at most ${SHORT_LIMITS.hook} lines`);
  return parts.map((p, i) => {
    const m = /^(.*):([A-Za-z]+)$/.exec(p);
    const colour = m && VIEW_COLOURS.includes(m[2].toUpperCase()) ? m[2].toUpperCase() : null;
    const body = (colour ? m[1] : p).trim();
    if (!body || body.length > SHORT_LIMITS.chars) throw fail('E_INVALID', `${what} line "${body}" must be 1 to ${SHORT_LIMITS.chars} characters`);
    return [body, colour ?? (i % 2 ? 'YELLOW' : 'WHITE')];
  });
}

/** "a:b" -> [a, b] (V1 item ids). */
export function parsePiece(text) {
  const [a, b, ...rest] = String(text).split(':');
  if (rest.length || !isId(a) || !isId(b)) throw fail('E_INVALID', `a piece is from:to with two V1 item ids, got "${text}"`);
  return [a, b];
}

/** The next free id like s1, s2... among a timeline's views. */
export function nextViewId(tl, prefix = 's') {
  let n = 1;
  while (tl.views && Object.hasOwn(tl.views, `${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

/**
 * Suggestions from `compile.py --suggest-shorts` -> Short views. Accepts {suggestions|shorts|windows: [...]} or a bare
 * list; each entry names its first and last shot, in this order of preference: `pieces` ([[from, to], ...]), `items`
 * ([first, last] V1 item ids, what py/views.py suggest() adds: exact even when one slot plays twice), `from`/`to`, then
 * `shots` (slot ids; first and last). Entries that do not resolve on V1 are skipped with a reason.
 */
export function suggestionsToViews(tl, out) {
  const list = Array.isArray(out) ? out : out?.suggestions ?? out?.shorts ?? out?.windows ?? [];
  const v1 = v1Of(tl);
  const toItem = (ref) => v1.find((i) => i.id === ref) ?? v1.find((i) => i.slot === ref) ?? null;
  const views = [];
  const skipped = [];
  for (const s of list) {
    const ends = (list) => (Array.isArray(list) && list.length ? [[list[0], list.at(-1)]] : null);
    const pairs = (Array.isArray(s.pieces) ? s.pieces : null)
      ?? (Array.isArray(s.items) && s.items.length === 2 ? [s.items] : null)
      ?? (s.from != null ? [[s.from, s.to]] : null)
      ?? ends(s.shots)
      ?? [];
    const pieces = [];
    for (const pair of pairs) {
      const [a, b] = Array.isArray(pair) ? pair : [];
      const ia = toItem(a);
      const ib = toItem(b);
      if (ia && ib) pieces.push([ia.id, ib.id]);
    }
    if (!pieces.length || pieces.length !== pairs.length) {
      skipped.push({ suggestion: s.id ?? null, why: 'its shots are not on V1' });
      continue;
    }
    const lines = (x) => (Array.isArray(x) ? x.filter((l) => Array.isArray(l) && l.length === 2).slice(0, 3).map(([t, c]) => [String(t).slice(0, 60), VIEW_COLOURS.includes(String(c).toUpperCase()) ? String(c).toUpperCase() : 'WHITE']) : []);
    views.push({
      suggested_id: s.id ?? null,
      view: { kind: 'short', title: typeof s.title === 'string' ? s.title.slice(0, 200) : tl.title, pieces: pieces.slice(0, 4), hook: lines(s.hook), end: lines(s.end), captions: true, review: { verdict: '', note: '' } },
    });
  }
  return { views, skipped };
}

/**
 * The suggest answer shared by `POST /api/cut/view/suggest` and `ai-cut view suggest`: suggestionsToViews, then one row
 * per Short {id, title, pieces, hook, length_f, view}. `id` is the suggestion's own id when it is a valid view id, else
 * the next free sN (counting ids handed out earlier in this list). `taken` marks an id already in tl.views.
 */
export function suggestionRows(tl, out) {
  const { views, skipped } = suggestionsToViews(tl, out);
  const used = new Set(Object.keys(tl.views ?? {}));
  const rows = views.map((v) => {
    const own = typeof v.suggested_id === 'string' && isViewId(v.suggested_id) ? v.suggested_id : null;
    let id = own;
    if (!id) {
      let n = 1;
      while (used.has(`s${n}`)) n++;
      id = `s${n}`;
    }
    const taken = Boolean(tl.views && Object.hasOwn(tl.views, id));
    used.add(id);
    return { id, title: v.view.title, pieces: v.view.pieces, hook: v.view.hook, length_f: shortLengthF(tl, v.view), view: v.view, taken };
  });
  return { rows, skipped };
}

/** Length of a WAV file in seconds from its header (PCM / float / extensible), or null when not a readable WAV. */
export function wavSeconds(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, 1 << 16));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12;
    let byteRate = null;
    while (off + 8 <= head.length) {
      const id = head.toString('ascii', off, off + 4);
      const len = head.readUInt32LE(off + 4);
      if (id === 'fmt ') byteRate = head.readUInt32LE(off + 16);
      if (id === 'data') {
        if (!byteRate) return null;
        const dataLen = Math.min(len, size - off - 8);
        return dataLen / byteRate;
      }
      off += 8 + len + (len % 2);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}
