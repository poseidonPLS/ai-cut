// ai-cut diff: what changed between two timelines, one plain sentence per change.
// Pure. Start-only moves by the same amount (ripple after an edit) collapse into one `ripple` entry.
// `text` is read by the editor (a director, not an engineer): no codes, ids of internal items, revs or timecodes in it;
// the structured fields (kind, id, slot, track, at_f, ids, actors) carry those.

import { defaultFrom, earliestRev, linesBetween, timelinePair } from './history.mjs';
import { touchedIds } from './query.mjs';
import { shortPieces, viewName } from './views.mjs';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const secs = (frames, fps) => `${(Math.abs(frames) / fps).toFixed(1)} s`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** id -> {item, track} for every item on every track. */
function itemIndex(tl) {
  const out = new Map();
  for (const track of tl.tracks) for (const item of track.items) out.set(item.id, { item, track });
  return out;
}

const NOUNS = { video: 'clip', gfx: 'overlay', captions: 'caption', audio: 'sound' };
const noun = (track) => (track.kind === 'audio' && track.role === 'dialogue' ? 'VO' : track.kind === 'audio' && track.role === 'music' ? 'music' : (Object.hasOwn(NOUNS, track.kind ?? '') ? NOUNS[track.kind] : 'piece'));
const subjectOf = (item) => item.slot ?? item.vo_line ?? item.line ?? item.id;
/** "b0-8: trimmed" for a V1 clip, "b0-8: caption trimmed" for anything else. */
const what = (track, verb) => (track.id === 'V1' ? verb : `${noun(track)} ${verb}`);

const gainOf = (i) => ({ gain: i.audio?.gain ?? i.gain, gain_db: i.gain_db, enabled: i.audio?.enabled });
const fmtGain = (g) => [g.gain_db != null ? `${g.gain_db} dB` : null, g.gain != null ? `x${g.gain}` : null, g.enabled === false ? 'muted' : null].filter(Boolean).join(' ') || 'default';
/** An item's legacy floats without the times a ripple shifts (ops.mjs moveBy: start, a, z). */
const legacyRest = (rest) => {
  if (!rest.legacy || typeof rest.legacy !== 'object') return rest;
  const { start: _a, a: _b, z: _c, ...lg } = rest.legacy;
  return { ...rest, legacy: lg };
};
const stripTiming = ({ start_f: _s, ...rest }) => legacyRest(rest);
const stripVoTiming = ({ start_f: _s, late_f: _l, ...rest }) => legacyRest(rest);
const isDialogue = (track) => track.kind === 'audio' && track.role === 'dialogue';
/** P4: a caption cut short for a waiting line (cut_f) compares as its own length, so the cut is not a separate change. */
const capNorm = (i) => {
  if (!Object.hasOwn(i, 'cut_f')) return i;
  const { cut_f: cut, ...rest } = i;
  return { ...rest, dur_f: i.dur_f + cut };
};
const shapeOf = (i) => (i.audio && typeof i.audio === 'object' ? i.audio.gain_pts : i.gain_pts) ?? null;
/** "Music bed 2" for the second item on a music track; "b0-7: clip sound" / "b0-7: VO" otherwise. */
function shapeWho(track, item, who) {
  if (track.kind === 'audio' && track.role === 'music') return `Music bed ${track.items.indexOf(item) + 1}:`;
  return `${who}: ${track.id === 'V1' ? 'clip sound' : noun(track)}`;
}

/** The line before `item` on its dialogue track, in home order (start_f - late_f). */
function lineBefore(track, item) {
  const home = (i) => i.start_f - (i.late_f ?? 0);
  const before = track.items.filter((i) => i !== item && home(i) <= home(item)).sort((x, y) => home(y) - home(x));
  return before[0] ? subjectOf(before[0]) : null;
}
const TRIM_KEYS = ['src_in_f', 'src_out_f', 'hold_f', 'in_f'];
const GAIN_KEYS = ['gain', 'gain_db', 'audio'];

