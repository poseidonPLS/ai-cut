// P2: history, diff, lint, redo queue, approve.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { diff } from '../lib/diff.mjs';
import { timelineAt } from '../lib/history.mjs';
import { lint } from '../lib/lint.mjs';
import { apply } from '../lib/ops.mjs';
import { redoQueue } from '../lib/queue.mjs';
import { commit, load, readLog, redo, undo } from '../lib/store.mjs';
import { applyAndInvert, codeOf, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const withRoot = (fn) => () => {
  const root = tempEpisode();
  try {
    return fn(root);
  } finally {
    removeDir(root);
  }
};

/** Temp episode whose timeline starts at rev 0 with no log. */
function freshRoot() {
  const root = tempEpisode();
  const tl = load(root);
  tl.rev = 0;
  fs.writeFileSync(path.join(root, 'edit', 'timeline.json'), JSON.stringify(tl, null, 1) + '\n');
  return root;
}

// ---- history ----

test('timelineAt walks back over 20+ mixed ops, undos, redos and set-seen to every earlier rev exactly', () => {
  const root = freshRoot();
  try {
    const snaps = [load(root)];
    const step = (fn) => {
      fn();
      snaps.push(load(root));
    };
    const c = (op, args, actor = 'agent') => step(() => commit(root, { op, args, actor }));
    c('trim', { id: 'v1_002', out_f: 60 }, 'claude');
    c('set-speed', { id: 'v1_003', speed: 1.5 });
    c('add-candidate', { slot: 'a1-1', file: 'h3/clips/a1-1-v2.mp4', kind: 'H3' });
    c('pick-candidate', { slot: 'a1-2', candidate: 'c2' }, 'editor');
    c('set-verdict', { slot: 'a2-1', verdict: 'reroll', note: 'extra finger' }, 'editor');
    c('mark', { slot: 'a2-1', marks: [{ type: 'box', x0: 1, y0: 2, x1: 3, y1: 4 }], at_f: 130 }, 'editor');
    c('comment', { slot: 'b5-3', text: 'fine' }, 'editor');
    c('set-seen', { rev: 7 }, 'editor');
    step(() => undo(root, 'editor'));
    step(() => redo(root, 'editor'));
    c('lock', { slot: 'a1-1' });
    c('unlock', { slot: 'a1-1' });
    c('add-marker', { at_f: 100, label: 'here' });
    c('remove-marker', { id: 'mk_1' });
    c('set-gain', { id: 'vo_002', gain: 0.8 });
    c('set-gain', { id: 'mus_a', gain_db: -20 });
    c('move', { id: 'g1_001', start_f: 200 });
    c('remove', { id: 'v1_002' });
    step(() => undo(root));
    const last = load(root).tracks[0].items.at(-1);
    c('insert', { track: 'V1', item: { id: 'v1_006', slot: 'b5-4', start_f: last.start_f + last.dur_f, dur_f: 48, src_in_f: 0, src_out_f: 48, speed: 1, hold_f: 0, transition: 'cut', audio: { enabled: true, gain: 1 } } });
    c('approve', { slot: 'a2-1' }, 'editor');
    step(() => undo(root, 'editor'));
    step(() => redo(root, 'editor'));
    c('set-verdict', { vo_line: 'a1-1', verdict: 'reroll' }, 'editor');
    c('set-seen', { rev: 24 }, 'editor');
    const current = load(root);
    const log = readLog(root);
    assert.equal(current.rev, snaps.length - 1);
    assert.ok(log.length >= 20 && log.every((l) => l.inverse?.op === 'restore'));
    for (let r = 0; r <= current.rev; r++) assert.deepEqual(timelineAt(current, log, r), snaps[r], `rev ${r}`);
    assert.deepEqual(load(root), current, 'the file is untouched');
    assert.throws(() => timelineAt(current, log, current.rev + 1), codeOf('E_NOT_FOUND'));
    assert.throws(() => timelineAt(current, log, -1), codeOf('E_NOT_FOUND'));
    assert.throws(() => timelineAt(current, log.slice(3), 0), codeOf('E_NOT_FOUND'), 'log does not reach back');
  } finally {
    removeDir(root);
  }
});

// ---- approve ----

test('approve sets verdict approve and locks in one op; refused when locked; one undo step', withRoot((root) => {
  const tl = applyAndInvert(fixture(), { op: 'approve', args: { slot: 'a1-1' } });
  assert.equal(tl.slots['a1-1'].review.verdict, 'approve');
  assert.equal(tl.slots['a1-1'].locked, true);
  const vo = applyAndInvert(fixture(), { op: 'approve', args: { vo_line: 'a1-2' } });
  assert.deepEqual([vo.vo_lines['a1-2'].review.verdict, vo.vo_lines['a1-2'].locked], ['approve', true]);
  assert.throws(() => apply(fixture(), { op: 'approve', args: { slot: 'b5-3' } }), codeOf('E_LOCKED'));
  assert.throws(() => apply(fixture(), { op: 'approve', args: { slot: 'zz' } }), codeOf('E_NOT_FOUND'));
  const before = load(root);
  commit(root, { op: 'set-verdict', args: { slot: 'a1-1', verdict: 'reroll' } });
  const flagged = load(root);
  commit(root, { op: 'approve', args: { slot: 'a1-1' }, actor: 'editor' });
  assert.equal(readLog(root).length, 2);
  undo(root, 'editor');
  const back = load(root);
  assert.deepEqual({ ...back, rev: 0 }, { ...flagged, rev: 0 });
  assert.notDeepEqual(back.slots['a1-1'], before.slots['a1-1']);
}));

// ---- diff ----

/** Commit ops in a temp episode, return diff from the start rev to now. */
function diffAfter(root, ops) {
  const start = load(root).rev;
  for (const op of ops) commit(root, { actor: 'agent', ...op });
  const tl = load(root);
  const log = readLog(root);
  return diff(timelineAt(tl, log, start), tl, { log });
}
const kinds = (d) => d.changes.map((c) => c.kind);

test('diff: trim with ripple collapses later moves into one ripple entry with actors', withRoot((root) => {
  const d = diffAfter(root, [{ op: 'trim', args: { id: 'v1_002', out_f: 70 }, actor: 'claude' }]);
  assert.deepEqual(kinds(d), ['item-trimmed', 'ripple']);
  const [trim, ripple] = d.changes;
  assert.equal(trim.text, 'a1-2: trimmed, 0.5 s shorter (now 2.5 s)');
  assert.deepEqual([trim.slot, trim.track, trim.actors], ['a1-2', 'V1', ['claude']]);
  assert.deepEqual(ripple.ids.sort(), ['cap_004', 'cap_005', 'cap_006', 'g1_001', 'v1_003', 'v1_004', 'v1_005', 'vo_003', 'vo_004', 'vo_005']);
  assert.equal(ripple.text, '3 later clips moved 0.5 s earlier');
  assert.equal(ripple.at_f, 120);
  assert.deepEqual(ripple.actors, ['claude']);
  assert.equal(d.from_rev, 3);
  assert.equal(d.to_rev, 4);
}));

test('diff: every other kind, one sentence each, sorted by at_f', withRoot((root) => {
  const d = diffAfter(root, [
    { op: 'set-speed', args: { id: 'v1_005', speed: 1.5 }, actor: 'claude' },
    { op: 'set-gain', args: { id: 'vo_001', gain: 0.5 }, actor: 'editor' },
    { op: 'add-candidate', args: { slot: 'a1-1', file: 'h3/clips/a1-1-v2.mp4', dur_f: 60 }, actor: 'claude' },
    { op: 'pick-candidate', args: { slot: 'a1-2', candidate: 'c2' }, actor: 'editor' },
    { op: 'set-verdict', args: { slot: 'a2-1', verdict: 'reroll', note: 'drift' }, actor: 'editor' },
    { op: 'comment', args: { slot: 'a2-1', text: 'see hand', at_f: 130 }, actor: 'editor' },
    { op: 'mark', args: { slot: 'a2-1', marks: [{ type: 'box' }], at_f: 125 }, actor: 'editor' },
    { op: 'lock', args: { slot: 'a1-1' }, actor: 'editor' },
    { op: 'unlock', args: { slot: 'b5-3' }, actor: 'editor' },
    { op: 'add-marker', args: { at_f: 10, label: 'look' }, actor: 'editor' },
    { op: 'move', args: { id: 'g1_001', start_f: 230 }, actor: 'claude' },
    { op: 'remove', args: { id: 'cap_006' }, actor: 'claude' },
    { op: 'insert', args: { track: 'CAP', item: { id: 'cap_007', line: 'b5-4', start_f: 300, dur_f: 24, en: 'Bye', pos: 'bottom' } }, actor: 'claude' },
  ]);
  const byKind = Object.fromEntries(d.changes.map((c) => [c.kind, c]));
  for (const k of ['item-speed', 'item-gain', 'take-added', 'take-picked', 'verdict', 'comment', 'marks', 'locked', 'unlocked', 'marker', 'item-moved', 'item-removed', 'item-added']) {
    assert.ok(byKind[k], `missing ${k}: ${kinds(d)}`);
  }
  assert.equal(byKind['item-speed'].text, 'b5-4: sped up to x1.5 (was x1), 0.8 s shorter (now 1.8 s)');
  assert.equal(byKind['item-gain'].text, 'a1-1: VO volume x1 -> x0.5');
  assert.deepEqual(byKind['item-gain'].actors, ['editor']);
  assert.equal(byKind['take-added'].text, 'a1-1: new take c2');
  assert.equal(byKind['take-picked'].text, 'a1-2: take c2 picked (was c1)');
  assert.equal(byKind.verdict.text, 'a2-1: asked for a re-roll: "drift"');
  assert.equal(byKind.comment.text, 'a2-1: editor commented "see hand"');
  assert.equal(byKind.comment.at_f, 130);
  assert.equal(byKind.marks.text, 'a2-1: 1 mark drawn');
  assert.equal(byKind.locked.text, 'a1-1: locked');
  assert.equal(byKind.unlocked.text, 'b5-3: unlocked');
  assert.equal(byKind.marker.text, 'marker "look" added');
  assert.equal(byKind['item-moved'].text, '5.3-subscribe: overlay moved 0.6 s later');
  assert.deepEqual(byKind['item-moved'].actors, ['claude']);
  assert.equal(byKind['item-removed'].text, 'b5-4: caption removed (was 2.5 s)');
  assert.equal(byKind['item-added'].text, 'b5-4: caption added, 1.0 s');
  assert.ok(!kinds(d).includes('ripple'), 'set-speed on the last clip moves nothing later');
  const ats = d.changes.map((c) => c.at_f ?? Infinity);
  assert.deepEqual(ats, [...ats].sort((a, b) => a - b));
}));

test('diff: undone work nets to nothing; reverse diff reads the other way', withRoot((root) => {
  commit(root, { op: 'comment', args: { slot: 'a1-1', text: 'x' } });
  undo(root);
  const tl = load(root);
  const log = readLog(root);
  assert.deepEqual(diff(timelineAt(tl, log, 3), tl, { log }).changes, []);
  const back = diff(timelineAt(tl, log, 4), timelineAt(tl, log, 3), { log });
  assert.deepEqual(back.changes.map((c) => c.text), ['a1-1: 1 comment removed']);
}));

// ---- lint ----

const rules = (tl, opts) => lint(tl, opts).findings.map((f) => f.rule);
const has = (tl, rule, opts) => rules(tl, opts).includes(rule);
const v1 = (tl) => tl.tracks.find((t) => t.id === 'V1').items;
const track = (tl, id) => tl.tracks.find((t) => t.id === id);

test('lint baseline on the fixture: only the hold and speed warnings', () => {
  const r = lint(fixture());
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings.map((f) => f.rule).sort(), ['hold', 'speed']);
  assert.deepEqual(r.counts, { error: 0, warn: 2, info: 0 });
});

