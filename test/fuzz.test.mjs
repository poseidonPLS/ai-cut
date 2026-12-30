// Robustness (7 Dec 2026): seeded random edit sequences through the real store (commit / undo / redo on disk).
// Deterministic: every run uses the seeds below. A failure names its seed and step; rerun one seed with
// AI_CUT_FUZZ_SEED=<seed> node --test test/fuzz.test.mjs (AI_CUT_FUZZ_STEPS=<n> for longer runs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { diffRevs } from '../lib/diff.mjs';
import { lint } from '../lib/lint.mjs';
import { apply, restoreArgsTo } from '../lib/ops.mjs';
import { toOtio } from '../lib/otio.mjs';
import { redoQueue } from '../lib/queue.mjs';
import { validate, VERDICTS } from '../lib/schema.mjs';
import { commit, paths, readLog, redo, serialize, undo } from '../lib/store.mjs';
import { fixture, removeDir, tempEpisode } from './_helpers.mjs';

process.env.AI_CUT_TEST_NO_FSYNC = '1'; // thousands of commits: the crash tests cover fsync, this covers logic

export const SEEDS = [1, 7, 13, 16, 42, 1234, 99991, 314159, 2718281, 8675309];
const STEPS = Number(process.env.AI_CUT_FUZZ_STEPS) || 250;
const STATS = {};
const ONLY = process.env.AI_CUT_FUZZ_SEED ? [Number(process.env.AI_CUT_FUZZ_SEED)] : null;

/** mulberry32: small, fast, deterministic. */
function prng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = (xs) => xs[Math.floor(next() * xs.length)];
  return { next, int, pick, chance: (p) => next() < p };
}

const SHORT = { kind: 'short', title: 'Mini', pieces: [['v1_001', 'v1_005']], hook: [['WHY', 'WHITE']], end: [['FULL EPISODE', 'WHITE']], captions: true, review: { verdict: '', note: '' } };

/** The fixtures the fuzz starts from: the mini cut as shipped, with no locks, and with a Short view. */
function starts() {
  const plain = fixture();
  const unlocked = fixture();
  for (const s of Object.values(unlocked.slots)) s.locked = false;
  for (const l of Object.values(unlocked.vo_lines)) l.locked = false;
  const withView = apply(fixture(), { op: 'view-add', args: { id: 's1', view: SHORT } }).timeline;
  return [['mini', plain], ['mini-unlocked', unlocked], ['mini-view', withView]];
}

const itemsOf = (tl, id) => tl.tracks.find((t) => t.id === id)?.items ?? [];
const allItems = (tl) => tl.tracks.flatMap((t) => t.items);
/** Bytes with rev blanked: undo and redo add revs, so "the same timeline" means the same bytes apart from rev. */
const body = (tl) => serialize({ ...tl, rev: 0 });

/** Overlap in frames of each neighbouring pair on the dialogue track, keyed by the pair's ids. */
function voOverlaps(tl) {
  const out = new Map();
  for (const t of tl.tracks) {
    if (t.role !== 'dialogue' && t.id !== 'A_VO') continue;
    const xs = [...t.items].sort((a, b) => a.start_f - b.start_f);
    for (let k = 1; k < xs.length; k++) {
      const ov = xs[k - 1].start_f + xs[k - 1].dur_f - xs[k].start_f;
      if (ov > 0) out.set(`${xs[k - 1].id}|${xs[k].id}`, ov);
    }
  }
  return out;
}

function invariants(tl, where, importOverlaps) {
  const v = validate(tl);
  assert.ok(v.ok, `${where}: schema: ${v.errors?.[0]}`);
  const v1 = itemsOf(tl, 'V1');
  for (let k = 0; k < v1.length; k++) {
    if (k) assert.ok(v1[k].start_f >= v1[k - 1].start_f + v1[k - 1].dur_f, `${where}: V1 ${v1[k - 1].id} overlaps or is out of order with ${v1[k].id}`);
  }
  for (const i of allItems(tl)) {
    assert.ok(Number.isInteger(i.start_f) && i.start_f >= 0, `${where}: ${i.id} start_f ${i.start_f}`);
    // a caption whose on-camera words were trimmed away is hidden: dur_f 0 with all its frames kept in cut_f
    const hidden = i.dur_f === 0 && i.line !== undefined && i.cut_f > 0;
    assert.ok(Number.isInteger(i.dur_f) && (i.dur_f > 0 || hidden), `${where}: ${i.id} dur_f ${i.dur_f}`);
  }
  const ids = allItems(tl).map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, `${where}: item ids repeat`);
  // settle is idempotent: an empty restore runs settle and the checks again and must change nothing
  assert.equal(body(apply(tl, { op: 'restore', args: {} }).timeline), body(tl), `${where}: settle is not idempotent`);
  for (const [pair, ov] of voOverlaps(tl)) {
    assert.ok(ov <= (importOverlaps.get(pair) ?? 0), `${where}: VO ${pair} overlaps by ${ov} frames (at import ${importOverlaps.get(pair) ?? 0})`);
  }
}

