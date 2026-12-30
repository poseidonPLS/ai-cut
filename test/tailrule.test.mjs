// Tail rule: shots cut 1.5 s after the last word on a graphic, 1.0 s on footage; one op, one undo step.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { lint } from '../lib/lint.mjs';
import { apply } from '../lib/ops.mjs';
import { load, readLog } from '../lib/store.mjs';
import { isGfxItem, speechEndFrom, tailPlan, tailRule } from '../lib/tailrule.mjs';
import { applyAndInvert, codeOf, fixture, item, removeDir } from './_helpers.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'cli.mjs');
let HAS_FFMPEG = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  HAS_FFMPEG = false;
}

const clip = (id, slot, start_f, dur_f, more = {}) => ({ id, slot, start_f, dur_f, src_in_f: 0, src_out_f: dur_f, speed: 1, hold_f: 0, ...more });
const take = (file, kind, dur_f) => ({ active: 'c1', candidates: { c1: { file, kind, dur_f } } });
const line = (wav) => ({ wav, active: null, candidates: {} });
const tl = () => ({
  fps: 24,
  vo_lines: { a: line('vo/a.wav'), b: line('vo/b.wav'), c: line('vo/c.wav') },
  slots: { s1: take('clips/1.mp4', 'video', 200), s2: take('gfx/out/2.mp4', 'GFX', 100), s3: take('clips/3.mp4', 'video', 60), s4: take('clips/4.mp4', 'video', 300) },
  tracks: [
    { id: 'V1', kind: 'video', items: [clip('v1', 's1', 0, 120), clip('v2', 's2', 120, 60), clip('v3', 's3', 180, 50), clip('v4', 's4', 230, 100)] },
    { id: 'A_VO', kind: 'audio', role: 'dialogue', items: [
      { id: 'vo1', line: 'a', start_f: 0, dur_f: 72 }, //    last word at 2.5 s = frame 60
      { id: 'vo2', line: 'b', start_f: 120, dur_f: 30 }, //  last word at 1.0 s = frame 144
      { id: 'vo3', line: 'c', start_f: 180, dur_f: 100 }, // last word at 3.5 s = frame 264, over the v3 / v4 cut
    ] },
  ],
});
const ENDS = { 'vo/a.wav': 2.5, 'vo/b.wav': 1.0, 'vo/c.wav': 3.5 };
const planOf = (t, opts, ends = ENDS) => Object.fromEntries(tailPlan(t, ends, opts).map((p) => [p.id, p]));

test('footage cuts 1.0 s after the last word; a shot already on the rule and one with a line over its cut stay', () => {
  const p = planOf(tl());
  assert.deepEqual(Object.keys(p), ['v1', 'v4']);
  assert.deepEqual([p.v1.kind, p.v1.new_f, p.v1.out_f, p.v1.hold_f, p.v1.tail_s, p.v1.new_tail_s], ['video', 84, 84, 0, 2.5, 1]);
  assert.equal(p.v4.new_f, 264 + 24 - 230); // the line that ran over v3 ends on v4
  assert.equal(planOf(tl(), { video: 2 }).v1.new_f, 60 + 48);
});

test('out points are source frames: a sped-up or slowed shot still lands on the rule', () => {
  for (const speed of [0.5, 1.25, 2]) {
    const t = tl();
    Object.assign(t.tracks[0].items[0], { speed, src_in_f: 10, src_out_f: 10 + 120 * speed });
    t.slots.s1.candidates.c1.dur_f = 400;
    const p = planOf(t).v1;
    assert.equal(p.new_f, 84, `x${speed}`);
    assert.equal(p.out_f, 10 + 84 * speed, `x${speed}`);
  }
});

test('a graphic gets 1.5 s and may hold its last frame; footage ends where its take ends', () => {
  const g = tl();
  g.tracks[1].items[1].dur_f = 60;
  g.slots.s2.candidates.c1.dur_f = 70;
  const p = planOf(g, {}, { ...ENDS, 'vo/b.wav': 2 }).v2;
  assert.deepEqual([p.kind, p.new_f, p.out_f, p.hold_f], ['gfx', 84, 70, 14]);
  const v = tl();
  v.slots.s1.candidates.c1.dur_f = 40; // shorter than the rule and than the 2 s floor: still no frozen frame
  assert.deepEqual([planOf(v).v1.new_f, planOf(v).v1.hold_f], [40, 0]);
  const unknown = tl(); // no take length: never past what the shot already plays
  delete unknown.slots.s1.candidates.c1.dur_f;
  assert.equal(planOf(unknown, { video: 10 }).v1, undefined);
});

test('nothing under 2 s; skip (slot or item id) and locks are respected', () => {
  assert.equal(planOf(tl(), {}, { ...ENDS, 'vo/a.wav': 0.2 }).v1.new_f, 48);
  assert.equal(planOf(tl(), { skip: ['s1'] }).v1, undefined);
  assert.equal(planOf(tl(), { skip: ['v1'] }).v1, undefined);
  const t = tl();
  t.slots.s1.locked = true;
  assert.equal(planOf(t).v1, undefined);
  for (const bad of [{ gfx: -1 }, { video: NaN }, { video: 61 }, { skip: 's1' }]) assert.throws(() => tailPlan(tl(), ENDS, bad), codeOf('E_INVALID'));
});