test('lint clip-reuse: error on overlapping ranges, info when the ranges do not overlap', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'clip-reuse'));
  tl.slots['a2-1'].candidates.c1.file = 'h3/clips/a1-2.mp4'; // v1_003 plays 0..192, v1_002 plays 10..82
  assert.equal(lint(tl).findings.find((f) => f.rule === 'clip-reuse').severity, 'error');
  v1(tl)[2].src_in_f = 100;
  v1(tl)[2].src_out_f = 292;
  assert.equal(lint(tl).findings.find((f) => f.rule === 'clip-reuse').severity, 'info');
});

test('lint short-piece and v1-gap', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'short-piece') && !has(tl, 'v1-gap'));
  v1(tl)[0].dur_f = 47;
  const r = lint(tl);
  assert.ok(r.findings.some((f) => f.rule === 'short-piece' && f.severity === 'error' && f.ids[0] === 'v1_001'));
  assert.ok(r.findings.some((f) => f.rule === 'v1-gap' && f.severity === 'error' && f.at_f === 47));
  assert.equal(r.ok, false);
});

test('lint hold and speed: fire, clear when fixed; a code-made graphic hold is info', () => {
  const tl = fixture();
  assert.equal(lint(tl).findings.find((f) => f.rule === 'hold').severity, 'warn');
  assert.ok(has(tl, 'speed'));
  v1(tl)[2].speed = 1.5;
  assert.ok(!has(tl, 'speed'));
  v1(tl)[2].speed = 0.75;
  assert.ok(has(tl, 'speed'));
  tl.slots['b5-4'].candidates.c1.provenance.engine = 'code';
  assert.equal(lint(tl).findings.find((f) => f.rule === 'hold').severity, 'info');
  v1(tl)[4].hold_f = 0;
  assert.ok(!has(tl, 'hold'));
});

