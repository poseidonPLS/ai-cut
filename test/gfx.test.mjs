// P3: graphics settings, drafts, variants and click-to-point (docs/DESIGN.md "P3 contract" + revisions).
// Chrome tests use one offline headless Chrome (own temp profile) and are skipped only when none is installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { grabFrames, serveEpisode, staleSettings } from '../gfx/bake.mjs';
import { livePids, oneShot } from '../gfx/chrome.mjs';
import * as gfx from '../lib/gfx.mjs';
import { lint } from '../lib/lint.mjs';
import { apply } from '../lib/ops.mjs';
import { redoQueue } from '../lib/queue.mjs';
import { createCutRoutes } from '../lib/routes.mjs';
import { commit, load, readLog, undo } from '../lib/store.mjs';
import { alive, chromeMissing, gfxEpisode } from './_gfx.mjs';
import { codeOf, removeDir } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CUT = path.dirname(HERE);
const SKIP = chromeMissing();
if (SKIP) console.log(`# ${SKIP}`);
const ctest = (name, fn) => test(name, { skip: SKIP ?? false }, fn);

const quiet = () => {};
const pids = new Set(); // every Chrome this file started: none may outlive it
let pool = null;
let root = null;
function shared() {
  if (!pool) {
    pool = oneShot({ log: quiet });
    const get = pool.get.bind(pool);
    pool.get = async () => {
      const c = await get();
      pids.add(c.pid);
      return c;
    };
  }
  return pool;
}
const writer = (r, actor = 'test') => async (op) => commit(r, { ...op, actor });
const loader = (r) => () => load(r);
const probe = (file) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,color_space,color_primaries,color_transfer,nb_frames', '-of', 'json', file], { encoding: 'utf8' });
  return JSON.parse(r.stdout).streams[0];
};
const diffPx = (a, b) => {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
  return n;
};

test.before(() => {
  if (SKIP) return;
  root = gfxEpisode();
  gfx.scanRegistry(root, load(root));
});
test.after(async () => {
  if (pool) await pool.close();
  if (root) removeDir(root);
});

// ---- pure: ops, lint, queue (no Chrome) ----

function draftTl() {
  const r = gfxEpisode();
  const tl = load(r);
  removeDir(r);
  tl.slots['gx-a'].candidates.c2 = {
    file: 'edit/cut/gfx/gx-a/x-draft.mp4', kind: 'GFX', dur_f: 48, has_audio: false,
    provenance: { engine: 'gfx', params_file: 'edit/gfx/gx-a/v1.json', draft: true, from: null, page_hash: 'abc', variant: 'v1', licence: 'own-generated', credit: null },
  };
  tl.slots['gx-a'].active = 'c2';
  return tl;
}

test('finalize-candidate: works on a locked slot, refuses a non-draft, undoes', () => {
  let tl = draftTl();
  tl.slots['gx-a'].locked = true;
  const op = { op: 'finalize-candidate', args: { slot: 'gx-a', candidate: 'c2', file: 'edit/cut/gfx/gx-a/y-final.mp4' }, actor: 't' };
  const { timeline, inverse } = apply(tl, op);
  assert.equal(timeline.slots['gx-a'].candidates.c2.provenance.draft, false);
  assert.equal(timeline.slots['gx-a'].candidates.c2.file, 'edit/cut/gfx/gx-a/y-final.mp4');
  assert.deepEqual(apply(timeline, inverse).timeline, tl);
  assert.throws(() => apply(timeline, op), codeOf('E_INVALID'), 'already final');
  assert.throws(() => apply(tl, { ...op, args: { ...op.args, candidate: 'c1' } }), codeOf('E_INVALID'), 'not a gfx draft');
  assert.throws(() => apply(tl, { ...op, args: { ...op.args, candidate: 'c9' } }), codeOf('E_NOT_FOUND'));
});

