import assert from 'node:assert/strict';
import test from 'node:test';
import { apply, restoreArgsTo } from '../lib/ops.mjs';
import { validate } from '../lib/schema.mjs';
import { applyAndInvert, codeOf, fixture, item } from './_helpers.mjs';

const starts = (tl, trackId) => tl.tracks.find((t) => t.id === trackId).items.map((i) => i.start_f);

test('insert ripples V1 and every other track', () => {
  const out = applyAndInvert(fixture(), {
    op: 'insert',
    args: { track: 'V1', item: { id: 'v1_006', slot: 'a2-1', start_f: 120, dur_f: 30, src_in_f: 0, src_out_f: 30, speed: 1, hold_f: 0 } },
  });
  assert.deepEqual(starts(out, 'V1'), [0, 48, 120, 150, 246, 327]);
  assert.deepEqual(starts(out, 'G1'), [246]);
  assert.deepEqual(starts(out, 'CAP'), [0, 48, 80, 150, 246, 327]);
  assert.deepEqual(starts(out, 'A_VO'), [0, 48, 150, 246, 327]);
  assert.deepEqual(starts(out, 'A_MUS'), [0]);
});

test('insert without ripple refuses overlap and accepts a free spot', () => {
  const clip = { id: 'v1_006', slot: 'a2-1', dur_f: 30, src_in_f: 0, src_out_f: 30, speed: 1, hold_f: 0 };
  assert.throws(() => apply(fixture(), { op: 'insert', args: { track: 'V1', ripple: false, item: { ...clip, start_f: 120 } } }), codeOf('E_OVERLAP'));
  const out = applyAndInvert(fixture(), { op: 'insert', args: { track: 'V1', ripple: false, item: { ...clip, start_f: 400 } } });
  assert.equal(item(out, 'v1_006').start_f, 400);
});

test('insert rejects duplicate ids and unknown tracks', () => {
  assert.throws(() => apply(fixture(), { op: 'insert', args: { track: 'V1', item: { ...item(fixture(), 'v1_001'), start_f: 400 } } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'insert', args: { track: 'V9', item: { id: 'x' } } }), codeOf('E_NOT_FOUND'));
});

test('remove ripples by default, keeps positions with ripple=false', () => {
  const out = applyAndInvert(fixture(), { op: 'remove', args: { id: 'v1_002' } });
  assert.deepEqual(starts(out, 'V1'), [0, 48, 144, 225]);
  assert.deepEqual(starts(out, 'CAP'), [0, 48, 144, 225]); // cap_002/003 started inside the removed clip and went with it
  const gap = applyAndInvert(fixture(), { op: 'remove', args: { id: 'v1_002', ripple: false } });
  assert.deepEqual(starts(gap, 'V1'), [0, 120, 216, 297]);
});

test('remove on a non-V1 track does not ripple', () => {
  const out = applyAndInvert(fixture(), { op: 'remove', args: { id: 'cap_001' } });
  assert.deepEqual(starts(out, 'CAP'), [48, 80, 120, 216, 297]);
});

test('move reorders V1 and refuses overlap', () => {
  const out = applyAndInvert(fixture(), { op: 'move', args: { id: 'v1_001', start_f: 500 } });
  assert.equal(out.tracks[0].items.at(-1).id, 'v1_001');
  assert.throws(() => apply(fixture(), { op: 'move', args: { id: 'v1_001', start_f: 40 } }), codeOf('E_OVERLAP'));
  assert.equal(item(applyAndInvert(fixture(), { op: 'move', args: { id: 'cap_002', start_f: 90 } }), 'cap_002').start_f, 90);
});

test('trim recomputes duration and ripples', () => {
  const out = applyAndInvert(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 62 } });
  assert.equal(item(out, 'v1_002').dur_f, 52);
  assert.equal(item(out, 'v1_002').src_out_f, 62);
  assert.deepEqual(starts(out, 'V1'), [0, 48, 100, 196, 277]);
  assert.equal(item(out, 'g1_001').start_f, 196);
  assert.equal(item(out, 'mus_a').start_f, 0);
});

test('trim honours speed and hold', () => {
  const out = applyAndInvert(fixture(), { op: 'trim', args: { id: 'v1_005', in_f: 15 } });
  assert.equal(item(out, 'v1_005').dur_f, 44 + 6);
  const fast = applyAndInvert(fixture(), { op: 'trim', args: { id: 'v1_003', in_f: 12 } });
  assert.equal(item(fast, 'v1_003').dur_f, 90);
});

