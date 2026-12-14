// Cut.app op building (ui/nle/opbuild.js): gestures -> [op, args]; every op it builds is accepted by lib/ops.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/ops.mjs';
import {
  addTextOps, bladeOps, edgeTrimOps, trackRollOps, deleteOps, edgeOps, enableOps, inspectorOps, moveOps, Nothing, nudgeOps, pickOps, rippleTrimOps, rollOps,
  slideOps, slipOps, sourceOps, trackToggleOp, feedbackTarget, takeStepOps, nextTinted,
} from '../ui/nle/opbuild.js';
import { fixture, item } from './_helpers.mjs';

/** Apply [[op, args]] the way POST /api/cut/op does; returns the new timeline. */
const run = (tl, ops) => ops.reduce((t, [op, args]) => apply(t, { op, args, actor: 'editor' }).timeline, tl);
const unlocked = () => {
  const tl = fixture();
  for (const s of Object.values(tl.slots)) delete s.locked;
  for (const t of tl.tracks) delete t.lock;
  for (const s of Object.values(tl.slots)) for (const c of Object.values(s.candidates)) c.dur_f ??= 200;
  return tl;
};

test('blade: the V1 clip under the playhead; a selected narration line too, never captions', () => {
  const tl = unlocked();
  const ops = bladeOps(tl, 60);
  assert.deepEqual(ops, [['blade', { item: 'v1_002', at_f: 60 }]]);
  const after = run(tl, ops);
  assert.equal(after.tracks[0].items.length, 6);
  assert.deepEqual(bladeOps(tl, 60, ['vo_002']), [['blade', { item: 'vo_002', at_f: 60 }]]); // narration cuts since 8 Dec 2026
  assert.equal(run(tl, bladeOps(tl, 60, ['vo_002'])).tracks.find((t) => t.id === 'A_VO').items.filter((i) => i.line === 'a1-2').length, 2);
  assert.throws(() => bladeOps(tl, 48), Nothing, 'on a cut there is nothing to blade');
});

test('delete is ripple remove, Shift+Delete is lift; both apply', () => {
  const tl = unlocked();
  assert.deepEqual(deleteOps(tl, ['v1_002']), [['remove', { id: 'v1_002' }]]);
  assert.deepEqual(deleteOps(tl, ['v1_002'], { lift: true }), [['lift', { item: 'v1_002' }]]);
  const rippled = run(tl, deleteOps(tl, ['v1_002']));
  assert.equal(item(rippled, 'v1_003').start_f, 48);
  const lifted = run(tl, deleteOps(tl, ['v1_002'], { lift: true }));
  assert.equal(item(lifted, 'v1_003').start_f, 120);
});

test('enable and track toggles', () => {
  const tl = unlocked();
  const off = run(tl, enableOps(tl, ['v1_002']));
  assert.equal(item(off, 'v1_002').enabled, false);
  const mus = tl.tracks.find((t) => t.id === 'A_MUS');
  assert.deepEqual(trackToggleOp(mus, 'mute'), ['track_set', { track: 'A_MUS', mute: true }]);
  assert.equal(run(tl, [trackToggleOp(mus, 'mute')]).tracks.find((t) => t.id === 'A_MUS').mute, true);
});

test('ripple trim, roll, slip, slide build ops the server accepts', () => {
  const tl = unlocked();
  const trim = rippleTrimOps(tl, 'v1_002', 'out', -12);
  assert.equal(trim.ops[0][0], 'trim');
  assert.equal(item(run(tl, trim.ops), 'v1_002').dur_f, 60);
  assert.equal(edgeOps(tl, 'v1_002', 'out', 6, { tool: 'trim' }).kind, 'roll');
  const roll = rollOps(tl, 'v1_002', 'out', 6);
  assert.deepEqual(roll, [['roll', { left: 'v1_002', right: 'v1_003', delta_f: 6 }]]);
  const rolled = run(tl, roll);
  assert.equal(item(rolled, 'v1_003').start_f, 126);
  assert.deepEqual(slipOps(tl, 'v1_002', 4), [['slip', { id: 'v1_002', by_f: -4 }]]);
  assert.equal(item(run(tl, slipOps(tl, 'v1_002', 4)), 'v1_002').src_in_f, 6);
  assert.deepEqual(slideOps(tl, 'v1_002', 5), [['slide', { item: 'v1_002', delta_f: 5 }]]);
  assert.equal(item(run(tl, slideOps(tl, 'v1_002', 5)), 'v1_002').start_f, 53);
  assert.throws(() => slipOps(tl, 'vo_002', 4), Nothing);
});

