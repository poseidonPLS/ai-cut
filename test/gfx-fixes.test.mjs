// P3 graphics: review fixes (containment, durations, pool / gate discipline, settings files, finalize, queue hits...).
// Chrome tests use offline headless Chrome (own temp profile) and are skipped only when none is installed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bake, bakeKey, grabFrames, hitsAt, pageHash, serveEpisode, startFfmpeg, withComp } from '../gfx/bake.mjs';
import { ChromePool, launchChrome, livePids, oneShot } from '../gfx/chrome.mjs';
import * as gfx from '../lib/gfx.mjs';
import { apply } from '../lib/ops.mjs';
import { redoQueue } from '../lib/queue.mjs';
import { createCutRoutes } from '../lib/routes.mjs';
import { candidatePathErrors } from '../lib/schema.mjs';
import { commit, load, readLog, redo, undo } from '../lib/store.mjs';
import { alive, chromeMissing, gfxEpisode } from './_gfx.mjs';
import { codeOf, removeDir } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CUT = path.dirname(HERE);
const SKIP = chromeMissing();
const ctest = (name, fn) => test(name, { skip: SKIP ?? false }, fn);
const quiet = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const writer = (r, actor = 'test') => async (op) => commit(r, { ...op, actor });
const loader = (r) => () => load(r);
const tmpDir = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
/** A pool that must never be used (tests that have to fail before any Chrome work). */
const noPool = { withPage: () => assert.fail('Chrome was used'), get: () => assert.fail('Chrome was used'), kill: async () => {}, close: async () => {}, pid: null };

const pids = new Set();
let pool = null;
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
const roots = [];
test.after(async () => {
  if (pool) await pool.close();
  for (const r of roots) removeDir(r);
});