const capsOf = (tl) => tl.tracks.filter((t) => t.kind === 'captions').flatMap((t) => t.items);
const voItemsOf = (tl) => tl.tracks.filter((t) => t.kind === 'audio' && t.role === 'dialogue').flatMap((t) => t.items);
const lineOf = (i) => i.line ?? i.vo_line;

/** The VO item a caption belongs to (lib/vo.mjs ownerOf): the one of its line whose span holds it, else the nearest. */
function ownerOf(tl, cap) {
  const list = voItemsOf(tl).filter((v) => lineOf(v) === cap.line).sort((a, b) => a.start_f - b.start_f);
  if (!list.length) return null;
  return list.findLast((o) => o.start_f <= cap.start_f && cap.start_f < o.start_f + o.dur_f)
    ?? list.reduce((best, o) => (Math.abs(o.start_f - cap.start_f) < Math.abs(best.start_f - cap.start_f) ? o : best));
}

/** One line per timeline for failure messages: every non-music item as id:line@start+dur. */
const dump = (tl) => tl.tracks.filter((t) => t.id !== 'A_MUS' && t.id !== 'G1').map((t) => `${t.id}[${t.items.map((i) => `${i.id}:${lineOf(i) ?? i.slot}@${i.start_f}+${i.dur_f}${i.late_f ? `L${i.late_f}` : ''}${i.cut_f ? `c${i.cut_f}` : ''}`).join(' ')}]`).join(' ');

/** Overlapping caption pairs at the same pos: Map 'idA|idB' -> frames from A's start to the next caption's (the cut A would get). */
function capOverlaps(tl) {
  const out = new Map();
  const caps = capsOf(tl).filter((c) => c.dur_f > 0).sort((a, b) => a.start_f - b.start_f);
  for (let i = 0; i < caps.length; i++) {
    const pos = caps[i].pos ?? 'bottom';
    const next = caps.slice(i + 1).find((c) => (c.pos ?? 'bottom') === pos); // the caption a cut would end it at
    for (let j = i + 1; j < caps.length && caps[j].start_f < caps[i].start_f + caps[i].dur_f; j++) {
      if ((caps[j].pos ?? 'bottom') === pos) out.set(`${caps[i].id}|${caps[j].id}`, next.start_f - caps[i].start_f);
    }
  }
  return out;
}

/**
 * Trial follow-up (7 Dec 2026): captions of a narrated line keep their offset from that line's VO item through every
 * op (restore excepted, and a caption moved, edge-trimmed or rolled by hand), and no op makes two captions at the same pos newly overlap,
 * unless they overlapped before or the cut would leave the earlier one under 12 frames (lib/vo.mjs CAPTION_MIN_F).
 */
