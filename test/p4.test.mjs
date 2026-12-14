// P4 (docs/DESIGN.md "P4 contract"): views, volume shapes, slip, versions, the caption cut_f fix, lint, diff, queue, .otio.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { diff, diffRevs } from '../lib/diff.mjs';
import { lint } from '../lib/lint.mjs';
import { apply, slipRangeOf, trimRangeOf } from '../lib/ops.mjs';
import { toOtio, trackLength, writeOtio } from '../lib/otio.mjs';
import { redoQueue } from '../lib/queue.mjs';
import { validate } from '../lib/schema.mjs';
import { commit, load, readLog, serialize, undo } from '../lib/store.mjs';
import { dubPlacement, parseTextLines, suggestionsToViews } from '../lib/views.mjs';
import { deleteVersion, listVersions, readVersion, restoreOp, saveVersion, versionDiff } from '../lib/versions.mjs';
import { applyAndInvert, codeOf, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const run = (tl, op, args) => apply(tl, { op, args }).timeline;
const SHORT = { kind: 'short', title: 'Mini', pieces: [['v1_001', 'v1_005']], hook: [['WHY', 'WHITE'], ['IT MATTERS', 'YELLOW']], end: [['FULL EPISODE', 'WHITE']], captions: true, review: { verdict: '', note: '' } };
const DUB = { kind: 'dub', lang: 'zh', title: 'Mini zh', takes: { 'a1-1': { file: 'dub/zh/a1-1.wav', dur_f: 30 } }, max_speed: 1.2, mute_clip_lines: [], review: { verdict: '', note: '' } };

// ---- views ----

test('view-add / view-set / view-remove: undo exact, add + remove byte-identical, locks do not block', () => {
  const tl = fixture();
  for (const s of Object.values(tl.slots)) s.locked = true;
  const a = applyAndInvert(tl, { op: 'view-add', args: { id: 's1', view: SHORT } });
  assert.deepEqual(a.views.s1, SHORT);
  const b = applyAndInvert(a, { op: 'view-set', args: { id: 's1', patch: { hook: [['NEW', 'CYAN']], title: 'T2' } } });
  assert.deepEqual(b.views.s1.hook, [['NEW', 'CYAN']]);
  assert.equal(b.views.s1.title, 'T2');
  assert.deepEqual(b.views.s1.pieces, SHORT.pieces, 'shallow merge keeps the rest');
  const c = applyAndInvert(b, { op: 'view-add', args: { id: 'zh', view: DUB } });
  const d = applyAndInvert(c, { op: 'view-remove', args: { id: 's1' } });
  assert.deepEqual(Object.keys(d.views), ['zh']);
  const e = applyAndInvert(d, { op: 'view-remove', args: { id: 'zh' } });
  assert.equal(Object.hasOwn(e, 'views'), false, 'removing the last view drops the key');
  assert.equal(serialize({ ...e, rev: tl.rev }), serialize(tl));
  assert.equal(validate(c).ok, true);
});

test('view ops refuse bad ids, bad shapes, unknown or backwards pieces, a kind change', () => {
  const tl = fixture();
  const bad = (args, code = 'E_INVALID', op = 'view-add') => assert.throws(() => apply(tl, { op, args }), codeOf(code), JSON.stringify(args).slice(0, 80));
  bad({ id: 'a/b', view: SHORT });
  bad({ id: 'x'.repeat(41), view: SHORT });
  bad({ id: '..', view: SHORT });
  bad({ id: 's1', view: { ...SHORT, kind: 'long' } });
  bad({ id: 's1', view: { ...SHORT, pieces: [['v1_001', 'v1_099']] } }, 'E_NOT_FOUND');
  bad({ id: 's1', view: { ...SHORT, pieces: [['v1_004', 'v1_002']] } });
  bad({ id: 's1', view: { ...SHORT, pieces: Array(5).fill(['v1_001', 'v1_002']) } });
  bad({ id: 's1', view: { ...SHORT, hook: [['a', 'WHITE'], ['b', 'WHITE'], ['c', 'WHITE'], ['d', 'WHITE']] } });
  bad({ id: 's1', view: { ...SHORT, hook: [['a', 'GREEN']] } });
  bad({ id: 's1', view: { ...SHORT, end: [['x'.repeat(61), 'WHITE']] } });
  bad({ id: 's1', view: { ...SHORT, extra: 1 } });
  bad({ id: 's1', view: { ...SHORT, review: { verdict: 'reroll' } } });
  bad({ id: 'zh', view: { ...DUB, takes: { 'a1-1': { file: '../outside.wav', dur_f: 30 } } } });
  bad({ id: 'zh', view: { ...DUB, takes: { 'a1-1': { file: '/abs/x.wav', dur_f: 30 } } } });
  bad({ id: 'zh', view: { ...DUB, lines_file: '~/x.json' } });
  bad({ id: 'zh', view: { ...DUB, max_speed: 3 } });
  const one = run(tl, 'view-add', { id: 's1', view: SHORT });
  assert.throws(() => apply(one, { op: 'view-add', args: { id: 's1', view: SHORT } }), codeOf('E_INVALID'));
  assert.throws(() => apply(one, { op: 'view-set', args: { id: 's1', patch: { kind: 'dub' } } }), /kind cannot change/);
  assert.throws(() => apply(one, { op: 'view-set', args: { id: 's1', patch: { pieces: [['v1_003', 'v1_001']] } } }), /runs backwards/);
  assert.throws(() => apply(one, { op: 'view-set', args: { id: 'constructor', patch: {} } }), codeOf('E_NOT_FOUND'));
  assert.throws(() => apply(tl, { op: 'view-remove', args: { id: 'toString' } }), codeOf('E_NOT_FOUND'));
  // a view whose endpoint is gone can still have its hook changed (the pieces are not re-checked)
  const gone = run(one, 'remove', { id: 'v1_005' });
  assert.equal(run(gone, 'view-set', { id: 's1', patch: { hook: [] } }).views.s1.hook.length, 0);
});

test('parseTextLines and suggestionsToViews', () => {
  assert.deepEqual(parseTextLines('A|B|C:red'), [['A', 'WHITE'], ['B', 'YELLOW'], ['C', 'RED']]);
  assert.equal(parseTextLines(undefined), undefined);
  assert.throws(() => parseTextLines('a|b|c|d'), /at most 3/);
  const tl = fixture();
  const { views, skipped } = suggestionsToViews(tl, { suggestions: [{ id: 's1', shots: ['a1-1', 'b5-4'], hook: [['X', 'yellow']] }, { shots: ['nope', 'a1-1'] }] });
  assert.deepEqual(views[0].view.pieces, [['v1_001', 'v1_005']]);
  assert.deepEqual(views[0].view.hook, [['X', 'YELLOW']]);
  assert.equal(skipped.length, 1);
});

// ---- volume shapes ----

test('set-gain-points: music, VO and clip sound; [] removes; undo exact; checks', () => {
  const tl = fixture();
  const a = applyAndInvert(tl, { op: 'set-gain-points', args: { id: 'mus_a', points: [[0, -17], [48, -6]] } });
  assert.deepEqual(item(a, 'mus_a').gain_pts, [[0, -17], [48, -6]]);
  const b = applyAndInvert(a, { op: 'set-gain-points', args: { id: 'mus_a', points: [] } });
  assert.equal(Object.hasOwn(item(b, 'mus_a'), 'gain_pts'), false);
  assert.equal(serialize(b), serialize(tl));
  const c = applyAndInvert(tl, { op: 'set-gain-points', args: { id: 'vo_002', points: [[0, 0], [50, -3]] } });
  assert.deepEqual(item(c, 'vo_002').gain_pts, [[0, 0], [50, -3]]);
  const d = applyAndInvert(tl, { op: 'set-gain-points', args: { id: 'v1_002', points: [[0, -3], [72, 0]] } });
  assert.deepEqual(item(d, 'v1_002').audio.gain_pts, [[0, -3], [72, 0]]);
  const bad = (id, points, code = 'E_INVALID') => assert.throws(() => apply(tl, { op: 'set-gain-points', args: { id, points } }), codeOf(code));
  bad('mus_a', [[10, -6], [10, -3]]);
  bad('mus_a', [[0, -61]]);
  bad('mus_a', [[0, 13]]);
  bad('mus_a', [[400, 0]]); // past the end (357 frames)
  bad('mus_a', [[1.5, 0]]);
  bad('mus_a', Array.from({ length: 65 }, (_, i) => [i, 0]));
  bad('mus_a', []); // nothing to remove
  bad('cap_001', [[0, 0]]);
  bad('g1_001', [[0, 0]]);
  bad('v1_004', [[0, 0]], 'E_LOCKED');
  assert.equal(validate({ ...tl, tracks: tl.tracks.map((t) => (t.id === 'CAP' ? { ...t, items: t.items.map((i, k) => (k ? i : { ...i, gain_pts: [[0, 0]] })) } : t)) }).ok, false);
});

test('gain points: a start trim shifts clip-sound points (level at 0 kept), an end trim drops points past the end', () => {
  let tl = run(fixture(), 'set-gain-points', { id: 'v1_002', points: [[0, -3], [10, 0], [72, -6]] });
  const s = applyAndInvert(tl, { op: 'trim', args: { id: 'v1_002', in_f: 15 } }); // k = 5
  assert.deepEqual(item(s, 'v1_002').audio.gain_pts, [[0, -1.5], [5, 0], [67, -6]]);
  const e = applyAndInvert(tl, { op: 'trim', args: { id: 'v1_002', out_f: 60 } }); // dur 50
  assert.deepEqual(item(e, 'v1_002').audio.gain_pts, [[0, -3], [10, 0]]);
  tl = run(fixture(), 'set-gain-points', { id: 'mus_a', points: [[0, -17], [48, -6]] });
  assert.deepEqual(item(run(tl, 'trim', { id: 'v1_002', out_f: 60 }), 'mus_a').gain_pts, [[0, -17], [48, -6]], 'music is not shortened by a picture trim');
});

// ---- slip ----

test('slip: both edges move, length and everything else stay, legacy dropped, undo exact', () => {
  const tl = fixture();
  item(tl, 'v1_002').legacy = { start: 2 };
  const s = applyAndInvert(tl, { op: 'slip', args: { id: 'v1_002', by_f: 5 } });
  const it = item(s, 'v1_002');
  assert.deepEqual([it.src_in_f, it.src_out_f, it.dur_f, it.start_f], [15, 87, 72, 48]);
  assert.equal(Object.hasOwn(it, 'legacy'), false);
  for (const other of s.tracks.flatMap((t) => t.items)) if (other.id !== 'v1_002') assert.deepEqual(other, item(tl, other.id));
  assert.equal(item(applyAndInvert(tl, { op: 'slip', args: { id: 'v1_002', by_f: -10 } }), 'v1_002').src_in_f, 0);
});

test('slip limits: take start, known take end, locks, not a clip, zero', () => {
  const tl = fixture();
  assert.throws(() => apply(tl, { op: 'slip', args: { id: 'v1_002', by_f: -11 } }), /at most 10 frames earlier/);
  tl.slots['a1-2'].candidates.c1.dur_f = 90;
  assert.throws(() => apply(tl, { op: 'slip', args: { id: 'v1_002', by_f: 9 } }), /at most 8 frames later/);
  assert.equal(item(run(tl, 'slip', { id: 'v1_002', by_f: 8 }), 'v1_002').src_out_f, 90);
  assert.deepEqual(slipRangeOf(tl, 'v1_002'), { id: 'v1_002', slot: 'a1-2', earlier_f: 10, later_f: 8, locked: false });
  assert.deepEqual(trimRangeOf(tl, 'v1_002').slip, { earlier_f: 10, later_f: 8 });
  assert.equal(slipRangeOf(tl, 'v1_001').later_f, null, 'unknown take length: no limit');
  assert.equal(slipRangeOf(tl, 'v1_004').locked, true);
  assert.throws(() => apply(tl, { op: 'slip', args: { id: 'v1_004', by_f: 1 } }), codeOf('E_LOCKED'));
  assert.throws(() => apply(tl, { op: 'slip', args: { id: 'vo_001', by_f: 1 } }), /not a V1 clip/);
  assert.throws(() => apply(tl, { op: 'slip', args: { id: 'v1_002', by_f: 0 } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'slip', args: { id: 'v1_002', by_f: 1.5 } }), codeOf('E_INVALID'));
});

test('slip: clip-sound captions and the clip volume shape follow the picture (speed counted)', () => {
  const tl = fixture();
  const vo = tl.tracks.find((t) => t.id === 'A_VO');
  vo.items = vo.items.filter((i) => i.id !== 'vo_001'); // a1-1 is now the clip's own sound
  item(tl, 'v1_001').audio.gain_pts = [[0, -6], [12, 0], [48, -6]];
  const s = applyAndInvert(tl, { op: 'slip', args: { id: 'v1_001', by_f: 6 } });
  assert.deepEqual([item(s, 'cap_001').start_f, item(s, 'cap_001').dur_f], [0, 34], 'pushed before the clip: clamped and shortened');
  assert.deepEqual(item(s, 'v1_001').audio.gain_pts, [[0, -3], [6, 0], [42, -6]]);
  assert.deepEqual(item(s, 'cap_002'), item(tl, 'cap_002'), 'narrated captions stay with the VO');
  const back = applyAndInvert(tl, { op: 'slip', args: { id: 'v1_001', by_f: 0 + 6 } });
  assert.deepEqual(back, s);
  // speed 2: 20 source frames = 10 timeline frames
  const t2 = fixture();
  const vo2 = t2.tracks.find((t) => t.id === 'A_VO');
  vo2.items = vo2.items.filter((i) => i.id !== 'vo_003');
  const s2 = run(t2, 'slip', { id: 'v1_003', by_f: 20 });
  assert.deepEqual([item(s2, 'cap_004').start_f, item(s2, 'cap_004').dur_f], [120, 80]);
});

// ---- the caption cut_f fix ----

/** v1_002 cut to 24 frames: a2-1 waits 30 frames and its caption runs into b5-3's (which waits 8). */
const squeeze = (tl) => run(tl, 'trim', { id: 'v1_002', out_f: 34 });

test('caption fix: a waiting line\'s last caption ends where the next line\'s starts, cut_f records it, undo exact', () => {
  const tl = fixture();
  const s = applyAndInvert(tl, { op: 'trim', args: { id: 'v1_002', out_f: 34 } });
  assert.equal(item(s, 'vo_003').late_f, 30);
  const cap = item(s, 'cap_004');
  assert.deepEqual([cap.start_f, cap.dur_f, cap.cut_f], [102, 74, 16]);
  assert.equal(item(s, 'cap_005').start_f, 176);
  // a1-2's second caption stays with its VO item (trial follow-up; it used to be pulled onto cap_002) and ends where
  // the waiting a2-1's first caption starts
  assert.deepEqual([item(s, 'cap_003').start_f, item(s, 'cap_003').dur_f, item(s, 'cap_003').cut_f], [80, 22, 8]);
  assert.deepEqual(lint(s).findings.filter((f) => f.rule === 'caption-overlap').map((f) => f.ids), []);
  assert.equal(validate(s).ok, true);
  // a no-timing op keeps it as it is (heal then cut again: same bytes)
  assert.equal(serialize(run(s, 'add-marker', { at_f: 5, label: 'x' })).replace(/"markers": \[[^\]]*\]/s, ''), serialize(s).replace(/"markers": \[[^\]]*\]/s, ''));
});

