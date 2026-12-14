// U3 editing ops (7 Dec 2026): blade, blade_all, lift, insert/append/overwrite/connect from a source, roll, slide, move
// across tracks, enable, track_set, add_text, caption_set, fade, add_media, undo --mine, import-media, new.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/ops.mjs';
import { validate } from '../lib/schema.mjs';
import { commit, load, serialize, undo, redo, readLog } from '../lib/store.mjs';
import { applyAndInvert, codeOf, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const run = (tl, op, args, actor = 'agent') => applyAndInvert(tl, { op, args, actor });
const v1 = (tl) => tl.tracks.find((t) => t.id === 'V1').items;
const tr = (tl, id) => tl.tracks.find((t) => t.id === id);
const sane = (tl) => assert.deepEqual(validate(tl), { ok: true, errors: [] });
const body = (tl) => serialize({ ...tl, rev: 0 });

test('blade: two halves keep slot and sound, lengths add up, ids are new', () => {
  const out = run(fixture(), 'blade', { item: 'v1_001', at_f: 20 });
  const [a, b] = v1(out);
  assert.equal(a.id, 'v1_001');
  assert.equal(b.id, 'v1_006');
  assert.deepEqual([a.start_f, a.dur_f, a.src_in_f, a.src_out_f], [0, 20, 0, 20]);
  assert.deepEqual([b.start_f, b.dur_f, b.src_in_f, b.src_out_f], [20, 28, 20, 48]);
  assert.equal(b.slot, a.slot);
  assert.deepEqual(b.audio, a.audio);
  sane(out);
});

test('blade at speed 2 and with a volume shape: source and shape split at the cut', () => {
  let tl = apply(fixture(), { op: 'set-gain-points', args: { id: 'v1_003', points: [[0, -6], [60, -12]] } }).timeline;
  tl = run(tl, 'blade', { item: 'v1_003', at_f: 160 });
  const [a, b] = v1(tl).filter((i) => i.slot === 'a2-1');
  assert.deepEqual([a.dur_f, a.src_out_f - a.src_in_f, b.dur_f, b.src_out_f - b.src_in_f], [40, 80, 56, 112]);
  assert.deepEqual(a.audio.gain_pts, [[0, -6], [40, -10]]);
  assert.deepEqual(b.audio.gain_pts, [[0, -10], [20, -12]]);
});

test('blade: refusals (locked, edge, frozen hold, bad args) change nothing', () => {
  const tl = fixture();
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'v1_004', at_f: 230 } }), codeOf('E_LOCKED'));
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'v1_001', at_f: 0 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'v1_001', at_f: 48 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'v1_005', at_f: 297 + 57 } }), (e) => e.code === 'E_INVALID' && /frozen/.test(e.message));
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'v1_001', at_f: 1.5 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'blade', args: { item: '../x', at_f: 5 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'v1_001', at_f: 5, extra: 1 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'nope', at_f: 5 } }), codeOf('E_NOT_FOUND'));
});

test('blade works on captions, graphics and music (not narration)', () => {
  let tl = run(fixture(), 'blade', { item: 'cap_004', at_f: 150 });
  assert.equal(tr(tl, 'CAP').items.filter((c) => c.line === 'a2-1').length, 2);
  tl = run(tl, 'blade', { item: 'mus_a', at_f: 100 });
  const [m1, m2] = tr(tl, 'A_MUS').items;
  assert.deepEqual([m1.dur_f, m1.fade_in_f, m1.fade_out_f, m2.in_f, m2.fade_in_f, m2.fade_out_f], [100, 36, undefined, 100, undefined, 96]);
  tl = run(tl, 'blade', { item: 'g1_001', at_f: 250 });
  assert.equal(tr(tl, 'G1').items[1].in_f, 34);
});

test('blade_all cuts every unlocked picture clip crossing the frame; nothing crossing is an error', () => {
  const tl = run(fixture(), 'blade_all', { at_f: 20 });
  assert.equal(v1(tl).length, 6);
  assert.throws(() => apply(fixture(), { op: 'blade_all', args: { at_f: 230 } }), codeOf('E_INVALID')); // v1_004 is locked
  assert.throws(() => apply(fixture(), { op: 'blade_all', args: { at_f: 48 } }), codeOf('E_INVALID'));
});