test('trim without ripple: shortening leaves a gap, lengthening into the next clip overlaps', () => {
  const short = applyAndInvert(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 62, ripple: false } });
  assert.deepEqual(starts(short, 'V1'), [0, 48, 120, 216, 297]);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'v1_002', in_f: 0, ripple: false } }), codeOf('E_OVERLAP'));
});

test('trim rejects an empty range and non-V1 items', () => {
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'v1_002', in_f: 90 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'cap_001', out_f: 5 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'nope', out_f: 5 } }), codeOf('E_NOT_FOUND'));
});

test('set-speed recomputes duration and ripples', () => {
  const out = applyAndInvert(fixture(), { op: 'set-speed', args: { id: 'v1_003', speed: 1 } });
  assert.equal(item(out, 'v1_003').dur_f, 192);
  assert.equal(item(out, 'v1_004').start_f, 312);
  assert.equal(item(out, 'cap_005').start_f, 312);
  assert.throws(() => apply(fixture(), { op: 'set-speed', args: { id: 'v1_003', speed: 1, ripple: false } }), codeOf('E_OVERLAP'));
  assert.throws(() => apply(fixture(), { op: 'set-speed', args: { id: 'v1_003', speed: 0 } }), codeOf('E_INVALID'));
});

test('add-candidate on slots and VO lines, generated and explicit ids', () => {
  const out = applyAndInvert(fixture(), { op: 'add-candidate', args: { slot: 'a1-2', file: 'h3/clips/x.mp4', kind: 'H3' } });
  assert.equal(out.slots['a1-2'].candidates.c3.file, 'h3/clips/x.mp4');
  const vo = applyAndInvert(fixture(), { op: 'add-candidate', args: { vo_line: 'a1-1', id: 't2', file: 'vo/take2.wav', kind: 'VO' } });
  assert.equal(vo.vo_lines['a1-1'].candidates.t2.kind, 'VO');
  assert.throws(() => apply(fixture(), { op: 'add-candidate', args: { slot: 'a1-2', id: 'c1', file: 'x' } }), codeOf('E_INVALID'));
});

test('pick-candidate switches active and checks the candidate', () => {
  const out = applyAndInvert(fixture(), { op: 'pick-candidate', args: { slot: 'a1-2', candidate: 'c2' } });
  assert.equal(out.slots['a1-2'].active, 'c2');
  assert.throws(() => apply(fixture(), { op: 'pick-candidate', args: { slot: 'a1-2', candidate: 'c9' } }), codeOf('E_NOT_FOUND'));
});

test('set-verdict validates and stores note and tags', () => {
  const out = applyAndInvert(fixture(), { op: 'set-verdict', args: { slot: 'a1-2', verdict: 'reroll', note: 'face drift', tags: ['face'] } });
  assert.deepEqual(out.slots['a1-2'].review, { verdict: 'reroll', tags: ['face'], note: 'face drift', marks: [], marks_at_f: null });
  const vo = applyAndInvert(fixture(), { op: 'set-verdict', args: { vo_line: 'a1-1', verdict: 'approve' } });
  assert.equal(vo.vo_lines['a1-1'].review.verdict, 'approve');
  assert.throws(() => apply(fixture(), { op: 'set-verdict', args: { slot: 'a1-2', verdict: 'meh' } }), codeOf('E_INVALID'));
});

test('mark stores marks and frame', () => {
  const marks = [{ kind: 'box', x: 100, y: 200, w: 300, h: 400 }];
  const out = applyAndInvert(fixture(), { op: 'mark', args: { slot: 'a1-2', marks, at_f: 12 } });
  assert.deepEqual(out.slots['a1-2'].review.marks, marks);
  assert.equal(out.slots['a1-2'].review.marks_at_f, 12);
  assert.throws(() => apply(fixture(), { op: 'mark', args: { slot: 'a1-2', marks: 'x' } }), codeOf('E_INVALID'));
});

test('comment appends with the actor, also on VO lines without a comments array', () => {
  const out = applyAndInvert(fixture(), { op: 'comment', actor: 'editor', args: { slot: 'a1-2', text: 'nice', at_f: 30 } });
  assert.deepEqual(out.slots['a1-2'].comments, [{ actor: 'editor', at_f: 30, text: 'nice' }]);
  const vo = applyAndInvert(fixture(), { op: 'comment', args: { vo_line: 'a1-1', text: 'flat read' } });
  assert.equal(vo.vo_lines['a1-1'].comments[0].text, 'flat read');
});