function captionInvariants(before, after, op, where) {
  if (op.op === 'restore') return;
  // placed by hand: a move, an edge trim, a roll between two captions (U3)
  const hand = new Set(op.op === 'move' ? [op.args.id] : op.op === 'trim_edge' ? [op.args.item] : op.op === 'roll' ? [op.args.left, op.args.right] : []);
  // a narration item trimmed at its edge (8 Dec 2026): its words stay put, so its line's captions stay put (or are
  // clipped at the moved edge) instead of following the item's start
  const trimmedVo = voItemsOf(before).filter((v) => hand.has(v.id) || (op.op === 'trim' && v.id === op.args.id));
  const capsBefore = new Map(capsOf(before).map((c) => [c.id, c]));
  for (const v of trimmedVo) {
    for (const c of capsOf(before).filter((x) => x.line === lineOf(v))) {
      hand.add(c.id);
      const now = capsOf(after).find((x) => x.id === c.id);
      if (now && now.dur_f > 0 && capsBefore.get(c.id).dur_f > 0) assert.ok(now.start_f >= c.start_f, `${where}: ${c.id} moved earlier after a narration trim`);
    }
  }
  const capsAfter = new Map(capsOf(after).map((c) => [c.id, c]));
  const voAfter = new Map(voItemsOf(after).map((v) => [v.id, v]));
  for (const cap of capsOf(before)) {
    const owner = ownerOf(before, cap);
    const now = capsAfter.get(cap.id);
    const vo = owner && voAfter.get(owner.id);
    if (!owner || !now || !vo || hand.has(cap.id)) continue;
    if (vo.start_f + cap.start_f - owner.start_f < 0 && now.start_f === 0) continue; // the offset would start before the cut: clamped to 0
    assert.equal(now.start_f - vo.start_f, cap.start_f - owner.start_f, `${where}: ${cap.id} (line ${cap.line}) left its VO item ${owner.id} `
      + `(caption ${cap.start_f} -> ${now.start_f}, VO ${owner.start_f}+${owner.dur_f} -> ${vo.start_f}; ${dump(before)} => ${dump(after)})`);
  }
  const old = capOverlaps(before);
  for (const [pair, gap] of capOverlaps(after)) {
    if (old.has(pair) || gap < 12 || pair.split('|').some((id) => hand.has(id))) continue;
    assert.fail(`${where}: captions ${pair} newly overlap (${dump(before)} => ${dump(after)})`);
  }
}

