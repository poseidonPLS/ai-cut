// P4 review fixes (docs/DESIGN.md "P4 review fixes", 7 Dec 2026): own-key dispatch, view id / lang rules and --view=<id>,
// read-only trim ranges on locked shots, suggestions by item id, view key TTL, versions path checks, empty gain_pts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply, trimRangeOf, voFloor } from '../lib/ops.mjs';
import { redoQueue } from '../lib/queue.mjs';
import { createCutRoutes } from '../lib/routes.mjs';
import { isLangCode, isViewId, validate } from '../lib/schema.mjs';
import { commit, load, readLog } from '../lib/store.mjs';
import { deleteVersion, saveVersion } from '../lib/versions.mjs';
import { suggestionsToViews } from '../lib/views.mjs';
import { codeOf, FIXTURE, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_PREVIEW = path.join(HERE, 'fixtures', 'fake-preview.mjs');
const FAKE_COMPILE = path.join(HERE, 'fixtures', 'fake-compile.mjs');
const CLI = path.join(HERE, '..', 'cli.mjs');
const SHORT = { kind: 'short', title: 'Mini', pieces: [['v1_001', 'v1_005']], hook: [['WHY', 'WHITE']], end: [['FULL EPISODE', 'WHITE']], captions: true, review: { verdict: '', note: '' } };
const PROTO_NAMES = ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', 'isPrototypeOf'];

function cli(root, env, ...args) {
  const run = spawnSync(process.execPath, [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, AI_CUT_PORT: '1', AI_CUT_PREVIEW_CMD: JSON.stringify([process.execPath, FAKE_PREVIEW]), AI_CUT_COMPILE_CMD: JSON.stringify([process.execPath, FAKE_COMPILE]), ...env },
  });
  return { code: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
}

async function server(opts = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-p4fix-')));
  const watched = path.join(base, 'watched');
  const root = path.join(watched, 'ep1');
  fs.mkdirSync(path.join(root, 'edit'), { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(root, 'edit', 'timeline.json'));
  const routes = createCutRoutes({ roots: () => [watched], previewCmd: [process.execPath, FAKE_PREVIEW], compileCmd: [process.execPath, FAKE_COMPILE], buildDebounceMs: 60_000, ...opts });
  const srv = http.createServer(async (req, res) => {
    if (await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const get = async (p) => {
    const res = await fetch(url + p);
    return { status: res.status, json: await res.json() };
  };
  const post = async (p, body) => {
    const res = await fetch(url + p, { method: 'POST', body: JSON.stringify({ root, ...body }) });
    return { status: res.status, json: await res.json() };
  };
  const close = async () => {
    routes.close();
    await new Promise((r) => srv.close(r));
    removeDir(base);
  };
  return { root, base, routes, get, post, close };
}
const q = (root) => `root=${encodeURIComponent(root)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 1. dispatch tables look up own keys only ----

test('fix 1: ops named after Object.prototype members are unknown ops (apply, commit, CLI, route); no log line, no rev bump', async () => {
  for (const op of PROTO_NAMES) assert.throws(() => apply(fixture(), { op, args: {} }), codeOf('E_INVALID'), op);
  assert.throws(() => apply(fixture(), { op: 42, args: {} }), codeOf('E_INVALID'));
  const root = tempEpisode();
  try {
    const rev = load(root).rev;
    const lines = readLog(root).length;
    for (const op of PROTO_NAMES) assert.throws(() => commit(root, { op, args: {}, actor: 't' }), codeOf('E_INVALID'));
    for (const cmd of ['toString', 'constructor', 'hasOwnProperty']) {
      const r = cli(root, {}, cmd, 'x', '--local');
      assert.equal(r.code, 1, `${cmd}: ${r.out}`);
      assert.match(r.err, /unknown command/);
    }
    assert.equal(load(root).rev, rev);
    assert.equal(readLog(root).length, lines);
  } finally {
    removeDir(root);
  }
  const s = await server();
  try {
    const rev = load(s.root).rev;
    for (const op of ['toString', 'constructor', '__proto__']) {
      const r = await s.post('/api/cut/op', { op, args: {} });
      assert.deepEqual([r.status, r.json.error], [400, 'E_INVALID'], op);
    }
    assert.equal(load(s.root).rev, rev);
  } finally {
    await s.close();
  }
});

// ---- 2. view ids, --view=<id> ----

test('fix 2: view ids may not start with "-" or "."; every caller passes --view=<id>; the CLI reads --flag=value', async () => {
  for (const id of ['s1', '_s', 'a.b-c', 'S_2']) assert.equal(isViewId(id), true, id);
  for (const id of ['-s1', '--view', '.s1', '.', '..', 'a/b', '', 'x'.repeat(41)]) assert.equal(isViewId(id), false, id);
  for (const id of ['-s1', '.hidden']) {
    assert.throws(() => apply(fixture(), { op: 'view-add', args: { id, view: SHORT } }), codeOf('E_INVALID'));
    const tl = fixture();
    tl.views = { [id]: SHORT };
    assert.equal(validate(tl).ok, false, id);
  }
  // queue command
  const tl = apply(fixture(), { op: 'view-add', args: { id: 's1', view: { ...SHORT, review: { verdict: 'redo', note: 'tighter' } } } }).timeline;
  const entry = redoQueue(tl, [], { root: '/ep' }).entries.find((e) => e.id === 's1');
  assert.match(entry.command, /--view='s1'$/);
  // CLI: compile hands --view=<id> to the compiler; lint takes --view=<id>
  const root = tempEpisode();
  const logFile = path.join(root, 'compile.log');
  try {
    commit(root, { op: 'view-add', actor: 't', args: { id: 's1', view: SHORT } });
    assert.equal(cli(root, { FAKE_COMPILE_LOG: logFile }, 'compile', '--view', 's1', '--key-only').code, 0);
    assert.equal(cli(root, { FAKE_COMPILE_LOG: logFile }, 'compile', '--view=s1', '--key-only').code, 0);
    assert.deepEqual(fs.readFileSync(logFile, 'utf8').trim().split('\n'), ['--root --view=s1 --key-only', '--root --view=s1 --key-only']);
    const lint = JSON.parse(cli(root, {}, 'lint', '--view=s1', '--json').out);
    assert.ok(lint.findings.every((f) => f.view === undefined || f.view === 's1'));
    assert.equal(cli(root, {}, 'view', 'add-short', '-x', '--from', 'v1_001', '--to', 'v1_002').code, 1);
  } finally {
    removeDir(root);
  }
  // route: the daemon's render and key calls
  const s = await server();
  const log2 = path.join(s.base, 'compile.log');
  process.env.FAKE_COMPILE_LOG = log2;
  try {
    commit(s.root, { op: 'view-add', actor: 't', args: { id: 's1', view: SHORT } });
    await s.post('/api/cut/view/render', { id: 's1' });
    await s.routes.whenIdle();
    await s.get(`/api/cut/views?${q(s.root)}`);
    const calls = fs.readFileSync(log2, 'utf8').trim().split('\n');
    assert.ok(calls.length >= 2 && calls.every((c) => c.startsWith('--root --view=s1')), calls.join(' | '));
    assert.equal((await s.post('/api/cut/view/render', { id: '-s1' })).json.error, 'E_INVALID');
  } finally {
    delete process.env.FAKE_COMPILE_LOG;
    await s.close();
  }
});

// ---- 3. trim ranges: locked shots, other refusals, vo_push at a floor of 1 ----

test('fix 3: trim-range on a locked shot answers (computed unlocked) with locked: true; the trim is still refused', async () => {
  const tl = fixture(); // v1_004 belongs to the locked slot b5-3
  const open = fixture();
  open.slots['b5-3'].locked = false;
  const locked = trimRangeOf(tl, 'v1_004');
  const unlocked = trimRangeOf(open, 'v1_004');
  assert.equal(locked.locked, true);
  assert.equal(unlocked.locked, false);
  assert.deepEqual({ ...locked, locked: false }, unlocked);
  assert.deepEqual({ ...voFloor(tl, 'v1_004'), locked: false }, voFloor(open, 'v1_004'));
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_004', out_f: 60 } }), codeOf('E_LOCKED'));
  assert.equal(trimRangeOf(fixture(), 'v1_001').locked, false);
  // route + CLI
  const s = await server();
  try {
    const r = await s.get(`/api/cut/trim-range?${q(s.root)}&id=v1_004`);
    assert.deepEqual([r.status, r.json.locked, r.json.min_dur_f], [200, true, locked.min_dur_f]);
  } finally {
    await s.close();
  }
  const root = tempEpisode();
  try {
    const out = cli(root, {}, 'trim-range', 'v1_004');
    assert.equal(out.code, 0, out.err);
    assert.match(out.out, /locked: approved shot/);
  } finally {
    removeDir(root);
  }
});

test('fix 3: the shortest try succeeding still reports the lines that wait there; other refusals are not "ok"', () => {
  const tl = fixture();
  const f = voFloor(tl, 'v1_001');
  assert.equal(f.min_dur_f, 1);
  const real = apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 1 } }).vo_moved.filter((m) => m.late_f > 0);
  assert.ok(real.length > 0);
  assert.deepEqual(f.vo_push, real);
  // a refusal that is not about the narration (here: every trim fails validation) is a floor, not a pass
  const bad = fixture();
  item(bad, 'vo_002').cut_f = 3; // invalid on its own (cut_f is for captions): every op here is refused with E_INVALID
  const g = voFloor(bad, 'v1_001');
  assert.equal(g.min_dur_f, item(bad, 'v1_001').dur_f);
  assert.match(g.why, /cut_f is only for captions/);
  assert.deepEqual(g.vo_push, []);
});

// ---- 4. dub lang ----

test('fix 4: dub lang is exactly [a-z]{2,3}(-[A-Za-z0-9]{2,8})? (same as py/views.py)', () => {
  for (const l of ['zh', 'yue', 'pt-BR', 'zh-Hant', 'es-419']) assert.equal(isLangCode(l), true, l);
  for (const l of ['ZH', 'Zh', 'pt_BR', 'zh\n', 'en-', 'z', 'abcd', 'zh-Hant-TW', 'zh-x']) assert.equal(isLangCode(l), false, JSON.stringify(l));
  const dub = (lang) => ({ kind: 'dub', lang, title: 't', takes: {}, review: { verdict: '', note: '' } });
  assert.doesNotThrow(() => apply(fixture(), { op: 'view-add', args: { id: 'd1', view: dub('pt-BR') } }));
  for (const lang of ['PT-br', 'pt_BR']) assert.throws(() => apply(fixture(), { op: 'view-add', args: { id: 'd1', view: dub(lang) } }), codeOf('E_INVALID'));
});

// ---- 7. suggestions prefer item ids ----

test('fix 7: suggestionsToViews prefers items (V1 item ids) over shots (slot ids); shots use first and last', () => {
  const tl = fixture();
  item(tl, 'v1_003').slot = item(tl, 'v1_001').slot; // one slot plays twice: slot ids are ambiguous
  const { views, skipped } = suggestionsToViews(tl, {
    windows: [
      { id: 'w1', shots: [item(tl, 'v1_001').slot, item(tl, 'v1_001').slot], items: ['v1_002', 'v1_003'] },
      { id: 'w2', shots: ['a1-2', 'a2-1', 'b5-3'] },
      { id: 'w3', items: ['v1_002', 'nope'] },
    ],
  });
  assert.deepEqual(views.map((v) => v.view.pieces), [[['v1_002', 'v1_003']], [['v1_002', 'v1_004']]]);
  assert.deepEqual(skipped.map((s) => s.suggestion), ['w3']);
});

// ---- 9. view key TTL ----

test('fix 9: the daemon asks for a view key again after a short TTL (a replaced take shows as out of date)', async () => {
  const s = await server({ viewKeyTtlMs: 50 });
  try {
    commit(s.root, { op: 'view-add', actor: 't', args: { id: 's1', view: SHORT } });
    await s.post('/api/cut/view/render', { id: 's1' });
    await s.routes.whenIdle();
    assert.equal((await s.get(`/api/cut/views?${q(s.root)}`)).json.views[0].render.stale, false);
    // the key covers files on disk; here the fake compiler's key moves when V1 changes without a new rev
    const file = path.join(s.root, 'edit', 'timeline.json');
    const tl = JSON.parse(fs.readFileSync(file, 'utf8'));
    tl.tracks.find((t) => t.id === 'V1').items[0].transition = 'cut ';
    fs.writeFileSync(file, JSON.stringify(tl));
    await sleep(80);
    assert.equal((await s.get(`/api/cut/views?${q(s.root)}`)).json.views[0].render.stale, true);
  } finally {
    await s.close();
  }
});

// ---- 10. versions path checks ----

test('fix 10: versions never mkdir outside the episode (edit/ symlinked out) and never trash through a symlinked .trash', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-p4ver-')));
  try {
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.copyFileSync(FIXTURE, path.join(outside, 'timeline.json'));
    const root = path.join(base, 'ep');
    fs.mkdirSync(root);
    fs.symlinkSync(outside, path.join(root, 'edit'));
    assert.throws(() => saveVersion(root, { name: 'v1' }), codeOf('E_FORBIDDEN'));
    assert.equal(fs.existsSync(path.join(outside, 'versions')), false, 'nothing made outside the episode');

    const ep2 = tempEpisode();
    try {
      saveVersion(ep2, { name: 'keep' });
      const sink = path.join(base, 'sink');
      fs.mkdirSync(sink);
      fs.symlinkSync(sink, path.join(ep2, 'edit', 'versions', '.trash'));
      assert.throws(() => deleteVersion(ep2, 'keep'), codeOf('E_FORBIDDEN'));
      assert.equal(fs.existsSync(path.join(ep2, 'edit', 'versions', 'keep.json')), true);
      assert.deepEqual(fs.readdirSync(sink), []);
      fs.unlinkSync(path.join(ep2, 'edit', 'versions', '.trash'));
      assert.match(deleteVersion(ep2, 'keep').trashed, /^edit\/versions\/\.trash\/keep\./);
    } finally {
      removeDir(ep2);
    }
  } finally {
    removeDir(base);
  }
});

// ---- 11. an empty volume shape is never kept ----

test('fix 11: a trim that leaves no gain points deletes gain_pts (never []); undo puts the shape back', () => {
  const tl = fixture();
  item(tl, 'v1_001').audio.gain_pts = [[40, -6], [46, -12]];
  assert.equal(validate(tl).ok, true);
  const r = apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 30 } });
  assert.equal(Object.hasOwn(item(r.timeline, 'v1_001').audio, 'gain_pts'), false);
  assert.deepEqual(item(apply(r.timeline, r.inverse).timeline, 'v1_001').audio.gain_pts, [[40, -6], [46, -12]]);
  const part = apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 42 } }).timeline;
  assert.deepEqual(item(part, 'v1_001').audio.gain_pts, [[40, -6]]);
});

// ---- 12. POST /api/cut/view/suggest ----

test('item 12: POST /api/cut/view/suggest answers rows (items first), add commits free ids and skips taken ones', async () => {
  const logFile = path.join(os.tmpdir(), `ai-cut-sug-${process.pid}.log`);
  process.env.FAKE_SUGGEST = JSON.stringify({ ok: true, windows: [
    { id: 's1', shots: ['a1-1', 'b5-4'], items: ['v1_002', 'v1_003'], hook: [['WHY', 'YELLOW']], end: [['FULL', 'WHITE']] },
    { id: 's2', shots: ['a1-1', 'a2-1'], hook: [['TWO', 'cyan']] },
    { shots: ['b5-3', 'b5-4'], hook: [] },
    { id: 's9', shots: ['nope', 'nada'] },
  ] });
  process.env.FAKE_COMPILE_LOG = logFile;
  const s = await server();
  try {
    // a view s2 already exists: listed, but add skips it
    commit(s.root, { op: 'view-add', args: { id: 's2', view: SHORT }, actor: 'test' });
    const r = await s.post('/api/cut/view/suggest', {});
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.json).sort(), ['ok', 'skipped', 'suggestions']);
    assert.deepEqual(r.json.suggestions.map((x) => [x.id, x.pieces]), [['s1', [['v1_002', 'v1_003']]], ['s2', [['v1_001', 'v1_003']]], ['s3', [['v1_004', 'v1_005']]]]);
    assert.deepEqual(Object.keys(r.json.suggestions[0]).sort(), ['hook', 'id', 'length_f', 'pieces', 'title']);
    assert.deepEqual(r.json.suggestions[1].hook, [['TWO', 'CYAN']]);
    assert.ok(r.json.suggestions.every((x) => Number.isInteger(x.length_f) && x.length_f > 0));
    assert.deepEqual(r.json.skipped, [{ suggestion: 's9', why: 'its shots are not on V1' }]);
    assert.equal(load(s.root).views.s1, undefined, 'without add nothing is written');
    assert.match(fs.readFileSync(logFile, 'utf8'), /--suggest-shorts/, 'ran through the compile command override');

    const a = await s.post('/api/cut/view/suggest', { add: true, actor: 'tester' });
    assert.equal(a.status, 200);
    assert.deepEqual(a.json.added.map((x) => x.id), ['s1', 's3']);
    assert.deepEqual(a.json.skipped.map((x) => [x.suggestion, x.taken ?? false]), [['s9', false], ['s2', true]]);
    const tl = load(s.root);
    assert.deepEqual(Object.keys(tl.views).sort(), ['s1', 's2', 's3']);
    assert.deepEqual(tl.views.s2.pieces, SHORT.pieces, 'the taken id kept its own view');
    assert.deepEqual(tl.views.s1.pieces, [['v1_002', 'v1_003']]);
    assert.equal(a.json.rev, tl.rev);
    assert.equal(readLog(s.root).at(-1).actor, 'tester');

    assert.equal((await s.post('/api/cut/view/suggest', { add: 'yes' })).status, 400);
    process.env.FAKE_SUGGEST = JSON.stringify({ ok: false, error: 'E_RENDER', message: 'no edl' });
    const f = await s.post('/api/cut/view/suggest', {});
    assert.deepEqual([f.status, f.json.error], [502, 'E_RENDER']);
  } finally {
    delete process.env.FAKE_SUGGEST;
    delete process.env.FAKE_COMPILE_LOG;
    fs.rmSync(logFile, { force: true });
    await s.close();
  }
});

test('item 12: CLI view suggest shares the rows; --add uses the suggestion id when free, a fresh one when taken', () => {
  const root = tempEpisode();
  try {
    commit(root, { op: 'view-add', args: { id: 's2', view: SHORT }, actor: 'test' });
    const env = { FAKE_SUGGEST: JSON.stringify({ ok: true, windows: [{ id: 's1', items: ['v1_001', 'v1_002'], hook: [['A', 'WHITE']] }, { id: 's2', items: ['v1_003', 'v1_004'] }] }) };
    const plain = cli(root, env, 'view', 'suggest', '--json');
    assert.equal(plain.code, 0, plain.err);
    const d = JSON.parse(plain.out);
    assert.deepEqual(d.suggestions.map((x) => [x.suggested_id, x.view.pieces]), [['s1', [['v1_001', 'v1_002']]], ['s2', [['v1_003', 'v1_004']]]]);
    assert.equal(cli(root, env, 'view', 'suggest', '--add').code, 0);
    const tl = load(root);
    assert.deepEqual(tl.views.s1.pieces, [['v1_001', 'v1_002']]);
    assert.deepEqual(tl.views.s3.pieces, [['v1_003', 'v1_004']], 'taken s2 -> next free id');
    assert.deepEqual(tl.views.s2.pieces, SHORT.pieces);
  } finally {
    removeDir(root);
  }
});