test('caption fix heals when the line goes home', () => {
  const tl = fixture();
  const home = run(squeeze(tl), 'trim', { id: 'v1_002', out_f: 82 });
  assert.equal(Object.hasOwn(item(home, 'cap_004'), 'cut_f'), false);
  for (const id of ['cap_004', 'cap_005', 'cap_006']) assert.deepEqual(item(home, id), item(tl, id), id);
  // waiting less: the cut shrinks
  const less = run(squeeze(tl), 'trim', { id: 'v1_002', out_f: 50 }); // 40 frames: a2-1 waits 14
  assert.equal(item(less, 'vo_003').late_f, 14);
  assert.deepEqual([item(less, 'cap_004').dur_f, item(less, 'cap_004').cut_f, item(less, 'cap_005').start_f], [82, 8, 184], 'the cut shrinks from 16 to 8');
});

test('caption fix never shortens below 12 frames: the overlap stays for lint', () => {
  const tl = fixture();
  item(tl, 'cap_005').start_f = 150; // b5-3's caption lands 8 frames after a2-1's
  tl.tracks.find((t) => t.id === 'CAP').items.sort((a, b) => a.start_f - b.start_f);
  const s = squeeze(tl);
  assert.equal(item(s, 'cap_005').start_f - item(s, 'cap_004').start_f, 8);
  assert.equal(Object.hasOwn(item(s, 'cap_004'), 'cut_f'), false);
  assert.equal(item(s, 'cap_004').dur_f, 90);
  assert.ok(lint(s).findings.some((f) => f.rule === 'caption-overlap' && f.ids.includes('cap_004')));
});