/** A fresh episode whose gx-a page is replaced by a tiny canvas comp (kit.js = palette + canvas; scene.js = __render). */
function customEpisode({ kit, scene, dur = '2', extraHead = '' }) {
  const r = gfxEpisode();
  roots.push(r);
  const dir = path.join(r, 'mograph', 'a', 'build', 'gx-a');
  fs.writeFileSync(path.join(dir, 'assets', 'kit.js'), kit);
  fs.writeFileSync(path.join(dir, 'assets', 'scene.js'), scene);
  fs.writeFileSync(path.join(dir, 'assets', 'run.js'), '');
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8">${extraHead}<style>html,body{margin:0;background:#fff}</style></head><body>
<canvas id="stage" width="1920" height="1080"></canvas>
<script>window.SCENE_DUR = ${dur};</script>
<script src="assets/kit.js"></script>
<script src="assets/scene.js"></script>
</body></html>`);
  gfx.scanRegistry(r, load(r));
  return r;
}
const KIT = "var P = { bg: '#ffffff', ink: '#000000', late: '#ff0000', unused: '#00ff00' };\nvar cv = document.getElementById('stage');\n";

/** A temp script standing in for ffmpeg. */
function fakeFfmpeg(body) {
  const dir = tmpDir('ai-cut-fakeff-');
  roots.push(dir);
  const file = path.join(dir, 'ffmpeg');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return { file, dir };
}

/** Routes on a watched temp folder holding one gfx episode; call(method, path, body) -> {status, json}. */
async function routesOn(opts = {}, setup = null) {
  const base = tmpDir('ai-cut-gfx-fix-');
  roots.push(base);
  const r = path.join(base, 'watched', 'ep');
  gfxEpisode(r);
  setup?.(r);
  gfx.scanRegistry(r, load(r));
  const routes = createCutRoutes({ roots: () => [path.join(base, 'watched')], previewCmd: [process.execPath, path.join(HERE, 'fixtures', 'fake-preview.mjs')], buildDebounceMs: 60_000, ...opts });
  const server = http.createServer(async (req, res) => {
    if (!(await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1')))) res.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(url + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const close = async () => {
    routes.close();
    await new Promise((ok) => server.close(ok));
  };
  return { r, routes, call, close, q: (o) => new URLSearchParams(o).toString() };
}

// ---- 1: real paths ----

test('pageHash / serveEpisode: a page through a link outside is refused; a link to another page inside is served rewritten', async () => {
  const r = gfxEpisode();
  roots.push(r);
  const outside = tmpDir('ai-cut-outside-');
  roots.push(outside);
  fs.writeFileSync(path.join(outside, 'index.html'), '<html><body>outside</body></html>');
  fs.symlinkSync(outside, path.join(r, 'mograph', 'a', 'build', 'out'));
  fs.symlinkSync(path.join(r, 'mograph', 'a', 'build', 'gx-a'), path.join(r, 'mograph', 'a', 'build', 'alias'));
  assert.throws(() => pageHash(r, 'mograph/a/build/out/index.html'), codeOf('E_FORBIDDEN'));
  await assert.rejects(serveEpisode(r, { page: 'mograph/a/build/out/index.html' }), codeOf('E_FORBIDDEN'));
  // a link inside the page folder to a file outside: refused, not silently skipped
  fs.mkdirSync(path.join(r, 'mograph', 'b', 'build', 'gx-b', 'x'));
  fs.symlinkSync(path.join(outside, 'index.html'), path.join(r, 'mograph', 'b', 'build', 'gx-b', 'x', 'leak.js'));
  assert.throws(() => pageHash(r, 'mograph/b/build/gx-b/index.html'), codeOf('E_FORBIDDEN'));
  // the alias hashes like the page it points to, and is served with CSP + shim
  assert.equal(pageHash(r, 'mograph/a/build/alias/index.html'), pageHash(r, 'mograph/a/build/gx-a/index.html'));
  const srv = await serveEpisode(r, { page: 'mograph/a/build/alias/index.html' });
  try {
    const page = await fetch(srv.pageUrl);
    const body = await page.text();
    assert.match(body, /<meta http-equiv="Content-Security-Policy"/);
    assert.match(body, /\/__cut\/shim\.js/);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    // the same real file through its own path is the page too (compared by real path)
    assert.match(await (await fetch(`${srv.origin}/mograph/a/build/gx-a/index.html`)).text(), /__cut\/shim\.js/);
    const asset = await fetch(`${srv.origin}/mograph/a/build/gx-a/assets/kit.js`);
    assert.match(asset.headers.get('content-security-policy'), /default-src 'self'.*form-action 'self'/, 'CSP header on every response');
    assert.match((await fetch(`${srv.origin}/nope`)).headers.get('content-security-policy'), /default-src/);
  } finally {
    await srv.close();
  }
});

// ---- 13: registry expressions in the cache keys ----

test('bake key and schema key change with the registry expressions', () => {
  const base = { pageHash: 'abcd', settings: [], mode: 'draft', fps: 12, size: [640, 360] };
  assert.notEqual(bakeKey({ ...base, reg: { render: 'a(t)', ready: null, duration: null } }), bakeKey({ ...base, reg: { render: 'b(t)', ready: null, duration: null } }));
  assert.notEqual(bakeKey({ ...base, reg: null }), bakeKey({ ...base, reg: { render: 'a(t)', ready: null, duration: null } }));
  const r = gfxEpisode();
  roots.push(r);
  const page = 'mograph/a/build/gx-a/index.html';
  const k0 = gfx.schemaKey(r, { page });
  const k1 = gfx.schemaKey(r, { page, render: 'X.render(t)' });
  const k2 = gfx.schemaKey(r, { page, render: 'X.render(t)', duration_expr: '5' });
  assert.equal(new Set([k0, k1, k2]).size, 3);
});

// ---- 14 + 23: settings files ----

const SCHEMA = [
  { key: 'text.cloudflare', type: 'text', default: 'Cloudflare' },
  { key: 'text.google', type: 'text', default: 'Google' },
  { key: 'color.P.red', type: 'color', default: '#d22b2b' },
  { key: 'n.size', type: 'number', default: 3, min: 1, max: 9 },
];
function slotWithParams(files) {
  const r = gfxEpisode();
  roots.push(r);
  const obj = { candidates: {} };
  files.forEach((settings, i) => {
    const rel = `edit/gfx/gx-a/f${i + 1}.json`;
    fs.mkdirSync(path.join(r, 'edit/gfx/gx-a'), { recursive: true });
    fs.writeFileSync(path.join(r, rel), JSON.stringify({ settings }));
    obj.candidates[`c${i + 1}`] = { file: 'x.mp4', provenance: { engine: 'gfx', params_file: rel } };
  });
  return { r, obj };
}

test('--from merges in order, then --set wins', () => {
  const { r, obj } = slotWithParams([
    [{ key: 'text.cloudflare', default: 'Cloudflare', value: 'A' }, { key: 'color.P.red', value: '#111111' }],
    [{ key: 'text.cloudflare', default: 'Cloudflare', value: 'B' }, { key: 'text.google', default: 'Google', value: 'G' }],
  ]);
  const m = gfx.mergeSettings(r, obj, SCHEMA, { from: ['c1', 'c2'], set: ['text.google=S'] });
  const v = Object.fromEntries(m.map((s) => [s.key, s.value]));
  assert.deepEqual(v, { 'text.cloudflare': 'B', 'color.P.red': '#111111', 'text.google': 'S' });
  const m2 = gfx.mergeSettings(r, obj, SCHEMA, { from: ['c2', 'c1'] });
  assert.equal(m2.find((s) => s.key === 'text.cloudflare').value, 'A', 'the later --from wins');
});

test('settings from files are checked like --set: bad values fail with the file and the key', () => {
  const bad = [
    [{ key: 'color.P.red', value: 'javascript:alert(1)' }, /f1\.json.*color\.P\.red.*not a colour/],
    [{ key: 'text.cloudflare', default: 'Cloudflare', value: 42 }, /f1\.json.*text\.cloudflare.*needs text/],
    [{ key: 'text.cloudflare', default: 'Cloudflare', value: 'x'.repeat(501) }, /f1\.json.*text\.cloudflare.*500/],
    [{ key: 'n.size', value: 99 }, /f1\.json.*n\.size.*above 9/],
    [{ key: 'n.size' }, /f1\.json.*n\.size.*no value/],
    [{ key: 'bad key!', value: 1 }, /f1\.json.*not a setting key/],
    ['nope', /f1\.json.*must be an object/],
  ];
  for (const [setting, re] of bad) {
    const { r, obj } = slotWithParams([[setting]]);
    assert.throws(() => gfx.mergeSettings(r, obj, SCHEMA, { from: ['c1'] }), (e) => e.code === 'E_INVALID' && re.test(e.message), JSON.stringify(setting));
  }
  const { r, obj } = slotWithParams([[{ key: 'text.gone', default: 'Gone', value: 'x' }]]);
  assert.throws(() => gfx.mergeSettings(r, obj, SCHEMA, { from: ['c1'] }), (e) => e.code === 'E_STALE' && /f1\.json/.test(e.message));
  // --params of gfx bake goes through the same check (before any Chrome work for a bad shape)
  fs.writeFileSync(path.join(r, 'edit/gfx/gx-a/bad.json'), '{"settings": [{"key": 5}]}');
  gfx.scanRegistry(r, load(r));
  return assert.rejects(gfx.bakeOnly(noPool, r, load(r), { slot: 'gx-a', paramsFile: 'edit/gfx/gx-a/bad.json', log: quiet }), (e) => e.code === 'E_INVALID' && /bad\.json/.test(e.message));
});

// ---- 15: ids that are Object.prototype names ----

test('slot and candidate lookups use own properties only (toString, __proto__, constructor)', async () => {
  const r = gfxEpisode();
  roots.push(r);
  gfx.scanRegistry(r, load(r));
  const tl = load(r);
  for (const id of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    await assert.rejects(gfx.info(noPool, r, tl, id), codeOf('E_NOT_FOUND'), `slot ${id}`);
    await assert.rejects(gfx.info(noPool, r, tl, 'gx-a', { cand: id }), codeOf('E_NOT_FOUND'), `cand ${id}`);
    await assert.rejects(gfx.hits(noPool, r, tl, { slot: 'gx-a', atF: 1, cand: id }), codeOf('E_NOT_FOUND'), `hits cand ${id}`);
    await assert.rejects(gfx.variant(noPool, r, { slot: 'gx-a', from: [id], set: ['text.x=1'], write: writer(r), load: loader(r), log: quiet }), codeOf('E_NOT_FOUND'), `from ${id}`);
    await assert.rejects(gfx.finalize(noPool, r, { slot: 'gx-a', cand: id, write: writer(r), load: loader(r), log: quiet }), codeOf('E_NOT_FOUND'), `finalize cand ${id}`);
    await assert.rejects(gfx.rebake(noPool, r, { slot: id, write: writer(r), load: loader(r), log: quiet }), codeOf('E_NOT_FOUND'));
  }
  // params_file must be a clean relative path wherever candidates are checked
  for (const pf of ['/etc/passwd', '../x.json', 'edit/../../x.json', 'edit//x.json', './x.json', '~/x.json']) {
    assert.equal(candidatePathErrors({ provenance: { params_file: pf } }, 'c').length, 1, pf);
    assert.throws(() => apply(tl, { op: 'add-candidate', args: { slot: 'gx-a', file: 'a.mp4', provenance: { engine: 'gfx', params_file: pf } } }), codeOf('E_INVALID'), pf);
  }
  assert.deepEqual(candidatePathErrors({ provenance: { params_file: 'edit/gfx/gx-a/v1.json' } }, 'c'), []);
});

// ---- 9 (op): finalize-candidate may set dur_f and page_hash ----

test('finalize-candidate sets dur_f and page_hash; bad values and extra args are refused', () => {
  const r = gfxEpisode();
  roots.push(r);
  const tl = load(r);
  tl.slots['gx-a'].candidates.c2 = { file: 'd.mp4', kind: 'GFX', dur_f: 47, has_audio: false, provenance: { engine: 'gfx', draft: true, page_hash: 'aaaaaaaa' } };
  const op = (args) => ({ op: 'finalize-candidate', args: { slot: 'gx-a', candidate: 'c2', file: 'f.mp4', ...args } });
  const { timeline, inverse } = apply(tl, op({ dur_f: 48, page_hash: 'bbbbbbbbcccc' }));
  const c = timeline.slots['gx-a'].candidates.c2;
  assert.deepEqual([c.file, c.dur_f, c.provenance.page_hash, c.provenance.draft], ['f.mp4', 48, 'bbbbbbbbcccc', false]);
  assert.deepEqual(apply(timeline, inverse).timeline, tl);
  for (const bad of [{ dur_f: 0 }, { dur_f: 1.5 }, { page_hash: 'zz' }, { kind: 'X' }]) assert.throws(() => apply(tl, op(bad)), codeOf('E_INVALID'), JSON.stringify(bad));
});

// ---- 19: exclusive params file ----

test('reserveVariant: exclusive create, vN moves on past a taken name, an explicit taken name fails', () => {
  const r = gfxEpisode();
  roots.push(r);
  const body = (n) => JSON.stringify({ name: n });
  const a = gfx.reserveVariant(r, 'gx-a', null, body);
  assert.equal(a.name, 'v1');
  // another writer's v2 appears between our scan and our create: we must not overwrite it
  fs.writeFileSync(path.join(r, 'edit/gfx/gx-a/v2.json'), 'theirs');
  const b = gfx.reserveVariant(r, 'gx-a', null, body, { startAt: 2 });
  assert.equal(b.name, 'v3');
  assert.equal(fs.readFileSync(path.join(r, 'edit/gfx/gx-a/v2.json'), 'utf8'), 'theirs');
  assert.throws(() => gfx.reserveVariant(r, 'gx-a', 'v1', body), (e) => e.code === 'E_INVALID' && /already exists/.test(e.message));
});

// ---- 11: redo queue hits come from the slot ----

test('queue: an undone comment drops its hit; redo brings it back', () => {
  const r = gfxEpisode();
  roots.push(r);
  const hit = { id: 'text.cloudflare', label: 'Cloudflare', keys: ['text.cloudflare'] };
  commit(r, { op: 'set-verdict', args: { slot: 'gx-a', verdict: 'reroll' }, actor: 'editor' });
  commit(r, { op: 'comment', args: { slot: 'gx-a', text: 'first', hit: { id: 'text.google', keys: ['text.google'] } }, actor: 'editor' });
  commit(r, { op: 'comment', args: { slot: 'gx-a', text: 'Inc please', at_f: 12, hit }, actor: 'editor' });
  const hitsNow = () => redoQueue(load(r), readLog(r), { root: r }).entries.find((x) => x.id === 'gx-a').hits.map((h) => h.id);
  assert.deepEqual(hitsNow(), ['text.google', 'text.cloudflare']);
  undo(r, 'editor');
  assert.deepEqual(hitsNow(), ['text.google'], 'the undone comment is gone');
  redo(r, 'editor');
  assert.deepEqual(hitsNow(), ['text.google', 'text.cloudflare']);
  // a clean verdict closes the flag: older comments stay on the slot but are no longer "pointed at since"
  commit(r, { op: 'set-verdict', args: { slot: 'gx-a', verdict: 'approve' }, actor: 'editor' });
  commit(r, { op: 'set-verdict', args: { slot: 'gx-a', verdict: 'reroll' }, actor: 'editor' });
  commit(r, { op: 'mark', args: { slot: 'gx-a', marks: [], at_f: 3, hit }, actor: 'editor' });
  assert.deepEqual(hitsNow(), ['text.cloudflare']);
  undo(r, 'editor');
  assert.deepEqual(hitsNow(), []);
});

// ---- 10: base_rev before baking (library + CLI) ----

test('variant / finalize / rebake with a stale base rev: E_CONFLICT before any Chrome work', async () => {
  const r = gfxEpisode();
  roots.push(r);
  gfx.scanRegistry(r, load(r));
  commit(r, { op: 'lock', args: { slot: 'gx-a' }, actor: 't' });
  const opts = { write: writer(r), load: loader(r), log: quiet, baseRev: 0 };
  await assert.rejects(gfx.variant(noPool, r, { slot: 'gx-a', set: ['text.google=X'], ...opts }), codeOf('E_CONFLICT'));
  await assert.rejects(gfx.finalize(noPool, r, { slot: null, ...opts }), codeOf('E_CONFLICT'));
  await assert.rejects(gfx.rebake(noPool, r, { slot: 'gx-a', ...opts }), codeOf('E_CONFLICT'));
  const cli = spawnSync(process.execPath, [path.join(CUT, 'cli.mjs'), 'gfx', 'variant', 'gx-a', '--set', 'text.google=X', '--base-rev', '0', '--root', r, '--local', '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.equal(JSON.parse(cli.stdout).code, 'E_CONFLICT');
  assert.equal(fs.existsSync(path.join(r, 'edit', 'gfx', 'gx-a')), false, 'no params file was written');
});

// ---- 24: info on a slot with no graphics page ----

function add3dSlot(r) {
  const tl = JSON.parse(fs.readFileSync(path.join(r, 'edit', 'timeline.json'), 'utf8'));
  tl.slots['gx-3d'] = { ...structuredClone(tl.slots['gx-a']), medium: '3D', candidates: { c1: { file: 'gfx3d/out/x.mp4', kind: '3D', dur_f: 48, has_audio: false, provenance: { engine: 'code' } } } };
  tl.slots['clip'] = { ...structuredClone(tl.slots['gx-a']), medium: 'H3', candidates: { c1: { file: 'h3/x.mp4', kind: 'H3', dur_f: 48, has_audio: false, provenance: {} } } };
  fs.writeFileSync(path.join(r, 'edit', 'timeline.json'), JSON.stringify(tl, null, 1));
}

test('gfx info on a slot with no graphics page: {mapped: false, why} (lib, CLI); unknown slot stays not found', async () => {
  const r = gfxEpisode();
  roots.push(r);
  add3dSlot(r);
  const before = await gfx.info(noPool, r, load(r), 'gx-3d');
  assert.equal(before.mapped, false);
  assert.match(before.why, /3D scene/, 'a 3D slot says so even before a scan');
  assert.match((await gfx.info(noPool, r, load(r), 'gx-a')).why, /not scanned yet/);
  gfx.scanRegistry(r, load(r));
  const i3 = await gfx.info(noPool, r, load(r), 'gx-3d');
  assert.equal(i3.mapped, false);
  assert.match(i3.why, /^3D scene/);
  assert.match((await gfx.info(noPool, r, load(r), 'clip')).why, /not a code-made graphic/);
  await assert.rejects(gfx.info(noPool, r, load(r), 'nope'), codeOf('E_NOT_FOUND'));
  const cli = (...a) => spawnSync(process.execPath, [path.join(CUT, 'cli.mjs'), ...a, '--root', r, '--local'], { encoding: 'utf8' });
  const out = cli('gfx', 'info', 'gx-3d');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /gx-3d: no graphics settings: 3D scene/);
  assert.equal(cli('gfx', 'info', 'nope').status, 1);
});

// ---- routes without Chrome: 24, 10, 22, 12 ----

test('routes: unmapped slot 200 {mapped:false}; stale base_rev 409 before baking; registry expressions refused; lint has a short TTL', async () => {
  const { r, routes, call, close, q } = await routesOn({ gfxPool: noPool, lintTtlMs: 150 }, add3dSlot);
  try {
    const u = await call('GET', `/api/cut/gfx?${q({ root: r, slot: 'gx-3d' })}`);
    assert.equal(u.status, 200, JSON.stringify(u.json));
    assert.equal(u.json.mapped, false);
    assert.match(u.json.why, /3D/);
    assert.equal((await call('GET', `/api/cut/gfx?${q({ root: r, slot: 'nope' })}`)).status, 404);
    commit(r, { op: 'lock', args: { slot: 'gx-b' }, actor: 't' });
    const v = await call('POST', '/api/cut/gfx/variant', { root: r, slot: 'gx-a', set: { 'text.google': 'X' }, base_rev: 0 });
    assert.equal(v.status, 409, JSON.stringify(v.json));
    assert.equal(v.json.error, 'E_CONFLICT');
    assert.equal((await call('POST', '/api/cut/gfx/finalize', { root: r, base_rev: 0 })).status, 409);
    const reg = fs.readFileSync(path.join(r, 'edit', 'gfx.json'), 'utf8');
    for (const field of ['render', 'ready', 'duration_expr']) {
      const res = await call('POST', '/api/cut/gfx/variant', { root: r, slot: 'gx-a', set: { 'text.google': 'X' }, [field]: 'alert(1)' });
      assert.equal(res.status, 400, field);
      assert.match(res.json.message, /command line only/);
      assert.equal((await call('POST', '/api/cut/gfx/finalize', { root: r, [field]: 'x' })).status, 400);
    }
    assert.equal(fs.readFileSync(path.join(r, 'edit', 'gfx.json'), 'utf8'), reg, 'registry untouched');
    // lint reads files on disk: a deleted take shows up once the short TTL has passed, without a new rev
    const lintNow = async () => (await call('GET', `/api/cut/lint?${q({ root: r })}`)).json.findings.filter((f) => f.rule === 'missing-file').length;
    const n0 = await lintNow();
    fs.rmSync(path.join(r, 'mograph', 'out', 'scenes', 'gx-a.mp4'));
    await sleep(200);
    assert.equal(await lintNow(), n0 + 1);
    assert.equal(routes.gfxStats().bakes, 0);
  } finally {
    await close();
  }
});

test('MCP: no tool can set registry expressions', async () => {
  const child = spawn(process.execPath, [path.join(CUT, 'mcp.mjs')], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, AI_CUT_PORT: '1' } });
  const lines = readline.createInterface({ input: child.stdout });
  const reply = new Promise((resolve) => lines.on('line', (l) => {
    const m = JSON.parse(l);
    if (m.id === 2) resolve(m);
  }));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  const m = await reply;
  child.stdin.end();
  await new Promise((ok) => child.on('close', ok));
  const tools = m.result.tools;
  assert.ok(tools.length > 5);
  assert.ok(!tools.some((t) => /register/.test(t.name)));
  for (const t of tools) for (const k of ['render', 'ready', 'duration_expr']) assert.ok(!Object.hasOwn(t.inputSchema?.properties ?? {}, k), `${t.name}.${k}`);
});

// ---- 6 + 23: pool discipline with a fake Chrome ----

function fakeChrome(pid) {
  return {
    pid, alive: true, killed: 0, closed: 0,
    kill() {
      this.alive = false;
      this.killed++;
      return Promise.resolve();
    },
    async close() {
      this.alive = false;
      this.closed++;
    },
    async newPage() {
      return { close: async () => true, signal: null };
    },
  };
}

test('ChromePool: a crashed Chrome is killed before a new one; kill() during a launch kills that instance', async () => {
  const made = [];
  let delay = 0;
  const launch = async () => {
    if (delay) await sleep(delay);
    const c = fakeChrome(1000 + made.length);
    made.push(c);
    return c;
  };
  const p = new ChromePool({ launch, idleMs: 60_000 });
  const c1 = await p.get();
  c1.alive = false; // crashed
  const c2 = await p.get();
  assert.notEqual(c2, c1);
  assert.equal(c1.killed, 1, 'the dead one was killed (group, profile, registry entry)');
  await p.kill();
  delay = 80;
  const pending = p.get();
  await sleep(10);
  await p.kill(); // while launching
  await assert.rejects(pending, codeOf('E_CHROME'));
  assert.equal(made.at(-1).killed, 1, 'the instance that finished launching after kill() was killed');
  assert.equal(p.chrome, null);
  const c4 = await p.get();
  assert.ok(c4.alive, 'the next use starts a new one');
  // close() during a launch: that instance dies too
  await p.kill();
  const pending2 = p.get();
  await sleep(10);
  await p.close();
  await assert.rejects(pending2);
  assert.equal(made.at(-1).killed, 1);
});

test('ChromePool idle timer: closes Chrome after idleMs, never during a job', async () => {
  const c = fakeChrome(7);
  const p = new ChromePool({ launch: async () => c, idleMs: 60 });
  await p.withPage({}, async () => {
    await sleep(200); // three idle periods inside one job
    assert.equal(c.closed, 0, 'not closed mid-job');
  });
  assert.equal(c.closed, 0);
  await sleep(150);
  assert.equal(c.closed, 1, 'closed once idle');
  assert.equal(p.chrome, null);
  await p.close();
});

// ---- 5: ffmpeg dying while a write waits for drain ----

test('startFfmpeg: a write waiting for drain rejects at once when ffmpeg exits', async () => {
  const ff = fakeFfmpeg('head -c 1000 > /dev/null; exit 3');
  const f = startFfmpeg([], { exe: ff.file });
  const t0 = Date.now();
  const big = Buffer.alloc(4 << 20);
  await assert.rejects((async () => {
    for (let i = 0; i < 20; i++) await f.write(big);
  })(), codeOf('E_FFMPEG'));
  assert.ok(Date.now() - t0 < 3000, `rejected after ${Date.now() - t0} ms`);
  await f.kill();
  assert.ok(!livePids().includes(f.proc.pid));
});

// ---- Chrome ----

ctest('containment: a comp cannot reach another local server (fetch, img, navigation)', async () => {
  const seen = [];
  const other = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>other</html>');
  });
  await new Promise((ok) => other.listen(0, '127.0.0.1', ok));
  const O = `http://127.0.0.1:${other.address().port}`;
  try {
    const r = customEpisode({
      kit: KIT,
      scene: `var X = cv.getContext('2d');
window.__render = function (t) { X.fillStyle = P.bg; X.fillRect(0, 0, 1920, 1080); };
fetch('${O}/fetch').catch(function () {});
var im = new Image(); im.src = '${O}/img.png'; document.body.appendChild(im);
var s = document.createElement('script'); s.src = '${O}/s.js'; document.head.appendChild(s);
setTimeout(function () { location.href = '${O}/nav'; }, 400);
setTimeout(function () { location.href = 'file:///etc/hosts'; }, 900);`,
    });
    const comp = gfx.loadRegistry(r).comps['gx-a'];
    let blocked = null;
    await withComp(shared(), r, comp, { allowProblems: true }, async ({ page }) => {
      await sleep(1500);
      blocked = page.blocked;
    });
    assert.deepEqual(seen, [], 'the other server got no request');
    // the image and fetch are stopped by the CSP header already; the navigation only by the tab's request filter
    assert.ok(blocked.some((u) => u.endsWith('/nav')), JSON.stringify(blocked));
  } finally {
    other.closeAllConnections(); // Chrome may hold a preconnected socket with no request on it
    await new Promise((ok) => other.close(ok));
  }
});

