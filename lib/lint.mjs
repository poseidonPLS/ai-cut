// ai-cut lint: rule checks on a timeline (docs/DESIGN.md "P2 contract"). Pure apart from the optional file checks,
// which run only when `root` is given.

import fs from 'node:fs';
import path from 'node:path';
import { staleTakes } from './gfx.mjs';
import { fail, framesToSeconds, isRelPath, REDO_VERDICTS, timecode } from './schema.mjs';
import { tailLint } from './tailrule.mjs';
import { dubPlacement, narratedLines, shortLengthF, shortPieces, viewEntries, viewName } from './views.mjs';

const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 };
const secs = (f, fps) => `${framesToSeconds(f, fps).toFixed(1)} s`;
/** Like secs, but a span that would print as "0.0 s" names its frames (a real 1-frame VO overlap read as none). */
const span = (f, fps) => (secs(f, fps) === '0.0 s' && f > 0 ? `${f} frame${f === 1 ? '' : 's'} (${framesToSeconds(f, fps).toFixed(2)} s)` : secs(f, fps));

const trackById = (tl, id) => tl.tracks.find((t) => t.id === id);
const voTrack = (tl) => tl.tracks.find((t) => t.id === 'A_VO') ?? tl.tracks.find((t) => t.kind === 'audio' && t.role === 'dialogue');
const musicTrack = (tl) => tl.tracks.find((t) => t.id === 'A_MUS') ?? tl.tracks.find((t) => t.kind === 'audio' && t.role === 'music');
const end = (i) => i.start_f + i.dur_f;

export const activeTake = (obj) => (obj?.active != null ? obj.candidates?.[obj.active] ?? null : null);

/** The file a VO line plays: its active take, else its wav. */
export const voFile = (line) => activeTake(line)?.file ?? line?.wav ?? null;

