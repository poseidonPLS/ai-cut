import test from 'node:test';
import assert from 'node:assert/strict';
import { menuFor } from '../ui/nle/ctxmenu.js';

const tl = {
  fps: 24,
  slots: { 'b0-1': { active: 'c1', candidates: { c1: { file: 'a.mp4' }, c2: { file: 'b.mp4' } }, review: { verdict: 'reroll' } }, 'b0-2': { locked: true, active: 'c1', candidates: { c1: { file: 'c.mp4' } } } },
  vo_lines: { L1: { active: 't1', candidates: { t1: { file: 'v.wav' } } } },
  tracks: [
    { id: 'V1', kind: 'video', items: [{ id: 'v1_001', slot: 'b0-1', start_f: 0, dur_f: 48 }, { id: 'v1_002', slot: 'b0-2', start_f: 48, dur_f: 48 }] },
    { id: 'CAP', kind: 'captions', items: [{ id: 'cap_1', start_f: 0, dur_f: 24, en: 'Hello' }] },
    { id: 'A_VO', kind: 'audio', role: 'dialogue', items: [{ id: 'vo_1', line: 'L1', start_f: 0, dur_f: 40 }] },
  ],
};
const labels = (m) => m.map((e) => e.label ?? e.head ?? '-');
const find = (m, l) => m.find((e) => e.label === l);

test('shot menu: feedback, verdict checked, takes with view and use', () => {
  const m = menuFor(tl, { kind: 'clip', id: 'v1_001', f: 10 });
  assert.deepEqual(find(m, 'Approve and lock').ops, [['approve', { slot: 'b0-1' }]]);
  const fix = find(m, 'Needs a fix');
  assert.equal(fix.sub.find((e) => e.checked).label, 'Re-roll');
  const takes = find(m, 'Takes (2)');
  assert.deepEqual(takes.sub.find((e) => e.label === 'Use this take').ops, [['pick-candidate', { slot: 'b0-1', candidate: 'c2' }]]);
  assert.equal(takes.sub.filter((e) => e.label === 'View').length, 2);
  assert.deepEqual(find(m, 'Blade here (00:00:00:10)').ops, [['blade', { item: 'v1_001', at_f: 10 }]]);
  assert.deepEqual(find(m, 'Comment on this frame...').input.make('hi'), [['comment', { slot: 'b0-1', text: 'hi', at_f: 10 }]]);
});

test('locked shot offers unlock; blade off outside the clip', () => {
  const m = menuFor(tl, { kind: 'clip', id: 'v1_002', f: 48 });
  assert.ok(find(m, 'Unlock (approved)'));
  assert.equal(find(m, 'Needs a fix').disabled, true);
  assert.equal(m.find((e) => e.label?.startsWith('Blade here')).disabled, true);
});

test('narration line: vo_line target, no blade or lift', () => {
  const m = menuFor(tl, { kind: 'clip', id: 'vo_1', f: 5 });
  assert.deepEqual(find(m, 'Approve and lock').ops, [['approve', { vo_line: 'L1' }]]);
  assert.ok(!m.some((e) => e.label?.startsWith('Blade here')));
  assert.ok(!find(m, 'Delete, leave a gap'));
});

test('caption words, track flags, empty lane', () => {
  const c = menuFor(tl, { kind: 'clip', id: 'cap_1', f: 5 });
  assert.deepEqual(find(c, 'Change caption words...').input.make('Hi'), [['caption_set', { item: 'cap_1', text: 'Hi' }]]);
  const t = menuFor(tl, { kind: 'track', track: 'CAP' });
  assert.deepEqual(find(t, 'Hide').ops, [['track_set', { track: 'CAP', hidden: true }]]);
  assert.ok(!find(t, 'Mute'));
  const a = menuFor(tl, { kind: 'track', track: 'A_VO' });
  assert.ok(find(a, 'Mute') && !find(a, 'Hide'));
  const l = menuFor(tl, { kind: 'lane', f: 30 });
  assert.deepEqual(labels(l).slice(0, 3), ['At 00:00:01:06', 'Move playhead here', 'Add marker here']);
});

test('bin menu: Show in timeline finds every use of a shot, a VO line, or a file', async () => {
  const { binMenuFor, itemsForRow } = await import('../ui/nle/ctxmenu.js');
  const tl = {
    fps: 24, slots: {},
    tracks: [
      { id: 'V1', items: [{ id: 'v2', slot: 'a', start_f: 48 }, { id: 'v1', slot: 'a', start_f: 0 }, { id: 'v3', slot: 'b', start_f: 96 }] },
      { id: 'A_VO', items: [{ id: 'vo1', line: 'L1', start_f: 10 }] },
      { id: 'A_MUS', items: [{ id: 'm1', file: 'bed.wav', start_f: 0 }] },
    ],
  };
  assert.deepEqual(itemsForRow(tl, { slot: 'a' }).map((i) => i.id), ['v1', 'v2']);
  assert.deepEqual(itemsForRow(tl, { item: 'vo1' }).map((i) => i.id), ['vo1']);
  assert.deepEqual(itemsForRow(tl, { file: 'bed.wav' }).map((i) => i.id), ['m1']);
  const many = binMenuFor(tl, { key: 'slot:a', slot: 'a', label: 'a' }).find((e) => e.label?.startsWith('Show in timeline'));
  assert.equal(many.label, 'Show in timeline (2 uses)');
  assert.deepEqual(many.sub[0].args.ids, ['v1', 'v2']);
  const one = binMenuFor(tl, { key: 'slot:b', slot: 'b', label: 'b' }).find((e) => e.label?.startsWith('Show in timeline'));
  assert.equal(one.label, 'Show in timeline (00:00:04:00)');
  assert.deepEqual(one.args, { ids: ['v3'], f: 96 });
  const none = binMenuFor(tl, { key: 'slot:c', slot: 'c', label: 'c' }).find((e) => e.label?.startsWith('Show in timeline'));
  assert.equal(none.disabled, true);
});