test('lift leaves a gap and moves nothing; connected items stay', () => {
  const tl = run(fixture(), 'lift', { item: 'v1_002' });
  assert.deepEqual(v1(tl).map((i) => i.start_f), [0, 120, 216, 297]);
  assert.ok(item(tl, 'cap_002'));
  assert.throws(() => apply(fixture(), { op: 'lift', args: { item: 'v1_004' } }), codeOf('E_LOCKED'));
});

const MEDIA = { media: 'edit/media/new.mp4', src_out_f: 30, kind: 'video', has_audio: true };

test('insert from media: splits the clip under it, ripples the rest, makes the bin slot; undo is exact', () => {
  const tl = run(fixture(), 'insert', { ...MEDIA, at_f: 60 });
  const clips = v1(tl);
  assert.deepEqual(clips.map((i) => [i.slot, i.start_f, i.dur_f]), [['a1-1', 0, 48], ['a1-2', 48, 12], ['new', 60, 30], ['a1-2', 90, 60], ['a2-1', 150, 96], ['b5-3', 246, 81], ['b5-4', 327, 60]]);
  assert.equal(tl.slots.new.candidates.c1.file, 'edit/media/new.mp4');
  assert.equal(item(tl, 'g1_001').start_f, 246);
  assert.equal(item(tl, 'vo_003').start_f, 150);
  assert.equal(new Set(clips.map((i) => i.id)).size, 7);
});