ctest('duration bounds: Infinity and 1e7 s fail fast with a clear error', async () => {
  for (const dur of ['Infinity', '1e7', '0']) {
    const r = customEpisode({ kit: KIT, scene: "var X = cv.getContext('2d'); window.__render = function (t) { X.fillStyle = P.bg; X.fillRect(0, 0, 9, 9); };", dur });
    const t0 = Date.now();
    await assert.rejects(gfx.info(shared(), r, load(r), 'gx-a'), (e) => e.code === 'E_PAGE' && /duration/.test(e.message), dur);
    await assert.rejects(bake({ pool: shared(), root: r, slot: 'gx-a', comp: gfx.loadRegistry(r).comps['gx-a'], mode: 'draft', tlFps: 24, log: quiet }), codeOf('E_PAGE'));
    assert.ok(Date.now() - t0 < 15_000, `${dur}: ${Date.now() - t0} ms`);
  }
});

const ALIGN_SCENE = `var X = cv.getContext('2d'); var LATE = null;
window.__render = function (t) {
  if (LATE === null) LATE = P.late; // read once, at the first render (page load), then cached
  var c = X; c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1;
  c.fillStyle = P.bg; c.fillRect(0, 0, 1920, 1080);
  c.fillStyle = LATE; c.fillRect(0, 1030, 40, 40);
  c.font = 'bold 80px sans-serif'; c.fillStyle = P.ink; c.textBaseline = 'alphabetic';
  c.textAlign = 'right'; c.fillText('RIGHT', 1800, 300);
  c.textAlign = 'center'; c.fillText('CENTER', 960, 700);
  c.textAlign = 'left';
  if (window.hit) { c.globalAlpha = 0.02; hit('ghost', 100, 100, 200, 200, 'ghost'); c.globalAlpha = 1; hit('solid', 100, 400, 200, 200, 'solid'); }
};
window.__render(0);`;