test('move: V1 select reorders, other tracks move by frames; nudge', () => {
  const tl = unlocked();
  const re = moveOps(tl, 'v1_005', 10);
  assert.deepEqual(re, [['reorder', { id: 'v1_005', before: 'v1_001' }]]);
  assert.equal(item(run(tl, re), 'v1_005').start_f, 0);
  assert.throws(() => moveOps(tl, 'v1_001', 10), Nothing);
  const g = moveOps(tl, 'g1_001', 230, { grabOffsetF: 4 });
  assert.deepEqual(g, [['move', { id: 'g1_001', start_f: 226 }]]);
  assert.equal(item(run(tl, g), 'g1_001').start_f, 226);
  assert.deepEqual(nudgeOps(tl, { ids: ['g1_001'], d: -1 }), [['move', { id: 'g1_001', start_f: 215 }]]);
  assert.deepEqual(nudgeOps(tl, { ids: ['v1_002'], d: 1 }), [['slide', { item: 'v1_002', delta_f: 1 }]]);
  assert.throws(() => nudgeOps(tl, { d: 1 }), Nothing);
});

test('E / W / D / Q from the browser source with its range', () => {
  const tl = unlocked();
  const src = { slot: 'b5-4', cand: 'c1', kind: 'video', in_f: 5, out_f: 37, fps: 24 };
  assert.deepEqual(sourceOps('append', src, 100), [['append', { slot: 'b5-4', cand: 'c1', src_in_f: 5, src_out_f: 37 }]]);
  const appended = run(tl, sourceOps('append', src, 100));
  const last = appended.tracks[0].items.at(-1);
  assert.deepEqual([last.start_f, last.dur_f, last.src_in_f], [357, 32, 5]);
  const ins = sourceOps('insert', src, 48);
  assert.equal(ins[0][1].at_f, 48);
  assert.equal(item(run(tl, ins), 'v1_002').start_f, 80, 'insert ripples');
  assert.equal(run(tl, sourceOps('connect', src, 60)).tracks.filter((t) => t.kind === 'video').length, 2, 'connect lands on an overlay track');
  assert.deepEqual(sourceOps('overwrite', { file: 'stills/a.png', kind: 'image', fps: 24 }, 10), [['overwrite', { media: 'stills/a.png', src_out_f: 120, at_f: 10 }]]);
  assert.throws(() => sourceOps('append', { file: 'm.wav', kind: 'audio' }, 0), Nothing);
  assert.throws(() => sourceOps('append', { ...src, in_f: 40, out_f: 30 }, 0), Nothing);
  assert.throws(() => sourceOps('append', null, 0), Nothing);
});

test('inspector fields, take pick and text cards', () => {
  const tl = unlocked();
  assert.equal(item(run(tl, inspectorOps(tl, 'v1_002', 'src_out_f', '70')), 'v1_002').src_out_f, 70);
  assert.equal(item(run(tl, inspectorOps(tl, 'v1_002', 'speed', '2')), 'v1_002').speed, 2);
  assert.equal(item(run(tl, inspectorOps(tl, 'cap_001', 'text', 'Hi.')), 'cap_001').en, 'Hi.');
  assert.equal(item(run(tl, inspectorOps(tl, 'v1_002', 'fade_in_f', '6')), 'v1_002').audio.fade_in_f, 6);
  assert.equal(run(tl, pickOps('a1-2', 'c2')).slots['a1-2'].active, 'c2');
  const withText = run(tl, addTextOps(24, 24, 'Title'));
  assert.ok(withText.tracks.flatMap((t) => t.items).some((i) => i.kind === 'text' && i.text === 'Title' && i.dur_f === 72));
});