test('lock and unlock', () => {
  const locked = applyAndInvert(fixture(), { op: 'lock', args: { slot: 'a2-1' } });
  assert.equal(locked.slots['a2-1'].locked, true);
  assert.equal(applyAndInvert(locked, { op: 'unlock', args: { slot: 'a2-1' } }).slots['a2-1'].locked, false);
  assert.equal(applyAndInvert(fixture(), { op: 'lock', args: { vo_line: 'a2-1' } }).vo_lines['a2-1'].locked, true);
});

test('markers: add with generated id, remove, missing id', () => {
  const added = applyAndInvert(fixture(), { op: 'add-marker', actor: 'editor', args: { at_f: 100, label: 'cut here' } });
  assert.deepEqual(added.markers[1], { id: 'mk_2', at_f: 100, actor: 'editor', label: 'cut here', color: 'yellow' });
  assert.deepEqual(applyAndInvert(fixture(), { op: 'remove-marker', args: { id: 'mk_1' } }).markers, []);
  assert.throws(() => apply(fixture(), { op: 'remove-marker', args: { id: 'mk_9' } }), codeOf('E_NOT_FOUND'));
});

test('set-gain on V1 audio, VO item and music', () => {
  assert.equal(item(applyAndInvert(fixture(), { op: 'set-gain', args: { id: 'v1_001', gain: 1.8, enabled: false } }), 'v1_001').audio.enabled, false);
  assert.equal(item(applyAndInvert(fixture(), { op: 'set-gain', args: { id: 'vo_001', gain: 0.5 } }), 'vo_001').gain, 0.5);
  assert.equal(item(applyAndInvert(fixture(), { op: 'set-gain', args: { id: 'mus_a', gain_db: -20 } }), 'mus_a').gain_db, -20);
  assert.throws(() => apply(fixture(), { op: 'set-gain', args: { id: 'mus_a', gain: 1 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'set-gain', args: { id: 'mus_a' } }), codeOf('E_INVALID'));
});

test('set-seen records the actor revision', () => {
  const out = applyAndInvert(fixture(), { op: 'set-seen', actor: 'agent', args: { rev: 3 } });
  assert.deepEqual(out.seen, { editor: 1, agent: 3 });
  assert.throws(() => apply(fixture(), { op: 'set-seen', args: { rev: 'x' } }), codeOf('E_INVALID'));
});

test('locked slot refuses picture, sound and timing changes', () => {
  const refused = [
    { op: 'trim', args: { id: 'v1_004', out_f: 170 } },
    { op: 'set-speed', args: { id: 'v1_004', speed: 1 } },
    { op: 'remove', args: { id: 'v1_004' } },
    { op: 'move', args: { id: 'v1_004', start_f: 400 } },
    { op: 'pick-candidate', args: { slot: 'b5-3', candidate: 'c1' } },
    { op: 'set-gain', args: { id: 'v1_004', gain: 2 } },
    { op: 'insert', args: { track: 'CAP', item: { id: 'cap_x', line: 'b5-3', slot: 'b5-3', start_f: 220, dur_f: 10 } } },
  ];
  for (const op of refused) assert.throws(() => apply(fixture(), op), codeOf('E_LOCKED'), op.op);
});

test('locked slot still accepts comment, add-candidate, mark and set-verdict', () => {
  const tl = fixture();
  assert.equal(apply(tl, { op: 'comment', args: { slot: 'b5-3', text: 'ok' } }).timeline.slots['b5-3'].comments.length, 1);
  assert.ok(apply(tl, { op: 'add-candidate', args: { slot: 'b5-3', file: 'h3/clips/b5-3-v2.mp4' } }).timeline.slots['b5-3'].candidates.c2);
  assert.ok(apply(tl, { op: 'mark', args: { slot: 'b5-3', marks: [] } }));
  assert.ok(apply(tl, { op: 'set-verdict', args: { slot: 'b5-3', verdict: 'approve' } }));
});

test('a locked VO line refuses its VO item and pick', () => {
  const tl = apply(fixture(), { op: 'lock', args: { vo_line: 'a1-1' } }).timeline;
  assert.throws(() => apply(tl, { op: 'remove', args: { id: 'vo_001' } }), codeOf('E_LOCKED'));
  assert.throws(() => apply(tl, { op: 'pick-candidate', args: { vo_line: 'a1-1', candidate: 'c1' } }), codeOf('E_LOCKED'));
});

test('ripple moves a locked clip along without refusing', () => {
  const out = apply(fixture(), { op: 'remove', args: { id: 'v1_001' } }).timeline;
  assert.equal(item(out, 'v1_004').start_f, 168);
});

test('unknown ops and unknown targets', () => {
  assert.throws(() => apply(fixture(), { op: 'explode', args: {} }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'lock', args: { slot: 'nope' } }), codeOf('E_NOT_FOUND'));
  assert.throws(() => apply(fixture(), { op: 'lock', args: {} }), codeOf('E_INVALID'));
});