/** One random op for the current timeline. Mostly sensible, sometimes wrong on purpose (refusals are tested too). */
function randomOp(r, tl, snapshots) {
  const v1 = itemsOf(tl, 'V1');
  const anyItem = r.pick(allItems(tl));
  const clip = r.pick(v1);
  const slotIds = Object.keys(tl.slots);
  const lineIds = Object.keys(tl.vo_lines);
  const target = r.chance(0.7) ? { slot: r.pick(slotIds) } : { vo_line: r.pick(lineIds) };
  const bad = r.chance(0.08); // a junk value somewhere
  const junk = () => r.pick([NaN, Infinity, -1, 1.5, 1e12, '12', null, {}, [], 'x'.repeat(5000), 'a\u0007b']);
  const u3 = r.chance(0.35);
  const vPick = () => r.pick(v1).id;
  const mediaArgs = () => ({ media: `edit/media/f${r.int(1, 3)}.mp4`, kind: 'video', src_out_f: r.int(10, 80), at_f: bad ? junk() : r.int(0, 400) });
  const textItems = allItems(tl).filter((i) => i.kind === 'text');
  if (u3) {
    switch (r.pick(['blade', 'blade', 'blade_all', 'lift', 'insert', 'append', 'overwrite', 'connect', 'roll', 'slide', 'slide', 'enable', 'track_set', 'add_text', 'caption_set', 'fade', 'move_track', 'add_media', 'trim_edge', 'roll_off_v1'])) {
      case 'blade': return { op: 'blade', args: { item: r.chance(0.7) ? vPick() : anyItem.id, at_f: bad ? junk() : anyItem.start_f + r.int(0, anyItem.dur_f) } };
      case 'blade_all': return { op: 'blade_all', args: { at_f: r.int(0, 400) } };
      case 'lift': return { op: 'lift', args: { item: r.chance(0.7) ? vPick() : anyItem.id } };
      case 'insert': return { op: 'insert', args: mediaArgs() };
      case 'append': { const { at_f: _a, ...a } = mediaArgs(); return { op: 'append', args: a }; }
      case 'overwrite': return { op: 'overwrite', args: mediaArgs() };
      case 'connect': return { op: 'connect', args: mediaArgs() };
      case 'roll': { const k = r.int(0, v1.length - 2); return { op: 'roll', args: { left: v1[k].id, right: v1[k + 1].id, delta_f: bad ? junk() : r.pick([-6, -2, 1, 3, 9]) } }; }
      case 'slide': return { op: 'slide', args: { item: vPick(), delta_f: bad ? junk() : r.pick([-4, -1, 2, 5]) } };
      case 'enable': return { op: 'enable', args: { item: vPick(), on: r.chance(0.5) } };
      case 'track_set': return { op: 'track_set', args: { track: r.pick(tl.tracks).id, [r.pick(['mute', 'solo', 'lock', 'hidden'])]: r.chance(0.6) } };
      case 'add_text': return { op: 'add_text', args: { at_f: r.int(0, 400), dur_f: bad ? junk() : r.int(5, 60), text: `title ${r.int(1, 9)}`, ...(r.chance(0.5) ? { style: 'title' } : {}) } };
      case 'caption_set': return { op: 'caption_set', args: { item: r.chance(0.5) && textItems.length ? r.pick(textItems).id : r.pick(capsOf(tl)).id, text: bad ? junk() : `new words ${r.int(1, 9)}` } };
      case 'fade': { const g = r.pick([...itemsOf(tl, 'A_MUS'), ...itemsOf(tl, 'A_VO'), ...v1]); return { op: 'fade', args: { item: g.id, in_f: r.int(0, 30), out_f: r.int(0, 30) } }; }
      case 'move_track': {
        const mv = r.pick([...textItems, ...itemsOf(tl, 'G1'), ...capsOf(tl)]);
        return { op: 'move', args: { id: mv.id, track: r.pick(tl.tracks.filter((t) => t.kind === (tl.tracks.find((x) => x.items.includes(mv))?.kind))).id, start_f: r.int(0, 300) } };
      }
      case 'trim_edge': {
        const g = r.pick([...itemsOf(tl, 'A_MUS'), ...itemsOf(tl, 'G1'), ...capsOf(tl), ...textItems, ...itemsOf(tl, 'A_VO')]);
        return { op: 'trim_edge', args: { item: g.id, [r.pick(['start_delta_f', 'end_delta_f'])]: bad ? junk() : r.pick([-12, -3, 2, 8]) } };
      }
      case 'roll_off_v1': {
        const caps = capsOf(tl);
        const k = r.int(0, Math.max(0, caps.length - 2));
        return { op: 'roll', args: { left: caps[k]?.id ?? 'x', right: caps[k + 1]?.id ?? 'y', delta_f: bad ? junk() : r.pick([-4, 3]) } };
      }
      case 'add_media': return { op: 'add_media', args: { files: [{ file: `edit/media/n${r.int(1, 6)}.${r.pick(['mp4', 'wav', 'png'])}`, dur_f: 50 }] } };
    }
  }
  switch (r.pick(['trim', 'trim', 'trim_many', 'speed', 'slip', 'slip', 'reorder', 'remove', 'move', 'add-candidate', 'pick', 'verdict', 'comment', 'mark', 'lock', 'unlock', 'gain', 'gain-points', 'view', 'restore', 'marker'])) {
    case 'trim': {
      const inF = clip.src_in_f + r.int(-20, 20);
      return { op: 'trim', args: { id: clip.id, in_f: bad ? junk() : Math.max(0, inF), out_f: Math.max(inF + r.int(-5, 60), 0) } };
    }
    case 'trim_many': {
      const some = v1.filter(() => r.chance(0.5));
      return { op: 'trim_many', args: { trims: (some.length ? some : [clip]).map((c) => ({ id: c.id, out_f: bad ? junk() : Math.max(0, c.src_out_f + r.int(-30, 20)), hold_f: r.pick([0, 0, 4]) })) } };
    }
    case 'speed':
      return { op: 'set-speed', args: { id: clip.id, speed: bad ? junk() : r.pick([0.5, 0.75, 1, 1.25, 1.5, 2, 3]) } };
    case 'slip':
      return { op: 'slip', args: { id: clip.id, by_f: bad ? junk() : r.pick([-10, -3, -1, 1, 2, 5, 12]) } };
    case 'reorder':
      return { op: 'reorder', args: { id: clip.id, before: r.chance(0.2) ? null : r.pick(v1).id } };
    case 'remove':
      return { op: 'remove', args: { id: r.chance(0.6) ? clip.id : anyItem.id, ...(r.chance(0.3) ? { ripple: false } : {}) } };
    case 'move':
      return { op: 'move', args: { id: anyItem.id, start_f: bad ? junk() : Math.max(0, anyItem.start_f + r.int(-30, 30)) } };
    case 'add-candidate':
      return { op: 'add-candidate', args: { ...target, file: bad ? '../../etc/passwd' : `h3/clips/fuzz-${r.int(1, 999)}.mp4`, kind: 'H3' } };
    case 'pick': {
      const t = target.slot ? tl.slots[target.slot] : tl.vo_lines[target.vo_line];
      const c = Object.keys(t.candidates ?? {});
      return { op: 'pick-candidate', args: { ...target, candidate: c.length ? r.pick(c) : 'c9' } };
    }
    case 'verdict':
      return { op: 'set-verdict', args: { ...target, verdict: bad ? 'great' : r.pick(VERDICTS), note: `note ${r.int(1, 99)}` } };
    case 'comment':
      return { op: 'comment', args: { ...target, text: bad ? junk() : `fuzz comment ${r.int(1, 999)}`, at_f: r.int(0, 300) } };
    case 'mark':
      return { op: 'mark', args: { ...target, marks: bad ? junk() : [{ kind: 'pen', pts: [[r.int(0, 10000), r.int(0, 10000)]] }], at_f: r.int(0, 300) } };
    case 'lock':
      return { op: 'lock', args: target };
    case 'unlock':
      return { op: 'unlock', args: target };
    case 'gain': {
      const g = r.pick(allItems(tl).filter((i) => i.audio || 'gain' in i || 'gain_db' in i)) ?? anyItem;
      const which = r.pick(['gain', 'gain_db', 'enabled']);
      const val = which === 'gain' ? r.pick([0, 0.5, 1, 1.5]) : which === 'gain_db' ? r.pick([-12, -3, 0, 3]) : r.chance(0.5);
      return { op: 'set-gain', args: { id: g.id, [which]: bad ? junk() : val } };
    }
    case 'gain-points': {
      const g = r.pick([...itemsOf(tl, 'A_MUS'), ...itemsOf(tl, 'A_VO'), ...v1]);
      const pts = r.chance(0.2) ? [] : [[0, r.pick([-6, 0])], [Math.max(1, g.dur_f - 1), r.pick([-12, -3, 0])]];
      return { op: 'set-gain-points', args: { id: g.id, points: bad ? [[junk(), 0]] : pts } };
    }
    case 'view': {
      const has = tl.views && Object.hasOwn(tl.views, 's1');
      if (!has) return { op: 'view-add', args: { id: 's1', view: { ...SHORT, pieces: [[v1[0].id, v1.at(-1).id]] } } };
      if (r.chance(0.5)) return { op: 'view-remove', args: { id: 's1' } };
      return { op: 'view-set', args: { id: 's1', patch: { title: bad ? junk() : `Mini ${r.int(1, 9)}` } } };
    }
    case 'restore': {
      const back = r.pick(snapshots);
      try {
        return { op: 'restore', args: { ...restoreArgsTo(tl, back), label: 'fuzz restore' } };
      } catch {
        return { op: 'add-marker', args: { at_f: r.int(0, 400), label: 'fuzz' } }; // that snapshot has other tracks (U3 ops add some)
      }
    }
    case 'marker':
      return { op: 'add-marker', args: { at_f: bad ? junk() : r.int(0, 400), label: 'fuzz' } };
  }
  throw new Error('unreachable');
}