ctest('hit boxes hug right- and centre-aligned text; a palette key read once at load is a setting; hit() honours globalAlpha', async () => {
  const r = customEpisode({ kit: KIT, scene: ALIGN_SCENE });
  const comp = gfx.loadRegistry(r).comps['gx-a'];
  const info = await gfx.info(shared(), r, load(r), 'gx-a');
  const colors = info.schema.filter((e) => e.type === 'color').map((e) => e.key).sort();
  assert.deepEqual(colors, ['color.P.bg', 'color.P.ink', 'color.P.late'], 'late is read only at load and cached by the scene');
  const { hits } = await hitsAt(shared(), r, comp, 0.5);
  assert.ok(hits.some((h) => h.id === 'solid'));
  assert.ok(!hits.some((h) => h.id === 'ghost'), 'a nearly transparent hit is not clickable');
  const { frames } = await grabFrames(shared(), r, comp, [0.5]);
  const px = frames[0];
  const inkBox = (y0, y1) => {
    let x0 = 1e9, x1 = -1, yy0 = 1e9, yy1 = -1;
    for (let y = y0; y < y1; y++) for (let x = 0; x < 1920; x++) {
      if (px[(y * 1920 + x) * 4] < 128) {
        x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1); yy0 = Math.min(yy0, y); yy1 = Math.max(yy1, y + 1);
      }
    }
    return [x0, yy0, x1, yy1];
  };
  for (const [id, y0, y1] of [['text.right', 150, 380], ['text.center', 550, 780]]) {
    const h = hits.find((x) => x.id === id);
    const box = [h.x0 * 0.192, h.y0 * 0.108, h.x1 * 0.192, h.y1 * 0.108];
    const ink = inkBox(y0, y1);
    for (let i = 0; i < 4; i++) assert.ok(Math.abs(box[i] - ink[i]) <= 4, `${id} box ${box.map(Math.round)} vs ink ${ink}`);
  }
});