test('every applied op leaves a valid timeline', () => {
  const out = apply(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 62 } }).timeline;
  assert.equal(validate(out).ok, true);
});

// ---- ripple rules, no-op guard ----

const track = (tl, id) => tl.tracks.find((t) => t.id === id);
const ids = (tl, trackId) => track(tl, trackId).items.map((i) => i.id);

test('music never ripples', () => {
  const tl = fixture();
  track(tl, 'A_MUS').items.push({ id: 'mus_b', start_f: 300, dur_f: 40, file: 'x.wav', gain_db: -10 });
  const removed = applyAndInvert(tl, { op: 'remove', args: { id: 'v1_001' } });
  assert.equal(item(removed, 'mus_b').start_f, 300);
  assert.equal(item(removed, 'vo_005').start_f, 249);
  const inserted = applyAndInvert(tl, {
    op: 'insert',
    args: { track: 'V1', item: { id: 'v1_006', slot: 'a2-1', start_f: 0, dur_f: 30, src_in_f: 0, src_out_f: 30, speed: 1, hold_f: 0 } },
  });
  assert.equal(item(inserted, 'mus_b').start_f, 300);
  const trimmed = applyAndInvert(tl, { op: 'trim', args: { id: 'v1_002', out_f: 62 } });
  assert.equal(item(trimmed, 'mus_b').start_f, 300);
});

test('remove on V1 cascades captions, dialogue and gfx starting inside the span; undo brings them back', () => {
  const tl = apply(fixture(), { op: 'unlock', args: { slot: 'b5-3' } }).timeline; // v1_004 carries g1_001, cap_005, vo_004
  const out = applyAndInvert(tl, { op: 'remove', args: { id: 'v1_004' } });
  assert.deepEqual(ids(out, 'G1'), []);
  assert.ok(!ids(out, 'CAP').includes('cap_005') && !ids(out, 'A_VO').includes('vo_004'));
  assert.equal(item(out, 'cap_006').start_f, 216);
  assert.equal(item(out, 'vo_005').start_f, 216);
  const mid = applyAndInvert(fixture(), { op: 'remove', args: { id: 'v1_002' } });
  assert.deepEqual(ids(mid, 'CAP'), ['cap_001', 'cap_004', 'cap_005', 'cap_006']);
  assert.deepEqual(ids(mid, 'A_VO'), ['vo_001', 'vo_003', 'vo_004', 'vo_005']);
});

test('remove with ripple=false touches nothing else; a locked dependent refuses the cascade', () => {
  const out = applyAndInvert(fixture(), { op: 'remove', args: { id: 'v1_002', ripple: false } });
  assert.equal(ids(out, 'CAP').length, 6);
  assert.equal(ids(out, 'A_VO').length, 5);
  assert.equal(item(out, 'cap_004').start_f, 120);
  const locked = apply(fixture(), { op: 'lock', args: { vo_line: 'a1-2' } }).timeline;
  assert.throws(() => apply(locked, { op: 'remove', args: { id: 'v1_002' } }), codeOf('E_LOCKED'));
});

test('shortening a clip pulls items starting in the cut-off tail back to the new end', () => {
  const tl = fixture();
  track(tl, 'CAP').items.push({ id: 'cap_x', line: 'a2-1', start_f: 190, dur_f: 10, zh: '', en: 'x', en_dub: 'x', pos: 'bottom', box: { h: 1, x0: 0, x1: 1 } });
  track(tl, 'A_VO').items.push({ id: 'vo_x', line: 'a2-1', start_f: 200, dur_f: 5, file: 'x.wav', gain: 1 });
  for (const op of [
    { op: 'set-speed', args: { id: 'v1_003', speed: 4 } }, // 96 -> 48 frames, new end 168, old end 216
    { op: 'trim', args: { id: 'v1_003', out_f: 96 } },
  ]) {
    const out = applyAndInvert(tl, op);
    // pulled back to the new end (168), then the narration settles (VO re-timing): vo_003 still runs to 190, so vo_x
    // waits 4 frames after it and b5-3 waits behind vo_x. cap_x (10 frames before vo_x, its nearest VO item) keeps
    // that offset (trial follow-up: captions of a narrated line travel with its VO item)
    assert.equal(item(out, 'cap_x').start_f, 184);
    assert.deepEqual([item(out, 'vo_x').start_f, item(out, 'vo_x').late_f], [194, 26]);
    assert.equal(item(out, 'cap_004').start_f, 120); // starts before the tail: untouched
    assert.equal(item(out, 'cap_005').start_f, 203); // at old end: shifted by delta, then waits with its line (35 late)
    assert.equal(item(out, 'vo_004').late_f, 35);
    assert.equal(item(out, 'v1_004').start_f, 168);
  }
  const noRipple = apply(tl, { op: 'set-speed', args: { id: 'v1_003', speed: 4, ripple: false } }).timeline;
  assert.equal(item(noRipple, 'cap_x').start_f, 190);
});