test('insert from a bin slot: another take needs the slot free; same file reuses the slot', () => {
  let tl = apply(fixture(), { op: 'add_media', args: { files: [{ file: 'edit/media/a.mov', dur_f: 100 }] } }).timeline;
  assert.equal(tl.slots.a.kind, 'video');
  tl = run(tl, 'append', { slot: 'a' });
  assert.deepEqual(v1(tl).at(-1), { id: 'v1_006', slot: 'a', start_f: 357, dur_f: 100, src_in_f: 0, src_out_f: 100, speed: 1, hold_f: 0, transition: 'cut', audio: { enabled: true, gain: 1 } });
  tl = run(tl, 'append', { media: 'edit/media/a.mov', src_in_f: 10, src_out_f: 20 });
  assert.equal(Object.keys(tl.slots).filter((s) => s.startsWith('a.')).length, 0);
  assert.equal(v1(tl).at(-1).slot, 'a');
  const withTake = apply(tl, { op: 'add-candidate', args: { slot: 'a', file: 'edit/media/a2.mov' } }).timeline;
  assert.throws(() => apply(withTake, { op: 'append', args: { slot: 'a', cand: 'c2', src_out_f: 5 } }), (e) => e.code === 'E_INVALID' && /already in the cut/.test(e.message));
  assert.throws(() => apply(fixture(), { op: 'append', args: { slot: 'a1-1' } }), (e) => e.code === 'E_INVALID' && /not known/.test(e.message));
  assert.throws(() => apply(tl, { op: 'append', args: { slot: 'a', src_out_f: 101 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'append', args: { slot: 'a', at_f: 5 } }), codeOf('E_INVALID'));
});

test('overwrite replaces what V1 covers, splitting partial overlaps; a locked clip in range is refused', () => {
  const tl = run(fixture(), 'overwrite', { ...MEDIA, at_f: 40, src_out_f: 90 }); // 40..130 covers parts of v1_001, v1_003 and all of v1_002
  assert.deepEqual(v1(tl).map((i) => [i.slot, i.start_f, i.dur_f]), [['a1-1', 0, 40], ['new', 40, 90], ['a2-1', 130, 86], ['b5-3', 216, 81], ['b5-4', 297, 60]]);
  assert.throws(() => apply(fixture(), { op: 'overwrite', args: { ...MEDIA, at_f: 200 } }), codeOf('E_LOCKED'));
});

test('connect puts the clip on the lowest free overlay track, making V2 then V3; undo removes the track', () => {
  let tl = run(fixture(), 'connect', { ...MEDIA, at_f: 10 });
  assert.deepEqual(tl.tracks.map((t) => t.id), ['V1', 'V2', 'G1', 'CAP', 'A_VO', 'A_MUS']);
  assert.equal(tr(tl, 'V2').kind, 'video');
  tl = run(tl, 'connect', { slot: 'new', src_in_f: 0, src_out_f: 10, at_f: 20 });
  assert.equal(tr(tl, 'V3').items.length, 1);
  tl = run(tl, 'connect', { slot: 'new', src_out_f: 10, at_f: 50 });
  assert.equal(tr(tl, 'V2').items.length, 2);
  assert.throws(() => apply(tl, { op: 'connect', args: { slot: 'new', src_out_f: 10, at_f: 5, track: 'V2' } }), codeOf('E_OVERLAP'));
  assert.throws(() => apply(tl, { op: 'connect', args: { slot: 'new', src_out_f: 10, at_f: 5, track: 'V1' } }), codeOf('E_INVALID'));
});

test('connected clips travel with a ripple delete and a ripple insert on V1', () => {
  let tl = apply(fixture(), { op: 'connect', args: { ...MEDIA, at_f: 130 } }).timeline;
  const after = run(tl, 'remove', { id: 'v1_002' });
  assert.equal(tr(after, 'V2').items[0].start_f, 130 - 72);
  const gone = run(tl, 'remove', { id: 'v1_003' });
  assert.equal(tr(gone, 'V2').items.length, 0); // its anchor clip went
  tl = run(tl, 'insert', { ...MEDIA, at_f: 0, track: 'V1' });
  assert.equal(tr(tl, 'V2').items[0].start_f, 160);
});

test('roll moves the cut, total length unchanged, bounded by the take', () => {
  const tl = run(fixture(), 'roll', { left: 'v1_001', right: 'v1_002', delta_f: 5 });
  const [a, b] = v1(tl);
  assert.deepEqual([a.dur_f, a.src_out_f, b.start_f, b.dur_f, b.src_in_f], [53, 53, 53, 67, 15]);
  const back = run(fixture(), 'roll', { left: 'v1_001', right: 'v1_002', delta_f: -8 });
  assert.deepEqual([v1(back)[0].dur_f, v1(back)[1].src_in_f, v1(back)[1].dur_f], [40, 2, 80]);
  assert.throws(() => apply(fixture(), { op: 'roll', args: { left: 'v1_001', right: 'v1_002', delta_f: -11 } }), codeOf('E_INVALID')); // v1_002 starts at source 10
  assert.throws(() => apply(fixture(), { op: 'roll', args: { left: 'v1_001', right: 'v1_003', delta_f: 1 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'roll', args: { left: 'v1_001', right: 'v1_002', delta_f: 0 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'roll', args: { left: 'v1_003', right: 'v1_004', delta_f: 2 } }), codeOf('E_LOCKED'));
});

test('slide moves the clip and what is connected to it; neighbours give and take; length unchanged', () => {
  const tl = run(fixture(), 'slide', { item: 'v1_002', delta_f: 6 });
  assert.deepEqual(v1(tl).map((i) => [i.start_f, i.dur_f]), [[0, 54], [54, 72], [126, 90], [216, 81], [297, 60]]);
  assert.equal(v1(tl)[2].src_in_f, 12); // speed 2: 6 frames later = 12 source frames
  assert.equal(item(tl, 'cap_002').start_f, 54);
  assert.equal(item(tl, 'vo_002').start_f, 54);
  assert.equal(item(tl, 'cap_001').start_f, 0);
  assert.throws(() => apply(fixture(), { op: 'slide', args: { item: 'v1_001', delta_f: 3 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'slide', args: { item: 'v1_002', delta_f: -50 } }), codeOf('E_INVALID'));
});

test('enable and track_set: absent means on / off; flags only ever true; a locked track refuses edits', () => {
  let tl = run(fixture(), 'enable', { item: 'v1_001', on: false });
  assert.equal(item(tl, 'v1_001').enabled, false);
  tl = run(tl, 'enable', { item: 'v1_001', on: true });
  assert.equal('enabled' in item(tl, 'v1_001'), false);
  assert.throws(() => apply(fixture(), { op: 'enable', args: { item: 'cap_001', on: false } }), codeOf('E_INVALID'));
  tl = run(fixture(), 'track_set', { track: 'V1', lock: true, mute: true });
  assert.equal(tr(tl, 'V1').lock, true);
  assert.throws(() => apply(tl, { op: 'blade', args: { item: 'v1_001', at_f: 10 } }), codeOf('E_LOCKED'));
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 40 } }), codeOf('E_LOCKED'));
  assert.throws(() => apply(tl, { op: 'append', args: MEDIA }), codeOf('E_LOCKED'));
  const open = run(tl, 'track_set', { track: 'V1', lock: false, mute: false });
  assert.equal(body(open), body(fixture()));
  assert.throws(() => apply(fixture(), { op: 'track_set', args: { track: 'V1' } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'track_set', args: { track: 'V1', lock: 'yes' } }), codeOf('E_INVALID'));
});