ctest('a --set text with </script>, U+2028 and <!-- is drawn as text and injects nothing', async () => {
  const r = customEpisode({ kit: KIT, scene: ALIGN_SCENE });
  const comp = gfx.loadRegistry(r).comps['gx-a'];
  const evil = 'A </script><script>window.__pwned=1</script> B <!-- C   D   E';
  const settings = [{ key: 'text.right', default: 'RIGHT', value: evil }];
  await withComp(shared(), r, comp, { settings }, async ({ page }) => {
    assert.equal(await page.evaluate('typeof window.__pwned'), 'undefined');
    assert.equal(await page.evaluate('window.__cut_shim === true'), true);
    const schema = await page.evaluate('window.__cut_schema()');
    assert.equal(schema.find((e) => e.key === 'text.right').value, evil);
  });
  const h = (await hitsAt(shared(), r, comp, 0.5, { settings })).hits.find((x) => x.id === 'text.right');
  assert.equal(h.label, evil);
});

ctest('Page.goto fails fast with E_CHROME when Chrome dies during navigation', async () => {
  const hang = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.write('<html><body>loading'); // never ends: readyState stays "loading"
  });
  await new Promise((ok) => hang.listen(0, '127.0.0.1', ok));
  const chrome = await launchChrome();
  pids.add(chrome.pid);
  try {
    const page = await chrome.newPage();
    const t0 = Date.now();
    setTimeout(() => chrome.kill(), 600);
    await assert.rejects(page.goto(`http://127.0.0.1:${hang.address().port}/`, 30_000), codeOf('E_CHROME'));
    assert.ok(Date.now() - t0 < 5000, `failed after ${Date.now() - t0} ms`);
  } finally {
    await chrome.kill();
    hang.closeAllConnections();
    await new Promise((ok) => hang.close(ok));
  }
});

