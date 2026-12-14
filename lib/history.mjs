// ai-cut history: the timeline as it was at an earlier rev, rebuilt from the ops log's inverses.
// Pure: never touches the file. Every log line (undo, redo and set-seen included) carries an exact inverse.

import { apply, restoreInPlace } from './ops.mjs';
import { fail, validate } from './schema.mjs';

/** Log lines with rev in (from, to], oldest first. */
export const linesBetween = (log, from, to) => log.filter((l) => l.rev > from && l.rev <= to).sort((a, b) => a.rev - b.rev);

/**
 * Walk `tl` (owned by the caller, at rev `atRev`) back to `rev` in place: every inverse applied without cloning,
 * computing inverses or validating per step; one validation at the end.
 */
function walkBack(tl, atRev, log, rev) {
  if (!Number.isInteger(rev) || rev < 0 || rev > atRev) throw fail('E_NOT_FOUND', `rev ${rev} is outside 0..${atRev}`);
  if (rev === atRev) return tl;
  const lines = linesBetween(log, rev, atRev);
  const revs = new Set(lines.map((l) => l.rev));
  for (let r = rev + 1; r <= atRev; r++) {
    if (!revs.has(r)) throw fail('E_NOT_FOUND', `the ops log has no line for rev ${r}: cannot rebuild rev ${rev}`);
  }
  if (lines.length !== atRev - rev) throw fail('E_INVALID', `the ops log has ${lines.length - (atRev - rev)} duplicate rev(s) between ${rev} and ${atRev}`);
  for (const line of lines.reverse()) {
    if (line.inverse?.op !== 'restore') throw fail('E_INVALID', `log line seq ${line.seq} has no restore inverse`);
    restoreInPlace(tl, line.inverse.args);
  }
  tl.rev = rev;
  const { ok, errors } = validate(tl);
  if (!ok) throw fail('E_INVALID', `rebuilt rev ${rev} is not valid: ${errors[0]}`, { errors });
  return tl;
}

/**
 * The timeline as it was at `rev`: apply the inverse of every log line with rev > target, newest first.
 * E_NOT_FOUND if rev is outside 0..current.rev or the log does not reach back that far; E_INVALID on duplicate revs.
 */
export function timelineAt(current, log, rev) {
  return walkBack(structuredClone(current), current.rev, log, rev);
}

/** Both ends of a diff in one pass: the newer rev is rebuilt from current, the older one from that. Returns [atFrom, atTo]. */
export function timelinePair(current, log, from, to) {
  const [newer, older] = from >= to ? [from, to] : [to, from];
  const hi = timelineAt(current, log, newer);
  const lo = walkBack(structuredClone(hi), newer, log, older);
  return from >= to ? [hi, lo] : [lo, hi];
}

/** The earliest rev the log can rebuild from `current` (current.rev when the log is empty). */
export function earliestRev(current, log) {
  const revs = new Set(log.map((l) => l.rev));
  let r = current.rev;
  while (r > 0 && revs.has(r)) r--;
  return r;
}

/** Default `from` for "what changed": seen.editor, clamped into what the log can rebuild (never an error). */
export function defaultFrom(tl, log) {
  const lo = earliestRev(tl, log);
  const seen = tl.seen?.editor;
  if (!Number.isInteger(seen) || seen < lo) return lo;
  return Math.min(seen, tl.rev);
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Robustness (7 Dec 2026): replay log lines FORWARD from `base` (a backup at rev base.rev) to rebuild a lost
 * timeline.json. Each line is re-run (a normal op with its actor; undo / redo apply the inverse of the line they name)
 * and accepted only when the inverse it produces equals the one in the log, so the result is exact. Stops at the first
 * line that cannot be replayed. `all` = every parsed log line (to look up what undo / redo lines name), `lines` = the
 * ones to replay, oldest first. Returns {timeline, rev, replayed, stopped: null | {seq, rev, why}}.
 */
export function replayForward(base, lines, all = lines) {
  const bySeq = new Map(all.map((l) => [l.seq, l]));
  let tl = structuredClone(base);
  let replayed = 0;
  for (const line of lines) {
    const stop = (why) => ({ timeline: tl, rev: tl.rev, replayed, stopped: { seq: line.seq, rev: line.rev, why } });
    if (line.rev !== tl.rev + 1) return stop(`the log goes from rev ${tl.rev} to rev ${line.rev}`);
    let op;
    if (line.op === 'undo' || line.op === 'redo') {
      const target = bySeq.get(line.args?.[line.op === 'undo' ? 'undoes' : 'redoes']);
      if (!target?.inverse) return stop(`it ${line.op}s a log line that is not in the log`);
      op = { ...target.inverse, actor: line.actor ?? 'agent' };
    } else op = { op: line.op, args: line.args ?? {}, actor: line.actor ?? 'agent' };
    let r;
    try {
      r = apply(tl, op);
    } catch (e) {
      return stop(`it is refused now (${e.message})`);
    }
    if (!sameJson(r.inverse, line.inverse)) return stop('replaying it does not give the same result as the first time');
    r.timeline.rev = line.rev;
    tl = r.timeline;
    replayed++;
  }
  return { timeline: tl, rev: tl.rev, replayed, stopped: null };
}