test('edge trims off V1 clamp to the room on the track and the source; roll between neighbours', () => {
  const tl = unlocked();
  assert.deepEqual(edgeTrimOps(tl, 'cap_001', 'out', 20).ops, [['trim_edge', { item: 'cap_001', end_delta_f: 8 }]], 'cap_002 starts at 48');
  assert.equal(edgeTrimOps(tl, 'cap_001', 'out', 20).why, 'It meets the clip after it.');
  assert.equal(item(run(tl, edgeTrimOps(tl, 'cap_001', 'out', -10).ops), 'cap_001').dur_f, 30);

  assert.throws(() => edgeTrimOps(tl, 'mus_a', 'in', -5), Nothing, 'music starts at 0 of its file: nothing earlier');
  assert.equal(item(run(tl, edgeTrimOps(tl, 'mus_a', 'in', 24).ops), 'mus_a').in_f, 24);
  assert.equal(item(run(tl, edgeTrimOps(tl, 'vo_001', 'out', -4).ops), 'vo_001').out_f, 36); // narration trims since 8 Dec 2026
  assert.throws(() => edgeTrimOps(tl, 'vo_001', 'out', 4), Nothing, 'the line ends here');
  assert.throws(() => edgeTrimOps(tl, 'vo_001', 'in', -4), Nothing, 'the line starts here');
  const g = edgeOps(tl, 'g1_001', 'out', -10, { tool: 'select' });
  assert.equal(g.kind, 'edge');
  assert.equal(item(run(tl, g.ops), 'g1_001').dur_f, 71);
  const t2 = unlocked();
  item(t2, 'cap_002').dur_f = 32;
  const roll = edgeOps(t2, 'cap_002', 'out', -6, { tool: 'trim' });
  assert.equal(roll.kind, 'roll');
  assert.deepEqual(roll.ops, trackRollOps(t2, 'cap_002', 'out', -6));
  const rolled = run(t2, roll.ops);
  assert.deepEqual([item(rolled, 'cap_002').dur_f, item(rolled, 'cap_003').start_f], [26, 74]);
});

test('feedback target: selection first, else the shot under the playhead, else narration', () => {
  const tl = unlocked();
  assert.equal(feedbackTarget(tl, new Set(['v1_003']), 10).name, 'a2-1');
  assert.deepEqual(feedbackTarget(tl, new Set(), 60).target, { slot: 'a1-2' });
  assert.deepEqual(feedbackTarget(tl, new Set(['vo_002']), 0).target, { vo_line: 'a1-2' });
  assert.equal(feedbackTarget(tl, new Set(), 100000), null);
});

test('take step: next and previous take wrap, apply cleanly, refuse one take or a locked slot', () => {
  const tl = unlocked();
  const { ops, done } = takeStepOps(tl, new Set(), 60, 1);
  assert.deepEqual(ops, [['pick-candidate', { slot: 'a1-2', candidate: 'c2' }]]);
  assert.match(done, /c2 \(2 of 2\)/);
  const after = run(tl, ops);
  assert.equal(after.slots['a1-2'].active, 'c2');
  assert.deepEqual(takeStepOps(after, new Set(), 60, 1).ops[0][1].candidate, 'c1'); // wraps
  assert.deepEqual(takeStepOps(tl, new Set(), 60, -1).ops[0][1].candidate, 'c2');
  assert.throws(() => takeStepOps(tl, new Set(), 10, 1), Nothing, 'one take');
  tl.slots['a1-2'].locked = true;
  assert.throws(() => takeStepOps(tl, new Set(), 60, 1), /locked/);
  assert.throws(() => takeStepOps(tl, new Set(), 100000, 1), Nothing);
});

test('next tinted: the next agent-changed clip after the playhead, wrapping', () => {
  const tl = unlocked();
  const tint = new Map([['v1_002', 'an agent'], ['v1_004', 'an agent']]);
  assert.equal(nextTinted(tl, tint, 0).id, 'v1_002');
  assert.equal(nextTinted(tl, tint, 48).id, 'v1_004');
  assert.equal(nextTinted(tl, tint, 300).id, 'v1_002');
  assert.equal(nextTinted(tl, new Map(), 0), null);
});