ctest('bake: a truncated meta file means bake again, not a crash', async () => {
  const r = gfxEpisode();
  roots.push(r);
  gfx.scanRegistry(r, load(r));
  const b1 = await gfx.bakeOnly(shared(), r, load(r), { slot: 'gx-a', log: quiet });
  const meta = path.join(r, 'edit', 'cut', 'gfx', 'gx-a', `${b1.key}.json`);
  fs.writeFileSync(meta, '{"frames": 2');
  const b2 = await gfx.bakeOnly(shared(), r, load(r), { slot: 'gx-a', log: quiet });
  assert.equal(b2.cached, false);
  assert.equal(JSON.parse(fs.readFileSync(meta, 'utf8')).frames, 24);
  assert.equal((await gfx.bakeOnly(shared(), r, load(r), { slot: 'gx-a', log: quiet })).cached, true);
  assert.deepEqual(fs.readdirSync(path.dirname(meta)).filter((f) => f.includes('.tmp')), []);
});

ctest('bake: ffmpeg dying mid-bake fails E_FFMPEG at once, leaves no ffmpeg and no temp file', async () => {
  const r = gfxEpisode();
  roots.push(r);
  gfx.scanRegistry(r, load(r));
  const ff = fakeFfmpeg('head -c 2000000 > /dev/null; exit 3');
  const t0 = Date.now();
  await assert.rejects(
    bake({ pool: shared(), root: r, slot: 'gx-a', comp: gfx.loadRegistry(r).comps['gx-a'], mode: 'draft', tlFps: 24, log: quiet, ffmpeg: ff.file, timeoutMs: 60_000 }),
    codeOf('E_FFMPEG'),
  );
  assert.ok(Date.now() - t0 < 15_000);
  assert.deepEqual(livePids().filter((p) => p !== shared().pid), [], 'only the pool Chrome is left');
  assert.deepEqual(fs.readdirSync(path.join(r, 'edit', 'cut', 'gfx', 'gx-a')).filter((f) => f.endsWith('.mp4')), []);
});

