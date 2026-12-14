// Trial on two other project layouts: graphics kits kept in mograph/build and next to the build folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as gfx from '../lib/gfx.mjs';
import { lint } from '../lib/lint.mjs';
import { load } from '../lib/store.mjs';
import { gfxEpisode } from './_gfx.mjs';
import { removeDir } from './_helpers.mjs';

const roots = [];
test.after(() => roots.forEach(removeDir));

test('gfx scan: a kit kept straight in mograph/build and sources next to the build folder', () => {
  const r = gfxEpisode();
  roots.push(r);
  const tl = load(r);
  // gx-a: mograph/build/<id> with mograph/scenes/s<id, dots as dashes>.js
  fs.renameSync(path.join(r, 'mograph', 'a', 'build', 'gx-a'), path.join(r, 'mograph', 'build.tmp'));
  fs.rmSync(path.join(r, 'mograph', 'a'), { recursive: true });
  fs.mkdirSync(path.join(r, 'mograph', 'build'), { recursive: true });
  fs.renameSync(path.join(r, 'mograph', 'build.tmp'), path.join(r, 'mograph', 'build', '0.1e'));
  fs.renameSync(path.join(r, 'mograph', 'out', 'scenes', 'gx-a.mp4'), path.join(r, 'mograph', 'out', '0.1e.mp4'));
  tl.slots['gx-a'].candidates.c1.file = 'mograph/out/0.1e.mp4';
  fs.writeFileSync(path.join(r, 'edit', 'timeline.json'), JSON.stringify(tl, null, 1));
  fs.mkdirSync(path.join(r, 'mograph', 'scenes'), { recursive: true });
  fs.writeFileSync(path.join(r, 'mograph', 'scenes', 's0-1e.js'), '// scene');
  // gx-b: mograph/<kit>/s<id>.js beside mograph/<kit>/build
  fs.writeFileSync(path.join(r, 'mograph', 'b', 'sgx-b.js'), '// scene');
  const reg = gfx.scanRegistry(r, load(r));
  assert.equal(reg.mapped_n, 2, JSON.stringify(reg.unmapped));
  assert.equal(reg.comps['gx-a'].page, 'mograph/build/0.1e/index.html');
  assert.equal(reg.comps['gx-a'].source, 'mograph/scenes/s0-1e.js');
  assert.equal(reg.comps['gx-b'].page, 'mograph/b/build/gx-b/index.html');
  assert.equal(reg.comps['gx-b'].source, 'mograph/b/sgx-b.js');
});

test('gfx scan: an unmapped slot names both kit layouts it looked in', () => {
  const r = gfxEpisode();
  roots.push(r);
  fs.rmSync(path.join(r, 'mograph', 'b', 'build', 'gx-b'), { recursive: true });
  fs.mkdirSync(path.join(r, 'mograph', 'build'), { recursive: true });
  const reg = gfx.scanRegistry(r, load(r));
  const why = reg.unmapped.find((u) => u.slot === 'gx-b').why;
  assert.match(why, /mograph \| mograph\/a \| mograph\/b -> build\/\{gx-b\}\/index\.html/);
});

test('lint: a VO overlap shorter than 0.05 s names its frames (it printed "0.0 s")', () => {
  const r = gfxEpisode();
  roots.push(r);
  const tl = load(r);
  tl.vo_lines = { 'a-1': { wav: null, candidates: {}, active: null, dur_f: 30 }, 'a-2': { wav: null, candidates: {}, active: null, dur_f: 30 } };
  tl.tracks.find((t) => t.id === 'A_VO').items = [
    { id: 'vo_1', line: 'a-1', start_f: 0, dur_f: 30, gain: 1 },
    { id: 'vo_2', line: 'a-2', start_f: 29, dur_f: 30, gain: 1 },
  ];
  const f = lint(tl).findings.find((x) => x.rule === 'vo-overlap');
  assert.equal(f.message, 'VO a-1 and a-2 overlap by 1 frame (0.04 s)');
});

test('lint: a VO line waiting 1 frame names the frame (it printed "0.0 s after its mark")', () => {
  const r = gfxEpisode();
  roots.push(r);
  const tl = load(r);
  tl.vo_lines = { 'a-1': { wav: null, candidates: {}, active: null, dur_f: 30 } };
  tl.tracks.find((t) => t.id === 'A_VO').items = [{ id: 'vo_1', line: 'a-1', start_f: 10, dur_f: 30, gain: 1, late_f: 1 }];
  const f = lint(tl).findings.find((x) => x.rule === 'vo-late');
  assert.equal(f.message, 'VO a-1 starts 1 frame (0.04 s) after its mark (it waits for the line before)');
});

test('dub placement: a take still too long at max_speed pushes the next take later (it played over it)', async () => {
  const { dubPlacement } = await import('../lib/views.mjs');
  const tl = {
    tracks: [
      { id: 'V1', kind: 'video', items: [{ id: 'v1', start_f: 0, dur_f: 100 }] },
      { id: 'A_VO', kind: 'audio', role: 'dialogue', items: [{ id: 'a', line: 'l1', start_f: 10, dur_f: 20 }, { id: 'b', line: 'l2', start_f: 30, dur_f: 20 }] },
    ],
  };
  const view = { kind: 'dub', max_speed: 1.2, takes: { l1: { file: 'x.wav', dur_f: 36 }, l2: { file: 'y.wav', dur_f: 10 } } };
  const [a, b] = dubPlacement(tl, view);
  assert.deepEqual([a.start_f, a.speed, a.over_f, a.late_f], [10, 1.2, 12, 0]);
  assert.deepEqual([b.start_f, b.late_f], [42, 12]); // l1 plays 30 f from 10, then 2 f of air
});