test('comment and mark carry an optional hit; bad hits are refused; undo restores', () => {
  const tl = draftTl();
  const hit = { id: 'text.cloudflare', label: 'Cloudflare', keys: ['text.cloudflare', 'color.P.ink'], cand: 'c2' };
  const a = apply(tl, { op: 'comment', args: { slot: 'gx-a', text: 'say Inc', at_f: 10, hit }, actor: 'editor' });
  assert.deepEqual(a.timeline.slots['gx-a'].comments.at(-1).hit, hit);
  assert.deepEqual(apply(a.timeline, a.inverse).timeline, tl);
  const m = apply(tl, { op: 'mark', args: { slot: 'gx-a', marks: [], at_f: 10, hit }, actor: 'editor' });
  assert.deepEqual(m.timeline.slots['gx-a'].review.marks_hit, hit);
  assert.deepEqual(apply(m.timeline, m.inverse).timeline, tl);
  for (const bad of [{ id: '' }, { id: 'x', extra: 1 }, { id: 'x', keys: 'k' }, { id: 'x', cand: '../c' }, []]) {
    assert.throws(() => apply(tl, { op: 'comment', args: { slot: 'gx-a', text: 't', hit: bad }, actor: 'editor' }), codeOf('E_INVALID'), JSON.stringify(bad));
  }
});

test('lint draft-in-cut: error when final, info otherwise', () => {
  const tl = draftTl();
  const f = lint(tl, { final: true }).findings.filter((x) => x.rule === 'draft-in-cut');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
  assert.equal(lint(tl, { final: false }).findings.find((x) => x.rule === 'draft-in-cut').severity, 'info');
});

test('staleSettings: a text the page no longer draws, an unknown colour', () => {
  const schema = [{ key: 'text.cloudflare', type: 'text', default: 'Cloudflare' }, { key: 'color.P.ink', type: 'color', default: '#000' }];
  assert.deepEqual(staleSettings([{ key: 'text.cloudflare', default: 'Cloudflare', value: 'X' }], schema), []);
  assert.equal(staleSettings([{ key: 'text.cloudflare', default: 'Cloudflair', value: 'X' }], schema).length, 1);
  assert.equal(staleSettings([{ key: 'color.P.gone', default: '#fff', value: '#000' }], schema).length, 1);
});

test('queue: a graphics entry carries the hits the editor pointed at and a gfx variant template', () => {
  let tl = draftTl();
  const hit = { id: 'text.cloudflare', label: 'Cloudflare', keys: ['text.cloudflare', 'color.P.ink'] };
  const log = [];
  const step = (op) => {
    const r = apply(tl, { ...op, actor: 'editor' });
    tl = r.timeline;
    log.push({ seq: log.length + 1, rev: log.length + 1, actor: 'editor', op: op.op, args: op.args });
  };
  step({ op: 'set-verdict', args: { slot: 'gx-a', verdict: 'reroll' } });
  step({ op: 'comment', args: { slot: 'gx-a', text: 'Inc please', at_f: 12, hit } });
  const q = redoQueue(tl, log, {});
  const e = q.entries.find((x) => x.id === 'gx-a');
  assert.ok(e, 'gx-a is queued');
  assert.deepEqual(e.hits.map((h) => h.id), ['text.cloudflare']);
  assert.match(e.command, /ai-cut gfx variant --set 'text\.cloudflare=\.\.\.'/);
  assert.match(e.command, /--set 'color\.P\.ink=\.\.\.'/);
});

// ---- static server ----