ctest('variant: a failed candidate write removes the reserved params file', async () => {
  const r = gfxEpisode();
  roots.push(r);
  gfx.scanRegistry(r, load(r));
  const boom = async () => {
    throw Object.assign(new Error('disk full'), { code: 'E_IO' });
  };
  await assert.rejects(gfx.variant(shared(), r, { slot: 'gx-a', set: ['text.google=Alphabet'], write: boom, load: loader(r), log: quiet }), codeOf('E_IO'));
  assert.deepEqual(fs.readdirSync(path.join(r, 'edit', 'gfx', 'gx-a')), []);
  const v = await gfx.variant(shared(), r, { slot: 'gx-a', set: ['text.google=Alphabet'], write: writer(r), load: loader(r), log: quiet });
  assert.equal(v.variant, 'v1', 'the name is free again');
});

ctest('finalize: active take changed during the bake is reported and the new active draft is finalized too', async () => {
  const r = gfxEpisode();
  roots.push(r);
  gfx.scanRegistry(r, load(r));
  const a = await gfx.variant(shared(), r, { slot: 'gx-a', set: ['text.google=Alpha'], write: writer(r), load: loader(r), log: quiet });
  const b = await gfx.variant(shared(), r, { slot: 'gx-a', set: ['text.google=Beta'], write: writer(r), load: loader(r), log: quiet });
  commit(r, { op: 'pick-candidate', args: { slot: 'gx-a', candidate: a.candidate }, actor: 't' });
  let switched = false;
  const log = (m) => {
    if (!switched && /final: \d+\/\d+ frames/.test(m)) {
      switched = true;
      commit(r, { op: 'pick-candidate', args: { slot: 'gx-a', candidate: b.candidate }, actor: 'editor' });
    }
  };
  const f = await gfx.finalize(shared(), r, { slot: 'gx-a', write: writer(r), load: loader(r), log });
  assert.ok(switched);
  assert.deepEqual(f.finalized.map((x) => [x.candidate, x.active_changed]), [[a.candidate, true], [b.candidate, false]]);
  const tl = load(r);
  assert.equal(tl.slots['gx-a'].candidates[a.candidate].provenance.draft, false);
  assert.equal(tl.slots['gx-a'].candidates[b.candidate].provenance.draft, false);
  assert.equal(tl.slots['gx-a'].candidates[a.candidate].dur_f, 48);
  // an explicit take is finalized alone; a take that is no longer a draft is refused before any bake
  await assert.rejects(gfx.finalize(noPool, r, { slot: 'gx-a', cand: a.candidate, write: writer(r), load: loader(r), log: quiet }), codeOf('E_INVALID'));
});

// ---- 4: one gate for hits and bakes; timeouts clean up before the slot frees ----

ctest('routes: a hits call that times out during a bake does not fail the bake', async () => {
  const slow = fakeFfmpeg('sleep 4; exec ffmpeg "$@"');
  const { r, routes, call, close, q } = await routesOn({ gfxTimeouts: { hits: 300, bake: 60_000 } });
  const prev = process.env.AI_CUT_FFMPEG;
  process.env.AI_CUT_FFMPEG = slow.file;
  let chromePid = null;
  try {
    assert.equal((await call('GET', `/api/cut/gfx?${q({ root: r, slot: 'gx-a' })}`)).status, 200); // schema cached
    const bakeP = call('POST', '/api/cut/gfx/variant', { root: r, slot: 'gx-a', set: { 'text.google': 'During' } });
    // wait for the bake to hold the gate and its Chrome to be up (slow CI machines need seconds, not 400 ms)
    for (const end = Date.now() + 15_000; Date.now() < end && !(routes.gfxStats().bakes === 1 && routes.gfxStats().chrome_pid); ) await sleep(50);
    assert.equal(routes.gfxStats().bakes, 1);
    chromePid = routes.gfxStats().chrome_pid;
    assert.ok(chromePid && alive(chromePid));
    const h = await call('GET', `/api/cut/gfx/hits?${q({ root: r, slot: 'gx-a', at_f: 30 })}`);
    assert.equal(h.status, 503, JSON.stringify(h.json));
    const done = await bakeP;
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(routes.gfxStats().chrome_pid, chromePid, 'the bake kept its Chrome');
    // after the bake the gate is free again; the 300 ms hits limit is tight for a slow machine's first render, so retry
    let h2;
    for (let i = 0; i < 5; i++) {
      h2 = await call('GET', `/api/cut/gfx/hits?${q({ root: r, slot: 'gx-a', at_f: 30 })}`);
      if (h2.status !== 504) break;
    }
    assert.equal(h2.status, 200, JSON.stringify(h2.json));
  } finally {
    if (prev === undefined) delete process.env.AI_CUT_FFMPEG;
    else process.env.AI_CUT_FFMPEG = prev;
    await close();
    const end = Date.now() + 5000;
    while (chromePid && alive(chromePid) && Date.now() < end) await sleep(50);
  }
});

