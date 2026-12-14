// Trim follow-ups (Dec 2026): clip-sound captions follow a start trim, the take's length limits trim, hold_f.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/ops.mjs';
import { load } from '../lib/store.mjs';
import { trimRange } from '../ui/strip.js';
import { applyAndInvert, codeOf, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

/** Fixture where line a1-2 has no VO item, so its captions (cap_002 at 48+30, cap_003 at 80+30) are clip sound. */
function clipSound() {
  const tl = fixture();
  const vo = tl.tracks.find((t) => t.id === 'A_VO');
  vo.items = vo.items.filter((i) => i.id !== 'vo_002');
  return tl;
}

/** applyAndInvert plus a byte-level check of the undo. */
function trimAndUndo(tl, args) {
  const out = applyAndInvert(tl, { op: 'trim', args });
  const { inverse } = apply(tl, { op: 'trim', args });
  assert.equal(JSON.stringify(apply(out, inverse).timeline), JSON.stringify(tl), 'undo is byte-identical');
  return out;
}

const span = (tl, id) => [item(tl, id).start_f, item(tl, id).dur_f];

test('start trim: clip-sound captions shift with the picture, one pushed before the shot is clamped and shortened', () => {
  const out = trimAndUndo(clipSound(), { id: 'v1_002', in_f: 22 }); // k = 12
  assert.deepEqual(span(out, 'v1_002'), [48, 60]);
  assert.deepEqual(span(out, 'cap_002'), [48, 18]); // 36 -> clamped to 48, 12 frames shorter
  assert.deepEqual(span(out, 'cap_003'), [68, 30]);
  assert.deepEqual(span(out, 'cap_001'), [0, 40]); // previous shot: untouched
  assert.deepEqual(span(out, 'cap_004'), [108, 90]); // later shot: rippled only
  assert.deepEqual(span(out, 'vo_003'), [108, 70]);
});

test('start trim: a clip-sound caption left with nothing is dropped, undo puts it back', () => {
  const tl = clipSound();
  const out = trimAndUndo(tl, { id: 'v1_002', in_f: 42 }); // k = 32 > cap_002's 30 frames
  assert.equal(item(out, 'cap_002'), undefined);
  assert.deepEqual(span(out, 'cap_003'), [48, 30]);
  assert.deepEqual(out.tracks.find((t) => t.id === 'CAP').items.map((i) => i.id), ['cap_001', 'cap_003', 'cap_004', 'cap_005', 'cap_006']);
});

test('start trim earlier (extending): clip-sound captions move later by the same frames', () => {
  const out = trimAndUndo(clipSound(), { id: 'v1_002', in_f: 4 }); // k = -6
  assert.deepEqual(span(out, 'v1_002'), [48, 78]);
  assert.deepEqual(span(out, 'cap_002'), [54, 30]);
  assert.deepEqual(span(out, 'cap_003'), [86, 30]);
  assert.deepEqual(span(out, 'cap_004'), [126, 90]);
});

test('start trim honours speed: k is in timeline frames', () => {
  const tl = clipSound();
  const v3 = tl.tracks.find((t) => t.id === 'A_VO');
  v3.items = v3.items.filter((i) => i.id !== 'vo_003'); // a2-1 (v1_003, speed 2) is clip sound too
  const out = trimAndUndo(tl, { id: 'v1_003', in_f: 20 }); // 20 source frames at 2x = 10 timeline frames
  assert.deepEqual(span(out, 'v1_003'), [120, 86]);
  assert.deepEqual(span(out, 'cap_004'), [120, 80]); // clamped by 10
});

test('start trim: captions with a VO item, VO and overlays stay on their frames', () => {
  const tl = fixture();
  item(tl, 'g1_001').start_f = 60; // an overlay inside v1_002
  const out = trimAndUndo(tl, { id: 'v1_002', in_f: 22 });
  assert.deepEqual(span(out, 'cap_002'), [48, 30]);
  // it now runs 2 frames into a2-1's caption (rippled to 108): it ends there (cut_f, trial follow-up)
  assert.deepEqual([...span(out, 'cap_003'), item(out, 'cap_003').cut_f], [80, 28, 2]);
  assert.deepEqual(span(out, 'vo_002'), [48, 50]);
  assert.equal(item(out, 'g1_001').start_f, 60);
});

test('end trim does not move clip-sound captions', () => {
  const out = trimAndUndo(clipSound(), { id: 'v1_002', out_f: 70 });
  assert.deepEqual(span(out, 'cap_002'), [48, 30]);
  assert.deepEqual([...span(out, 'cap_003'), item(out, 'cap_003').cut_f], [80, 28, 2], 'not moved; ends where the next caption starts');
});

test('trim refuses to run past the end of the take when its length is known', () => {
  const tl = fixture();
  tl.slots['a1-2'].candidates.c1.dur_f = 90;
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 91 } }), (e) => e.code === 'E_INVALID' && /past the end of the take \(90 frames long\)/.test(e.message));
  assert.equal(item(apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 90 } }).timeline, 'v1_002').dur_f, 80);
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_002', in_f: -1 } }), codeOf('E_INVALID'));
  // unknown length: no limit
  assert.equal(item(apply(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 200 } }).timeline, 'v1_002').src_out_f, 200);
});