test('lint missing-file: only with root; escapes and missing files count, present ones do not', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'missing-file'), 'no root, no file checks');
  const root = tempEpisode();
  const outside = fs.mkdtempSync(path.join(path.dirname(root), 'ai-cut-out-'));
  try {
    const touch = (rel) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), 'x');
    };
    for (const s of ['a1-1', 'a1-2', 'a2-1', 'b5-3', 'b5-4']) touch(`h3/clips/${s}.mp4`);
    for (const l of ['a1-1', 'a1-2', 'a2-1', 'b5-3', 'b5-4']) touch(`vo/lines/${l}.wav`);
    touch('mograph/out/overlays/b5-3-subscribe.mov');
    touch('audio/bed-a.wav');
    assert.ok(!has(tl, 'missing-file', { root }));
    fs.rmSync(path.join(root, 'audio/bed-a.wav'));
    fs.writeFileSync(path.join(outside, 'bed.wav'), 'x');
    fs.symlinkSync(path.join(outside, 'bed.wav'), path.join(root, 'audio/bed-a.wav'));
    tl.vo_lines['a1-1'].candidates = { c1: { file: 'vo/takes/a1-1-v2.wav' } };
    tl.vo_lines['a1-1'].active = 'c1';
    const found = lint(tl, { root }).findings.filter((f) => f.rule === 'missing-file');
    assert.deepEqual(found.map((f) => f.ids[0]).sort(), ['mus_a', 'vo_001']);
    assert.ok(found.every((f) => f.severity === 'error'));
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});

