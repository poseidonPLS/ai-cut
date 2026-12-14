import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCutRoutes } from '../lib/routes.mjs';
import { commit, load } from '../lib/store.mjs';
import { FIXTURE, removeDir } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fixtures', 'fake-preview.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A watched root with one episode, an episode outside it, a fake preview command and a server. */
async function setup({ buildDebounceMs = 1000, delayMs = 150, timeouts } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-routes-')));
  const watched = path.join(base, 'watched');
  const root = path.join(watched, 'show', 'ep1');
  const outside = path.join(base, 'outside-ep');
  for (const r of [root, outside]) {
    fs.mkdirSync(path.join(r, 'edit'), { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(r, 'edit', 'timeline.json'));
  }
  fs.mkdirSync(path.join(watched, 'node_modules', 'x', 'edit'), { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(watched, 'node_modules', 'x', 'edit', 'timeline.json'));
  fs.writeFileSync(path.join(base, 'secret.txt'), 'secret');
  const logFile = path.join(base, 'calls.log');
  process.env.FAKE_PREVIEW_LOG = logFile;
  process.env.FAKE_PREVIEW_DELAY_MS = String(delayMs);
  const events = [];
  const uiDir = path.join(base, 'ui');
  fs.mkdirSync(uiDir);
  fs.writeFileSync(path.join(uiDir, 'probe.css'), 'body{}');
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html>');
  const routes = createCutRoutes({
    uiDir,
    roots: () => [watched],
    broadcast: (event, data) => events.push({ event, data }),
    previewCmd: [process.execPath, FAKE],
    buildDebounceMs,
    timeouts,
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    // like a host with a token: a ?k= visit gets the auth cookie on its response
    const extra = url.searchParams.get('k') ? { 'set-cookie': 'ai_cut_k=tok; Path=/; HttpOnly; SameSite=Lax' } : null;
    if (await routes.handle(req, res, url, extra)) return;
    res.writeHead(404);
    res.end('host 404');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const buf = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {}
    return { status: res.status, json, buf, headers: res.headers };
  };
  const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) : []);
  const waitFor = async (pred, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = events.find(pred);
      if (hit) return hit;
      await sleep(20);
    }
    throw new Error('timed out waiting for event');
  };
  const close = async () => {
    routes.close();
    await new Promise((r) => server.close(r));
    removeDir(base);
  };
  return { base, watched, root, outside, routes, events, call, calls, waitFor, close, port };
}

const withSetup = (opts, fn) => async () => {
  const s = await setup(opts);
  try {
    await fn(s);
  } finally {
    await s.close();
  }
};

const q = (root, extra = '') => `root=${encodeURIComponent(root)}${extra}`;

test('episodes lists the watched episode only (skips node_modules and outside roots)', withSetup({}, async ({ call, root }) => {
  const res = await call('GET', '/api/cut/episodes');
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, [{ root, episode_id: 'mini', title: 'Mini Episode', rev: 3, fps: 24, total_f: 357, flagged: 0, locked: 1 }]);
}));