/** The op a log line stands for: undo/redo lines resolve to the op they undo or redo. */
function effectiveOp(line, bySeq, depth = 0) {
  if (!line) return null;
  if ((line.op === 'undo' || line.op === 'redo') && depth < 64) {
    return effectiveOp(bySeq.get(line.args?.undoes ?? line.args?.redoes), bySeq, depth + 1);
  }
  return line;
}

/** Item-level changes. Returns {changes, movers: [{id, delta, at_f, old, item, track}]} (start-only moves). */
function itemChanges(a, b, fps) {
  const before = itemIndex(a);
  const after = itemIndex(b);
  const changes = [];
  const movers = [];
  for (const [id, { item, track }] of after) {
    const old = before.get(id)?.item;
    const base = { id, slot: item.slot ?? null, track: track.id };
    const who = subjectOf(item);
    if (!old) {
      changes.push({ ...base, kind: 'item-added', at_f: item.start_f, text: `${who}: ${noun(track)} added, ${secs(item.dur_f, fps)}` });
      continue;
    }
    if (same(old, item)) continue;
    if (isDialogue(track) && (old.late_f ?? 0) !== (item.late_f ?? 0) && same(stripVoTiming(old), stripVoTiming(item))) {
      // VO re-timing: the line waits (or waits no more), told as one sentence, not a ripple row
      const late = item.late_f ?? 0;
      const prev = lineBefore(track, item);
      const text = late > 0
        ? `Narration ${who} starts ${secs(late, fps)} later${prev ? ` (waits for ${prev})` : ''}`
        : `Narration ${who} starts on its mark again`;
      changes.push({ ...base, kind: 'vo-late', at_f: item.start_f, line: who, late_f: late, text });
      continue;
    }
    if (same(stripTiming(old), stripTiming(item))) {
      movers.push({ id, delta: item.start_f - old.start_f, at_f: old.start_f, old, item, track });
      continue;
    }
    if (track.kind === 'captions' && (Object.hasOwn(old, 'cut_f') || Object.hasOwn(item, 'cut_f'))) {
      const [o2, i2] = [capNorm(old), capNorm(item)];
      if (same(o2, i2)) continue;
      if (same(stripTiming(o2), stripTiming(i2))) {
        movers.push({ id, delta: item.start_f - old.start_f, at_f: old.start_f, old, item, track });
        continue;
      }
    }
    const changedKeys = new Set([...Object.keys(old), ...Object.keys(item)].filter((k) => !same(old[k], item[k])));
    const slipBy = item.src_in_f - old.src_in_f;
    if (track.id === 'V1' && slipBy && item.src_out_f - old.src_out_f === slipBy && item.dur_f === old.dur_f && item.start_f === old.start_f &&
      [...changedKeys].every((k) => ['src_in_f', 'src_out_f', 'legacy', 'audio'].includes(k)) && same(gainOf(old), gainOf(item))) {
      // P4 slip: same place and length in the cut, another part of the take
      changes.push({ ...base, kind: 'item-slipped', at_f: item.start_f, text: `${who}: slipped ${secs(slipBy, fps)} ${slipBy > 0 ? 'later' : 'earlier'} in its take` });
      continue;
    }
    const durText = item.dur_f !== old.dur_f ? `, ${secs(item.dur_f - old.dur_f, fps)} ${item.dur_f > old.dur_f ? 'longer' : 'shorter'} (now ${secs(item.dur_f, fps)})` : '';
    const speedChanged = changedKeys.has('speed');
    const trimChanged = TRIM_KEYS.some((k) => changedKeys.has(k)) || (changedKeys.has('dur_f') && !speedChanged);
    let any = false;
    if (speedChanged) {
      any = true;
      const verb = item.speed > old.speed ? 'sped up' : 'slowed down';
      changes.push({ ...base, kind: 'item-speed', at_f: item.start_f, text: `${who}: ${verb} to x${item.speed} (was x${old.speed})${durText}` });
    }
    if (trimChanged) {
      any = true;
      changes.push({ ...base, kind: 'item-trimmed', at_f: item.start_f, text: `${who}: ${what(track, 'trimmed')}${speedChanged ? '' : durText || ', same length'}` });
    }
    if (GAIN_KEYS.some((k) => changedKeys.has(k)) && !same(gainOf(old), gainOf(item))) {
      any = true;
      changes.push({ ...base, kind: 'item-gain', at_f: item.start_f, text: `${who}: ${noun(track)} volume ${fmtGain(gainOf(old))} -> ${fmtGain(gainOf(item))}` });
    }
    if (!same(shapeOf(old), shapeOf(item)) && !trimChanged) {
      // P4 volume shape (a trim that drops points past the end is told as the trim)
      any = true;
      const shape = shapeOf(item);
      changes.push({ ...base, kind: 'item-gain-shape', at_f: item.start_f, text: `${shapeWho(track, item, who)} volume shape ${shape ? (shapeOf(old) ? 'changed' : 'added') : 'removed'}` });
    }
    if (!any) {
      const d = item.start_f - old.start_f;
      const text = d ? `${who}: ${what(track, 'moved')} ${secs(d, fps)} ${d >= 0 ? 'later' : 'earlier'} and changed` : `${who}: ${what(track, 'changed')}`;
      changes.push({ ...base, kind: d ? 'item-moved' : 'item-trimmed', at_f: item.start_f, text });
    }
  }
  for (const [id, { item, track }] of before) {
    if (after.has(id)) continue;
    changes.push({ id, slot: item.slot ?? null, track: track.id, kind: 'item-removed', at_f: item.start_f, text: `${subjectOf(item)}: ${noun(track)} removed (was ${secs(item.dur_f, fps)})` });
  }
  // captions of a waiting line travel with it: covered by its vo-late sentence
  const waiting = new Set(changes.filter((c) => c.kind === 'vo-late').map((c) => c.line));
  return { changes, movers: movers.filter((m) => !(m.track.kind === 'captions' && waiting.has(m.item.line))) };
}