test('diff: a cut caption of a waiting line is not told as its own change', () => {
  const tl = fixture();
  const s = squeeze(tl);
  const texts = diff(tl, s).changes.map((c) => c.text);
  assert.ok(!texts.some((t) => /caption trimmed/.test(t)), texts.join('\n'));
  assert.ok(texts.some((t) => /Narration a2-1 starts 1\.3 s later/.test(t)));
});

// ---- lint ----

test('lint view rules: view-broken, short-length, dub-missing (info, error with view), dub-overrun', () => {
  let tl = run(fixture(), 'view-add', { id: 's1', view: SHORT });
  let f = lint(tl).findings.filter((x) => x.view === 's1');
  assert.deepEqual(f.map((x) => [x.rule, x.severity]), [['short-length', 'warn']]); // 357 frames = 14.9 s
  assert.match(f[0].message, /Short s1 runs 14\.9 s, under 15 s/);
  const long = structuredClone(tl);
  item(long, 'v1_005').hold_f = 1200;
  item(long, 'v1_005').dur_f += 1200;
  assert.match(lint(long).findings.find((x) => x.rule === 'short-length').message, /over 60 s/);
  const broken = run(tl, 'remove', { id: 'v1_005' });
  f = lint(broken).findings.filter((x) => x.rule === 'view-broken');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
  assert.match(f[0].message, /v1_005 is no longer in the cut/);
  const backwards = run(tl, 'reorder', { id: 'v1_001', before: null });
  assert.match(lint(backwards).findings.find((x) => x.rule === 'view-broken').message, /v1_005 now comes before v1_001/);

  tl = run(fixture(), 'view-add', { id: 'zh', view: { ...DUB, takes: { 'a1-1': { file: 'dub/zh/a1-1.wav', dur_f: 200 }, 'a1-2': { file: 'dub/zh/a1-2.wav', dur_f: 40 } } } });
  f = lint(tl).findings.filter((x) => x.view === 'zh');
  assert.deepEqual(f.filter((x) => x.rule === 'dub-missing').map((x) => x.severity), ['info', 'info', 'info']);
  const over = f.find((x) => x.rule === 'dub-overrun');
  assert.equal(over.severity, 'warn');
  assert.deepEqual(over.ids, ['zh', 'a1-1']);
  assert.match(over.message, /runs 5\.0 s \(121 frames\) past its room even at x1\.2/);
  const strict = lint(tl, { view: 'zh' });
  assert.equal(strict.ok, false);
  assert.equal(strict.findings.filter((x) => x.rule === 'dub-missing' && x.severity === 'error').length, 3);
  assert.throws(() => lint(tl, { view: 'nope' }), codeOf('E_NOT_FOUND'));
  assert.deepEqual(dubPlacement(tl, tl.views.zh).map((p) => [p.line, p.start_f, p.window_f, p.speed, p.over_f]), [['a1-1', 0, 46, 1.2, 121], ['a1-2', 169, 188, 1, 0]]); // a1-2 waits for a1-1 (trial 7 Dec 2026: they played over each other)
});

