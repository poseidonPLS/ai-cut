// Narration trimming : trim / trim_edge / blade / remove on
// A_VO items. in_f / out_f are frames into the line's WAV; the words stay where they are; captions are clipped.
import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/ops.mjs';
import { validate } from '../lib/schema.mjs';
import { applyAndInvert, fixture, item } from './_helpers.mjs';

const run = (tl, op, args) => applyAndInvert(tl, { op, args });
const caps = (tl, line) => tl.tracks.find((t) => t.id === 'CAP').items.filter((c) => c.line === line);
const vo = (tl) => tl.tracks.find((t) => t.id === 'A_VO').items;
const sane = (tl) => assert.deepEqual(validate(tl), { ok: true, errors: [] });

test('trim the end of a line: shorter, out_f set, captions past the new end clipped, undo exact', () => {
  const tl = run(fixture(), 'trim', { id: 'vo_003', out_f: 46 }); // a2-1: 70 frames -> 46
  const v = item(tl, 'vo_003');
  assert.deepEqual([v.start_f, v.dur_f, v.in_f, v.out_f], [120, 46, undefined, 46]);
  const [c] = caps(tl, 'a2-1');
  assert.equal(c.start_f, 120);
  assert.ok(c.start_f + c.dur_f <= 120 + 46 + 12, 'caption ends near the new end (tail at most 0.5 s)');
  sane(tl);
});

test('trim the in point: words stay put (start moves by the trim), captions start no earlier than the new start', () => {
  const tl = run(fixture(), 'trim', { id: 'vo_002', in_f: 10 }); // a1-2 at 48, 50 frames
  const v = item(tl, 'vo_002');
  assert.deepEqual([v.start_f, v.dur_f, v.in_f, v.out_f], [58, 40, 10, undefined]);
  const [c1, c2] = caps(tl, 'a1-2');
  assert.deepEqual([c1.start_f, c2.start_f], [58, 80]); // the first one clipped at the new start, the second untouched
  sane(tl);
});

test('trim back out to the natural end drops out_f; past the end of the line is refused', () => {
  let tl = run(fixture(), 'trim', { id: 'vo_003', out_f: 40 });
  tl = run(tl, 'trim', { id: 'vo_003', out_f: 70 });
  assert.equal(item(tl, 'vo_003').out_f, undefined);
  assert.equal(item(tl, 'vo_003').dur_f, 70);
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'vo_003', out_f: 71 } }), /cannot run longer/);
  assert.throws(() => apply(fixture(), { op: 'trim_edge', args: { item: 'vo_003', start_delta_f: -1 } }), /line starts here/);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'vo_003', hold_f: 3 } }), /no frozen frame/);
});

test('blade a line in two: both halves play their part of the same WAV; deleting one clips its captions', () => {
  let tl = run(fixture(), 'blade', { item: 'vo_003', at_f: 150 });
  const [a, b] = vo(tl).filter((i) => i.line === 'a2-1');
  assert.deepEqual([a.start_f, a.dur_f, a.in_f, a.out_f], [120, 30, undefined, 30]);
  assert.deepEqual([b.start_f, b.dur_f, b.in_f, b.out_f], [150, 40, 30, undefined]);
  sane(tl);
  tl = run(tl, 'remove', { id: b.id });
  const [c] = caps(tl, 'a2-1');
  assert.ok(c.start_f + c.dur_f <= 150 + 12, 'caption no longer runs over the deleted half');
  sane(tl);
});

test('a shortened line lets the line waiting behind it go home (settle uses the trimmed length)', () => {
  // push a2-1 into a1-2 so it waits, then shorten a1-2: a2-1 moves back towards its home
  let tl = apply(fixture(), { op: 'move', args: { id: 'vo_003', start_f: 90 } }).timeline;
  const waitBefore = item(tl, 'vo_003').late_f ?? 0;
  assert.ok(waitBefore > 0);
  tl = run(tl, 'trim', { id: 'vo_002', out_f: 30 });
  assert.ok((item(tl, 'vo_003').late_f ?? 0) < waitBefore);
  sane(tl);
});
