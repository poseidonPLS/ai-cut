// U2 playback plan: py/plan.py, `ai-cut plan`, GET /api/cut/plan. Contract: docs/DESIGN.md "Cut.app contract" -> "U2 live playback".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCutRoutes } from '../lib/routes.mjs';
import { commit } from '../lib/store.mjs';
import { FIXTURE, removeDir, tempEpisode } from './_helpers.mjs';

// text cards are drawn with Pillow; without it compile and plan skip them, so the card checks skip too
const NO_PIL = spawnSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }).status !== 0 && 'no Pillow for python3';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CUT = path.join(HERE, '..');
const CLI = path.join(CUT, 'cli.mjs');
const PLAN_PY = path.join(CUT, 'py', 'plan.py');
const COMPILE_PY = path.join(CUT, 'py', 'compile.py');
const FAKE_PLAN = path.join(HERE, 'fixtures', 'fake-plan.mjs');
const ENV = { ...process.env, AI_CUT_PORT: '1' };

const cli = (root, ...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env: ENV, maxBuffer: 1 << 28 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
};
const planOf = (root) => {
  const r = spawnSync('python3', [PLAN_PY, '--root', root], { encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const readTl = (root) => JSON.parse(fs.readFileSync(path.join(root, 'edit', 'timeline.json'), 'utf8'));
const writeTl = (root, tl) => fs.writeFileSync(path.join(root, 'edit', 'timeline.json'), JSON.stringify(tl, null, 1));
const track = (tl, id) => tl.tracks.find((t) => t.id === id);

function ffmpeg(...args) {
  const r = spawnSync('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

/** The mini fixture with real (tiny) media for every file it names: 24 fps clips with sound, VO wavs, a music bed. */
function mediaEpisode() {
  const root = tempEpisode();
  const tl = readTl(root);
  const files = new Set();
  for (const s of Object.values(tl.slots)) for (const c of Object.values(s.candidates)) files.add(c.file);
  const make = (rel, ...args) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    ffmpeg(...args, path.join(root, rel));
  };
  for (const f of files) make(f, '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=9', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=9', '-shortest', '-pix_fmt', 'yuv420p');
  for (const l of Object.values(tl.vo_lines)) make(l.wav, '-f', 'lavfi', '-i', 'sine=frequency=220:duration=4', '-ar', '48000');
  make('audio/bed-a.wav', '-f', 'lavfi', '-i', 'sine=frequency=110:duration=16', '-ar', '48000');
  make('mograph/out/overlays/b5-3-subscribe.mov', '-f', 'lavfi', '-i', 'color=c=red:size=320x180:rate=30:duration=4', '-pix_fmt', 'yuv420p');
  return root;
}

const withMedia = (fn) => () => {
  const root = mediaEpisode();
  try {
    fn(root);
  } finally {
    removeDir(root);
  }
};

test('plan: shape, V1 + overlay layers, audio segments, captions on the mini episode', withMedia((root) => {
  const p = planOf(root);
  assert.deepEqual([p.rev, p.fps, p.size, p.duration_f], [3, 24, [1920, 1080], 357]);
  assert.deepEqual(p.warnings, []);
  const v1 = p.video.filter((l) => l.track === 'V1');
  assert.deepEqual(v1.map((l) => [l.id, l.tl_start_f, l.dur_f, l.z]), [['v1_001', 0, 48, 0], ['v1_002', 48, 72, 0], ['v1_003', 120, 96, 0], ['v1_004', 216, 81, 0], ['v1_005', 297, 60, 0]]);
  for (const l of v1) {
    assert.ok(path.isAbsolute(l.file) && fs.existsSync(l.file), `${l.id} file`);
    assert.equal(l.src_fps, 24);
    assert.equal(l.fit, 'fill');
    assert.equal(l.enabled, true);
    assert.equal(l.speed, track(readTl(root), 'V1').items.find((i) => i.id === l.id).speed);
  }
  assert.equal(v1[1].src_in_f, 10);
  assert.ok(Math.abs(v1[1].src_in_s - 10 / 24) < 1e-4 && Math.abs(v1[1].src_out_s - 82 / 24) < 1e-4);
  const ov = p.video.find((l) => l.track === 'G1');
  assert.deepEqual([ov.id, ov.z, ov.tl_start_f, ov.dur_f, ov.fit, ov.alpha, ov.src_fps], ['g1_001', 1, 216, 81, 'fit', true, 30]);
  const by = (kind) => p.audio.filter((a) => a.kind === kind);
  assert.equal(by('vo').length, 5);
  assert.equal(by('clip').length, 5);
  const vo2 = by('vo').find((a) => a.id === 'vo_002');
  assert.deepEqual([vo2.line, vo2.tl_start_s, vo2.dur_s, vo2.gain_db, vo2.muted, vo2.src_in_s], ['a1-2', 2, 2.0833, 0, false, 0]);
  const mus = by('music')[0];
  assert.deepEqual([mus.id, mus.gain_db, mus.fade_in_s, mus.fade_out_s, mus.tl_start_s, mus.dur_s], ['mus_a', -17, 1.5, 4, 0, 14.875]);
  assert.equal(p.captions.length, 6);
  assert.deepEqual(p.captions[0], { id: 'cap_001', start_f: 0, end_f: 40, text: 'Hello.', en: 'Hello.', zh: '', pos: 'bottom', box: { h: 84, x0: 660, x1: 1259 } });
  assert.deepEqual(p.texts, []);
}));

test('plan: V1 layers match compile edl.json frame for frame', withMedia((root) => {
  const r = spawnSync('python3', [COMPILE_PY, '--root', root, '--edl-only'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const edl = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'cut', 'edl.json'), 'utf8'));
  const p = planOf(root);
  const v1 = new Map(p.video.filter((l) => l.track === 'V1').map((l) => [l.id, l]));
  assert.equal(v1.size, edl.shots.length);
  for (const s of edl.shots) {
    const l = v1.get(s.item);
    assert.equal(l.tl_start_f, Math.round(s.timeline_in * edl.fps), s.item);
    assert.equal(l.dur_f, Math.round(s.duration * edl.fps), s.item);
    assert.equal(l.speed, s.speed);
    assert.ok(l.file.endsWith(s.source), s.item);
    assert.equal(Math.round(l.src_in_s * 1000) / 1000, s.src_in);
  }
  assert.equal(p.duration_f, Math.round(edl.total_seconds * edl.fps));
}));

test('plan: speed, hold, track flags, item enabled, gain and gain_pts are read; absent flags mean on', { skip: NO_PIL }, withMedia((root) => {
  const tl = readTl(root);
  const v1 = track(tl, 'V1').items;
  v1[1].speed = 1.5;
  v1[2].hold_f = 6;
  v1[3].enabled = false;
  v1[0].audio = { enabled: false, gain: 1 };
  v1[4].audio = { enabled: true, gain: 0.5, gain_pts: [[0, 0], [12, -6]] };
  track(tl, 'A_VO').items[0].gain_pts = [[0, -3]];
  track(tl, 'A_VO').items[1].gain = 2;
  track(tl, 'CAP').items[1].dur_f = 0;
  track(tl, 'CAP').items[2].cut_f = 4;
  tl.tracks.push({ id: 'V2', kind: 'video', items: [{ id: 'txt_1', kind: 'text', start_f: 24, dur_f: 48, text: 'Hi', style: 'title' }] });
  writeTl(root, tl);
  const p = planOf(root);
  const l = (id) => p.video.find((x) => x.id === id);
  assert.equal(l('v1_002').speed, 1.5);
  assert.equal(l('v1_003').hold_f, 6);
  assert.equal(l('v1_004').enabled, false);
  assert.equal(l('v1_001').enabled, true);
  const clip = (item) => p.audio.find((a) => a.kind === 'clip' && a.item === item);
  assert.equal(clip('v1_001').muted, true);
  assert.equal(clip('v1_002').speed, 1.5);
  assert.equal(clip('v1_005').gain_db, -6.021);
  assert.deepEqual(clip('v1_005').env, [[12.375, 0], [12.875, -6], [14.625, -6]], 'gain_pts shifted to timeline seconds, flat after the last point, closed at the end of the real sound (clip is 54 source frames + a 6 f hold)');
  assert.deepEqual(p.audio.find((a) => a.id === 'vo_001').env, [[0, -3], [1.667, -3]]);
  assert.equal(p.audio.find((a) => a.id === 'vo_002').gain_db, 6.021);
  assert.deepEqual(p.captions.map((c) => c.id), ['cap_001', 'cap_003', 'cap_004', 'cap_005', 'cap_006']);
  assert.deepEqual(p.texts.map(({ file, ...t }) => t), [{ id: 'txt_1', start_f: 24, end_f: 72, text: 'Hi', style: 'title' }]);
  assert.ok(fs.existsSync(p.texts[0].file), 'the text card PNG exists');
  // track flags: V1 hidden + muted, VO muted, music muted
  track(tl, 'V1').hidden = true;
  track(tl, 'V1').mute = true;
  track(tl, 'A_VO').mute = true;
  track(tl, 'A_MUS').mute = true;
  writeTl(root, tl);
  const q = planOf(root);
  assert.ok(q.video.filter((x) => x.track === 'V1').every((x) => x.enabled === false));
  assert.ok(q.audio.every((a) => a.muted), 'every segment muted');
  assert.equal(q.audio.find((a) => a.kind === 'music').env.every(([, db]) => db === 0), true, 'muted dialogue does not duck');
}));

test('plan: music ducks 12 dB under VO and clip sound with 0.15 s ramps, merges short gaps, adds gain_pts', withMedia((root) => {
  const tl = readTl(root);
  track(tl, 'A_MUS').items[0].gain_pts = [[0, -3]];
  for (const it of track(tl, 'V1').items) it.audio = { enabled: false, gain: 1 }; // the test clips are tone: only the VO ducks
  writeTl(root, tl);
  const mus = planOf(root).audio.find((a) => a.kind === 'music');
  const at = (t) => {
    const e = mus.env;
    if (t <= e[0][0]) return e[0][1];
    for (let i = 1; i < e.length; i++) if (t <= e[i][0]) return e[i - 1][1] + ((e[i][1] - e[i - 1][1]) * (t - e[i - 1][0])) / (e[i][0] - e[i - 1][0]);
    return e.at(-1)[1];
  };
  assert.ok(Math.abs(at(1) - -15) < 0.01, 'under vo_001: -3 (gain_pts) + -12');
  assert.ok(Math.abs(at(43 / 24) - -15) < 0.01, 'the 8-frame gap between vo_001 and vo_002 is merged (0.33 s < 0.5 s)');
  assert.ok(Math.abs(at(105 / 24) - -3) < 0.01, 'a 0.9 s gap lets the music back up');
  const a = 120 / 24; // vo_003 starts: ramp from a - 0.15
  assert.ok(Math.abs(at(a - 0.15) - -3) < 0.01 && Math.abs(at(a) - -15) < 0.01 && Math.abs(at(a - 0.075) - -9) < 0.01, 'down ramp 0.15 s');
  assert.ok(at(0) <= -3 + 1e-6 && mus.env[0][0] === 0 && mus.env.at(-1)[0] === mus.tl_start_s + mus.dur_s, 'curve covers the segment');
}));

test('plan: missing files are warnings, not errors; the plan still builds', withMedia((root) => {
  fs.rmSync(path.join(root, 'h3/clips/a2-1.mp4'));
  fs.rmSync(path.join(root, 'vo/lines/a1-2.wav'));
  fs.rmSync(path.join(root, 'audio/bed-a.wav'));
  fs.rmSync(path.join(root, 'mograph/out/overlays/b5-3-subscribe.mov'));
  const p = planOf(root);
  const kinds = p.warnings.map((w) => `${w.kind}:${w.item}`).sort();
  assert.deepEqual(kinds, ['missing_file:g1_001', 'missing_file:mus_a', 'missing_file:v1_003', 'missing_file:vo_002']);
  assert.equal(p.video.find((l) => l.id === 'v1_003').missing, true);
  assert.equal(p.video.find((l) => l.id === 'g1_001').missing, true);
  assert.equal(p.audio.some((a) => a.id === 'vo_002' || a.id === 'mus_a'), false);
  // a slot with no active candidate and a path that escapes the episode
  const tl = readTl(root);
  tl.slots['a1-1'].active = null;
  tl.slots['b5-4'].candidates.c1.file = '../outside.mp4';
  writeTl(root, tl);
  const q = planOf(root);
  assert.ok(q.warnings.some((w) => w.kind === 'no_candidate' && w.item === 'v1_001'));
  assert.ok(q.warnings.some((w) => w.kind === 'bad_path' && w.item === 'v1_005'));
  assert.equal(q.video.some((l) => l.id === 'v1_001' || l.id === 'v1_005'), false);
}));

test('plan: a source shorter than src_out is a warning like compile', withMedia((root) => {
  const tl = readTl(root);
  track(tl, 'V1').items[2].src_out_f = 400; // the clip is 9 s = 216 frames
  writeTl(root, tl);
  const w = planOf(root).warnings.find((x) => x.kind === 'short_source');
  assert.equal(w.item, 'v1_003');
  assert.ok(w.short_source_frames > 100);
}));

test('plan: overlays on one track stack in list order; insert tracks sit under G1', withMedia((root) => {
  const tl = readTl(root);
  const g = track(tl, 'G1');
  g.items.push({ id: 'g1_002', slot: 'x', start_f: 230, dur_f: 20, file: 'mograph/out/overlays/b5-3-subscribe.mov' });
  tl.tracks.splice(1, 0, { id: 'V2', kind: 'gfx', role: 'inserts', items: [{ id: 'ins_1', start_f: 0, dur_f: 30, file: 'h3/clips/a1-1.mp4', fill: true }] });
  writeTl(root, tl);
  const p = planOf(root);
  const z = Object.fromEntries(p.video.filter((l) => l.track !== 'V1').map((l) => [l.id, l.z]));
  assert.deepEqual(z, { ins_1: 1, g1_001: 2, g1_002: 3 });
  const ins = p.video.find((l) => l.id === 'ins_1');
  assert.deepEqual([ins.fit, ins.alpha], ['fill', false]);
}));

test('ai-cut plan: prints the plan, --out writes it, a folder without a timeline fails', withMedia((root) => {
  const r = cli(root, 'plan');
  assert.equal(r.code, 0, r.err);
  const printed = JSON.parse(r.out);
  assert.deepEqual(printed, planOf(root));
  const file = path.join(root, 'out', 'plan.json');
  const w = cli(root, 'plan', '--out', file);
  assert.equal(w.code, 0, w.err);
  assert.match(w.out, /wrote .*plan\.json: rev 3, 6 layers, 11 audio segments, 0 warning/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), printed);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-noplan-'));
  try {
    assert.notEqual(cli(empty, 'plan').code, 0);
  } finally {
    removeDir(empty);
  }
}));

// ---- review fixes (12 Dec) ----

const py = (code, root = '') => {
  const r = spawnSync('python3', ['-c', `import sys,json\nsys.path.insert(0, ${JSON.stringify(path.join(CUT, 'py'))})\nimport plan, cutlib\n${code}`], { encoding: 'utf8', env: { ...process.env, ROOT: root } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test('plan fix 1: clip sound ends with the source range (the hold is silent) and does not duck the music', withMedia((root) => {
  const tl = readTl(root);
  const v1 = track(tl, 'V1').items;
  v1[0].dur_f = 60; // source 0..48 (2 s), then a 12 f hold
  v1[0].hold_f = 12;
  for (const it of v1.slice(1)) it.audio = { enabled: false, gain: 1 };
  track(tl, 'A_VO').items = [];
  writeTl(root, tl);
  const p = planOf(root);
  const clip = p.audio.find((a) => a.id === 'v1_001.a');
  assert.equal(clip.dur_s, 2);
  const mus = p.audio.find((a) => a.kind === 'music');
  const at = (t) => mus.env.reduce((acc, [x, d], i, e) => (t >= x ? (i + 1 < e.length && t < e[i + 1][0] ? d + ((e[i + 1][1] - d) * (t - x)) / (e[i + 1][0] - x) : d) : acc), 0);
  assert.ok(Math.abs(at(1.5) - -12) < 0.01);
  assert.ok(Math.abs(at(2.4) - 0) < 0.01, 'music is back up in the silent hold');
}));

test('plan fix 2: VO and music past the end of the cut are clamped or dropped; a partly heard fade-out moves into the envelope', withMedia((root) => {
  const tl = readTl(root);
  track(tl, 'A_VO').items.push({ id: 'vo_late', line: 'a1-1', start_f: 400, dur_f: 30, gain: 1 }, { id: 'vo_edge', line: 'a1-1', start_f: 350, dur_f: 40, gain: 1 });
  const mus = track(tl, 'A_MUS').items[0];
  mus.dur_f = 380;
  mus.fade_out_f = 96;
  writeTl(root, tl);
  let p = planOf(root);
  assert.equal(p.audio.some((a) => a.id === 'vo_late'), false);
  assert.equal(p.audio.find((a) => a.id === 'vo_edge').dur_s, 7 / 24 > 0.29 ? 0.2917 : 0);
  let m = p.audio.find((a) => a.kind === 'music');
  assert.equal(m.dur_s, 14.875);
  assert.equal(m.fade_out_s, undefined, 'the fade-out is not a segment ramp any more');
  assert.ok(Math.abs(m.env.at(-1)[1] - (20 * Math.log10((380 / 24 - 14.875) / 4) - 0)) < 0.2 + 12, 'envelope ends partway down the fade (plus the duck)');
  mus.dur_f = 1000; // fade-out entirely past the cut
  writeTl(root, tl);
  m = planOf(root).audio.find((a) => a.kind === 'music');
  assert.equal(m.dur_s, 14.875);
  assert.equal(m.fade_out_s, undefined);
  assert.ok(m.env.every(([, d]) => d >= -12.01), 'no fade samples');
}));

test('plan fixes 3-5, 7: ffprobe duration N/A keeps audio and fps; failed probes are not stored; implausible rates are rejected; env points are unique', () => {
  const out = py(`
class R: pass
def fake(stdout):
    def run(cmd, timeout=0, label=None):
        r = R(); r.stdout = stdout; return r
    return run
res = {}
cutlib.run = fake(json.dumps({"format": {"duration": "N/A"}, "streams": [{"codec_type": "audio"}, {"codec_type": "video", "avg_frame_rate": "0/0", "r_frame_rate": "90000/1"}]}))
res["na"] = plan.Media._probe("x")
cutlib.run = fake(json.dumps({"format": {"duration": "3.5"}, "streams": [{"codec_type": "video", "avg_frame_rate": "0/0", "r_frame_rate": "25/1"}]}))
res["r"] = plan.Media._probe("x")
def boom(cmd, timeout=0, label=None): raise cutlib.CutError("nope")
cutlib.run = boom
res["fail"] = plan.Media._probe("x")
import tempfile, os
d = tempfile.mkdtemp(); f = os.path.join(d, "a.mp4"); open(f, "w").write("x")
m = plan.Media(os.path.join(d, "c.json")); got = m.get(f); m.save()
res["failed_get"] = [list(got), len(m.data), list(m.failed), os.path.exists(os.path.join(d, "c.json"))]
res["env"] = plan.env_sum([[[0.0004, 0.0], [0.0001, -3.0], [1.0, 0.0], [1.00004, -6.0]]], 0.0, 2.0)
print(json.dumps(res))`);
  assert.deepEqual(out.na, { dur: 0.0, audio: true, fps: null });
  assert.deepEqual(out.r, { dur: 3.5, audio: false, fps: 25.0 });
  assert.equal(out.fail, null);
  assert.deepEqual(out.failed_get.slice(0, 2), [[0.0, false, null], 0]);
  assert.equal(out.failed_get[2].length, 1);
  assert.equal(out.failed_get[3], false, 'nothing written for a failed probe');
  const ts = out.env.map((e) => e[0]);
  assert.deepEqual(ts, [...new Set(ts)].sort((a, b) => a - b), 'times unique and rising after rounding');
});

test('plan fix 4: an unreadable video is a probe_failed warning every time, and never cached', withMedia((root) => {
  fs.writeFileSync(path.join(root, 'h3/clips/a1-1.mp4'), 'not a video');
  for (let k = 0; k < 2; k++) {
    const p = planOf(root);
    assert.ok(p.warnings.some((w) => w.kind === 'probe_failed' && w.file.endsWith('a1-1.mp4')), `run ${k}`);
  }
  const cache = JSON.parse(fs.readFileSync(path.join(root, 'edit/cut/plan-probe.json'), 'utf8'));
  assert.equal(Object.keys(cache).length, 5, 'five clips and the overlay were probed, the broken one is not stored');
  assert.ok(Object.values(cache).every((d) => typeof d.dur === 'number'));
}));

test('plan fix 6: items with 0 frames emit nothing and do not dip the music', withMedia((root) => {
  const tl = readTl(root);
  track(tl, 'V1').items[4].dur_f = 0;
  track(tl, 'A_VO').items[3].dur_f = 0; // vo_004
  track(tl, 'A_MUS').items.push({ id: 'mus_zero', file: 'audio/bed-a.wav', start_f: 10, dur_f: 0, in_f: 0, gain_db: -17 });
  writeTl(root, tl);
  const p = planOf(root);
  assert.equal(p.video.some((l) => l.id === 'v1_005'), false);
  assert.equal(p.audio.some((a) => ['v1_005.a', 'vo_004', 'mus_zero'].includes(a.id)), false);
}));

test('plan fix 8: a source shorter than src_out is an explicit hold; a still ignores src_in and speed like segments.py', withMedia((root) => {
  ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:size=320x180', '-frames:v', '1', path.join(root, 'h3/clips/b5-4.png'));
  const tl = readTl(root);
  const v1 = track(tl, 'V1').items;
  v1[3].src_in_f = 200; // clip is 9 s: 8.33 s in, then the source ends after 0.67 s (16 f) of 81
  v1[3].src_out_f = 400;
  tl.slots['b5-4'].candidates.c1.file = 'h3/clips/b5-4.png';
  v1[4].src_in_f = 10;
  v1[4].speed = 2;
  writeTl(root, tl);
  const p = planOf(root);
  const l4 = p.video.find((l) => l.id === 'v1_004');
  assert.ok(l4.src_out_s > 8.9 && l4.src_out_s <= 9.01, 'src_out stops at the real end of the clip');
  assert.equal(l4.hold_f, 81 - Math.round(((l4.src_out_s - 200 / 24) / l4.speed) * 24));
  assert.ok(l4.hold_f > 60);
  const l5 = p.video.find((l) => l.id === 'v1_005');
  assert.deepEqual([l5.still, l5.src_in_s, l5.speed, l5.src_fps, l5.hold_f], [true, 0, 1, null, 0]);
  assert.ok(Math.abs(l5.src_out_s - 2.5) < 1e-3);
  assert.equal(p.audio.some((a) => a.id === 'v1_005.a'), false);
}));

test('plan fix 9: a still overlay is still:true with no fps; an overlay that starts before 0 is cut like compile', withMedia((root) => {
  ffmpeg('-f', 'lavfi', '-i', 'color=c=green:size=320x180', '-frames:v', '1', path.join(root, 'h3/clips/ov.png'));
  const tl = readTl(root);
  track(tl, 'G1').items.push({ id: 'g_still', slot: 's', start_f: 24, dur_f: 24, file: 'h3/clips/ov.png', in_f: 5 });
  track(tl, 'G1').items.push({ id: 'g_neg', slot: 'n', start_f: -24, dur_f: 100, file: 'mograph/out/overlays/b5-3-subscribe.mov' });
  writeTl(root, tl);
  const p = planOf(root);
  const st = p.video.find((l) => l.id === 'g_still');
  assert.deepEqual([st.still, st.src_fps, st.src_in_s], [true, null, 0]);
  const ng = p.video.find((l) => l.id === 'g_neg');
  assert.deepEqual([ng.tl_start_f, ng.dur_f, ng.src_in_s], [0, 76, 1]);
}));

test('plan fix 10: a hidden CAP track and hidden text tracks are not emitted', withMedia((root) => {
  const tl = readTl(root);
  track(tl, 'CAP').hidden = true;
  tl.tracks.push({ id: 'V2', kind: 'video', hidden: true, items: [{ id: 'txt_1', kind: 'text', start_f: 0, dur_f: 10, text: 'x' }] });
  writeTl(root, tl);
  const p = planOf(root);
  assert.deepEqual([p.captions.length, p.texts.length], [0, 0]);
}));

test('plan fix 11: explicit nulls, speed <= 0 and a corrupt probe cache do not crash the plan', withMedia((root) => {
  const tl = readTl(root);
  tl.lang = null;
  const v1 = track(tl, 'V1').items;
  v1[0].audio = { enabled: null, gain: null };
  v1[1].speed = 0;
  v1[2].hold_f = null;
  track(tl, 'A_VO').items[0].gain = null;
  const mus = track(tl, 'A_MUS').items[0];
  mus.gain_db = null;
  mus.fade_in_f = null;
  mus.in_f = null;
  track(tl, 'CAP').items[0].en = null;
  writeTl(root, tl);
  fs.mkdirSync(path.join(root, 'edit/cut'), { recursive: true });
  for (const junk of ['[1,2]', '{"a": 5, "b": {"dur": "x"}}', '{broken']) {
    fs.writeFileSync(path.join(root, 'edit/cut/plan-probe.json'), junk);
    const p = planOf(root);
    assert.ok(p.warnings.some((w) => w.kind === 'bad_speed' && w.item === 'v1_002'));
    assert.equal(p.video.some((l) => l.id === 'v1_002'), false);
    assert.equal(p.audio.find((a) => a.id === 'vo_001').gain_db, 0);
    assert.equal(p.audio.find((a) => a.kind === 'music').gain_db, 0);
    assert.equal(p.audio.find((a) => a.id === 'v1_001.a').muted, false, 'enabled null = on');
  }
}));

// ---- U3: layer_items, solo, fades, text cards (commit 7981e2d) ----

const curveAt = (env, t) => {
  if (!env.length || t <= env[0][0]) return env[0]?.[1] ?? 0;
  for (let i = 1; i < env.length; i++) if (t <= env[i][0]) return env[i - 1][1] + ((env[i][1] - env[i - 1][1]) * (t - env[i - 1][0])) / (env[i][0] - env[i - 1][0]);
  return env.at(-1)[1];
};

test('plan: a connected V2 clip with sound has its own clip segment (compile.overlay_sound): gain, fades, track mute, disabled sound', withMedia((root) => {
  const tl = readTl(root);
  const slot = track(tl, 'V1').items.find((i) => i.id === 'v1_005').slot; // a clip with sound in the mini episode
  tl.tracks.splice(2, 0, { id: 'V2', kind: 'video', items: [
    { id: 'c2_a', slot, start_f: 24, dur_f: 48, src_in_f: 12, speed: 1, audio: { enabled: true, gain: 0.5, fade_out_f: 12 } },
    { id: 'c2_mute', slot, start_f: 100, dur_f: 24, src_in_f: 0, speed: 1, audio: { enabled: false, gain: 1 } },
    { id: 'c2_silent', slot, start_f: 130, dur_f: 24, src_in_f: 0, speed: 1 }] });
  writeTl(root, tl);
  let p = planOf(root);
  const seg = (id) => p.audio.find((a) => a.id === `${id}.a`);
  assert.deepEqual([seg('c2_a').track, seg('c2_a').kind, seg('c2_a').tl_start_s, seg('c2_a').dur_s, seg('c2_a').src_in_s, seg('c2_a').gain_db, seg('c2_a').muted], ['V2', 'clip', 1, 2, 0.5, -6.021, false]);
  const e = seg('c2_a').env;
  assert.ok(e.at(-1)[1] <= -59 && e.at(-1)[0] >= 2.99, 'fade out ends in silence at the clip end');
  assert.equal(seg('c2_mute').muted, true, 'item sound off');
  assert.equal(seg('c2_silent'), undefined, 'no audio field = no sound');
  track(tl, 'V2').mute = true;
  writeTl(root, tl);
  p = planOf(root);
  assert.equal(seg('c2_a').muted, true, 'muted track');
}));

test('plan U3: V2+ connected clips and text cards stack as compile.layer_items does; hidden tracks and disabled items are left out', { skip: NO_PIL }, withMedia((root) => {
  const tl = readTl(root);
  tl.tracks.splice(2, 0,
    { id: 'V2', kind: 'video', items: [
      { id: 'c2_1', slot: 'a1-1', start_f: 100, dur_f: 48, src_in_f: 24, speed: 1 },
      { id: 'c2_t', kind: 'text', start_f: 110, dur_f: 30, text: 'Card one', style: 'lower' },
      { id: 'c2_off', slot: 'a1-1', start_f: 150, dur_f: 10, enabled: false },
      { id: 'c2_blank', kind: 'text', start_f: 150, dur_f: 10, text: '  ' }] },
    { id: 'V3', kind: 'video', items: [{ id: 'c3_t', kind: 'text', start_f: 120, dur_f: 20, text: '二', style: 'title' }] },
    { id: 'V4', kind: 'video', hidden: true, items: [{ id: 'c4_t', kind: 'text', start_f: 0, dur_f: 20, text: 'hidden' }] });
  writeTl(root, tl);
  const p = planOf(root);
  const l = (id) => p.video.find((x) => x.id === id);
  assert.deepEqual(['c2_off', 'c2_blank', 'c4_t'].map((id) => l(id)), [undefined, undefined, undefined]);
  assert.ok(l('g1_001').z < l('c2_1').z && l('c2_1').z < l('c2_t').z && l('c2_t').z < l('c3_t').z, 'G1 < V2 clip < V2 text (overlaps, later on top) < V3');
  const clip = l('c2_1');
  assert.deepEqual([clip.track, clip.fit, clip.still, clip.tl_start_f, clip.dur_f], ['V2', 'fill', undefined, 100, 48]);
  assert.equal(clip.src_in_s, 1);
  assert.equal(p.audio.some((a) => a.item === 'c2_1'), false, 'compile mixes no sound for connected clips');
  const card = l('c2_t');
  assert.deepEqual([card.still, card.card, card.fit, card.alpha, card.src_in_s], [true, true, 'fit', true, 0]);
  assert.ok(card.file.includes('/edit/cut/text/') && fs.existsSync(card.file));
  assert.equal(p.texts.find((t) => t.id === 'c2_t').file, card.file);
  const rel = py(`import textcard\nprint(json.dumps(textcard.card_rel("Card one", "lower", [1920, 1080])))`);
  assert.ok(card.file.endsWith(rel), 'the same card compile would draw');
  assert.deepEqual(p.texts.map((t) => t.id), ['c2_t', 'c3_t']);
}));

test('plan U3: mute and solo mute the segments (V1 clip sound included) and muted dialogue does not duck; disabled V1 items have no sound', withMedia((root) => {
  const base = readTl(root);
  const run = (edit) => {
    const tl = structuredClone(base);
    edit(tl);
    writeTl(root, tl);
    return planOf(root);
  };
  const muted = (p, kind) => p.audio.filter((a) => a.kind === kind).map((a) => a.muted);
  let p = run((tl) => (track(tl, 'A_VO').solo = true));
  assert.deepEqual([muted(p, 'clip').every(Boolean), muted(p, 'vo').some(Boolean), muted(p, 'music').every(Boolean)], [true, false, true], 'VO soloed: clips and music silent');
  p = run((tl) => (track(tl, 'V1').solo = true));
  assert.deepEqual([muted(p, 'clip').some(Boolean), muted(p, 'vo').every(Boolean), muted(p, 'music').every(Boolean)], [false, true, true], 'V1 soloed');
  p = run((tl) => (track(tl, 'A_MUS').solo = true));
  const mus = p.audio.find((a) => a.kind === 'music');
  assert.deepEqual([mus.muted, mus.env.every(([, d]) => d === 0)], [false, true], 'only the music soloed: nothing else sounds, so nothing ducks it');
  p = run((tl) => {
    track(tl, 'V1').items[1].enabled = false;
  });
  assert.equal(p.audio.some((a) => a.item === 'v1_002'), false);
  assert.equal(p.video.find((x) => x.id === 'v1_002').enabled, false);
  p = run((tl) => (track(tl, 'V1').hidden = true));
  assert.equal(p.audio.some((a) => a.kind === 'clip'), false, 'hidden V1 renders black and silent');
}));

test('plan U3: fades on VO lines and V1 clip sound are linear-amplitude dB points in env', withMedia((root) => {
  const tl = readTl(root);
  const vo = track(tl, 'A_VO').items[0]; // vo_001: frames 0..40
  vo.fade_in_f = 12;
  vo.fade_out_f = 12;
  const c = track(tl, 'V1').items[0]; // v1_001: 48 frames
  c.audio = { enabled: true, gain: 1, fade_out_f: 24 };
  writeTl(root, tl);
  const p = planOf(root);
  const v = p.audio.find((a) => a.id === 'vo_001');
  assert.ok(v.env[0][1] <= -59.9 && v.env[0][0] === 0, 'starts silent');
  assert.ok(Math.abs(curveAt(v.env, 6 / 24) - 20 * Math.log10(0.5)) < 0.6, 'halfway up the fade-in ~ -6 dB');
  assert.ok(Math.abs(curveAt(v.env, 20 / 24)) < 0.01, 'full level between the fades');
  assert.ok(Math.abs(curveAt(v.env, (40 - 6) / 24) - 20 * Math.log10(0.5)) < 0.6, 'halfway down the fade-out');
  assert.ok(v.env.at(-1)[1] <= -59.9 && v.env.at(-1)[0] === rnd3(40 / 24), 'ends silent');
  const k = p.audio.find((a) => a.id === 'v1_001.a');
  const end = k.tl_start_s + k.dur_s;
  assert.ok(Math.abs(curveAt(k.env, 0.5)) < 0.01);
  assert.ok(curveAt(k.env, end) < -59 || k.dur_s < 48 / 24, 'the fade-out reaches silence at the item end unless the sound ends first');
  const mid = 24 / 24 + 12 / 24; // 12 f into a 24 f fade-out that starts at 1.0 s
  if (end >= 48 / 24 - 1e-3) assert.ok(Math.abs(curveAt(k.env, mid) - 20 * Math.log10(0.5)) < 0.6);
  // the fade adds to gain_pts rather than replacing it
  vo.gain_pts = [[0, -6]];
  writeTl(root, tl);
  assert.ok(Math.abs(curveAt(planOf(root).audio.find((a) => a.id === 'vo_001').env, 20 / 24) - -6) < 0.01);
}));

function rnd3(x) {
  return Math.round(x * 1000) / 1000;
}

// ---- the route ----

async function routeSetup(planCmd) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-plan-routes-')));
  const watched = path.join(base, 'watched');
  const root = path.join(watched, 'show', 'ep1');
  const outside = path.join(base, 'outside-ep');
  for (const r of [root, outside]) {
    fs.mkdirSync(path.join(r, 'edit'), { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(r, 'edit', 'timeline.json'));
  }
  const log = path.join(base, 'plan.log');
  process.env.FAKE_PLAN_LOG = log;
  process.env.FAKE_PLAN_FAIL = path.join(base, 'fail-now');
  const routes = createCutRoutes({ uiDir: base, roots: () => [watched], broadcast: () => {}, buildDebounceMs: 60_000, ...(planCmd ? { planCmd } : {}) });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (await routes.handle(req, res, url, null)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = async (p) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json };
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
  const close = async () => {
    routes.close();
    await new Promise((r) => server.close(r));
    removeDir(base);
  };
  return { base, root, outside, get, calls, close };
}

const q = (root, extra = '') => `/api/cut/plan?root=${encodeURIComponent(root)}${extra}`;

test('GET /api/cut/plan: one build per timeline rev (concurrent requests share it), a new rev rebuilds, refresh=1 rebuilds', async () => {
  const s = await routeSetup([process.execPath, FAKE_PLAN]);
  try {
    const [a, b] = await Promise.all([s.get(q(s.root)), s.get(q(s.root))]);
    assert.equal(a.status, 200);
    assert.deepEqual(a.json, b.json);
    assert.equal(a.json.rev, 3);
    assert.equal(s.calls(), 1);
    await s.get(q(s.root));
    assert.equal(s.calls(), 1, 'cached by rev');
    commit(s.root, { op: 'lock', actor: 'agent', args: { slot: 'a2-1' } });
    const c = await s.get(q(s.root));
    assert.equal(c.json.rev, 4);
    assert.equal(s.calls(), 2, 'a new rev invalidates');
    await s.get(q(s.root, '&refresh=1'));
    assert.equal(s.calls(), 3);
  } finally {
    await s.close();
  }
});

test('GET /api/cut/plan: a failed build is reported and not cached; an episode outside the roots is refused', async () => {
  const s = await routeSetup([process.execPath, FAKE_PLAN]);
  try {
    fs.writeFileSync(process.env.FAKE_PLAN_FAIL, '');
    const bad = await s.get(q(s.root));
    assert.equal(bad.status, 502);
    assert.equal(bad.json.error, 'E_FAILED');
    assert.match(bad.json.message, /plan broke/);
    fs.rmSync(process.env.FAKE_PLAN_FAIL);
    const ok = await s.get(q(s.root));
    assert.equal(ok.status, 200);
    assert.equal(s.calls(), 2, 'the failure was not cached');
    assert.equal((await s.get(q(s.outside))).status, 403);
    assert.equal((await s.get('/api/cut/plan')).status, 400);
  } finally {
    await s.close();
  }
});

test('GET /api/cut/plan: with the real py/plan.py (mini episode, no media on disk) every missing file is a warning', async () => {
  const s = await routeSetup(null);
  try {
    const r = await s.get(q(s.root));
    assert.equal(r.status, 200);
    assert.equal(r.json.rev, 3);
    assert.equal(r.json.duration_f, 357);
    assert.equal(r.json.captions.length, 6);
    const kinds = new Set(r.json.warnings.map((w) => w.kind));
    assert.deepEqual([...kinds], ['missing_file']);
    assert.equal(r.json.warnings.length, 5 + 1 + 5 + 1, 'five clips, the overlay, five VO lines, the music bed');
    assert.ok(r.json.video.filter((l) => l.track === 'V1').every((l) => l.missing === true));
  } finally {
    await s.close();
  }
});

test('GET /api/cut/plan fix 12: {ok:false} with exit 0 is not cached; the same rev with a rewritten timeline rebuilds; a plan for another rev is asked again', async () => {
  const s = await routeSetup([process.execPath, FAKE_PLAN]);
  try {
    process.env.FAKE_PLAN_OKFALSE = path.join(s.base, 'okfalse');
    fs.writeFileSync(process.env.FAKE_PLAN_OKFALSE, '');
    const no = await s.get(q(s.root));
    assert.equal(no.status, 502);
    fs.rmSync(process.env.FAKE_PLAN_OKFALSE);
    assert.equal((await s.get(q(s.root))).status, 200, 'the {ok:false} answer was evicted');
    assert.equal(s.calls(), 2);
    // import --force / doctor --repair style rewrite: same rev, new bytes
    const file = path.join(s.root, 'edit', 'timeline.json');
    fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}\n`);
    await s.get(q(s.root));
    assert.equal(s.calls(), 3, 'same rev, new mtime/size: rebuilt');
    // a write landed between readTimeline and the plan: the answer is for rev + 1
    process.env.FAKE_PLAN_SKEW = path.join(s.base, 'skew');
    fs.writeFileSync(process.env.FAKE_PLAN_SKEW, '');
    fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}\n`);
    const got = await s.get(q(s.root));
    assert.equal(got.json.rev, 3, 'the skewed answer was not served as rev 3');
    assert.equal(s.calls(), 5);
    await s.get(q(s.root));
    assert.equal(s.calls(), 5, 'the good answer is cached');
  } finally {
    delete process.env.FAKE_PLAN_OKFALSE;
    delete process.env.FAKE_PLAN_SKEW;
    await s.close();
  }
});