/** True when rel resolves (symlinks followed) to an existing file inside root. realRoot = fs.realpathSync(root), when the caller has it. */
export function fileInside(root, rel, realRoot = null) {
  if (!isRelPath(rel)) return false;
  try {
    realRoot ??= fs.realpathSync(root);
    const real = fs.realpathSync(path.join(realRoot, rel));
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return false;
    return fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

// ---- rules: each (tl, ctx) -> findings ----

/** "./a//b/../c.mp4" and "a/c.mp4" are the same file. */
const normFile = (f) => path.posix.normalize(f).replace(/^(\.\/)+/, '');
const hasRange = (i) => Number.isInteger(i.src_in_f) && Number.isInteger(i.src_out_f);

function clipReuse(tl, { v1, fps }) {
  const out = [];
  const plays = v1.map((i) => ({ i, file: activeTake(tl.slots[i.slot])?.file })).filter((p) => p.file).map((p) => ({ ...p, file: normFile(p.file) }));
  for (let x = 0; x < plays.length; x++) {
    for (let y = x + 1; y < plays.length; y++) {
      const [p, q] = [plays[x], plays[y]];
      if (p.file !== q.file) continue;
      // a still (no source range) shows the same picture every time: always overlapping
      const overlap = !hasRange(p.i) || !hasRange(q.i) || (p.i.src_in_f < q.i.src_out_f && q.i.src_in_f < p.i.src_out_f);
      out.push({
        rule: 'clip-reuse', severity: overlap ? 'error' : 'info', ids: [p.i.id, q.i.id], at_f: q.i.start_f,
        message: `${p.i.slot} and ${q.i.slot} both play ${p.file}${overlap ? ' with overlapping source ranges' : ' (different parts of the take)'}`,
      });
    }
  }
  return out;
}

const shortPiece = (tl, { v1, fps }) =>
  v1.filter((i) => i.dur_f < 2 * fps).map((i) => ({ rule: 'short-piece', severity: 'error', ids: [i.id], at_f: i.start_f, message: `${i.slot}: runs ${secs(i.dur_f, fps)}, under 2 s` }));

/** A code-made take (graphics): its last frame is a designed still, so holding it is not a frozen shot. */
const isCodeTake = (take) => ['code', 'gfx'].includes(take?.provenance?.engine) || take?.kind === 'MOGRAPH' || take?.kind === 'GFX';

const hold = (tl, { v1, fps }) =>
  v1.filter((i) => (i.hold_f ?? 0) > 0).map((i) => {
    const code = isCodeTake(activeTake(tl.slots[i.slot]));
    return {
      rule: 'hold', severity: code ? 'info' : 'warn', ids: [i.id], at_f: end(i) - i.hold_f,
      message: `${i.slot}: last frame ${code ? 'of a code-made graphic ' : ''}frozen for ${secs(i.hold_f, fps)}`,
    };
  });

const speed = (tl, { v1 }) =>
  v1.filter((i) => i.speed != null && (i.speed < 0.8 || i.speed > 1.5)).map((i) => ({ rule: 'speed', severity: 'warn', ids: [i.id], at_f: i.start_f, message: `${i.slot}: speed x${i.speed} (outside 0.8 to 1.5)` }));

function v1Gap(tl, { v1, fps }) {
  const out = [];
  let prevEnd = 0;
  let prevId = null;
  for (const i of v1) {
    if (i.start_f > prevEnd) {
      out.push({
        rule: 'v1-gap', severity: 'error', ids: prevId ? [prevId, i.id] : [i.id], at_f: prevEnd,
        message: prevId ? `${secs(i.start_f - prevEnd, fps)} of black between ${prevId} and ${i.id}` : `${secs(i.start_f, fps)} of black before ${i.id}`,
      });
    }
    prevEnd = Math.max(prevEnd, end(i));
    prevId = i.id;
  }
  return out;
}

/** Every file the cut plays: [{ids, at_f, file, what}]. */
function playedFiles(tl, { v1 }) {
  const out = [];
  for (const i of v1) out.push({ ids: [i.id], at_f: i.start_f, file: activeTake(tl.slots[i.slot])?.file ?? null, what: `${i.slot} active take` });
  for (const i of trackById(tl, 'G1')?.items ?? []) out.push({ ids: [i.id], at_f: i.start_f, file: i.file ?? null, what: `overlay ${i.id}` });
  for (const i of musicTrack(tl)?.items ?? []) out.push({ ids: [i.id], at_f: i.start_f, file: i.file ?? null, what: `music ${i.id}` });
  for (const i of voTrack(tl)?.items ?? []) {
    const lineId = i.line ?? i.vo_line;
    out.push({ ids: [i.id, lineId].filter(Boolean), at_f: i.start_f, file: voFile(tl.vo_lines[lineId]), what: `VO ${lineId}` });
  }
  return out;
}

function missingFile(tl, ctx) {
  if (!ctx.root) return [];
  const exists = new Map();
  let realRoot = null;
  try {
    realRoot = fs.realpathSync(ctx.root); // once per call, not once per file
  } catch {
    /* root gone: every file is missing */
  }
  const ok = (f) => {
    if (!exists.has(f)) exists.set(f, realRoot != null && fileInside(ctx.root, f, realRoot));
    return exists.get(f);
  };
  return playedFiles(tl, ctx)
    .filter((p) => !p.file || !ok(p.file))
    .map((p) => ({ rule: 'missing-file', severity: 'error', ids: p.ids, at_f: p.at_f, message: p.file ? `${p.what}: ${p.file} is not in the episode` : `${p.what}: no file set` }));
}

function rejectedInCut(tl, { v1 }) {
  const out = [];
  const seen = new Set();
  for (const i of v1) {
    const slot = tl.slots[i.slot];
    if (!slot || seen.has(i.slot)) continue;
    const take = activeTake(slot);
    const takeVerdict = take?.review?.verdict ?? take?.verdict;
    if (slot.review?.verdict === 'reject' || slot.review?.verdict === 'superseded' || takeVerdict === 'superseded' || takeVerdict === 'reject') {
      seen.add(i.slot);
      const rejected = slot.review?.verdict === 'reject' || takeVerdict === 'reject';
      out.push({ rule: 'rejected-in-cut', severity: 'error', ids: [i.id, i.slot], at_f: i.start_f, message: `${i.slot}: ${rejected ? 'rejected' : 'superseded'} take ${slot.active} is in the cut` });
    }
  }
  return out;
}

/** The items that place a slot (V1 first, else any track) or a VO line (the dialogue track first, else any track). */
export function placements(tl, target, id) {
  const key = target === 'slot' ? (i) => i.slot === id : (i) => (i.line ?? i.vo_line) === id;
  const home = target === 'slot' ? trackById(tl, 'V1') : voTrack(tl);
  const own = home?.items.filter(key) ?? [];
  return own.length ? own : tl.tracks.filter((t) => t !== home).flatMap((t) => t.items.filter(key));
}

/** Slots and VO lines with a redo verdict, in cut order. */
export function flaggedTargets(tl) {
  const out = [];
  for (const [coll, target] of [['slots', 'slot'], ['vo_lines', 'vo_line']]) {
    for (const [id, obj] of Object.entries(tl[coll])) {
      if (!REDO_VERDICTS.includes(obj.review?.verdict)) continue;
      const item = [...placements(tl, target, id)].sort((a, b) => a.start_f - b.start_f)[0];
      out.push({ id, target, obj, item: item ?? null, at_f: item?.start_f ?? null });
    }
  }
  return out.sort((a, b) => (a.at_f ?? Number.MAX_SAFE_INTEGER) - (b.at_f ?? Number.MAX_SAFE_INTEGER));
}

const flagged = (tl, ctx) =>
  flaggedTargets(tl).map((t) => ({
    rule: ctx.final ? 'flagged-final' : 'flagged', severity: ctx.final ? 'error' : 'info', ids: [t.id], at_f: t.at_f,
    message: `${t.target === 'vo_line' ? 'VO ' : ''}${t.id}: verdict ${t.obj.review.verdict}${t.obj.review.note ? ` ("${t.obj.review.note}")` : ''}`,
  }));

function overlaps(items, severity, rule, minFrames, describe) {
  const out = [];
  const sorted = [...items].sort((a, b) => a.start_f - b.start_f);
  for (let x = 0; x < sorted.length; x++) {
    for (let y = x + 1; y < sorted.length && sorted[y].start_f < end(sorted[x]); y++) {
      const by = Math.min(end(sorted[x]), end(sorted[y])) - sorted[y].start_f;
      if (by > minFrames) out.push({ rule, severity, ids: [sorted[x].id, sorted[y].id], at_f: sorted[y].start_f, message: describe(sorted[x], sorted[y], by), ...(rule === 'vo-overlap' ? { by_f: by } : {}) });
    }
  }
  return out;
}

/** VO overlaps of this many frames or fewer are a warning (a legacy 1-frame touch is not worth an error); more: error. */
export const VO_OVERLAP_WARN_F = 2;

const voOverlap = (tl, { fps }) =>
  overlaps(voTrack(tl)?.items ?? [], 'error', 'vo-overlap', 0, (a, b, by) => `VO ${a.line ?? a.id} and ${b.line ?? b.id} overlap by ${span(by, fps)}`)
    .map((f) => {
      const by = f.by_f;
      delete f.by_f;
      return by <= VO_OVERLAP_WARN_F ? { ...f, severity: 'warn' } : f;
    });

/** vo-late rows shown one by one; more waiting lines than this fold into one summary row. */
export const VO_LATE_ROWS = 10;

/**
 * VO re-timing: a narration line waiting after its home (late_f). Info; warn above 1.0 s. More than VO_LATE_ROWS lines:
 * the ones that wait longest get their own row, the rest one summary row (ids = all of them, VO item then line).
 */
function voLate(tl, { fps }) {
  const late = tl.tracks
    .filter((t) => t.kind === 'audio' && t.role === 'dialogue')
    .flatMap((t) => t.items.filter((i) => (i.late_f ?? 0) > 0));
  const row = (i) => ({
    rule: 'vo-late', severity: i.late_f > fps ? 'warn' : 'info', ids: [i.id, i.line ?? i.vo_line].filter(Boolean), at_f: i.start_f,
    message: `VO ${i.line ?? i.vo_line ?? i.id} starts ${span(i.late_f, fps)} after its mark (it waits for the line before)`,
  });
  if (late.length <= VO_LATE_ROWS) return late.map(row);
  const sorted = [...late].sort((a, b) => b.late_f - a.late_f || a.start_f - b.start_f);
  const top = sorted.slice(0, VO_LATE_ROWS);
  const rest = sorted.slice(VO_LATE_ROWS);
  const most = rest[0].late_f;
  return [...top.map(row), {
    rule: 'vo-late', severity: most > fps ? 'warn' : 'info', ids: rest.flatMap((i) => [i.id, i.line ?? i.vo_line].filter(Boolean)),
    at_f: Math.min(...rest.map((i) => i.start_f)),
    message: `${rest.length} more VO lines wait after their marks (up to ${span(most, fps)} each): ${rest.slice(0, 8).map((i) => i.line ?? i.vo_line ?? i.id).join(', ')}${rest.length > 8 ? ', ...' : ''}`,
  }];
}

function captionOverlap(tl, { fps }) {
  const byPos = new Map();
  for (const c of trackById(tl, 'CAP')?.items ?? []) {
    const key = c.pos ?? 'bottom';
    if (!byPos.has(key)) byPos.set(key, []);
    byPos.get(key).push(c);
  }
  return [...byPos.values()].flatMap((items) => overlaps(items, 'warn', 'caption-overlap', 1, (a, b, by) => `captions ${a.id} and ${b.id} (${a.pos ?? 'bottom'}) overlap by ${by} frames`));
}

function captionOrphan(tl, { v1End, fps }) {
  return (trackById(tl, 'CAP')?.items ?? [])
    .filter((c) => end(c) > v1End)
    .map((c) => ({ rule: 'caption-orphan', severity: 'warn', ids: [c.id], at_f: c.start_f, message: `caption ${c.id} runs ${secs(end(c) - v1End, fps)} past the end of the picture` }));
}

function musicShort(tl, { v1End, fps }) {
  const beds = [...(musicTrack(tl)?.items ?? [])].sort((a, b) => a.start_f - b.start_f);
  if (!beds.length) return [];
  const out = [];
  let reach = beds[0].start_f;
  let reachId = beds[0].id;
  if (reach > fps) out.push({ rule: 'music-short', severity: 'warn', ids: [beds[0].id], at_f: 0, message: `music starts ${secs(reach, fps)} into the cut` });
  for (let i = 0; i < beds.length; i++) {
    if (i > 0 && beds[i].start_f > reach) out.push({ rule: 'music-short', severity: 'warn', ids: [beds[i - 1].id, beds[i].id], at_f: reach, message: `${secs(beds[i].start_f - reach, fps)} with no music before ${beds[i].id}` });
    if (end(beds[i]) >= reach) [reach, reachId] = [end(beds[i]), beds[i].id];
  }
  if (reach < v1End - fps) out.push({ rule: 'music-short', severity: 'warn', ids: [reachId], at_f: reach, message: `music ends ${secs(v1End - reach, fps)} before the cut` });
  return out;
}

function srcOverrun(tl, { v1, fps }) {
  return v1
    .filter((i) => {
      const dur = activeTake(tl.slots[i.slot])?.dur_f;
      return dur != null && Number.isInteger(i.src_out_f) && i.src_out_f > dur && !((i.hold_f ?? 0) > 0);
    })
    .map((i) => {
      const dur = activeTake(tl.slots[i.slot]).dur_f;
      return { rule: 'src-overrun', severity: 'warn', ids: [i.id], at_f: i.start_f, message: `${i.slot}: plays to ${secs(i.src_out_f, fps)} of a ${secs(dur, fps)} take (${i.src_out_f - dur} frames past its end), no hold` };
    });
}

function noCredit(tl, { v1 }) {
  const out = [];
  const check = (coll, id, at, itemId) => {
    const take = activeTake(tl[coll][id]);
    const licence = take?.provenance?.licence;
    if (licence && licence !== 'own-generated' && !take.provenance.credit) {
      out.push({ rule: 'no-credit', severity: 'warn', ids: [itemId, id], at_f: at, message: `${id}: take ${tl[coll][id].active} is "${licence}" with no credit line` });
    }
  };
  const slotsDone = new Set();
  for (const i of v1) if (!slotsDone.has(i.slot)) slotsDone.add(i.slot), check('slots', i.slot, i.start_f, i.id);
  for (const i of voTrack(tl)?.items ?? []) {
    const lineId = i.line ?? i.vo_line;
    if (Object.hasOwn(tl.vo_lines, lineId)) check('vo_lines', lineId, i.start_f, i.id);
  }
  return out;
}

/**
 * --final: every shot in the cut must be approved and locked. ONE finding for all of them (Trial follow-up: 184 rows
 * buried everything else): ids = the slots, in cut order; at_f = the first one; message counts both kinds.
 */
function unapproved(tl, { v1, final }) {
  if (!final) return [];
  const seen = new Set();
  const notApproved = [];
  const notLocked = [];
  let at = null;
  for (const i of v1) {
    if (seen.has(i.slot)) continue;
    seen.add(i.slot);
    const slot = tl.slots[i.slot];
    if (slot?.review?.verdict === 'approve' && slot.locked) continue;
    (slot?.review?.verdict !== 'approve' ? notApproved : notLocked).push(i.slot);
    at ??= i.start_f;
  }
  const n = notApproved.length + notLocked.length;
  if (!n) return [];
  const parts = [];
  if (notApproved.length) parts.push(`${notApproved.length} ${notApproved.length === 1 ? 'shot is' : 'shots are'} not approved yet`);
  if (notLocked.length) parts.push(`${notLocked.length} approved but not locked`);
  const names = (list) => list.slice(0, 6).join(', ') + (list.length > 6 ? ', ...' : '');
  const which = n <= 6 ? ` (${names([...notApproved, ...notLocked])})` : ` (first: ${names([...notApproved, ...notLocked])})`;
  return [{ rule: 'unapproved', severity: 'error', ids: [...notApproved, ...notLocked], at_f: at, message: `${parts.join('; ')}${which}`, not_approved: notApproved, not_locked: notLocked }];
}

/** Trial follow-up: what the importer could not carry over (legacy.import_notes) stays visible until someone deals with it. */
function importGap(tl) {
  let notes = Array.isArray(tl.legacy?.import_notes) ? tl.legacy.import_notes : [];
  // 14 Dec 2026: an "empty A_MUS track" note is dealt with once beds are added to that track with ops.
  const mus = (tl.tracks ?? []).find((t) => t.role === 'music' || t.id === 'A_MUS');
  if (mus && (mus.items ?? []).length) notes = notes.filter((n) => !(n?.kind === 'music' && /empty A_MUS track/.test(n?.message ?? '')));
  return notes.map((n) => ({ rule: 'import-gap', severity: 'warn', ids: [], at_f: null, message: `import: ${n.kind ?? 'note'}: ${n.message ?? n}` }));
}

/** A 640x360 draft graphic in the cut: fine for preview, an error when checking for a final (P3). */
function draftInCut(tl, { v1, final }) {
  const seen = new Set();
  const out = [];
  for (const i of v1) {
    if (seen.has(i.slot)) continue;
    seen.add(i.slot);
    if (activeTake(tl.slots[i.slot])?.provenance?.draft !== true) continue;
    out.push({
      rule: 'draft-in-cut', severity: final ? 'error' : 'info', ids: [i.id, i.slot], at_f: i.start_f,
      message: `${i.slot}: take ${tl.slots[i.slot].active} is a draft graphic (640x360): ai-cut gfx finalize ${i.slot}`,
    });
  }
  return out;
}

/** Graphics takes baked from a page that has changed since (P3 revision 10). Needs root. */
function gfxStale(tl, { root, v1 }) {
  if (!root) return [];
  let stale;
  try {
    stale = staleTakes(root, tl);
  } catch {
    return [];
  }
  const firstItem = new Map();
  for (const i of v1) if (!firstItem.has(i.slot)) firstItem.set(i.slot, i);
  const bySlot = new Map();
  for (const s of stale) bySlot.set(s.slot, [...(bySlot.get(s.slot) ?? []), s.cand]);
  return [...bySlot].map(([slot, cands]) => {
    const it = firstItem.get(slot);
    return {
      rule: 'gfx-stale', severity: 'warn', ids: [...(it ? [it.id] : []), slot], at_f: it?.start_f ?? null,
      message: `${slot}: graphics page changed since take${cands.length > 1 ? 's' : ''} ${cands.join(', ')} ${cands.length > 1 ? 'were' : 'was'} baked: ai-cut gfx rebake ${slot}`,
    };
  });
}

// ---- P4 views: only timelines with views get these findings ----

const SHORT_MIN_S = 15;
const SHORT_MAX_S = 60;

/** Findings for one view: view-broken, short-length, dub-missing, dub-overrun. strict = lint --view (dub-missing is an error). */
export function viewFindings(tl, id, view, { root = null, strict = false, fps = tl.fps } = {}) {
  const out = [];
  const name = viewName(id, view);
  const add = (rule, severity, ids, at, message) => out.push({ rule, severity, ids: [id, ...ids], at_f: at, message, view: id });
  if (view.kind === 'short') {
    const pieces = shortPieces(tl, view);
    for (const p of pieces) if (!p.ok) add('view-broken', 'error', [p.from, p.to], p.start_f, `${name}: piece ${p.from} to ${p.to} is broken (${p.why})`);
    if (pieces.some((p) => p.ok)) {
      const len = shortLengthF(tl, view);
      const at = pieces.find((p) => p.ok).start_f;
      if (len < SHORT_MIN_S * fps) add('short-length', 'warn', [], at, `${name} runs ${secs(len, fps)}, under ${SHORT_MIN_S} s before the end card`);
      else if (len > SHORT_MAX_S * fps) add('short-length', 'warn', [], at, `${name} runs ${secs(len, fps)}, over ${SHORT_MAX_S} s before the end card`);
    }
    return out;
  }
  let realRoot = null;
  try {
    if (root) realRoot = fs.realpathSync(root);
  } catch {
    /* root gone */
  }
  const takes = view.takes ?? {};
  for (const line of narratedLines(tl)) {
    const at = placements(tl, 'vo_line', line).sort((a, b) => a.start_f - b.start_f)[0]?.start_f ?? null;
    if (!Object.hasOwn(takes, line)) add('dub-missing', strict ? 'error' : 'info', [line], at, `${name}: no dub take for line ${line}`);
    else if (root && !(realRoot && fileInside(root, takes[line].file, realRoot))) add('dub-missing', 'error', [line], at, `${name}: take for line ${line} (${takes[line].file}) is not in the episode`);
  }
  for (const p of dubPlacement(tl, view)) {
    if (p.over_f > 0) add('dub-overrun', 'warn', [p.line], p.start_f, `${name}: take for line ${p.line} runs ${secs(p.over_f, fps)} (${p.over_f} frames) past its room even at x${view.max_speed ?? 1.2}; the next line waits for it`);
    if (p.late_f > 0) add('dub-late', 'info', [p.line], p.start_f, `${name}: line ${p.line} starts ${span(p.late_f, fps)} late (the take before runs over)`);
  }
  return out;
}

function views(tl, ctx) {
  if (ctx.view != null) return viewFindings(tl, ctx.view, tl.views[ctx.view], { root: ctx.root, strict: true, fps: ctx.fps });
  return viewEntries(tl).flatMap(([id, view]) => viewFindings(tl, id, view, { root: ctx.root, fps: ctx.fps }));
}

const RULES = [clipReuse, shortPiece, hold, speed, v1Gap, missingFile, rejectedInCut, flagged, voOverlap, voLate, captionOverlap, captionOrphan, musicShort, srcOverrun, noCredit, unapproved, draftInCut, gfxStale, importGap, tailLint, views];

/**
 * lint(tl, {root?, final?, view?}) -> {ok, counts: {error, warn, info}, findings: [{rule, severity, ids, at_f, message}]}.
 * view (P4): check only that view among the views (a missing dub take is then an error); E_NOT_FOUND if there is none.
 */
export function lint(tl, { root = null, final = false, view = null } = {}) {
  if (view != null && !(tl.views && Object.hasOwn(tl.views, view))) throw fail('E_NOT_FOUND', `view ${view} not found`);
  const v1 = [...(trackById(tl, 'V1')?.items ?? [])].sort((a, b) => a.start_f - b.start_f);
  const ctx = { root, final, view, fps: tl.fps, v1, v1End: Math.max(0, ...v1.map(end)) };
  const findings = RULES.flatMap((rule) => rule(tl, ctx));
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.at_f ?? Number.MAX_SAFE_INTEGER) - (b.at_f ?? Number.MAX_SAFE_INTEGER));
  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return { ok: counts.error === 0, counts, findings };
}

/** One line per finding: "error  00:01:02:03  short-piece  v1_004  message". */
export const findingLine = (f, fps) => [f.severity.padEnd(5), f.at_f != null ? timecode(f.at_f, fps) : '--:--:--:--', f.rule, f.ids.join(','), f.message].join('  ');