test('static server: refuses .., outside symlinks and directories; serves the page rewritten', async () => {
  const r = gfxEpisode();
  try {
    fs.writeFileSync(path.join(path.dirname(r), `secret-${path.basename(r)}.txt`), 'secret');
    fs.symlinkSync(path.join(path.dirname(r), `secret-${path.basename(r)}.txt`), path.join(r, 'mograph', 'link.txt'));
    const srv = await serveEpisode(r, { page: 'mograph/a/build/gx-a/index.html' });
    const get = (p) => new Promise((resolve, reject) => {
      // raw path: no client-side normalisation of ".."
      const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, method: 'GET' }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end();
    });
    try {
      for (const p of ['/../secret.txt', `/../secret-${path.basename(r)}.txt`, '/%2e%2e/%2e%2e/etc/passwd', '/mograph/..%2f..%2fx']) {
        const res = await get(p);
        assert.ok([403, 404].includes(res.status), `${p} -> ${res.status}`);
        assert.ok(!res.body.includes('secret'), p);
      }
      assert.equal((await get('/mograph/link.txt')).status, 403);
      assert.equal((await get('/mograph/a/build/gx-a/')).status, 404, 'no directory listing');
      assert.equal((await get('/edit/timeline.json')).status, 200);
      const page = await get('/mograph/a/build/gx-a/index.html');
      assert.match(page.body, /Content-Security-Policy/);
      assert.match(page.body, /kit\.js"><\/script><script src="\/__cut\/shim\.js">/, 'shim right after kit.js');
      assert.equal((await get('/__cut/frame/nope')).status, 404, 'frame posts only, with the token');
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(path.join(path.dirname(r), `secret-${path.basename(r)}.txt`), { force: true });
    removeDir(r);
  }
});

// ---- Chrome: shim, schema, hits ----

ctest('shim on with no params: frames byte-identical to shim off (both kits)', async () => {
  const reg = gfx.loadRegistry(root);
  for (const slot of ['gx-a', 'gx-b']) {
    const times = [0, 0.4, 1.1, 1.999];
    const off = await grabFrames(shared(), root, reg.comps[slot], times, { shim: false });
    const on = await grabFrames(shared(), root, reg.comps[slot], times, { shim: true });
    assert.equal(off.frames.length, 4);
    for (let i = 0; i < 4; i++) assert.ok(off.frames[i].equals(on.frames[i]), `${slot} frame ${i} differs`);
  }
});

ctest('schema: texts by first three words, palette keys only the ones read', async () => {
  const a = await gfx.info(shared(), root, load(root), 'gx-a');
  assert.deepEqual(a.schema.filter((e) => e.type === 'text').map((e) => e.key), ['text.cloudflare', 'text.google', 'text.move-as-soon', 'text.drill']);
  assert.deepEqual(a.schema.filter((e) => e.type === 'color').map((e) => e.key).sort(), ['color.P.ink', 'color.P.red', 'color.P.rose', 'color.P.white']);
  assert.ok(!a.schema.some((e) => e.key === 'color.P.never'));
  const b = await gfx.info(shared(), root, load(root), 'gx-b');
  assert.deepEqual(b.schema.filter((e) => e.type === 'text').map((e) => e.key), ['text.medical-records', 'text.state', 'text.secrets', 'text.for-decades']);
  assert.ok(!b.schema.some((e) => e.key === 'color.PP.unread'));
  assert.ok(b.schema.some((e) => e.key === 'color.PP.teal'));
  const again = await gfx.info(shared(), root, load(root), 'gx-a');
  assert.equal(again.schema_cached, true, 'schema cached per page hash');
});

ctest('a text override changes pixels and the measured width (the card grows)', async () => {
  const comp = gfx.loadRegistry(root).comps['gx-a'];
  const set = [{ key: 'text.cloudflare', default: 'Cloudflare', value: 'Cloudflare Incorporated' }];
  const base = await grabFrames(shared(), root, comp, [1]);
  const changed = await grabFrames(shared(), root, comp, [1], { settings: set });
  assert.ok(diffPx(base.frames[0], changed.frames[0]) > 1000);
  const h0 = (await gfx.hits(shared(), root, load(root), { slot: 'gx-a', atF: 24 })).hits.find((h) => h.id === 'text.cloudflare');
  const r = await import('../gfx/bake.mjs');
  const h1 = (await r.hitsAt(shared(), root, comp, 1, { settings: set })).hits.find((h) => h.id === 'text.cloudflare');
  assert.ok(h1.x1 - h1.x0 > (h0.x1 - h0.x0) * 1.8, `width ${h0.x1 - h0.x0} -> ${h1.x1 - h1.x0}`);
  assert.equal(h1.label, 'Cloudflare Incorporated');
  // the card under it grew with it: a pixel right of the old card's end is now card colour (rose), not white
  const x = Math.round(((h0.x1 / 10000) * 1920) + 60), y = 270;
  const px = (f) => [...f.subarray((y * 1920 + x) * 4, (y * 1920 + x) * 4 + 3)];
  assert.deepEqual(px(base.frames[0]), [255, 255, 255]);
  assert.notDeepEqual(px(changed.frames[0]), [255, 255, 255]);
  // a sliced text (typed) is swapped whole, then sliced
  const typedSet = [{ key: 'text.move-as-soon', default: 'move as soon as possible', value: 'MOVE NOW' }];
  const hs = (await r.hitsAt(shared(), root, comp, 1.5, { settings: typedSet })).hits.find((h) => h.id === 'text.move-as-soon');
  assert.equal(hs.label, 'MOVE NOW');
});

ctest('hit boxes land on the text, through transforms and offscreen stamps (both kits)', async () => {
  const a = (await gfx.hits(shared(), root, load(root), { slot: 'gx-a', atF: 40 })).hits;
  const box = (id, hs) => hs.find((h) => h.id === id);
  const toPx = (h) => [h.x0 * 0.192, h.y0 * 0.108, h.x1 * 0.192, h.y1 * 0.108];
  const [x0, y0, x1, y1] = toPx(box('text.cloudflare', a));
  assert.ok(x0 >= 195 && x0 <= 215 && y1 >= 295 && y1 <= 320 && y0 >= 230 && x1 > 450, `cloudflare box ${[x0, y0, x1, y1]}`);
  assert.deepEqual(box('text.cloudflare', a).keys, ['text.cloudflare', 'color.P.ink']);
  const [sx0, sy0] = toPx(box('text.drill', a)); // stamp at (20, 90) baseline in a 1.5x scaled canvas placed at (1200, 600)
  assert.ok(Math.abs(sx0 - 1230) < 15 && sy0 > 600 && sy0 < 700, `stamp box ${sx0},${sy0}`);
  const b = (await gfx.hits(shared(), root, load(root), { slot: 'gx-b', atF: 88 })).hits;
  const [bx0, by0] = toPx(box('text.state', b));
  assert.ok(Math.abs(bx0 - 1010) < 15 && by0 > 500 && by0 < 560, `kit B stamp ${bx0},${by0}`);
  assert.deepEqual(box('text.secrets', b).keys, ['text.secrets', 'color.PP.red']);
  assert.equal(gfx.compTime({ fps: 24 }, { start_f: 48, src_in_f: 12, src_out_f: 60, speed: 1 }, 60), 1, 'src_in + offset');
  assert.equal(gfx.compTime({ fps: 24 }, { start_f: 0, src_in_f: 0, src_out_f: 24, speed: 2 }, 20), 1, 'clamped at src_out');
  await assert.rejects(gfx.hits(shared(), root, load(root), { slot: 'gx-b', atF: 10 }), codeOf('E_INVALID'), 'frame outside the slot');
});

// ---- Chrome + ffmpeg: variant, finalize, stale, compile ----

ctest('variant: adds a draft candidate with provenance; unknown keys suggest near ones; undo removes it', async () => {
  await assert.rejects(
    gfx.variant(shared(), root, { slot: 'gx-a', set: ['text.cloudflar=X'], write: writer(root), load: loader(root), log: quiet }),
    (e) => e.code === 'E_INVALID' && /did you mean: text\.cloudflare/.test(e.message),
  );
  const t0 = Date.now();
  const v = await gfx.variant(shared(), root, { slot: 'gx-a', set: ['text.cloudflare=Cloudflare Inc', 'color.P.red=#1d4ed8'], write: writer(root), load: loader(root), log: quiet, actor: 'test' });
  const coldMs = Date.now() - t0;
  const tl = load(root);
  const cand = tl.slots['gx-a'].candidates[v.candidate];
  assert.equal(cand.kind, 'GFX');
  assert.equal(cand.has_audio, false);
  assert.equal(cand.dur_f, 48, '2 s at 24 fps');
  assert.deepEqual(
    { ...cand.provenance, page_hash: typeof cand.provenance.page_hash },
    { engine: 'gfx', params_file: 'edit/gfx/gx-a/v1.json', draft: true, from: null, page_hash: 'string', variant: 'v1', licence: 'own-generated', credit: null },
  );
  const p = probe(path.join(root, cand.file));
  assert.deepEqual([p.width, p.height, p.r_frame_rate, p.color_space, p.color_primaries, p.color_transfer], [640, 360, '12/1', 'bt709', 'bt709', 'bt709']);
  assert.equal(Number(p.nb_frames), 24);
  const params = JSON.parse(fs.readFileSync(path.join(root, 'edit/gfx/gx-a/v1.json'), 'utf8'));
  assert.deepEqual(params.settings.map((s) => [s.key, s.value]).sort(), [['color.P.red', '#1d4ed8'], ['text.cloudflare', 'Cloudflare Inc']]);
  // the same settings again: cached bake, new variant + take
  const t1 = Date.now();
  const v2 = await gfx.variant(shared(), root, { slot: 'gx-a', set: { 'text.cloudflare': 'Cloudflare Inc', 'color.P.red': '#1d4ed8' }, write: writer(root), load: loader(root), log: quiet });
  assert.equal(v2.cached, true);
  assert.equal(v2.file, v.file);
  console.log(`# draft variant bake: cold ${coldMs} ms, cached ${Date.now() - t1} ms`);
  // --from carries settings over
  const v3 = await gfx.variant(shared(), root, { slot: 'gx-a', from: [v.candidate], set: ['text.google=Alphabet'], write: writer(root), load: loader(root), log: quiet });
  assert.equal(load(root).slots['gx-a'].candidates[v3.candidate].provenance.from[0], v.candidate);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, v3.params_file), 'utf8')).settings.length, 3);
  const before = load(root);
  undo(root, 'test');
  assert.equal(load(root).slots['gx-a'].candidates[v3.candidate], undefined, 'undo removes the take');
  assert.equal(Object.keys(before.slots['gx-a'].candidates).length - 1, Object.keys(load(root).slots['gx-a'].candidates).length);
  // info shows the values of a variant
  const i = await gfx.info(shared(), root, load(root), 'gx-a', { cand: v.candidate });
  assert.equal(i.schema.find((e) => e.key === 'text.cloudflare').value, 'Cloudflare Inc');
  assert.equal(i.schema.find((e) => e.key === 'text.cloudflare').changed, true);
});