const read = (root) => ({ tl: fs.readFileSync(paths(root).timeline, 'utf8'), log: fs.existsSync(paths(root).log) ? fs.readFileSync(paths(root).log, 'utf8') : '' });

/** The other agents' read views must never throw on a valid cut. Failures are collected, not fatal (not my files). */
function readers(root, tl, log, problems, where) {
  for (const [name, fn] of [
    ['lint', () => lint(tl, { root })],
    ['diff', () => diffRevs(tl, log, { from: Math.max(log[0] ? log[0].rev - 1 : tl.rev, tl.rev - 5), to: tl.rev })],
    ['queue', () => redoQueue(tl, log, { root })],
    ['otio', () => toOtio(tl, root)],
  ]) {
    try {
      fn();
    } catch (e) {
      problems.push(`${where}: ${name} threw ${e.code ?? ''} ${e.message}`);
    }
  }
}

function runSeed(seed, name, start) {
  const r = prng(seed);
  const root = tempEpisode();
  const problems = [];
  try {
    fs.writeFileSync(paths(root).timeline, serialize(start));
    const importOverlaps = voOverlaps(start);
    const original = body(start);
    const snapshots = [structuredClone(start)];
    const undoBytes = [];
    const redoBytes = [];
    let applied = 0;
    let refused = 0;
    for (let step = 0; step < STEPS; step++) {
      const where = `seed ${seed} ${name} step ${step}`;
      const before = read(root);
      const tl = JSON.parse(before.tl);
      const roll = r.next();
      if (roll < 0.12) {
        // undo, check the bytes against our own record, sometimes redo straight away and check again
        if (!undoBytes.length) continue;
        undo(root, 'fuzz');
        const want = undoBytes.pop();
        assert.equal(body(JSON.parse(read(root).tl)), want, `${where}: undo did not give back the bytes before the last edit`);
        redoBytes.push(body(tl));
        if (r.chance(0.5)) {
          redo(root, 'fuzz');
          assert.equal(body(JSON.parse(read(root).tl)), redoBytes.pop(), `${where}: redo did not give back the bytes`);
          undoBytes.push(want);
        }
        continue;
      }
      const op = randomOp(r, tl, snapshots);
      try {
        commit(root, { ...op, actor: r.pick(['fuzz', 'editor', 'claude']) });
        applied++;
        STATS[`${op.op} ok`] = (STATS[`${op.op} ok`] ?? 0) + 1;
        undoBytes.push(body(tl));
        redoBytes.length = 0;
      } catch (e) {
        refused++;
        STATS[`${op.op} ${e.code}`] = (STATS[`${op.op} ${e.code}`] ?? 0) + 1;
        assert.ok(typeof e.code === 'string' && e.code.startsWith('E_'), `${where}: ${op.op} threw without a code: ${e.stack}`);
        assert.ok(!e.internal, `${where}: ${op.op} hit an unchecked crash (${e.message}) for ${JSON.stringify(op.args).slice(0, 300)}`);
        const now = read(root);
        assert.equal(now.tl, before.tl, `${where}: a refused ${op.op} changed timeline.json`);
        assert.equal(now.log, before.log, `${where}: a refused ${op.op} changed the log`);
        continue;
      }
      const after = JSON.parse(read(root).tl);
      invariants(after, `${where} after ${op.op}`, importOverlaps);
      captionInvariants(tl, after, op, `${where} after ${op.op} ${JSON.stringify(op.args).slice(0, 120)}`);
      if (step % 15 === 0) readers(root, after, readLog(root), problems, where);
      if (snapshots.length < 12 && r.chance(0.2)) snapshots.push(structuredClone(after));
    }
    while (redoBytes.length) {
      // edits the loop undid last stay redoable: redo them first, so "redo everything" ends where we are
      const cur = body(JSON.parse(read(root).tl));
      redo(root, 'fuzz');
      assert.equal(body(JSON.parse(read(root).tl)), redoBytes.pop(), `seed ${seed} ${name}: a pending redo did not give back the bytes`);
      undoBytes.push(cur);
    }
    const final = body(JSON.parse(read(root).tl));
    // undo everything back to the start, then redo everything forward again
    let n = 0;
    for (;;) {
      try {
        undo(root, 'fuzz');
        n++;
      } catch (e) {
        assert.equal(e.code, 'E_NOT_FOUND', `seed ${seed} ${name}: undo-all stopped with ${e.code} ${e.message}`);
        break;
      }
    }
    assert.equal(body(JSON.parse(read(root).tl)), original, `seed ${seed} ${name}: undoing all ${n} steps did not give the original bytes`);
    for (;;) {
      try {
        redo(root, 'fuzz');
      } catch (e) {
        assert.equal(e.code, 'E_NOT_FOUND', `seed ${seed} ${name}: redo-all stopped with ${e.code} ${e.message}`);
        break;
      }
    }
    assert.equal(body(JSON.parse(read(root).tl)), final, `seed ${seed} ${name}: redoing all steps did not give the final bytes`);
    return { applied, refused, problems };
  } finally {
    removeDir(root);
  }
}

for (const seed of ONLY ?? SEEDS) {
  test(`fuzz seed ${seed}: random edits keep the cut valid, refusals change nothing, undo and redo are byte-exact`, () => {
    const notes = [];
    for (const [name, start] of starts()) {
      const { applied, refused, problems } = runSeed(seed, name, start);
      assert.ok(applied > 10, `seed ${seed} ${name}: only ${applied} ops landed (${refused} refused)`);
      notes.push(...problems);
    }
    assert.deepEqual(notes, [], `lint/diff/queue/otio threw (report to their owner):\n${notes.join('\n')}`);
  });
}

test('fuzz: op mix (AI_CUT_FUZZ_STATS=1 prints it)', (t) => {
  if (process.env.AI_CUT_FUZZ_STATS) t.diagnostic(JSON.stringify(Object.fromEntries(Object.entries(STATS).sort())));
});

test('fuzz: the seeds list is fixed (rerun one with AI_CUT_FUZZ_SEED)', () => {
  assert.deepEqual(SEEDS, [1, 7, 13, 16, 42, 1234, 99991, 314159, 2718281, 8675309]);
  assert.ok(path.isAbsolute(paths('/x').timeline));
});