test('trim of an imported item that already overruns the take: the other edge can still move', () => {
  const tl = fixture();
  tl.slots['a1-2'].candidates.c1.dur_f = 80;
  // v1_002 plays source 10..82, past the 80-frame take
  assert.equal(item(apply(tl, { op: 'trim', args: { id: 'v1_002', in_f: 12, out_f: 82 } }).timeline, 'v1_002').src_in_f, 12);
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 81 } }), codeOf('E_INVALID'));
  assert.equal(item(apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 80 } }).timeline, 'v1_002').src_out_f, 80);
});

test('trim hold_f: sets the frozen frames, duration and ripple follow, undo exact', () => {
  const none = trimAndUndo(fixture(), { id: 'v1_005', hold_f: 0 });
  assert.deepEqual([item(none, 'v1_005').hold_f, item(none, 'v1_005').dur_f], [0, 54]);
  const tl = fixture();
  const longer = trimAndUndo(tl, { id: 'v1_002', hold_f: 10 });
  assert.deepEqual(span(longer, 'v1_002'), [48, 82]);
  assert.equal(item(longer, 'v1_003').start_f, 130);
  const both = trimAndUndo(fixture(), { id: 'v1_005', out_f: 55, hold_f: 2 });
  assert.equal(item(both, 'v1_005').dur_f, 52);
  for (const bad of [-1, 1.5, '3']) assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'v1_005', hold_f: bad } }), codeOf('E_INVALID'));
  // same value = no-op, imported timings kept
  assert.deepEqual(apply(fixture(), { op: 'trim', args: { id: 'v1_005', hold_f: 6 } }).timeline, fixture());
});

test('cli: trim --hold', () => {
  const root = tempEpisode();
  try {
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
    const run = spawnSync(process.execPath, [cli, 'trim', 'v1_005', '--hold', '0', '--root', root], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1' } });
    assert.equal(run.status, 0, run.stderr);
    const it = item(load(root), 'v1_005');
    assert.deepEqual([it.hold_f, it.dur_f], [0, 54]);
  } finally {
    removeDir(root);
  }
});

// ---- ui/strip.js trimRange (pure, imports without a DOM) ----
const held = { src_in_f: 5, src_out_f: 59, speed: 1, hold_f: 6, dur_f: 60 }; // 54 moving + 6 frozen, 2 s floor = 48

test('trimRange: shortening the end takes the hold first, then picture', () => {
  assert.deepEqual(trimRange(held, 'out', -4), { in_f: 5, out_f: 59, hold_f: 2, dur_f: 56, why: '' });
  assert.deepEqual(trimRange(held, 'out', -10), { in_f: 5, out_f: 55, hold_f: 0, dur_f: 50, why: '' });
  assert.deepEqual(trimRange(held, 'out', -20), { in_f: 5, out_f: 53, hold_f: 0, dur_f: 48, why: 'Clips stay at least 2 s' });
});

test('trimRange: the 2 s floor can stop inside the hold', () => {
  const long = { src_in_f: 0, src_out_f: 30, speed: 1, hold_f: 30, dur_f: 60 };
  assert.deepEqual(trimRange(long, 'out', -20), { in_f: 0, out_f: 30, hold_f: 18, dur_f: 48, why: 'Clips stay at least 2 s' });
});

test('trimRange: extending the end and moving the start keep the hold', () => {
  assert.deepEqual(trimRange(held, 'out', 5, { takeLen: 100 }), { in_f: 5, out_f: 64, hold_f: 6, dur_f: 65, why: '' });
  assert.deepEqual(trimRange(held, 'out', 5, { takeLen: 61 }), { in_f: 5, out_f: 61, hold_f: 6, dur_f: 62, why: 'That is the end of the take' });
  assert.deepEqual(trimRange(held, 'in', 3), { in_f: 8, out_f: 59, hold_f: 6, dur_f: 57, why: '' });
  assert.deepEqual(trimRange({ src_in_f: 10, src_out_f: 82, speed: 1, dur_f: 72 }, 'out', -10), { in_f: 10, out_f: 72, hold_f: 0, dur_f: 62, why: '' });
});