ctest('a stale setting fails the bake (E_STALE) and leaves no params file', async () => {
  const comp = gfx.loadRegistry(root).comps['gx-b'];
  const { bake } = await import('../gfx/bake.mjs');
  await assert.rejects(
    bake({ pool: shared(), root, slot: 'gx-b', comp, settings: [{ key: 'text.top-secret', default: 'TOP SECRET', value: 'x' }], mode: 'draft', tlFps: 24, log: quiet }),
    codeOf('E_STALE'),
  );
  assert.equal(fs.readdirSync(path.join(root, 'edit', 'cut', 'gfx', 'gx-b')).filter((f) => f.endsWith('.tmp.mp4')).length, 0, 'no temp file left');
});

ctest('full compile refuses a draft take; preview size accepts it; finalize works on a locked slot; compile accepts', async () => {
  const v = await gfx.variant(shared(), root, { slot: 'gx-b', set: ['text.for-decades=for fifty years'], write: writer(root), load: loader(root), log: quiet });
  commit(root, { op: 'pick-candidate', args: { slot: 'gx-b', candidate: v.candidate }, actor: 'test' });
  commit(root, { op: 'lock', args: { slot: 'gx-b' }, actor: 'test' });
  const compile = (...extra) => spawnSync('python3', [path.join(CUT, 'py', 'compile.py'), '--root', root, '--edl-only', ...extra], { encoding: 'utf8' });
  const refused = compile();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /gx-b/);
  assert.match(refused.stderr, /ai-cut gfx finalize gx-b/);
  assert.equal(compile('--size', '640x360').status, 0, 'preview builds accept drafts');
  const mid = compile('--size', '1280x720');
  assert.notEqual(mid.status, 0, 'any size above 640x360 refuses a draft');
  assert.match(mid.stderr, /ai-cut gfx finalize gx-b/);
  assert.equal(lint(load(root), { root, final: true }).findings.find((f) => f.rule === 'draft-in-cut')?.severity, 'error');

  const t0 = Date.now();
  const f = await gfx.finalize(shared(), root, { slot: 'gx-b', write: writer(root), load: loader(root), log: quiet });
  console.log(`# final bake (2 s, 1920x1080 @ 30, the comp's fps): ${Date.now() - t0} ms`);
  const tl = load(root);
  const cand = tl.slots['gx-b'].candidates[v.candidate];
  assert.equal(tl.slots['gx-b'].locked, true);
  assert.equal(cand.provenance.draft, false);
  assert.equal(cand.file, f.finalized[0].file);
  const p = probe(path.join(root, cand.file));
  // a final renders at the comp's own fps (30, from its approved render), never shorter than the comp
  assert.equal(gfx.loadRegistry(root).comps['gx-b'].fps, 30);
  assert.deepEqual([p.width, p.height, p.r_frame_rate, p.color_space, p.color_primaries, p.color_transfer], [1920, 1080, '30/1', 'bt709', 'bt709', 'bt709']);
  assert.equal(Number(p.nb_frames), 60, 'ceil(2 s x 30 fps)');
  assert.equal(cand.dur_f, 48, 'dur_f stays in project frames (24 fps) from the file duration');
  assert.equal(f.finalized[0].active_changed, false);
  const ok = compile();
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!lint(load(root), { root, final: true }).findings.some((x) => x.rule === 'draft-in-cut'));
  await assert.rejects(gfx.finalize(shared(), root, { slot: 'gx-b', write: writer(root), load: loader(root), log: quiet }), codeOf('E_INVALID'), 'nothing left to finalize');
  undo(root, 'test');
  assert.equal(load(root).slots['gx-b'].candidates[v.candidate].provenance.draft, true, 'undo brings the draft back');
});