const moved = (m, fps) => ({
  id: m.id, slot: m.item.slot ?? null, track: m.track.id, kind: 'item-moved', at_f: m.item.start_f,
  text: `${subjectOf(m.item)}: ${what(m.track, 'moved')} ${secs(m.delta, fps)} ${m.delta >= 0 ? 'later' : 'earlier'}`,
});

/**
 * Start-only moves. A reordered V1 clip is one sentence ("moved to after b0-3") and the pieces travelling with it
 * are left out; explicit `move` ops (also undone/redone) and lone movers stay item-moved; the rest collapse into one
 * ripple per delta.
 */
function rippleChanges(movers, ops, b, fps) {
  const changes = [];
  const handled = new Set();
  const v1 = b.tracks.find((t) => t.id === 'V1')?.items ?? [];
  const byId = new Map(movers.map((m) => [m.id, m]));
  for (const op of ops.filter((o) => o.op === 'reorder')) {
    const m = byId.get(op.args?.id);
    if (!m || m.track.id !== 'V1' || handled.has(m.id)) continue;
    handled.add(m.id);
    const k = v1.findIndex((i) => i.id === m.id);
    const prev = k > 0 ? v1[k - 1] : null;
    changes.push({ ...moved(m, fps), text: `${subjectOf(m.item)}: moved ${prev ? `to after ${subjectOf(prev)}` : 'to the start'}` });
    const oldEnd = m.old.start_f + m.old.dur_f;
    for (const x of movers) {
      if (x.track.id !== 'V1' && x.delta === m.delta && x.old.start_f >= m.old.start_f && x.old.start_f < oldEnd) handled.add(x.id);
    }
  }
  const explicit = new Set(ops.filter((o) => o.op === 'move').map((o) => o.args?.id));
  const reordered = ops.some((o) => o.op === 'reorder');
  const groups = new Map();
  for (const m of movers) {
    if (handled.has(m.id)) continue;
    if (explicit.has(m.id)) {
      changes.push(moved(m, fps));
      continue;
    }
    if (!groups.has(m.delta)) groups.set(m.delta, []);
    groups.get(m.delta).push(m);
  }
  for (const [delta, ms] of groups) {
    if (ms.length === 1) {
      changes.push(moved(ms[0], fps));
      continue;
    }
    const ids = ms.map((m) => m.id);
    const atF = Math.min(...ms.map((m) => m.at_f));
    const clips = ms.filter((m) => m.track.id === 'V1').length;
    const count = clips ? plural(clips, reordered ? 'clip' : 'later clip') : plural(ms.length, reordered ? 'piece' : 'later piece');
    const dir = `${secs(delta, fps)} ${delta >= 0 ? 'later' : 'earlier'}`;
    changes.push({ kind: 'ripple', id: null, slot: null, track: null, at_f: atF, ids, text: `${count} moved ${dir}${reordered ? ' to make room' : ''}` });
  }
  return changes;
}