test('add_text, caption_set and move across tracks', () => {
  let tl = run(fixture(), 'add_text', { at_f: 30, dur_f: 48, text: 'Chapter 1', style: 'title' });
  assert.deepEqual(tr(tl, 'V2').items[0], { id: 't_001', kind: 'text', text: 'Chapter 1', style: 'title', start_f: 30, dur_f: 48 });
  tl = run(tl, 'add_text', { at_f: 40, dur_f: 10, text: 'Second' });
  assert.equal(tr(tl, 'V3').items[0].id, 't_002');
  tl = run(tl, 'caption_set', { item: 't_001', text: 'Chapter one' });
  assert.equal(item(tl, 't_001').text, 'Chapter one');
  tl = run(tl, 'caption_set', { item: 'cap_001', text: 'Hi.' });
  assert.deepEqual([item(tl, 'cap_001').en, item(tl, 'cap_001').en_dub], ['Hi.', 'Hi.']);
  tl = run(tl, 'move', { id: 't_002', track: 'V2', start_f: 200 });
  assert.equal(tr(tl, 'V2').items.at(-1).id, 't_002');
  assert.equal(tr(tl, 'V3').items.length, 0);
  assert.throws(() => apply(tl, { op: 'move', args: { id: 't_002', track: 'CAP', start_f: 1 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'move', args: { id: 'v1_001', track: 'V2', start_f: 1 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'add_text', args: { at_f: 1, dur_f: 0, text: 'x' } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'caption_set', args: { item: 'v1_001', text: 'x' } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'add_text', args: { at_f: 1, dur_f: 5, text: 'a\u0007' } }), codeOf('E_INVALID'));
});

test('fade: stored as fade_in_f / fade_out_f on the item (clip sound: in audio); 0 removes; too long refused; shrinking clamps', () => {
  let tl = run(fixture(), 'fade', { item: 'mus_a', in_f: 12, out_f: 0 });
  assert.deepEqual([tr(tl, 'A_MUS').items[0].fade_in_f, tr(tl, 'A_MUS').items[0].fade_out_f], [12, undefined]);
  tl = run(fixture(), 'fade', { item: 'v1_001', in_f: 10, out_f: 12 });
  assert.deepEqual([item(tl, 'v1_001').audio.fade_in_f, item(tl, 'v1_001').audio.fade_out_f], [10, 12]);
  tl = run(tl, 'fade', { item: 'vo_001', out_f: 5 });
  assert.equal(item(tl, 'vo_001').fade_out_f, 5);
  const short = apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 16 } }).timeline;
  assert.ok(item(short, 'v1_001').audio.fade_in_f + (item(short, 'v1_001').audio.fade_out_f ?? 0) <= 16);
  assert.throws(() => apply(fixture(), { op: 'fade', args: { item: 'v1_001', in_f: 30, out_f: 30 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'fade', args: { item: 'cap_001', in_f: 3 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(fixture(), { op: 'fade', args: { item: 'v1_001' } }), codeOf('E_INVALID'));
});

test('add_media: slots with one take each, safe unique ids, skip what the bin has, refuse nothing new and bad input', () => {
  const files = [{ file: 'edit/media/My Clip!.mov', dur_f: 10 }, { file: 'x/My Clip!.mp4' }, { file: 'a.wav', kind: 'audio' }, { file: 'p.png' }];
  const tl = run(fixture(), 'add_media', { files });
  assert.deepEqual(Object.keys(tl.slots).slice(-4), ['My-Clip-', 'My-Clip--2', 'a', 'p']);
  assert.equal(tl.slots.p.candidates.c1.has_audio, false);
  assert.throws(() => apply(tl, { op: 'add_media', args: { files } }), (e) => e.code === 'E_INVALID' && /nothing new/.test(e.message));
  assert.throws(() => apply(tl, { op: 'append', args: { slot: 'a' } }), codeOf('E_INVALID')); // sound only
  for (const bad of [[{ file: '../x.mp4' }], [{ file: '/abs.mp4' }], [{ file: 'x.txt' }], [], 'no']) {
    assert.throws(() => apply(fixture(), { op: 'add_media', args: { files: bad } }), codeOf('E_INVALID'));
  }
});

test('old files keep working: legacy insert, restore with tracks, a checked restore refuses junk', () => {
  const tl = fixture();
  const out = apply(tl, { op: 'insert', args: { track: 'G1', item: { id: 'g1_009', file: 'x.mov', start_f: 5, dur_f: 5 } } }).timeline;
  assert.equal(tr(out, 'G1').items.length, 2);
  assert.throws(() => apply(tl, { op: 'restore', args: { drop_tracks: ['../x'] } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'restore', args: { add_tracks: [{ at: 0, track: { id: 'V9' } }] } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'restore', args: { track_fields: { nope: { lock: true } } } }), codeOf('E_NOT_FOUND'));
});

// ---- per-actor undo through the real store ----

test('undo --mine: undoes your own last edit past someone else\'s; a clash is E_CONFLICT naming who', () => {
  const root = tempEpisode();
  try {
    const before = body(load(root));
    const nMarkers = load(root).markers.length;
    commit(root, { op: 'blade', args: { item: 'v1_001', at_f: 20 }, actor: 'editor' });
    commit(root, { op: 'add-marker', args: { at_f: 5, label: 'x' }, actor: 'claude' });
    commit(root, { op: 'trim', args: { id: 'v1_005', out_f: 40, ripple: false }, actor: 'claude' });
    // The editor's blade touched v1_001/v1_006; claude's edits touched other things: undoing the editor's own edit works
    const r = undo(root, 'editor', { mine: true });
    assert.ok(r.rev);
    assert.equal(v1(load(root)).length, 5);
    assert.equal(load(root).markers.length, nMarkers + 1, 'claude\'s marker is still there');
    // nothing of yours
    assert.throws(() => undo(root, 'editor', { mine: true }), codeOf('E_NOT_FOUND'));
    // redo brings the undone blade back; then claude edits the same clip: the editor's undo now conflicts
    redo(root, 'editor');
    commit(root, { op: 'trim', args: { id: 'v1_006', out_f: 40, ripple: false }, actor: 'claude' });
    assert.throws(() => undo(root, 'editor', { mine: true }), (e) => e.code === 'E_CONFLICT' && /claude changed/.test(e.message));
    // plain undo stays global
    undo(root, 'editor');
    assert.equal(readLog(root).at(-1).op, 'undo');
    assert.notEqual(body(load(root)), before);
  } finally {
    removeDir(root);
  }
});

test('undo --mine twice in a row walks back through your own edits in order, exact bytes', () => {
  const root = tempEpisode();
  try {
    const s0 = body(load(root));
    const nMarkers = load(root).markers.length;
    commit(root, { op: 'blade', args: { item: 'v1_002', at_f: 60 }, actor: 'editor' });
    const s1 = body(load(root));
    commit(root, { op: 'add-marker', args: { at_f: 5, label: 'x' }, actor: 'claude' });
    commit(root, { op: 'enable', args: { item: 'v1_001', on: false }, actor: 'editor' });
    undo(root, 'editor', { mine: true });
    assert.equal(load(root).markers.length, nMarkers + 1);
    undo(root, 'editor', { mine: true });
    assert.equal(body({ ...load(root), markers: JSON.parse(s0).markers }), s0);
    assert.equal(s1.includes('v1_006'), true);
  } finally {
    removeDir(root);
  }
});

test('undo --mine compares by value: later edits by others that were undone again are no clash', () => {
  const root = tempEpisode();
  try {
    commit(root, { op: 'blade', args: { item: 'v1_001', at_f: 20 }, actor: 'editor' }); // v1_001 | v1_006
    const afterBlade = body(load(root));
    commit(root, { op: 'roll', args: { left: 'v1_001', right: 'v1_006', delta_f: 4 }, actor: 'claude' });
    commit(root, { op: 'slide', args: { item: 'v1_006', delta_f: 6 }, actor: 'claude' });
    undo(root, 'claude', { mine: true });
    undo(root, 'claude', { mine: true });
    assert.equal(body(load(root)), afterBlade);
    undo(root, 'editor', { mine: true }); // used to be E_CONFLICT naming claude's roll, slide and undos
    assert.equal(v1(load(root)).length, 5);
    // a real clash still names who: claude changes the right half and keeps it
    commit(root, { op: 'blade', args: { item: 'v1_001', at_f: 20 }, actor: 'editor' });
    commit(root, { op: 'roll', args: { left: 'v1_001', right: 'v1_006', delta_f: 4 }, actor: 'claude' });
    assert.throws(() => undo(root, 'editor', { mine: true }), (e) => e.code === 'E_CONFLICT' && /claude changed/.test(e.message) && /roll/.test(e.message));
  } finally {
    removeDir(root);
  }
});

// ---- media and new, through the CLI ----

const ffmpegOk = spawnSync('ffmpeg', ['-version']).status === 0;
const cli = (root, ...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args, '--root', root, '--local'], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1' } });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
function lavfi(file, secs, extra = []) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=25:duration=${secs}`, ...extra, '-pix_fmt', 'yuv420p', file]);
  assert.equal(r.status, 0, String(r.stderr));
}

test('ai-cut new + import-media + append --media: a folder of clips becomes a timeline; outside files are cloned', { skip: !ffmpegOk }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-new-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-out-'));
  try {
    fs.mkdirSync(path.join(root, 'clips'));
    lavfi(path.join(root, 'clips', '02-b.mp4'), 2);
    lavfi(path.join(root, 'clips', '01-a.mp4'), 1);
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=1', path.join(root, 'music.wav')]);
    const made = cli(root, 'new');
    assert.equal(made.code, 0, made.err);
    const tl = load(root);
    assert.deepEqual(validate(tl), { ok: true, errors: [] });
    assert.equal(tl.fps, 25);
    assert.deepEqual(v1(tl).map((i) => [i.slot, i.start_f, i.dur_f]), [['01-a', 0, 25], ['02-b', 25, 50]]);
    assert.equal(tl.slots.music.kind, 'audio');
    assert.equal(cli(root, 'new').code, 1); // already has a timeline
    lavfi(path.join(outside, 'Extra Clip.mp4'), 1);
    const imp = cli(root, 'import-media', path.join(outside, 'Extra Clip.mp4'));
    assert.equal(imp.code, 0, imp.err);
    assert.ok(fs.existsSync(path.join(root, 'edit', 'media', 'Extra Clip.mp4')));
    assert.equal(load(root).slots['Extra-Clip'].candidates.c1.dur_f, 25);
    const app = cli(root, 'append', '--slot', 'Extra-Clip');
    assert.equal(app.code, 0, app.err);
    assert.equal(v1(load(root)).length, 3);
    const media = cli(root, 'overwrite', '--media', path.join(outside, 'Extra Clip.mp4'), '--at', '10', '--out', '5');
    assert.equal(media.code, 0, media.err);
    assert.equal(cli(root, 'blade', 'v1_001', '--at', '5').code, 0);
    assert.equal(cli(root, 'undo', '--mine', '--actor', 'agent').code, 0);
    assert.equal(cli(root, 'undo', '--mine', '--actor', 'nobody').code, 1);
    assert.equal(fs.readdirSync(path.join(root, 'edit')).includes('.timeline.lock'), false);
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});
