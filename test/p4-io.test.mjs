// P4 routes (views, view renders, versions, otio), CLI commands and MCP tools, with fixtures/fake-compile.mjs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCutRoutes } from '../lib/routes.mjs';
import { commit, load } from '../lib/store.mjs';
import { FIXTURE, removeDir, tempEpisode } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_PREVIEW = path.join(HERE, 'fixtures', 'fake-preview.mjs');
const FAKE_COMPILE = path.join(HERE, 'fixtures', 'fake-compile.mjs');
const CLI = path.join(HERE, '..', 'cli.mjs');
const MCP = path.join(HERE, '..', 'mcp.mjs');
const SHORT = { kind: 'short', title: 'Mini', pieces: [['v1_001', 'v1_005']], hook: [['WHY', 'WHITE']], end: [['FULL EPISODE', 'WHITE']], captions: true, review: { verdict: '', note: '' } };

/** A 16-bit mono 48 kHz WAV of `seconds`. */
function writeWav(file, seconds) {
  const n = Math.round(seconds * 48000);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(48000, 24);
  b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, b);
}

async function setup(env = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-p4-')));
  const watched = path.join(base, 'watched');
  const root = path.join(watched, 'ep1');
  fs.mkdirSync(path.join(root, 'edit'), { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(root, 'edit', 'timeline.json'));
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const events = [];
  const routes = createCutRoutes({
    roots: () => [watched], previewCmd: [process.execPath, FAKE_PREVIEW], compileCmd: [process.execPath, FAKE_COMPILE],
    buildDebounceMs: 60_000, broadcast: (e, d) => events.push([e, d]),
  });
  const server = http.createServer(async (req, res) => {
    if (await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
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
    await new Promise((r) => server.close(r));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeDir(base);
  };
  return { root, url, get, post, routes, events, close };
}

const withSetup = (fn, env) => async () => {
  const s = await setup(env);
  try {
    await fn(s);
  } finally {
    await s.close();
  }
};
const q = (root) => `root=${encodeURIComponent(root)}`;

// ---- routes ----

test('GET /api/cut/views + POST /api/cut/view/render: none, running, 409 while running, done with urls, stale after an edit', withSetup(async ({ root, url, get, post, routes, events }) => {
  assert.deepEqual((await get(`/api/cut/views?${q(root)}`)).json, { rev: 3, views: [] });
  commit(root, { op: 'view-add', actor: 'claude', args: { id: 's1', view: SHORT } });
  let v = (await get(`/api/cut/views?${q(root)}`)).json.views[0];
  assert.deepEqual([v.id, v.kind, v.title, v.length_f, v.pieces_f.length, v.pieces_f[0].ok], ['s1', 'short', 'Mini', 357, 1, true]);
  assert.deepEqual(v.render, { files: {}, urls: {}, built_at: null, error: null, queued: false, state: 'none', stale: false });
  assert.ok(Array.isArray(v.lint));

  const started = await post('/api/cut/view/render', { id: 's1' });
  assert.deepEqual([started.status, started.json.ok, started.json.id, started.json.state], [200, true, 's1', 'running']);
  assert.equal((await get(`/api/cut/views?${q(root)}`)).json.views[0].render.state, 'running');
  const again = await post('/api/cut/view/render', { id: 's1' });
  assert.deepEqual([again.status, again.json.error], [409, 'E_RUNNING']);
  assert.deepEqual((await post('/api/cut/view/render', { id: 'nope' })).json.error, 'E_NOT_FOUND');
  assert.deepEqual((await post('/api/cut/view/render', { id: '../x' })).json.error, 'E_INVALID');
  await routes.whenIdle();

  v = (await get(`/api/cut/views?${q(root)}`)).json.views[0];
  assert.deepEqual([v.render.state, v.render.stale, Object.keys(v.render.files).sort()], ['done', false, ['preview', 'short']]);
  const media = await fetch(url + v.render.urls.short);
  assert.equal(media.status, 200);
  assert.equal((await media.arrayBuffer()).byteLength, 1024);
  assert.deepEqual(events.filter(([e]) => e === 'cut:view').map(([, d]) => d.state), ['running', 'done']);

  commit(root, { op: 'view-set', actor: 'editor', args: { id: 's1', patch: { title: 'New title' } } });
  v = (await get(`/api/cut/views?${q(root)}`)).json.views[0];
  assert.deepEqual([v.render.state, v.render.stale], ['done', true]);
}));

test('a failed view render reports failed with the error; a later good render clears it', withSetup(async ({ root, get, post, routes }) => {
  commit(root, { op: 'view-add', actor: 'claude', args: { id: 's1', view: SHORT } });
  process.env.FAKE_COMPILE_FAIL = '1';
  try {
    await post('/api/cut/view/render', { id: 's1' });
    await routes.whenIdle();
  } finally {
    delete process.env.FAKE_COMPILE_FAIL;
  }
  let r = (await get(`/api/cut/views?${q(root)}`)).json.views[0].render;
  assert.equal(r.state, 'failed');
  assert.match(r.error, /fake render failed/);
  await post('/api/cut/view/render', { id: 's1' });
  await routes.whenIdle();
  r = (await get(`/api/cut/views?${q(root)}`)).json.views[0].render;
  assert.deepEqual([r.state, r.error, r.stale], ['done', null, false]);
}));

test('versions routes: save (409 on a duplicate), list, diff, restore then undo, delete to .trash', withSetup(async ({ root, get, post }) => {
  const saved = await post('/api/cut/version/save', { name: 't1', note: 'first', actor: 'editor' });
  assert.deepEqual([saved.status, saved.json.ok, saved.json.name, saved.json.rev, saved.json.file], [200, true, 't1', 3, 'edit/versions/t1.json']);
  assert.deepEqual([(await post('/api/cut/version/save', { name: 't1' })).status, (await post('/api/cut/version/save', { name: 't1' })).json.error], [409, 'E_EXISTS']);
  assert.equal((await post('/api/cut/version/save', { name: '../x' })).status, 400);
  commit(root, { op: 'trim', actor: 'claude', args: { id: 'v1_002', out_f: 70 } });

  const list = (await get(`/api/cut/versions?${q(root)}`)).json;
  assert.equal(list.rev, 4);
  assert.deepEqual(list.versions.map((v) => [v.name, v.note, v.rev, v.actor, v.dur_f]), [['t1', 'first', 3, 'editor', 357]]);
  const d = (await get(`/api/cut/version/diff?${q(root)}&name=t1`)).json;
  assert.equal(d.name, 't1');
  assert.ok(d.changes.some((c) => /a1-2: trimmed/.test(c.text)));
  assert.equal((await get(`/api/cut/version/diff?${q(root)}&name=nope`)).status, 404);

  assert.equal((await post('/api/cut/version/restore', { name: 't1', base_rev: 3 })).status, 409, 'stale base_rev');
  const r = await post('/api/cut/version/restore', { name: 't1', actor: 'editor', base_rev: 4 });
  assert.deepEqual([r.status, r.json.ok, r.json.rev, r.json.label], [200, true, 5, 'version t1']);
  assert.equal(load(root).tracks[0].items[1].src_out_f, 82);
  const u = await post('/api/cut/undo', { actor: 'editor' });
  assert.equal(u.json.rev, 6);
  assert.equal(load(root).tracks[0].items[1].src_out_f, 70, 'one undo step');

  const del = await post('/api/cut/version/delete', { name: 't1' });
  assert.match(del.json.trashed, /^edit\/versions\/\.trash\/t1\./);
  assert.ok(fs.existsSync(path.join(root, del.json.trashed)));
  assert.deepEqual((await get(`/api/cut/versions?${q(root)}`)).json.versions, []);
}));

test('POST /api/cut/otio writes edit/cut/<episode>.otio', withSetup(async ({ root, post }) => {
  const r = await post('/api/cut/otio', {});
  assert.deepEqual([r.status, r.json.file], [200, 'edit/cut/mini.otio']);
  const doc = JSON.parse(fs.readFileSync(r.json.path, 'utf8'));
  assert.equal(doc.OTIO_SCHEMA, 'Timeline.1');
}));

// ---- CLI ----

function cli(root, ...args) {
  const run = spawnSync(process.execPath, [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, AI_CUT_PORT: '1', AI_CUT_PREVIEW_CMD: JSON.stringify([process.execPath, FAKE_PREVIEW]), AI_CUT_COMPILE_CMD: JSON.stringify([process.execPath, FAKE_COMPILE]) },
  });
  return { code: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
}
const ok = (r) => {
  assert.equal(r.code, 0, r.err || r.out);
  return r;
};

test('CLI views: add-short, ls, show, set, lint --view, compile --view, suggest --add, rm', () => {
  const root = tempEpisode();
  try {
    ok(cli(root, 'view', 'add-short', 's1', '--from', 'v1_001', '--to', 'v1_003', '--hook', 'WHY|IT MATTERS:red'));
    const v = load(root).views.s1;
    assert.deepEqual(v.pieces, [['v1_001', 'v1_003']]);
    assert.deepEqual(v.hook, [['WHY', 'WHITE'], ['IT MATTERS', 'RED']]);
    assert.deepEqual(v.end, [['FULL EPISODE', 'WHITE'], ['ON THE CHANNEL', 'YELLOW']]);
    assert.equal(cli(root, 'view', 'add-short', 's1', '--from', 'v1_001', '--to', 'v1_003').code, 1, 'id taken');
    assert.equal(cli(root, 'view', 'add-short', 's2', '--from', 'v1_003', '--to', 'v1_001').code, 1, 'backwards');
    assert.match(ok(cli(root, 'view', 'ls')).out, /s1/);
    const ls = JSON.parse(ok(cli(root, 'view', 'ls', '--json')).out);
    assert.deepEqual([ls[0].id, ls[0].kind, ls[0].length_f, ls[0].rendered], ['s1', 'short', 216, false]);
    assert.equal(JSON.parse(ok(cli(root, 'view', 'show', 's1', '--json')).out).pieces_f[0].end_f, 216);
    ok(cli(root, 'view', 'set', 's1', '--title', 'Changed', '--to', 'v1_004', '--from', 'v1_001'));
    assert.deepEqual([load(root).views.s1.title, load(root).views.s1.pieces], ['Changed', [['v1_001', 'v1_004']]]);
    // 12.4 s: under the 15 s floor (a warning); the temp episode has no media, so the cut's missing-file errors give exit 2
    const lv = cli(root, 'lint', '--view', 's1');
    assert.equal(lv.code, 2);
    assert.match(lv.out, /warn .* short-length +s1 +Short s1 runs 12\.4 s, under 15 s/);
    assert.equal(cli(root, 'lint', '--view', 'nope').code, 1);

    const c = JSON.parse(ok(cli(root, 'compile', '--view', 's1', '--tiktok')).out);
    assert.deepEqual([c.ok, c.view, Object.keys(c.files).sort()], [true, 's1', ['preview', 'short', 'tiktok']]);
    assert.ok(fs.existsSync(path.join(root, c.files.tiktok)));
    assert.equal(typeof JSON.parse(ok(cli(root, 'compile', '--view', 's1', '--key-only')).out).key, 'string');
    assert.equal(JSON.parse(ok(cli(root, 'view', 'ls', '--json')).out)[0].rendered, true);

    const sug = ok(cli(root, 'view', 'suggest'));
    assert.match(sug.out, /s1|a1-1/);
    assert.equal(load(root).views.s2, undefined, 'suggest alone writes nothing');
    ok(cli(root, 'view', 'suggest', '--add'));
    const added = Object.keys(load(root).views).filter((k) => k !== 's1');
    assert.equal(added.length, 1, 'a suggestion with a taken id gets a fresh one');
    ok(cli(root, 'view', 'rm', added[0]));
    ok(cli(root, 'view', 'rm', 's1'));
    assert.equal(Object.hasOwn(load(root), 'views'), false, 'the last view gone: no views key');
  } finally {
    removeDir(root);
  }
});

test('CLI add-dub scans a takes folder inside the episode; lint --view exits 2 for missing takes', () => {
  const root = tempEpisode();
  try {
    writeWav(path.join(root, 'dub', 'zh', 'a1-1.wav'), 1.5);
    writeWav(path.join(root, 'dub', 'zh', 'a2-1.wav'), 2);
    fs.writeFileSync(path.join(root, 'dub', 'zh', 'nope-line.wav'), 'x');
    const r = ok(cli(root, 'view', 'add-dub', 'zh', '--lang', 'zh', '--takes-dir', 'dub/zh', '--mute', 'b5-3'));
    assert.match(r.out, /2 takes/);
    assert.match(r.out, /skipped/);
    const v = load(root).views.zh;
    assert.deepEqual(v.takes['a1-1'], { file: 'dub/zh/a1-1.wav', dur_f: 36 });
    assert.deepEqual(v.mute_clip_lines, ['b5-3']);
    assert.equal(cli(root, 'lint', '--view', 'zh').code, 2, 'a dub view checked on its own: missing takes are errors');
    assert.equal(cli(root, 'view', 'add-dub', 'zx', '--lang', 'zh', '--takes-dir', '../').code, 1, 'outside the episode');
    const show = JSON.parse(ok(cli(root, 'view', 'show', 'zh', '--json')).out);
    assert.deepEqual(show.missing.sort(), ['a1-2', 'b5-3', 'b5-4']);
    assert.equal(show.lines.find((l) => l.line === 'a1-1').dur_f, 36);
  } finally {
    removeDir(root);
  }
});

test('CLI slip, gain-points (--clear), version save/ls/diff/restore/rm, undo, export-otio', () => {
  const root = tempEpisode();
  try {
    ok(cli(root, 'version', 'save', 't1', '--note', 'before'));
    assert.equal(cli(root, 'version', 'save', 't1').code, 1);
    ok(cli(root, 'version', 'save', 't1', '--force'));
    ok(cli(root, 'slip', 'v1_002', '-5'));
    assert.deepEqual([load(root).tracks[0].items[1].src_in_f, load(root).tracks[0].items[1].src_out_f], [5, 77]);
    const tooFar = cli(root, 'slip', 'v1_002', '-6');
    assert.equal(tooFar.code, 1);
    assert.match(tooFar.err + tooFar.out, /can slip at most 5 frames earlier/);
    assert.match(ok(cli(root, 'trim-range', 'v1_002')).out, /slip/i);
    ok(cli(root, 'gain-points', 'mus_a', '--points', '0:-17,48:-6'));
    assert.deepEqual(load(root).tracks.find((t) => t.id === 'A_MUS').items[0].gain_pts, [[0, -17], [48, -6]]);
    ok(cli(root, 'gain-points', 'mus_a', '--clear'));
    assert.equal(Object.hasOwn(load(root).tracks.find((t) => t.id === 'A_MUS').items[0], 'gain_pts'), false);
    assert.equal(cli(root, 'gain-points', 'mus_a', '--points', '0:x').code, 1);

    assert.match(ok(cli(root, 'version', 'ls')).out, /t1/);
    const d = ok(cli(root, 'version', 'diff', 't1'));
    assert.match(d.out, /a1-2: slipped 0\.2 s earlier in its take/);
    const before = load(root).rev;
    ok(cli(root, 'version', 'restore', 't1'));
    assert.equal(load(root).tracks[0].items[1].src_in_f, 10);
    assert.equal(cli(root, 'version', 'restore', 't1').code, 1, 'already matches');
    ok(cli(root, 'undo'));
    assert.equal(load(root).tracks[0].items[1].src_in_f, 5);
    assert.equal(load(root).rev, before + 2);

    const o = ok(cli(root, 'export-otio'));
    assert.ok(fs.existsSync(path.join(root, 'edit', 'cut', 'mini.otio')), o.out);
    ok(cli(root, 'export-otio', '--out', 'edit/cut/other.otio'));
    assert.ok(fs.existsSync(path.join(root, 'edit', 'cut', 'other.otio')));
    assert.equal(cli(root, 'export-otio', '--out', '../outside.otio').code, 1, 'outside the episode');
    assert.equal(cli(root, 'export-otio', '--out', 'edit/timeline.json').code, 1, 'not a .otio name');

    ok(cli(root, 'version', 'rm', 't1'));
    assert.ok(fs.readdirSync(path.join(root, 'edit', 'versions', '.trash')).some((f) => f.startsWith('t1.')));
    assert.equal(cli(root, 'version', 'rm', 't1').code, 1);
  } finally {
    removeDir(root);
  }
});

// ---- MCP ----

test('MCP P4 tools: cut_views, cut_view_render, cut_versions, cut_version_save/restore, cut_export_otio', async () => {
  const root = tempEpisode();
  const child = spawn(process.execPath, [MCP], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, AI_CUT_PORT: '1', AI_CUT_COMPILE_CMD: JSON.stringify([process.execPath, FAKE_COMPILE]) },
  });
  const replies = new Map();
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines.filter(Boolean)) {
      const m = JSON.parse(l);
      replies.set(m.id, m.result);
    }
  });
  let nextId = 1;
  const call = async (name, args = {}) => {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { root, ...args } } }) + '\n');
    const end = Date.now() + 10_000;
    while (!replies.has(id) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    const r = replies.get(id);
    return { err: r.isError === true, data: JSON.parse(r.content[0].text) };
  };
  try {
    commit(root, { op: 'view-add', actor: 'claude', args: { id: 's1', view: SHORT } });
    let v = await call('cut_views');
    assert.deepEqual([v.data.views[0].id, v.data.views[0].render.state], ['s1', 'none']);
    const r = await call('cut_view_render', { id: 's1' });
    assert.deepEqual([r.err, r.data.ok, r.data.view], [false, true, 's1']);
    v = await call('cut_views', { check_stale: true });
    assert.deepEqual([v.data.views[0].render.state, v.data.views[0].render.stale], ['done', false]);
    assert.equal((await call('cut_view_render', { id: 'nope' })).err, true);

    assert.deepEqual((await call('cut_version_save', { name: 'v1', note: 'n' })).data.name, 'v1');
    assert.equal((await call('cut_version_save', { name: 'v1' })).err, true);
    commit(root, { op: 'trim', actor: 'claude', args: { id: 'v1_002', out_f: 70 } });
    assert.deepEqual((await call('cut_versions')).data.versions.map((x) => x.name), ['v1']);
    assert.ok((await call('cut_versions', { diff: 'v1' })).data.changes.length > 0);
    const back = await call('cut_version_restore', { name: 'v1', local: true });
    assert.deepEqual([back.err, back.data.label], [false, 'version v1']);
    assert.equal(load(root).tracks[0].items[1].src_out_f, 82);
    const o = await call('cut_export_otio');
    assert.ok(fs.existsSync(o.data.file));
    assert.equal((await call('cut_export_otio', { out: '/tmp/x.otio' })).err, true);
  } finally {
    child.kill();
    removeDir(root);
  }
});