/** Where a slot or VO line sits in the cut (V1 / A_VO first, then any track), else null. */
function startOf(tl, coll, id) {
  const key = coll === 'slots' ? (i) => i.slot === id : (i) => (i.vo_line ?? i.line) === id;
  const home = coll === 'slots' ? tl.tracks.find((t) => t.id === 'V1') : tl.tracks.find((t) => t.kind === 'audio' && t.role === 'dialogue');
  const hit = home?.items.find(key) ?? tl.tracks.flatMap((t) => t.items).find(key);
  return hit?.start_f ?? null;
}

const ASK = { snip: 'asked for a trim', fix: 'asked for a fix', reroll: 'asked for a re-roll', reject: 'asked for a replacement' };
const askOf = (v) => (typeof v === 'string' && Object.hasOwn(ASK, v) ? ASK[v] : undefined);
const verdictText = (v) => askOf(v) ?? (v === 'approve' ? 'approved' : v === 'superseded' ? 'marked as replaced by a newer take' : 'request cleared');

/** Slot and VO line changes: takes, picks, verdicts, comments, marks, locks. */
function reviewableChanges(a, b, fps) {
  const changes = [];
  for (const coll of ['slots', 'vo_lines']) {
    for (const [id, now] of Object.entries(b[coll])) {
      const old = a[coll][id];
      if (!old || same(old, now)) continue;
      const who = coll === 'slots' ? id : `${id} VO`;
      const at = startOf(b, coll, id) ?? startOf(a, coll, id);
      const base = { id, slot: coll === 'slots' ? id : null, track: null, at_f: at };
      for (const cid of Object.keys(now.candidates ?? {})) {
        if (!Object.hasOwn(old.candidates ?? {}, cid)) changes.push({ ...base, kind: 'take-added', text: `${who}: new take ${cid}` });
      }
      for (const cid of Object.keys(old.candidates ?? {})) {
        if (!Object.hasOwn(now.candidates ?? {}, cid)) changes.push({ ...base, kind: 'take-removed', text: `${who}: take ${cid} removed` });
      }
      if (old.active !== now.active) {
        const d0 = old.candidates?.[old.active]?.dur_f;
        const d1 = now.candidates?.[now.active]?.dur_f;
        const longer = d0 != null && d1 != null && d0 !== d1 ? `, ${secs(d1 - d0, fps)} ${d1 > d0 ? 'longer' : 'shorter'}` : '';
        changes.push({ ...base, kind: 'take-picked', text: `${who}: take ${now.active ?? 'none'} picked (was ${old.active ?? 'none'})${longer}` });
      }
      const r0 = old.review ?? {};
      const r1 = now.review ?? {};
      if ((r0.verdict ?? '') !== (r1.verdict ?? '')) {
        const note = r1.note && askOf(r1.verdict) ? `: "${r1.note}"` : '';
        changes.push({ ...base, kind: 'verdict', text: `${who}: ${verdictText(r1.verdict ?? '')}${note}` });
      } else {
        const parts = [];
        if (!same(r0.note ?? '', r1.note ?? '')) parts.push(r1.note ? `note changed to "${r1.note}"` : 'note cleared');
        if (!same(r0.tags ?? [], r1.tags ?? [])) parts.push((r1.tags ?? []).length ? `tags changed (${r1.tags.join(', ')})` : 'tags cleared');
        if (parts.length) changes.push({ ...base, kind: 'verdict', text: `${who}: ${parts.join(', ')}` });
      }
      if (!same(r0.marks ?? [], r1.marks ?? []) || (r0.marks_at_f ?? null) !== (r1.marks_at_f ?? null)) {
        const n = (r1.marks ?? []).length;
        changes.push({ ...base, kind: 'marks', at_f: r1.marks_at_f ?? at, text: n ? `${who}: ${plural(n, 'mark')} drawn` : `${who}: marks cleared` });
      }
      const c0 = old.comments ?? [];
      const c1 = now.comments ?? [];
      const sharedPrefix = c0.every((c, i) => same(c, c1[i]));
      if (sharedPrefix) {
        for (const c of c1.slice(c0.length)) changes.push({ ...base, kind: 'comment', at_f: c.at_f ?? at, text: `${who}: ${c.actor} commented "${c.text}"` });
      } else if (c1.every((c, i) => same(c, c0[i]))) {
        changes.push({ ...base, kind: 'comment', text: `${who}: ${plural(c0.length - c1.length, 'comment')} removed` });
      } else if (!same(c0, c1)) {
        changes.push({ ...base, kind: 'comment', text: `${who}: comments changed (${c0.length} -> ${c1.length})` });
      }
      if (Boolean(old.locked) !== Boolean(now.locked)) {
        changes.push({ ...base, kind: now.locked ? 'locked' : 'unlocked', text: `${who}: ${now.locked ? 'locked' : 'unlocked'}` });
      }
    }
  }
  return changes;
}