test('timeline returns timeline, preview status and changed-since-seen', withSetup({}, async ({ call, root, calls }) => {
  commit(root, { op: 'lock', actor: 'agent', args: { slot: 'a2-1' } });
  commit(root, { op: 'comment', actor: 'editor', args: { slot: 'a1-1', text: 'mine' } });
  const res = await call('GET', `/api/cut/timeline?${q(root)}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.timeline.rev, 5);
  assert.deepEqual(res.json.preview, { built: false, stale: true, stale_items: ['v1_001', 'v1_002', 'v1_003', 'v1_004', 'v1_005'], manifest: null, building: false });
  assert.deepEqual(res.json.changed, { since_rev: 3, ids: ['a2-1'] }, 'seen.editor 1 is older than the log reaches: clamped to 3');
  await call('GET', `/api/cut/timeline?${q(root)}`);
  assert.equal(calls().filter((c) => c.startsWith('status')).length, 1, 'status is cached by timeline mtime');
}));

test('op, undo, redo: happy path, broadcasts, 409 on stale baseRev, 400 with the op code', withSetup({ buildDebounceMs: 60_000 }, async ({ call, root, events }) => {
  const ok = await call('POST', '/api/cut/op', { root, baseRev: 3, actor: 'claude', op: 'trim', args: { id: 'v1_002', out_f: 60 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.rev, 4);
  assert.equal(ok.json.seq, 1);
  assert.ok(ok.json.ids.includes('v1_002') && ok.json.ids.includes('v1_003'));
  const ev = events.find((e) => e.event === 'cut:updated');
  assert.deepEqual(ev.data, { root, rev: 4, actor: 'claude', op: 'trim', ids: ok.json.ids });

  const stale = await call('POST', '/api/cut/op', { root, baseRev: 3, actor: 'editor', op: 'lock', args: { slot: 'a1-1' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'E_CONFLICT');
  assert.equal(stale.json.rev, 4);

  const locked = await call('POST', '/api/cut/op', { root, actor: 'editor', op: 'remove', args: { id: 'v1_004' } });
  assert.equal(locked.status, 400);
  assert.equal(locked.json.error, 'E_LOCKED');
  assert.ok(locked.json.message);
  assert.equal((await call('POST', '/api/cut/op', { root, op: 'bogus' })).json.error, 'E_INVALID');

  const u = await call('POST', '/api/cut/undo', { root, actor: 'editor' });
  assert.deepEqual([u.status, u.json.rev], [200, 5]);
  assert.equal(load(root).tracks[0].items[1].src_out_f, 82);
  const r = await call('POST', '/api/cut/redo', { root, baseRev: 5, actor: 'editor' });
  assert.deepEqual([r.status, r.json.rev], [200, 6]);
  assert.equal(load(root).tracks[0].items[1].src_out_f, 60);
  assert.equal((await call('POST', '/api/cut/redo', { root })).json.error, 'E_NOT_FOUND');
  assert.deepEqual(events.filter((e) => e.event === 'cut:updated').map((e) => e.data.op), ['trim', 'undo', 'redo']);
}));

test('roots outside the watched folders, relative or without a timeline are refused', withSetup({}, async ({ call, outside, watched, root }) => {
  for (const res of [
    await call('GET', `/api/cut/timeline?${q(outside)}`),
    await call('POST', '/api/cut/op', { root: outside, op: 'lock', args: { slot: 'a1-1' } }),
    await call('GET', `/api/cut/timeline?${q('show/ep1')}`),
    await call('GET', `/api/cut/timeline?${q(path.join(root, '..', '..', '..', 'outside-ep'))}`),
  ]) {
    assert.equal(res.status, 403);
    assert.equal(res.json.error, 'E_ROOT');
  }
  assert.equal((await call('GET', `/api/cut/timeline?${q(path.join(watched, 'show'))}`)).status, 404);
  assert.equal(load(outside).rev, 3);
}));

test('snippet, hd and still return media URLs; media serves them with Range', withSetup({}, async ({ call, root }) => {
  const snip = await call('POST', '/api/cut/snippet', { root, slot: 'a1-2', cand: 'c2' });
  assert.equal(snip.status, 200);
  assert.deepEqual({ ...snip.json, url: undefined }, { url: undefined, lead_f: 36, dur_f: 72, tail_f: 36, delta_f: 0 });
  assert.equal(snip.json.url, `/api/cut/media?${q(root)}&p=${encodeURIComponent('edit/cut/preview/snippet/a1-2-c2.mp4')}`);
  const full = await call('GET', snip.json.url);
  assert.equal(full.status, 200);
  assert.equal(full.buf.length, 2048);
  const ranged = await call('GET', snip.json.url, null, { range: 'bytes=100-199' });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.buf.length, 100);
  assert.equal(ranged.headers.get('content-range'), 'bytes 100-199/2048');
  assert.equal(ranged.headers.get('content-type'), 'video/mp4');

  const vo = await call('POST', '/api/cut/snippet', { root, slot: 'b5-3', cand: 'c1', vo: true });
  assert.match(vo.json.url, /b5-3-c1-vo\.mp4$/);
  const hd = await call('POST', '/api/cut/hd', { root, item: 'v1_001' });
  assert.deepEqual([hd.status, hd.json.dur_f], [200, 48]);
  assert.match(hd.json.url, /hd%2Fv1_001\.mp4$/);
  const still = await call('POST', '/api/cut/still', { root, frame: 120, overlays: false });
  assert.equal(still.status, 200);
  const jpg = await call('GET', still.json.url);
  assert.equal(jpg.headers.get('content-type'), 'image/jpeg');
  assert.equal((await call('POST', '/api/cut/still', { root, frame: -1 })).status, 400);
  const missing = await call('POST', '/api/cut/snippet', { root, slot: 'zz', cand: 'c1' });
  assert.deepEqual([missing.status, missing.json.error, missing.json.message], [400, 'E_NOT_FOUND', 'no slot zz']);
}));

test('media refuses traversal, absolute paths, symlinks out of the episode and directories', withSetup({}, async ({ call, root, base }) => {
  fs.symlinkSync(path.join(base, 'secret.txt'), path.join(root, 'link.txt'));
  fs.symlinkSync(path.join(root, 'edit', 'timeline.json'), path.join(root, 'inside-link.json'));
  const media = (p) => call('GET', `/api/cut/media?${q(root)}&p=${encodeURIComponent(p)}`);
  for (const p of ['../../../secret.txt', path.join(base, 'secret.txt'), 'link.txt', 'edit/../../../../secret.txt']) {
    const res = await media(p);
    assert.equal(res.status, 403, p);
    assert.ok(!res.buf.toString().includes('secret'), p);
  }
  assert.equal((await media('edit')).status, 404);
  assert.equal((await media('nope.mp4')).status, 404);
  const ok = await media('inside-link.json');
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.buf).episode_id, 'mini');
}));

test('cut:updated is broadcast when timeline.json changes from outside the daemon', withSetup({}, async ({ call, root, waitFor, events }) => {
  await call('GET', `/api/cut/timeline?${q(root)}`); // opens (watches) the episode
  await sleep(100);
  commit(root, { op: 'lock', actor: 'gemini', args: { slot: 'a2-1' } });
  const ev = await waitFor((e) => e.event === 'cut:updated' && e.data.rev === 4);
  assert.deepEqual(ev.data, { root, rev: 4, actor: 'gemini', op: 'lock', ids: ['a2-1'], external: true });
  // a daemon write is announced once, not again by the watcher
  await call('POST', '/api/cut/op', { root, actor: 'editor', op: 'unlock', args: { slot: 'a2-1' } });
  await sleep(600);
  assert.equal(events.filter((e) => e.event === 'cut:updated' && e.data.rev === 5).length, 1);
}));

test('preview builds coalesce: 5 quick requests give at most 2 builds, with progress events', withSetup({ delayMs: 300 }, async ({ call, root, routes, calls, events }) => {
  const states = [];
  for (let i = 0; i < 5; i++) states.push((await call('POST', '/api/cut/preview', { root })).json.state);
  assert.deepEqual(states, ['building', 'queued', 'queued', 'queued', 'queued']);
  await routes.whenIdle();
  assert.equal(calls().filter((c) => c.startsWith('build')).length, 2);
  const prev = events.filter((e) => e.event === 'cut:preview').map((e) => e.data);
  assert.ok(prev.some((d) => d.state === 'building' && d.done === 3 && d.total === 5), 'progress parsed from stderr');
  assert.deepEqual(prev.filter((d) => d.state === 'ready'), [{ root, state: 'ready', done: 5, total: 5 }, { root, state: 'ready', done: 5, total: 5 }]);
  const tl = await call('GET', `/api/cut/timeline?${q(root)}`);
  assert.equal(tl.json.preview.built, true);
  assert.equal(tl.json.preview.stale, false);
}));

test('a successful op starts a debounced preview build', withSetup({ buildDebounceMs: 300 }, async ({ call, root, routes, calls, waitFor }) => {
  assert.equal((await call('POST', '/api/cut/op', { root, actor: 'editor', op: 'trim', args: { id: 'v1_002', out_f: 60 } })).status, 200);
  assert.equal((await call('POST', '/api/cut/op', { root, actor: 'editor', op: 'trim', args: { id: 'v1_002', out_f: 58 } })).status, 200);
  await sleep(150);
  assert.equal(calls().filter((c) => c.startsWith('build')).length, 0, 'not before the debounce');
  await waitFor((e) => e.event === 'cut:preview' && e.data.state === 'ready');
  await routes.whenIdle();
  assert.equal(calls().filter((c) => c.startsWith('build')).length, 1);
}));

test('a failing preview command reports cut:preview error and 502', withSetup({}, async ({ call, root, routes, events }) => {
  routes.close();
  const broken = createCutRoutes({ roots: () => [path.dirname(path.dirname(root))], broadcast: (event, data) => events.push({ event, data }), previewCmd: [process.execPath, FAKE, 'fail'] });
  const server = http.createServer(async (req, res) => {
    await broken.handle(req, res, new URL(req.url, 'http://x'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${url}/api/cut/hd`, { method: 'POST', body: JSON.stringify({ root, item: 'v1_001' }) });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'E_PREVIEW');
    await fetch(`${url}/api/cut/preview`, { method: 'POST', body: JSON.stringify({ root }) });
    await broken.whenIdle();
    assert.ok(events.some((e) => e.event === 'cut:preview' && e.data.state === 'error' && e.data.message));
    const tl = await (await fetch(`${url}/api/cut/timeline?${q(root)}`)).json();
    assert.equal(tl.preview.built, false);
    assert.ok(tl.preview.error);
  } finally {
    broken.close();
    await new Promise((r) => server.close(r));
  }
}));