ctest('gfx-stale lint and rebake: a changed page makes takes stale; rebake adds new takes', async () => {
  const scene = path.join(root, 'mograph', 'b', 'build', 'gx-b', 'scene.js');
  const old = fs.readFileSync(scene, 'utf8');
  try {
    fs.writeFileSync(scene, old.replace("PP.cream; c.fillRect(120, 120, 900, 300)", "PP.cream; c.fillRect(120, 120, 950, 300)"));
    await new Promise((r) => setTimeout(r, 2100)); // lint's page-hash cache is 2 s
    const stale = lint(load(root), { root }).findings.filter((f) => f.rule === 'gfx-stale');
    assert.ok(stale.length >= 1 && stale.every((f) => f.severity === 'warn'));
    const r = await gfx.rebake(shared(), root, { slot: 'gx-b', write: writer(root), load: loader(root), log: quiet });
    assert.ok(r.rebaked.length >= 1);
    const nt = load(root).slots['gx-b'].candidates[r.rebaked[0].candidate];
    assert.equal(nt.provenance.rebake_of, r.rebaked[0].from);
  } finally {
    fs.writeFileSync(scene, old);
  }
});

ctest('CLI: gfx scan, info, variant, hits with --local', async () => {
  const r = gfxEpisode();
  try {
    const cli = (...a) => spawnSync(process.execPath, [path.join(CUT, 'cli.mjs'), ...a, '--root', r, '--local', '--json'], { encoding: 'utf8' });
    const scan = JSON.parse(cli('gfx', 'scan').stdout);
    assert.equal(scan.mapped_n, 2);
    const info = JSON.parse(cli('gfx', 'info', 'gx-a').stdout);
    assert.ok(info.schema.some((e) => e.key === 'text.cloudflare'));
    const v = cli('gfx', 'variant', 'gx-a', '--set', 'text.google=Alphabet', '--set', 'color.P.rose=#ffeeaa');
    assert.equal(v.status, 0, v.stderr);
    const vj = JSON.parse(v.stdout);
    assert.equal(vj.settings.length, 2);
    const h = JSON.parse(cli('gfx', 'hits', 'gx-a', '--at-f', '30', '--cand', vj.candidate).stdout);
    assert.equal(h.hits.find((x) => x.id === 'text.google').label, 'Alphabet');
    const c = cli('comment', 'gx-a', 'make it Inc', '--at-f', '30', '--hit', JSON.stringify({ id: 'text.google', keys: ['text.google'] }));
    assert.equal(c.status, 0, c.stderr);
    assert.deepEqual(load(r).slots['gx-a'].comments.at(-1).hit, { id: 'text.google', keys: ['text.google'] });
  } finally {
    removeDir(r);
  }
});