test('trim / set-speed to the current values change nothing, imported dur_f stays', () => {
  const tl = fixture();
  Object.assign(item(tl, 'v1_002'), { dur_f: 71, legacy: { dur_s: 3.04 } });
  for (const op of [
    { op: 'trim', args: { id: 'v1_002', in_f: 10, out_f: 82 } },
    { op: 'trim', args: { id: 'v1_002' } },
    { op: 'set-speed', args: { id: 'v1_002', speed: 1 } },
  ]) {
    const { timeline, inverse } = apply(tl, op);
    assert.deepEqual(timeline, tl, op.op);
    assert.deepEqual(inverse, { op: 'restore', args: {} });
    assert.deepEqual(apply(timeline, inverse).timeline, tl);
  }
  assert.equal(item(apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 80 } }).timeline, 'v1_002').dur_f, 70);
});

test('add-candidate stores has_audio, default null', () => {
  const on = apply(fixture(), { op: 'add-candidate', args: { slot: 'a1-1', file: 'x.mp4', has_audio: false } }).timeline;
  assert.equal(on.slots['a1-1'].candidates.c2.has_audio, false);
  const dflt = apply(fixture(), { op: 'add-candidate', args: { slot: 'a1-1', file: 'x.mp4' } }).timeline;
  assert.equal(dflt.slots['a1-1'].candidates.c2.has_audio, null);
});

test('add-candidate and insert refuse unsafe ids and paths with E_INVALID', () => {
  const tl = fixture();
  for (const args of [
    { slot: 'a1-1', file: '/abs/x.mp4' },
    { slot: 'a1-1', file: '../x.mp4' },
    { slot: 'a1-1', file: 'ok.mp4', id: '../c9' },
    { slot: '../a1-1', file: 'ok.mp4' },
    { vo_line: '..', file: 'ok.wav' },
    { slot: 'a1-1', file: 'ok.mp4', provenance: { refs: ['~/sheet.png'] } },
    { slot: 'a1-1', file: 'ok.mp4', provenance: { prompt_file: 'a\\b.txt' } },
  ]) {
    assert.throws(() => apply(tl, { op: 'add-candidate', args }), codeOf('E_INVALID'), JSON.stringify(args));
  }
  const good = { id: 'v1_new', slot: 'a1-1', start_f: 400, dur_f: 10, src_in_f: 0, src_out_f: 10, speed: 1 };
  for (const args of [
    { track: 'V1', item: { ...good, id: 'v1/x' } },
    { track: '../V1', item: good },
    { track: 'G1', item: { id: 'g_x', start_f: 0, dur_f: 5, file: '/etc/passwd' } },
    { track: 'V1', item: { ...good, slot: '..' } },
    { track: 'V1', item: null },
  ]) {
    assert.throws(() => apply(tl, { op: 'insert', args }), codeOf('E_INVALID'), JSON.stringify(args));
  }
  assert.throws(() => apply(tl, { op: 'add-marker', args: { id: '../m', at_f: 1 } }), codeOf('E_INVALID'));
});

test('undoing a restore that dropped slots and lines puts them back in their old order', () => {
  const tl = fixture();
  const target = structuredClone(tl); // the cut as if shot a1-2 had never been there
  delete target.slots['a1-2'];
  delete target.vo_lines['a1-2'];
  for (const t of target.tracks) t.items = t.items.filter((i) => ![i.slot, i.line, i.vo_line].includes('a1-2'));
  const v1 = target.tracks.find((t) => t.id === 'V1').items;
  v1.forEach((i, k) => { i.start_f = k ? v1[k - 1].start_f + v1[k - 1].dur_f : 0; });
  const { timeline, inverse } = apply(tl, { op: 'restore', args: restoreArgsTo(tl, target) });
  assert.equal(timeline.slots['a1-2'], undefined);
  const back = apply(timeline, inverse).timeline;
  assert.deepEqual(Object.keys(back.slots), Object.keys(tl.slots));
  assert.deepEqual(Object.keys(back.vo_lines), Object.keys(tl.vo_lines));
  assert.throws(() => apply(tl, { op: 'restore', args: { key_order: { slots: 'a1-1' } } }), (e) => e.code === 'E_INVALID');
});