test('lint rejected-in-cut and flagged', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'rejected-in-cut') && !has(tl, 'flagged'));
  tl.slots['a1-2'].review.verdict = 'reject';
  tl.vo_lines['a2-1'].review.verdict = 'reroll';
  const r = lint(tl);
  assert.ok(r.findings.some((f) => f.rule === 'rejected-in-cut' && f.severity === 'error' && f.ids.includes('a1-2')));
  assert.deepEqual(r.findings.filter((f) => f.rule === 'flagged').map((f) => [f.ids[0], f.severity]), [['a1-2', 'info'], ['a2-1', 'info']]);
  tl.slots['a1-2'].review.verdict = 'superseded';
  assert.ok(has(tl, 'rejected-in-cut'));
  assert.ok(!lint(tl).findings.some((f) => f.rule === 'flagged' && f.ids[0] === 'a1-2'), 'superseded is not a redo verdict');
});

test('lint vo-overlap, caption-overlap and caption-orphan', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'vo-overlap') && !has(tl, 'caption-overlap') && !has(tl, 'caption-orphan'));
  track(tl, 'A_VO').items[1].start_f = 30; // vo_001 runs to 40
  assert.equal(lint(tl).findings.find((f) => f.rule === 'vo-overlap').severity, 'error');
  const caps = track(tl, 'CAP').items;
  caps[2].start_f = 77; // cap_002 ends at 78: 1 frame overlap is allowed
  assert.ok(!has(tl, 'caption-overlap'));
  caps[2].start_f = 70;
  assert.equal(lint(tl).findings.find((f) => f.rule === 'caption-overlap').severity, 'warn');
  caps[2].pos = 'top';
  assert.ok(!has(tl, 'caption-overlap'), 'different positions do not clash');
  caps[5].dur_f = 70;
  assert.equal(lint(tl).findings.find((f) => f.rule === 'caption-orphan').severity, 'warn');
});