function markerChanges(a, b) {
  const before = new Map(a.markers.map((m) => [m.id, m]));
  const after = new Map(b.markers.map((m) => [m.id, m]));
  const changes = [];
  const base = (m) => ({ kind: 'marker', id: m.id, slot: null, track: null, at_f: m.at_f });
  for (const [id, m] of after) {
    const old = before.get(id);
    if (!old) changes.push({ ...base(m), text: `marker "${m.label}" added` });
    else if (!same(old, m)) changes.push({ ...base(m), text: `marker "${m.label}" changed` });
  }
  for (const [id, m] of before) if (!after.has(id)) changes.push({ ...base(m), text: `marker "${m.label}" removed` });
  return changes;
}

/** P4: Shorts and dubs added, changed or removed. One sentence per view. */
function viewChanges(a, b, fps) {
  const before = a.views ?? {};
  const after = b.views ?? {};
  const changes = [];
  const v1Of = (tl) => tl.tracks.find((t) => t.id === 'V1')?.items ?? [];
  const slotOf = (tl, itemId) => v1Of(tl).find((i) => i.id === itemId)?.slot ?? itemId;
  const startOfView = (tl, v) => (v?.kind === 'short' ? shortPieces(tl, v).find((p) => p.ok)?.start_f ?? null : null);
  const base = (id, v, tl) => ({ id, slot: null, track: null, at_f: startOfView(tl, v) });
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const [old, now] = [Object.hasOwn(before, id) ? before[id] : null, Object.hasOwn(after, id) ? after[id] : null];
    if (same(old, now)) continue;
    if (!old) {
      const len = now.kind === 'short' ? shortPieces(b, now).filter((p) => p.ok).reduce((s, p) => s + p.end_f - p.start_f, 0) : null;
      changes.push({ ...base(id, now, b), kind: 'view-added', text: `${viewName(id, now)} added${len ? `, ${secs(len, fps)}` : ''}` });
      continue;
    }
    if (!now) {
      changes.push({ ...base(id, old, a), kind: 'view-removed', text: `${viewName(id, old)} removed` });
      continue;
    }
    const parts = [];
    if (!same(old.pieces, now.pieces)) {
      const first = (v, tl) => slotOf(tl, v.pieces?.[0]?.[0]);
      const last = (v, tl) => slotOf(tl, v.pieces?.at(-1)?.[1]);
      if (first(old, a) !== first(now, b)) parts.push(`now starts at ${first(now, b)}`);
      if (last(old, a) !== last(now, b)) parts.push(`now ends at ${last(now, b)}`);
      if (!parts.length) parts.push(`pieces changed (${plural(now.pieces.length, 'piece')})`);
    }
    if (!same(old.title, now.title)) parts.push(`title changed to "${now.title ?? ''}"`);
    if (!same(old.eyebrow, now.eyebrow)) parts.push('eyebrow changed');
    if (!same(old.hook, now.hook)) parts.push('hook changed');
    if (!same(old.end, now.end)) parts.push('end card changed');
    if (!same(old.captions, now.captions)) parts.push(now.captions === false ? 'captions off' : 'captions on');
    if (!same(old.takes, now.takes)) {
      const n = new Set([...Object.keys(old.takes ?? {}), ...Object.keys(now.takes ?? {})].filter((l) => !same(old.takes?.[l], now.takes?.[l]))).size;
      parts.push(`${plural(n, 'take')} changed`);
    }
    if (!same(old.mute_clip_lines, now.mute_clip_lines) || !same(old.max_speed, now.max_speed) || !same(old.lines_file, now.lines_file) || !same(old.lang, now.lang)) parts.push('settings changed');
    const r0 = old.review ?? {};
    const r1 = now.review ?? {};
    if ((r0.verdict ?? '') !== (r1.verdict ?? '')) parts.push(r1.verdict === 'approve' ? 'approved' : r1.verdict === 'redo' ? `asked for a redo${r1.note ? `: "${r1.note}"` : ''}` : 'request cleared');
    else if ((r0.note ?? '') !== (r1.note ?? '')) parts.push(r1.note ? `note changed to "${r1.note}"` : 'note cleared');
    changes.push({ ...base(id, now, b), kind: 'view-changed', text: `${viewName(id, now)}: ${parts.join(', ') || 'changed'}` });
  }
  return changes;
}