test('cut-ui serves files from the ui folder safely; other paths are not ours', withSetup({}, async ({ call, routes }) => {
  const css = await call('GET', '/cut-ui/probe.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(css.buf.toString(), 'body{}');
  assert.equal((await call('GET', '/cut-ui/')).headers.get('content-type'), 'text/html; charset=utf-8');
  assert.notEqual((await call('GET', '/cut-ui/%2e%2e/calls.log')).status, 200);
  assert.equal((await call('GET', '/cut-ui/..%2fcalls.log')).status, 403);
  assert.equal((await call('GET', '/cut-ui/.hidden')).status, 403);
  assert.equal((await call('GET', '/cut-ui/nope.js')).status, 404);
  assert.equal((await call('POST', '/cut-ui/probe.css')).status, 405);
  assert.equal((await call('GET', '/api/health')).buf.toString(), 'host 404');
  assert.equal(await routes.handle({ method: 'GET' }, null, new URL('http://x/cut-uix')), false);
}));

// ---- review fixes (6 Dec 2026) ----

test('auth cookie from the host is emitted on cut responses (api, ui, media, errors)', withSetup({}, async ({ call, root }) => {
  for (const p of [`/api/cut/timeline?${q(root)}&k=tok`, '/cut-ui/?k=tok', `/api/cut/timeline?${q('/nope')}&k=tok`]) {
    const res = await call('GET', p);
    assert.match(res.headers.get('set-cookie') ?? '', /^ai_cut_k=tok; Path=\//, p);
  }
  assert.equal((await call('GET', `/api/cut/timeline?${q(root)}`)).headers.get('set-cookie'), null);
}));

test('snippet, hd and still refuse bad ids and frames before spawning anything', withSetup({}, async ({ call, root, calls }) => {
  for (const body of [
    { root, slot: '../x', cand: 'c1' },
    { root, slot: 'a1-2', cand: '--root=/etc' },
    { root, slot: '..', cand: 'c1' },
    { root, slot: 'a1-2', cand: 'x'.repeat(81) },
    { root, slot: 'a1-2', cand: 7 },
  ]) {
    const res = await call('POST', '/api/cut/snippet', body);
    assert.deepEqual([res.status, res.json.error], [400, 'E_INVALID'], JSON.stringify(body));
  }
  assert.equal((await call('POST', '/api/cut/hd', { root, item: 'a/b' })).status, 400);
  assert.equal((await call('POST', '/api/cut/hd', { root, item: '.' })).status, 400);
  assert.equal((await call('POST', '/api/cut/still', { root, frame: 1e12 })).status, 400);
  assert.equal((await call('POST', '/api/cut/still', { root, frame: 1.5 })).status, 400);
  assert.deepEqual(calls(), [], 'no child was started');
}));

test('JSON bodies over 256 KB get 413', withSetup({}, async ({ call, root }) => {
  const res = await call('POST', '/api/cut/op', { root, op: 'comment', args: { slot: 'a1-1', text: 'x'.repeat(300 * 1024) } });
  assert.equal(res.status, 413);
  assert.equal(res.json.error, 'E_TOO_LARGE');
  assert.equal(load(root).rev, 3);
}));

test('ops that cannot change picture or sound do not schedule a preview build', withSetup({ buildDebounceMs: 50 }, async ({ call, root, calls }) => {
  const ops = [
    ['comment', { slot: 'a1-1', text: 'hi' }],
    ['set-verdict', { slot: 'a1-1', verdict: 'approve' }],
    ['mark', { slot: 'a1-1', marks: [] }],
    ['lock', { slot: 'a2-1' }],
    ['unlock', { slot: 'a2-1' }],
    ['add-candidate', { slot: 'a1-1', file: 'h3/clips/new.mp4' }],
    ['add-marker', { at_f: 1 }],
    ['remove-marker', { id: 'mk_1' }],
    ['set-seen', { rev: 4 }],
  ];
  for (const [op, args] of ops) {
    const res = await call('POST', '/api/cut/op', { root, actor: 'editor', op, args });
    assert.equal(res.status, 200, `${op}: ${JSON.stringify(res.json)}`);
  }
  await sleep(250);
  assert.equal(calls().filter((c) => c.startsWith('build')).length, 0);
}));

test('a child output path that is a symlink out of the episode is refused (502)', withSetup({}, async ({ call, root, base }) => {
  fs.mkdirSync(path.join(root, 'edit', 'cut', 'preview', 'hd'), { recursive: true });
  fs.symlinkSync(path.join(base, 'secret.txt'), path.join(root, 'edit', 'cut', 'preview', 'hd', 'evil.mp4'));
  process.env.FAKE_PREVIEW_HD_FILE = 'edit/cut/preview/hd/evil.mp4';
  try {
    const res = await call('POST', '/api/cut/hd', { root, item: 'v1_001' });
    assert.deepEqual([res.status, res.json.error], [502, 'E_PREVIEW']);
    process.env.FAKE_PREVIEW_HD_FILE = '../../secret.txt';
    assert.equal((await call('POST', '/api/cut/hd', { root, item: 'v1_001' })).status, 502);
  } finally {
    delete process.env.FAKE_PREVIEW_HD_FILE;
  }
}));

test('media sends an ETag and honours If-Range: a changed file is sent whole, not mixed', withSetup({}, async ({ call, root }) => {
  fs.writeFileSync(path.join(root, 'clip.mp4'), Buffer.alloc(1000, 1));
  const url = `/api/cut/media?${q(root)}&p=clip.mp4`;
  const first = await call('GET', url);
  const etag = first.headers.get('etag');
  assert.match(etag, /^"[0-9a-f]+-[0-9a-f]+"$/);
  const same = await call('GET', url, null, { range: 'bytes=0-9', 'if-range': etag });
  assert.deepEqual([same.status, same.buf.length], [206, 10]);
  fs.writeFileSync(path.join(root, 'clip.mp4'), Buffer.alloc(1500, 2));
  const changed = await call('GET', url, null, { range: 'bytes=0-9', 'if-range': etag });
  assert.deepEqual([changed.status, changed.buf.length], [200, 1500]);
  assert.notEqual(changed.headers.get('etag'), etag);
  assert.equal((await call('HEAD', url)).headers.get('content-length'), '1500');
}));

test('media never hangs on a FIFO and a read error mid-stream never crashes the server', withSetup({}, async ({ call, root }) => {
  const { execFileSync } = await import('node:child_process');
  execFileSync('mkfifo', [path.join(root, 'pipe.mp4')]);
  const fifo = await call('GET', `/api/cut/media?${q(root)}&p=pipe.mp4`);
  assert.equal(fifo.status, 404);
  // a stream whose fd dies under it: the response is cut, the process lives on
  const { streamFd } = await import('../lib/routes.mjs');
  const file = path.join(root, 'clip.mp4');
  fs.writeFileSync(file, Buffer.alloc(1 << 20, 3));
  const server = http.createServer((req, res) => {
    const fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    fs.closeSync(fd); // the file "goes away" under the stream
    streamFd(req, res, fd, st, file);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(async () => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
      await res.arrayBuffer();
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
  assert.equal((await call('GET', `/api/cut/episodes`)).status, 200, 'still serving');
}));

test('a child past its timeout is killed with its whole process group (504)', withSetup({ timeouts: { media: 1500 } }, async ({ call, root, base }) => {
  const pidFile = path.join(base, 'grandchild.pid');
  process.env.FAKE_PREVIEW_GRANDCHILD = pidFile;
  process.env.FAKE_PREVIEW_HD_DELAY_MS = '20000';
  try {
    const t0 = Date.now();
    const res = await call('POST', '/api/cut/hd', { root, item: 'v1_001' });
    assert.deepEqual([res.status, res.json.error], [504, 'E_TIMEOUT']);
    assert.ok(Date.now() - t0 < 8000);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const end = Date.now() + 5000;
    while (alive() && Date.now() < end) await sleep(50);
    assert.equal(alive(), false, 'grandchild was killed with the group');
  } finally {
    delete process.env.FAKE_PREVIEW_GRANDCHILD;
    delete process.env.FAKE_PREVIEW_HD_DELAY_MS;
  }
}));

test('the child queue is bounded (503 when full) and drops waiters whose request closed', withSetup({}, async ({ call, root, routes, port }) => {
  process.env.FAKE_PREVIEW_HD_DELAY_MS = '1500';
  try {
    const all = Array.from({ length: 12 }, () => call('POST', '/api/cut/hd', { root, item: 'v1_001' }));
    await sleep(300);
    assert.deepEqual(routes.stats(), { active: 2, waiting: 8 });
    const statuses = (await Promise.all(all)).map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 503).length, 2);
    assert.equal(statuses.filter((s) => s === 200).length, 10);

    // two slow children hold both slots; a third request closes while waiting and leaves the queue
    const slow = [call('POST', '/api/cut/hd', { root, item: 'v1_001' }), call('POST', '/api/cut/hd', { root, item: 'v1_001' })];
    await sleep(200);
    const ac = new AbortController();
    const gone = fetch(`http://127.0.0.1:${port}/api/cut/hd`, { method: 'POST', body: JSON.stringify({ root, item: 'v1_001' }), signal: ac.signal }).catch(() => null);
    await sleep(200);
    assert.equal(routes.stats().waiting, 1);
    ac.abort();
    await gone;
    await sleep(100);
    assert.equal(routes.stats().waiting, 0);
    await Promise.all(slow);
  } finally {
    delete process.env.FAKE_PREVIEW_HD_DELAY_MS;
  }
}));