test('lint music-short: ends early or a hole between beds', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'music-short'));
  const mus = track(tl, 'A_MUS').items;
  mus[0].dur_f = 357 - 30;
  assert.ok(has(tl, 'music-short'));
  mus[0].dur_f = 200;
  mus.push({ id: 'mus_b', file: 'audio/bed-b.wav', start_f: 260, dur_f: 97, in_f: 0, gain_db: -17 });
  const f = lint(tl).findings.filter((x) => x.rule === 'music-short');
  assert.deepEqual(f.map((x) => x.at_f), [200]);
  mus[1].start_f = 190;
  mus[1].dur_f = 167;
  assert.ok(!has(tl, 'music-short'));
});

test('lint src-overrun and no-credit', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'src-overrun') && !has(tl, 'no-credit'));
  tl.slots['a1-2'].candidates.c1.dur_f = 80; // v1_002 plays to 82
  assert.equal(lint(tl).findings.find((f) => f.rule === 'src-overrun').severity, 'warn');
  tl.slots['b5-4'].candidates.c1.dur_f = 50; // v1_005 plays to 59 but holds: fine
  assert.equal(rules(tl).filter((r) => r === 'src-overrun').length, 1);
  const prov = tl.slots['a1-1'].candidates.c1.provenance;
  prov.licence = 'CC BY 4.0';
  assert.equal(lint(tl).findings.find((f) => f.rule === 'no-credit').severity, 'warn');
  prov.credit = 'Photo: Someone, CC BY 4.0';
  assert.ok(!has(tl, 'no-credit'));
});

test('lint final: unapproved and flagged-final are errors only in final mode', () => {
  const tl = fixture();
  assert.ok(!has(tl, 'unapproved') && !has(tl, 'flagged-final'));
  tl.vo_lines['a1-1'].review.verdict = 'snip';
  const r = lint(tl, { final: true });
  assert.equal(r.ok, false);
  // trial follow-up: one finding for all of them, the slots listed in ids
  const un = r.findings.filter((f) => f.rule === 'unapproved');
  assert.equal(un.length, 1);
  assert.deepEqual(un[0].ids, ['a1-1', 'a1-2', 'a2-1', 'b5-3', 'b5-4']);
  assert.equal(un[0].message, '5 shots are not approved yet (a1-1, a1-2, a2-1, b5-3, b5-4)');
  assert.equal(un[0].at_f, 0);
  assert.ok(r.findings.some((f) => f.rule === 'flagged-final' && f.severity === 'error'));
  assert.ok(!r.findings.some((f) => f.rule === 'flagged'));
  assert.equal(r.findings[0].severity, 'error', 'errors first');
  for (const s of Object.values(tl.slots)) Object.assign(s, { locked: true, review: { ...s.review, verdict: 'approve' } });
  tl.vo_lines['a1-1'].review.verdict = '';
  assert.ok(!has(tl, 'unapproved', { final: true }) && !has(tl, 'flagged-final', { final: true }));
  tl.slots['a1-1'].locked = false;
  assert.match(lint(tl, { final: true }).findings.find((f) => f.rule === 'unapproved').message, /approved but not locked/);
});

// ---- queue ----

test('queue: todo -> take_ready after add-candidate, off the queue after approve; flagged_rev/by', withRoot((root) => {
  assert.deepEqual(redoQueue(load(root), readLog(root), { root }).entries, []);
  commit(root, { op: 'set-verdict', args: { slot: 'a2-1', verdict: 'reroll', note: 'extra finger' }, actor: 'editor' });
  commit(root, { op: 'comment', args: { slot: 'a2-1', text: 'see 0:05' }, actor: 'editor' });
  let q = redoQueue(load(root), readLog(root), { root });
  assert.equal(q.entries.length, 1);
  const e = q.entries[0];
  assert.deepEqual(
    [e.id, e.target, e.item, e.at_f, e.tc, e.dur_f, e.need_s, e.verdict, e.note, e.flagged_rev, e.flagged_by, e.status, e.route, e.paid],
    ['a2-1', 'slot', 'v1_003', 120, '00:00:05:00', 96, 6, 'reroll', 'extra finger', 4, 'editor', 'todo', 'reroll', false],
  );
  assert.equal(e.comments.length, 1);
  assert.equal(e.command, null, 'no redo.json: no command');
  assert.match(e.hint, /no "reroll" command in edit\/redo\.json/);

  // with a reroll hook the command is the template, every value shell-quoted
  fs.writeFileSync(path.join(root, 'edit', 'redo.json'), JSON.stringify({ reroll: { command: 'render-shot --shot {id} --seconds {need_s} --from {abs_file}', paid: true } }));
  commit(root, { op: 'set-verdict', args: { slot: 'a1-2', verdict: 'reroll' }, actor: 'editor' });
  q = redoQueue(load(root), readLog(root), { root });
  const r = q.entries.find((x) => x.id === 'a1-2');
  assert.equal(r.command, `render-shot --shot 'a1-2' --seconds '5' --from '${path.join(root, 'h3/clips/a1-2.mp4')}'`);
  assert.deepEqual(q.commands.map((c) => [c.route, c.ids, c.note]), [['reroll', ['a1-2'], 'paid: ask before running'], ['reroll', ['a2-1'], 'paid: ask before running']]);

  commit(root, { op: 'add-candidate', args: { slot: 'a2-1', file: 'h3/clips/a2-1-v2.mp4' }, actor: 'claude' });
  q = redoQueue(load(root), readLog(root), { root });
  const ready = q.entries.find((x) => x.id === 'a2-1');
  assert.deepEqual([ready.status, ready.new_candidates], ['take_ready', ['c2']]);
  commit(root, { op: 'approve', args: { slot: 'a2-1' }, actor: 'editor' });
  q = redoQueue(load(root), readLog(root), { root });
  assert.deepEqual(q.entries.map((x) => x.id), ['a1-2']);
}));