test('lint dub-missing: a take file that is not in the episode is an error (needs root)', () => {
  const root = tempEpisode();
  try {
    const tl = run(load(root), 'view-add', { id: 'zh', view: DUB });
    const miss = () => lint(tl, { root }).findings.filter((x) => x.rule === 'dub-missing' && x.severity === 'error');
    assert.match(miss()[0].message, /a1-1 \(dub\/zh\/a1-1\.wav\) is not in the episode/);
    fs.mkdirSync(path.join(root, 'dub', 'zh'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dub', 'zh', 'a1-1.wav'), 'x');
    assert.equal(miss().length, 0);
  } finally {
    removeDir(root);
  }
});

test('lint on a timeline without views is unchanged (no view rules)', () => {
  const tl = fixture();
  const rules = new Set(lint(tl).findings.map((f) => f.rule));
  for (const r of ['view-broken', 'short-length', 'dub-missing', 'dub-overrun']) assert.equal(rules.has(r), false);
});

// ---- diff ----

test('diff sentences: view added / changed / removed, slip, volume shape', () => {
  const tl = fixture();
  const a = run(tl, 'view-add', { id: 's1', view: SHORT });
  assert.deepEqual(diff(tl, a).changes.map((c) => c.text), ['Short s1 added, 14.9 s']);
  const b = run(a, 'view-set', { id: 's1', patch: { pieces: [['v1_001', 'v1_004']] } });
  assert.deepEqual(diff(a, b).changes.map((c) => c.text), ['Short s1: now ends at b5-3']);
  const c = run(b, 'view-set', { id: 's1', patch: { review: { verdict: 'redo', note: 'tighter' }, hook: [] } });
  assert.deepEqual(diff(b, c).changes.map((x) => x.text), ['Short s1: hook changed, asked for a redo: "tighter"']);
  assert.deepEqual(diff(c, run(c, 'view-remove', { id: 's1' })).changes.map((x) => x.text), ['Short s1 removed']);
  const z = run(tl, 'view-add', { id: 'zh', view: DUB });
  assert.deepEqual(diff(z, run(z, 'view-set', { id: 'zh', patch: { takes: {} } })).changes.map((x) => x.text), ['Dub zh: 1 take changed']);

  const s = run(tl, 'slip', { id: 'v1_002', by_f: 12 });
  assert.deepEqual(diff(tl, s).changes.map((x) => x.text), ['a1-2: slipped 0.5 s later in its take']);
  assert.deepEqual(diff(tl, run(tl, 'slip', { id: 'v1_002', by_f: -10 })).changes.map((x) => x.text), ['a1-2: slipped 0.4 s earlier in its take']);
  const g = run(tl, 'set-gain-points', { id: 'mus_a', points: [[0, -17]] });
  assert.deepEqual(diff(tl, g).changes.map((x) => x.text), ['Music bed 1: volume shape added']);
  const g2 = run(g, 'set-gain-points', { id: 'mus_a', points: [[0, -12]] });
  assert.deepEqual(diff(g, g2).changes.map((x) => x.text), ['Music bed 1: volume shape changed']);
  assert.deepEqual(diff(tl, run(tl, 'set-gain-points', { id: 'v1_002', points: [[0, -3]] })).changes.map((x) => x.text), ['a1-2: clip sound volume shape added']);
  assert.deepEqual(diff(tl, run(tl, 'set-gain-points', { id: 'vo_002', points: [[0, -3]] })).changes.map((x) => x.text), ['a1-2: VO volume shape added']);
});

// ---- queue ----

test('queue: a view with verdict redo or a note is an entry with a free compile command; approve is not', () => {
  let tl = run(fixture(), 'view-add', { id: 's1', view: { ...SHORT, review: { verdict: 'redo', note: 'start later' } } });
  tl = run(tl, 'view-add', { id: 'zh', view: { ...DUB, review: { verdict: '', note: 'line 2 too fast' } } });
  tl = run(tl, 'view-add', { id: 's2', view: { ...SHORT, review: { verdict: 'approve', note: 'great' } } });
  const q = redoQueue(tl, [], { root: '/ep' });
  const views = q.entries.filter((e) => e.target === 'view');
  assert.deepEqual(views.map((e) => [e.id, e.view_kind, e.route, e.paid, e.note]), [['s1', 'short', 'view-render', false, 'start later'], ['zh', 'dub', 'view-render', false, 'line 2 too fast']]);
  assert.equal(views[0].command, "ai-cut compile --root '/ep' --view='s1'");
  assert.equal(views[0].at_f, 0);
  assert.ok(q.commands.some((c) => c.route === 'view-render' && c.ids.includes('zh') && c.note === 'free'));
  assert.equal(redoQueue(fixture(), [], {}).entries.filter((e) => e.target === 'view').length, 0);
});

// ---- versions ----

test('versions: save (refuse existing unless force), list, diff, restore = one undo step, delete to .trash', () => {
  const root = tempEpisode();
  try {
    const before = fs.readFileSync(path.join(root, 'edit', 'timeline.json'), 'utf8');
    const saved = saveVersion(root, { name: 'before-trim', note: 'first cut', actor: 'claude' });
    assert.deepEqual([saved.name, saved.rev, saved.file], ['before-trim', 3, 'edit/versions/before-trim.json']);
    assert.equal(fs.readFileSync(path.join(root, 'edit', 'timeline.json'), 'utf8'), before, 'saving does not touch the timeline');
    assert.equal(readLog(root).length, 0, 'or the log');
    assert.throws(() => saveVersion(root, { name: 'before-trim' }), codeOf('E_EXISTS'));
    saveVersion(root, { name: 'before-trim', note: 'again', force: true });
    for (const bad of ['', '../x', '.trash', 'a/b', 'x'.repeat(61)]) assert.throws(() => saveVersion(root, { name: bad }), codeOf('E_INVALID'), bad);

    commit(root, { op: 'trim', args: { id: 'v1_002', out_f: 70 }, actor: 'agent' });
    commit(root, { op: 'view-add', args: { id: 's1', view: SHORT }, actor: 'agent' });
    commit(root, { op: 'set-seen', args: { rev: 5 }, actor: 'editor' });
    assert.deepEqual(listVersions(root).map((v) => [v.name, v.rev, v.note, v.dur_f]), [['before-trim', 3, 'again', 357]]);
    assert.deepEqual(versionDiff(root, 'before-trim').changes.map((c) => c.text), ['Short s1 added, 14.4 s', 'a1-2: trimmed, 0.5 s shorter (now 2.5 s)', '3 later clips moved 0.5 s earlier']);

    const atRestore = load(root);
    const op = restoreOp(root, 'before-trim');
    assert.equal(op.args.label, 'version before-trim');
    assert.equal(Object.hasOwn(op.args, 'seen'), false);
    const done = commit(root, { op: op.op, args: op.args, actor: 'editor' }, { baseRev: op.base_rev });
    const now = load(root);
    assert.deepEqual({ ...now, rev: 0, seen: null }, { ...readVersion(root, 'before-trim').timeline, rev: 0, seen: null });
    assert.deepEqual(now.seen, atRestore.seen, 'seen is not restored');
    assert.throws(() => restoreOp(root, 'before-trim'), /already matches/);
    const d = diffRevs(now, readLog(root), { from: atRestore.rev, to: done.rev });
    assert.equal(d.changes.find((c) => c.kind === 'version-restore').text, 'Went back to version before-trim');
    undo(root, 'editor');
    assert.equal(serialize({ ...load(root), rev: atRestore.rev }), serialize(atRestore), 'one undo brings the cut back');

    const del = deleteVersion(root, 'before-trim');
    assert.match(del.trashed, /^edit\/versions\/\.trash\/before-trim\..+\.json$/);
    assert.ok(fs.existsSync(path.join(root, del.trashed)));
    assert.deepEqual(listVersions(root), []);
    assert.throws(() => deleteVersion(root, 'before-trim'), codeOf('E_NOT_FOUND'));
  } finally {
    removeDir(root);
  }
});

test('versions: a version with other tracks is refused; a symlinked versions folder outside is refused', () => {
  const root = tempEpisode();
  const outside = tempEpisode();
  try {
    saveVersion(root, { name: 'v1' });
    const file = path.join(root, 'edit', 'versions', 'v1.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.timeline.tracks = doc.timeline.tracks.filter((t) => t.id !== 'G1');
    fs.writeFileSync(file, JSON.stringify(doc));
    assert.throws(() => restoreOp(root, 'v1'), /other tracks/);
    fs.rmSync(path.join(outside, 'edit'), { recursive: true });
    fs.mkdirSync(path.join(outside, 'edit'));
    fs.rmSync(path.join(root, 'edit', 'versions'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'edit'), path.join(root, 'edit', 'versions'));
    assert.throws(() => saveVersion(root, { name: 'x' }), codeOf('E_FORBIDDEN'));
    assert.throws(() => listVersions(root), codeOf('E_FORBIDDEN'));
  } finally {
    removeDir(root);
    removeDir(outside);
  }
});

// ---- .otio ----

/** Every file the fixture plays, created inside the episode. */
function withMedia(root, tl) {
  const files = [
    ...Object.values(tl.slots).map((s) => s.candidates[s.active]?.file),
    ...Object.values(tl.vo_lines).map((l) => l.wav),
    ...tl.tracks.flatMap((t) => t.items.map((i) => i.file)),
  ].filter(Boolean);
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), 'x');
  }
}