/** Which ops can produce each change kind (for per-change actors). */
const TIMING = ['insert', 'remove', 'move', 'reorder', 'trim', 'trim_many', 'set-speed'];
const KIND_OPS = {
  'item-added': ['insert'], 'item-removed': ['remove'], 'item-moved': TIMING, ripple: TIMING, 'vo-late': TIMING,
  'item-trimmed': ['trim', 'trim_many', 'set-speed'], 'item-speed': ['set-speed'], 'item-gain': ['set-gain'],
  'take-added': ['add-candidate'], 'take-removed': ['add-candidate'], 'take-picked': ['pick-candidate'],
  verdict: ['set-verdict', 'approve'], marks: ['mark'], comment: ['comment'], locked: ['lock', 'approve'], unlocked: ['unlock'],
  marker: ['add-marker', 'remove-marker'],
  'item-slipped': ['slip'], 'item-gain-shape': ['set-gain-points', 'trim', 'trim_many'],
  'view-added': ['view-add', 'restore'], 'view-changed': ['view-set', 'restore'], 'view-removed': ['view-remove', 'restore'],
};

/**
 * diff(a, b, {log}) -> {from_rev, to_rev, changes: [{kind, id, slot, track, at_f, text, actors}]}, sorted by at_f.
 * With the log, `actors` lists who made each change between the two revs (log lines that touched its ids with an op
 * that makes that kind of change; any line that touched the ids when none matches), and explicit `move` / `reorder`
 * ops are told apart from ripple.
 */