test('queue: hooks for vo_retake, fix, replace; snip and gfx built in; a broken redo.json is reported', withRoot((root) => {
  commit(root, { op: 'set-verdict', args: { vo_line: 'a1-1', verdict: 'reroll' }, actor: 'editor' });
  commit(root, { op: 'set-verdict', args: { vo_line: 'b5-4', verdict: 'reject' }, actor: 'editor' });
  for (const [slot, verdict, note] of [['a1-1', 'snip', 'cut the blink'], ['a2-1', 'fix', "make the cup red, it's blue"], ['b5-4', 'reject', 'dull']]) {
    commit(root, { op: 'set-verdict', args: { slot, verdict, note }, actor: 'editor' });
  }
  fs.writeFileSync(path.join(root, 'edit', 'redo.json'), JSON.stringify({
    vo_retake: 'record-lines --root {root}',
    fix: { command: 'fix-take --file {abs_file} --note {note}', paid: true, follow_up: 'ai-cut add-candidate {id} --file fixed/{id}.mp4' },
    replace: 'find-broll {note}',
  }));
  const tl = load(root);
  tl.slots['b5-3'].review.verdict = 'reroll'; // imported that way: no log line
  tl.slots['b5-3'].candidates.c1.provenance.engine = 'code';
  const q = redoQueue(tl, readLog(root), { root });
  const by = Object.fromEntries(q.entries.map((e) => [`${e.target}:${e.id}`, e]));
  const vo1 = by['vo_line:a1-1'];
  const vo2 = by['vo_line:b5-4'];
  assert.equal(vo1.route, 'vo-retake');
  assert.equal(vo1.command, vo2.command, 'a template without per-line values groups');
  assert.equal(vo1.command, `record-lines --root '${root}'`);
  assert.deepEqual(q.commands.find((c) => c.route === 'vo-retake').ids, ['a1-1', 'b5-4']);
  assert.equal(by['slot:a1-1'].command, `ai-cut trim --in '0' --out '48' --root '${root}' -- 'v1_001'`);
  assert.equal(by['slot:a1-1'].paid, false);
  assert.equal(by['slot:a2-1'].command, `fix-take --file '${path.join(root, 'h3/clips/a2-1.mp4')}' --note 'make the cup red, it'\\''s blue'`);
  assert.equal(by['slot:a2-1'].follow_up, "ai-cut add-candidate 'a2-1' --file fixed/'a2-1'.mp4");
  assert.deepEqual([by['slot:b5-4'].route, by['slot:b5-4'].paid, by['slot:b5-4'].command], ['replace', false, "find-broll 'dull'"]);
  assert.deepEqual([by['slot:b5-3'].route, by['slot:b5-3'].command, by['slot:b5-3'].flagged_rev], ['gfx-edit', null, null]);
  assert.ok(q.commands.every((c) => (c.paid ? c.note === 'paid: ask before running' : c.note === 'free')));

  fs.writeFileSync(path.join(root, 'edit', 'redo.json'), '{"fix": 3}');
  const broken = redoQueue(load(root), readLog(root), { root }).entries.find((e) => e.id === 'a2-1');
  assert.equal(broken.command, null);
  assert.match(broken.hint, /redo hooks not read: .*fix\.command must be a non-empty string/);
}));