const walk = (node, fn) => {
  fn(node);
  for (const v of Object.values(node ?? {})) if (v && typeof v === 'object') walk(v, fn);
};

test('otio: schema names, every track as long as the cut, URLs resolve, speed and hold, markers', () => {
  const root = tempEpisode();
  try {
    const tl = load(root);
    withMedia(root, tl);
    const doc = toOtio(tl, root);
    assert.equal(doc.OTIO_SCHEMA, 'Timeline.1');
    assert.equal(doc.tracks.OTIO_SCHEMA, 'Stack.1');
    assert.deepEqual(doc.tracks.children.map((t) => [t.OTIO_SCHEMA, t.name, t.kind]), [['Track.1', 'V1', 'Video'], ['Track.1', 'G1 overlays', 'Video'], ['Track.1', 'VO', 'Audio'], ['Track.1', 'Music', 'Audio']]);
    for (const t of doc.tracks.children) assert.equal(trackLength(t), 357, t.name);
    walk(doc, (n) => {
      if (n?.OTIO_SCHEMA === 'RationalTime.1') assert.equal(n.rate, 24);
      if (n?.OTIO_SCHEMA === 'ExternalReference.1') assert.ok(fs.existsSync(fileURLToPath(n.target_url)), n.target_url);
      if (n?.OTIO_SCHEMA) assert.match(n.OTIO_SCHEMA, /^(Timeline\.1|Stack\.1|Track\.1|Clip\.2|Gap\.1|ExternalReference\.1|MissingReference\.1|TimeRange\.1|RationalTime\.1|LinearTimeWarp\.1|Marker\.2)$/);
    });
    const v1 = doc.tracks.children[0].children;
    const c3 = v1.find((c) => c.metadata?.ai_cut?.id === 'v1_003');
    assert.deepEqual(c3.effects.map((e) => [e.OTIO_SCHEMA, e.time_scalar]), [['LinearTimeWarp.1', 2]]);
    assert.deepEqual([c3.source_range.start_time.value, c3.source_range.duration.value], [0, 96]);
    const k5 = v1.findIndex((c) => c.metadata?.ai_cut?.id === 'v1_005');
    assert.deepEqual([v1[k5].source_range.duration.value, v1[k5 + 1].OTIO_SCHEMA, v1[k5 + 1].metadata.ai_cut.hold_f], [54, 'Gap.1', 6]);
    assert.equal(v1.find((c) => c.metadata?.ai_cut?.id === 'v1_002').media_references.DEFAULT_MEDIA.target_url.endsWith('/h3/clips/a1-2.mp4'), true);
    const marks = doc.tracks.markers;
    assert.equal(marks.length, 6 + tl.markers.length);
    assert.equal(marks.find((m) => m.metadata.ai_cut.id === 'cap_001').name, 'Hello.');
    assert.equal(doc.metadata.ai_cut.rev, tl.rev);
    const file = writeOtio(root, tl);
    assert.equal(file, path.join(root, 'edit', 'cut', 'mini.otio'));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), doc);
  } finally {
    removeDir(root);
  }
});

test('otio: overlapping VO lines get a second VO track; an unsafe path is a MissingReference', () => {
  const tl = fixture();
  item(tl, 'vo_002').start_f = 30; // overlaps vo_001 (0-40)
  tl.vo_lines['a1-2'].wav = '../escape.wav';
  const doc = toOtio(tl, '/ep');
  const names = doc.tracks.children.map((t) => t.name);
  assert.deepEqual(names, ['V1', 'G1 overlays', 'VO', 'VO 2', 'Music']);
  for (const t of doc.tracks.children) assert.equal(trackLength(t), 357, t.name);
  const vo2 = doc.tracks.children[3].children.find((c) => c.OTIO_SCHEMA === 'Clip.2');
  assert.equal(vo2.media_references.DEFAULT_MEDIA.OTIO_SCHEMA, 'MissingReference.1');
});