export function diff(a, b, { log = [] } = {}) {
  const fps = b.fps;
  const lo = Math.min(a.rev, b.rev);
  const hi = Math.max(a.rev, b.rev);
  const bySeq = new Map(log.map((l) => [l.seq, l]));
  const lines = linesBetween(log, lo, hi).map((l) => ({ line: l, op: effectiveOp(l, bySeq), ids: touchedIds(l) }));
  const ops = lines.map((x) => x.op).filter(Boolean);
  const { changes: itemCh, movers } = itemChanges(a, b, fps);
  const changes = [...itemCh, ...rippleChanges(movers, ops, b, fps), ...reviewableChanges(a, b, fps), ...markerChanges(a, b), ...viewChanges(a, b, fps)];
  for (const c of changes) {
    const ids = c.kind === 'ripple' ? c.ids : c.kind === 'marker' ? ['markers'] : c.kind.startsWith('view-') ? [`view:${c.id}`] : [c.id];
    const touching = lines.filter((x) => x.ids.some((t) => ids.includes(t)));
    const kinds = Object.hasOwn(KIND_OPS, c.kind) ? KIND_OPS[c.kind] : null;
    const matching = kinds ? touching.filter((x) => kinds.includes(x.op?.op)) : [];
    c.actors = [...new Set((matching.length ? matching : touching).map((x) => x.line.actor))];
  }
  // P4 versions: a restore that carries a label ("version before-trim") is told once
  for (const x of lines) {
    if (x.line.op === 'undo' || x.op?.op !== 'restore' || typeof x.op.args?.label !== 'string') continue;
    changes.unshift({ kind: 'version-restore', id: null, slot: null, track: null, at_f: null, text: `Went back to ${x.op.args.label}`, actors: [x.line.actor] });
  }
  changes.sort((x, y) => (x.at_f ?? Number.MAX_SAFE_INTEGER) - (y.at_f ?? Number.MAX_SAFE_INTEGER));
  return { from_rev: a.rev, to_rev: b.rev, changes };
}

/**
 * The diff of a timeline's history: from/to revs (default from = seen.editor clamped into what the log can rebuild,
 * to = current). An explicit from/to the log cannot reach still throws.
 */
export function diffRevs(tl, log, { from, to } = {}) {
  const f = from ?? defaultFrom(tl, log);
  const t = to ?? tl.rev;
  const [x, y] = timelinePair(tl, log, f, t);
  return diff(x, y, { log });
}

/**
 * Ids (items, their slots and VO lines, slots, VO lines, "markers") of what changed since `sinceRev`, for "Play what
 * changed". Taken from the diff, so a shot that only slid in time after someone else's edit (a ripple row) is left
 * out, and a change whose actors are all `exceptActor` is skipped. sinceRev is clamped into what the log can rebuild.
 * Returns {since_rev, ids}.
 */
export function changedSince(tl, log, sinceRev, { exceptActor } = {}) {
  const lo = earliestRev(tl, log);
  const from = Math.min(Math.max(Number.isInteger(sinceRev) ? sinceRev : lo, lo), tl.rev);
  const d = diffRevs(tl, log, { from, to: tl.rev });
  const items = itemIndex(tl);
  const ids = new Set();
  for (const c of d.changes) {
    if (c.kind === 'ripple') continue;
    if (exceptActor != null && c.actors.length && c.actors.every((a) => a === exceptActor)) continue;
    if (c.kind === 'marker') {
      ids.add('markers');
      continue;
    }
    if (c.kind.startsWith('view-')) {
      ids.add(`view:${c.id}`);
      continue;
    }
    if (c.kind === 'version-restore') continue;
    for (const v of [c.id, c.slot]) if (v != null) ids.add(v);
    const it = items.get(c.id)?.item;
    for (const v of [it?.vo_line, it?.line]) if (v != null) ids.add(v);
  }
  return { since_rev: from, ids: [...ids] };
}