ctest('routes: a timed-out bake kills its ffmpeg and frees the slot only after cleanup', async () => {
  const pidFile = path.join(tmpDir('ai-cut-pid-'), 'pid');
  roots.push(path.dirname(pidFile));
  const stuck = fakeFfmpeg(`echo $$ > '${pidFile}'; exec sleep 30`);
  // long enough for a slow machine to load the page and start ffmpeg; the stuck ffmpeg sleeps 30 s, so it still times out
  const { r, routes, call, close, q } = await routesOn({ gfxTimeouts: { bake: 10_000 } });
  const prev = process.env.AI_CUT_FFMPEG;
  let chromePid = null;
  try {
    assert.equal((await call('GET', `/api/cut/gfx?${q({ root: r, slot: 'gx-a' })}`)).status, 200);
    chromePid = routes.gfxStats().chrome_pid;
    process.env.AI_CUT_FFMPEG = stuck.file;
    const res = await call('POST', '/api/cut/gfx/variant', { root: r, slot: 'gx-a', set: { 'text.google': 'Stuck' } });
    assert.equal(res.status, 504, JSON.stringify(res.json));
    assert.equal(res.json.error, 'E_TIMEOUT');
    // at the moment the answer comes back: slot free, ffmpeg gone, no temp video, no params file
    assert.equal(routes.gfxStats().bakes, 0);
    const ffPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(ffPid > 0 && !alive(ffPid), 'the stuck ffmpeg was killed');
    assert.deepEqual(livePids().filter((p) => p !== routes.gfxStats().chrome_pid && p !== pool?.pid), [], 'no ffmpeg left in the cleanup registry');
    assert.deepEqual(fs.readdirSync(path.join(r, 'edit', 'cut', 'gfx', 'gx-a')).filter((f) => f.endsWith('.mp4')), []);
    assert.deepEqual(fs.existsSync(path.join(r, 'edit', 'gfx', 'gx-a')) ? fs.readdirSync(path.join(r, 'edit', 'gfx', 'gx-a')) : [], []);
    process.env.AI_CUT_FFMPEG = prev ?? '';
    if (prev === undefined) delete process.env.AI_CUT_FFMPEG;
    const ok = await call('POST', '/api/cut/gfx/variant', { root: r, slot: 'gx-a', set: { 'text.google': 'After' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    chromePid = routes.gfxStats().chrome_pid;
  } finally {
    if (prev === undefined) delete process.env.AI_CUT_FFMPEG;
    else process.env.AI_CUT_FFMPEG = prev;
    await close();
    const end = Date.now() + 5000;
    while (chromePid && alive(chromePid) && Date.now() < end) await sleep(50);
  }
});

/** An episode whose gx-a page is exactly `body` (no canvas or SCENE_DUR unless the body makes them). */
function pageEpisode(body) {
  const r = gfxEpisode();
  roots.push(r);
  const dir = path.join(r, 'mograph', 'a', 'build', 'gx-a');
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div>${body}</body></html>`);
  gfx.scanRegistry(r, load(r));
  return r;
}

ctest('readiness: a module script that builds window.__hf and the canvas after load is waited for (no fixed sleep)', async () => {
  // like the FoS mograph pages: window.__hf + buildReady set inside an async module, the canvas made by the builder
  const r = pageEpisode(`<script type="module">
await new Promise((ok) => setTimeout(ok, 900));
window.__hf = { buildReady: {} };
window.__hf.buildReady.scene = (async () => {
  await new Promise((ok) => setTimeout(ok, 300));
  const c = document.createElement('canvas'); c.width = 1920; c.height = 1080; document.getElementById('root').appendChild(c);
  const X = c.getContext('2d');
  window.SCENE_DUR = 2;
  window.__render = (t) => { X.fillStyle = '#fff'; X.fillRect(0, 0, 1920, 1080); X.fillStyle = '#000'; X.font = '80px sans-serif'; X.fillText('LATE', 100, 200); };
  window.__render(0);
})();
</script>`);
  const info = await gfx.info(shared(), r, load(r), 'gx-a');
  assert.equal(info.mapped, true);
  assert.ok(info.schema.some((e) => e.type === 'text' && e.default === 'LATE'), JSON.stringify(info.schema));
});

ctest('readiness: a page that reports its own error (window.__err + console.error) fails at once with that error', async () => {
  const r = pageEpisode(`<script type="module">
window.__hf = { buildReady: {} };
window.__hf.buildReady.scene = (async () => {
  try { throw new Error('the kit exploded at line 7'); }
  catch (err) { window.__err = String(err && err.stack || err); console.error(window.__err); }
})();
</script>`);
  const t0 = Date.now();
  await assert.rejects(gfx.info(shared(), r, load(r), 'gx-a'), (e) => e.code === 'E_PAGE' && /the kit exploded at line 7/.test(e.message), 'the page error is in the message');
  assert.ok(Date.now() - t0 < 10_000, `${Date.now() - t0} ms`);
});

ctest('readiness: an uncaught exception that leaves no canvas fails after a short grace, naming the exception', async () => {
  const r = pageEpisode(`<script>window.SCENE_DUR = 2; window.__render = function () {}; throw new Error('boom before the canvas');</script>`);
  const t0 = Date.now();
  await assert.rejects(gfx.info(shared(), r, load(r), 'gx-a'), (e) => e.code === 'E_PAGE' && /no canvas/.test(e.message) && /boom before the canvas/.test(e.message));
  assert.ok(Date.now() - t0 < 15_000, `${Date.now() - t0} ms, not the full ready timeout`);
});

ctest('no Chrome or ffmpeg outlives these tests', async () => {
  await pool?.close();
  pool = null;
  await sleep(300);
  for (const pid of pids) assert.ok(!alive(pid), `chrome ${pid} still alive`);
  assert.deepEqual(livePids(), []);
});