test('an overlay graphic over the end of a shot counts, unless it is off or ends earlier', () => {
  const t = tl();
  t.slots.g = take('gfx/out/q.mp4', 'GFX', 400);
  const o = { id: 'o1', slot: 'g', start_f: 40, dur_f: 80 };
  t.tracks.push({ id: 'V2', kind: 'video', items: [o] });
  const v1 = t.tracks[0].items[0];
  assert.equal(isGfxItem(t, v1), true);
  o.enabled = false;
  assert.equal(isGfxItem(t, v1), false);
  Object.assign(o, { enabled: true, dur_f: 30 });
  assert.equal(isGfxItem(t, v1), false);
});

test('the end of the words from silencedetect output', () => {
  const log = (...l) => ['  Duration: 00:00:05.00, bitrate: 768 kb/s', ...l].join('\n');
  assert.equal(speechEndFrom(log()), 5);
  assert.equal(speechEndFrom(log('silence_start: 1', 'silence_end: 2 | silence_duration: 1')), 5); // a pause in the middle
  assert.equal(speechEndFrom(log('silence_start: 1', 'silence_end: 2 |', 'silence_start: 3.5', 'silence_end: 5 |')), 3.5);
  assert.equal(speechEndFrom(log('silence_start: 3.5')), 3.5); // older ffmpeg: no silence_end at the end of the file
  assert.equal(speechEndFrom(log('silence_start: 0', 'silence_end: 5 |')), null); // all silence: no words to measure
  assert.equal(speechEndFrom('not a sound file'), null);
});

test('trim_many: the same cut as one trim after another, one inverse, all or nothing', () => {
  const trims = [{ id: 'v1_001', out_f: 44 }, { id: 'v1_002', out_f: 70, hold_f: 0 }, { id: 'v1_003', out_f: 160, hold_f: 2 }];
  const many = applyAndInvert(fixture(), { op: 'trim_many', args: { trims } });
  const v1 = (t) => t.tracks.find((x) => x.id === 'V1').items.map((i) => [i.id, i.start_f, i.dur_f]);
  const single = [...trims].reverse().reduce((t, a) => apply(t, { op: 'trim', args: a }).timeline, fixture());
  assert.deepEqual(v1(many), v1(single));
  assert.throws(() => apply(fixture(), { op: 'trim_many', args: { trims: [...trims, { id: 'v1_004', out_f: 100 }] } }), codeOf('E_LOCKED'));
  for (const bad of [undefined, [], 'x', [null], [{ id: 'v1_001', in_f: 3 }], [{ id: 'v1_001', out_f: 1.5 }], [trims[0], trims[0]]]) {
    assert.throws(() => apply(fixture(), { op: 'trim_many', args: { trims: bad } }), codeOf('E_INVALID'));
  }
  assert.throws(() => apply(fixture(), { op: 'trim_many', args: { trims: [{ id: 'nope', out_f: 9 }] } }), codeOf('E_NOT_FOUND'));
});

/** A real episode: three 4 s clips, a line with 1.5 s of words and 1 s of silence on the first, played at x2. */
function realEpisode() {
  const ep = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-tail-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args, '--root', ep, '--local', '--json'], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1', AI_CUT_ACTOR: 'agent' } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return JSON.parse(r.stdout);
  };
  execFileSync('bash', [path.join(REPO, 'examples', 'make-sample.sh'), ep], { stdio: 'ignore' });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=1.5,apad=pad_dur=1', '-c:a', 'pcm_s16le', path.join(ep, 'audio', 'line-01.wav')]);
  run('new');
  run('add-vo-line', 'line-01', '--file', 'audio/line-01.wav', '--text', 'A tone.', '--at', '0', '--slot', 'v1_001');
  return { ep, run };
}

test('ai-cut tail-rule on real media: plan, apply, lint, one undo', { skip: !HAS_FFMPEG && 'no ffmpeg' }, async () => {
  const { ep, run } = realEpisode();
  try {
    const before = load(ep);
    const dur = (id) => item(load(ep), id).dur_f;
    const plan = run('tail-rule');
    assert.equal(plan.applied, false);
    assert.deepEqual(plan.plan.map((p) => [p.id, p.cur_f, p.new_f]), [['v1_001', 96, 60]]); // 1.5 s of words + 1.0 s
    assert.equal(load(ep).rev, before.rev, 'a plan writes nothing to the timeline');
    const tails = () => lint(load(ep), { root: ep }).findings.filter((f) => f.rule === 'vo-tail');
    assert.deepEqual(tails(), [], 'lint says nothing until the rule is applied');

    const done = run('tail-rule', '--apply');
    assert.equal(done.applied, true);
    assert.equal(done.rev, before.rev + 1);
    assert.equal(readLog(ep).at(-1).op, 'trim_many');
    assert.equal(dur('v1_001'), 60);
    assert.equal(item(load(ep), 'v1_002').start_f, 60, 'the cut ripples');
    assert.deepEqual(run('tail-rule').plan, [], 'a second run has nothing to do');
    assert.deepEqual(tails(), []);

    run('undo');
    assert.deepEqual(load(ep).tracks, before.tracks, 'one undo takes every trim back');
    assert.deepEqual(tails().map((f) => f.ids[0]), ['v1_001'], 'the rule was applied once, so lint now names the shot');

    await assert.rejects(tailRule(ep, load(ep), { apply: true, baseRev: 1, write: () => assert.fail('must not write') }), codeOf('E_CONFLICT'));
  } finally {
    removeDir(ep);
  }
});

test('every version number matches package.json', () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
  assert.match(read('CHANGELOG.md'), new RegExp(`^## ${version.replaceAll('.', '\\.')} `, 'm'));
  assert.ok(read('app/build.sh').includes(`<key>CFBundleShortVersionString</key><string>${version}</string>`));
  assert.ok(read('app/Sources/Engine.swift').includes(`cutEngineVersion = "${version}"`));
});