// ---- routes with a real bake ----

ctest('routes: GET gfx + hits, POST variant (cut:updated, 503 past the queue), POST finalize; close stops Chrome', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'ai-cut-gfx-routes-')));
  const r = path.join(base, 'watched', 'ep');
  gfxEpisode(r);
  gfx.scanRegistry(r, load(r));
  const events = [];
  const routes = createCutRoutes({ roots: () => [path.join(base, 'watched')], broadcast: (event, data) => events.push({ event, data }), previewCmd: [process.execPath, path.join(HERE, 'fixtures', 'fake-preview.mjs')], buildDebounceMs: 60_000 });
  const server = http.createServer(async (req, res) => {
    if (!(await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1')))) res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(url + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const q = (o) => new URLSearchParams(o).toString();
  let chromePid = null;
  try {
    const info = await call('GET', `/api/cut/gfx?${q({ root: r, slot: 'gx-a' })}`);
    assert.equal(info.status, 200, JSON.stringify(info.json));
    assert.ok(info.json.schema.some((e) => e.key === 'text.cloudflare'));
    let t0 = Date.now();
    let hits = await call('GET', `/api/cut/gfx/hits?${q({ root: r, slot: 'gx-a', at_f: 30 })}`);
    assert.equal(hits.status, 200);
    chromePid = routes.gfxStats().chrome_pid;
    assert.ok(chromePid && alive(chromePid), 'the daemon keeps one warm Chrome');
    console.log(`# hits call, cold Chrome: ${Date.now() - t0} ms`);
    t0 = Date.now();
    hits = await call('GET', `/api/cut/gfx/hits?${q({ root: r, slot: 'gx-a', at_f: 30 })}`);
    console.log(`# hits call, warm Chrome: ${Date.now() - t0} ms`);
    assert.equal(routes.gfxStats().chrome_pid, chromePid, 'same Chrome reused');
    assert.ok(hits.json.hits.some((h) => h.id === 'text.cloudflare'));
    assert.equal((await call('GET', `/api/cut/gfx/hits?${q({ root: r, slot: 'gx-a', at_f: 'x' })}`)).status, 400);
    assert.equal((await call('GET', `/api/cut/gfx?${q({ root: r, slot: '../x' })}`)).status, 400);
    assert.equal((await call('POST', '/api/cut/gfx/variant', { root: r, slot: 'gx-a', set: { 'text.nope': 'x' } })).status, 400);

    // six variants at once: one bakes, four wait, the sixth is refused at once
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => call('POST', '/api/cut/gfx/variant', { root: r, slot: 'gx-a', set: { 'text.google': `Alphabet ${i}` }, actor: 'claude' })));
    const codes = all.map((x) => x.status).sort();
    assert.deepEqual(codes, [200, 200, 200, 200, 200, 503], JSON.stringify(all.map((x) => x.json)));
    const ok = all.find((x) => x.status === 200).json;
    assert.ok(load(r).slots['gx-a'].candidates[ok.candidate]);
    const ev = events.find((e) => e.event === 'cut:updated' && e.data.op === 'add-candidate');
    assert.ok(ev && ev.data.actor === 'claude' && ev.data.ids.includes('gx-a'));

    const pick = await call('POST', '/api/cut/op', { root: r, op: 'pick-candidate', args: { slot: 'gx-a', candidate: ok.candidate } });
    assert.equal(pick.status, 200);
    const fin = await call('POST', '/api/cut/gfx/finalize', { root: r, slot: 'gx-a' });
    assert.equal(fin.status, 200, JSON.stringify(fin.json));
    assert.equal(load(r).slots['gx-a'].candidates[ok.candidate].provenance.draft, false);
    assert.ok(events.some((e) => e.event === 'cut:updated' && e.data.op === 'finalize-candidate'));
    assert.equal(readLog(r).at(-1).op, 'finalize-candidate');
  } finally {
    routes.close();
    await new Promise((ok) => server.close(ok));
    const end = Date.now() + 5000;
    while (chromePid && alive(chromePid) && Date.now() < end) await new Promise((ok) => setTimeout(ok, 50));
    removeDir(base);
  }
  assert.ok(!chromePid || !alive(chromePid), 'routes.close() stops the warm Chrome');
});

ctest('no Chrome process outlives the tests', async () => {
  await pool?.close();
  pool = null;
  await new Promise((ok) => setTimeout(ok, 300));
  assert.ok(pids.size >= 1);
  for (const pid of pids) assert.ok(!alive(pid), `chrome ${pid} still alive`);
  assert.deepEqual(livePids(), [], 'cleanup registry is empty');
});
