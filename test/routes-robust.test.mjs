// Robustness (7 Dec 2026): junk to every /api/cut route answers 4xx JSON (never a 500 or a hang), damaged files answer
// plainly, a stuck episode never blocks another, jobs left "running" by a dead daemon are marked failed, a throwing
// handler never takes the server down.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCutRoutes } from '../lib/routes.mjs';
import { commit } from '../lib/store.mjs';
import { FIXTURE, removeDir } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fixtures', 'fake-preview.mjs');
const FAKE_COMPILE = path.join(HERE, 'fixtures', 'fake-compile.mjs');

/** A Chrome pool that must never be reached by junk: any use is a failed test (and never launches Chrome). */
const NO_CHROME = {
  used: 0,
  async acquire() {
    this.used++;
    throw Object.assign(new Error('test: Chrome must not be used'), { code: 'E_NO_CHROME' });
  },
  async page() {
    return this.acquire();
  },
  close() {},
  stats() {
    return {};
  },
};

async function setup({ previewCmd = [process.execPath, FAKE], timeouts } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-rr-')));
  const watched = path.join(base, 'watched');
  const roots = ['ep1', 'ep2'].map((n) => path.join(watched, n));
  for (const r of roots) {
    fs.mkdirSync(path.join(r, 'edit'), { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(r, 'edit', 'timeline.json'));
  }
  const uiDir = path.join(base, 'ui');
  fs.mkdirSync(uiDir);
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html>');
  const logs = [];
  const routes = createCutRoutes({
    uiDir,
    roots: () => [watched],
    broadcast: () => {},
    previewCmd,
    compileCmd: [process.execPath, FAKE_COMPILE],
    buildDebounceMs: 60_000,
    gfxPool: NO_CHROME,
    log: (m) => logs.push(m),
    timeouts,
  });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (await routes.handle(req, res, url)) return;
    res.writeHead(404);
    res.end('host 404');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = async (method, p, body, { raw = false, timeoutMs = 8000 } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };
  const close = async () => {
    routes.close();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    removeDir(base);
  };
  return { base, watched, roots, routes, call, close, logs, port };
}

const withSetup = (opts, fn) => async () => {
  const s = await setup(opts);
  try {
    await fn(s);
  } finally {
    await s.close();
  }
};

const GETS = ['timeline', 'diff', 'doctor', 'gfx', 'gfx/hits', 'lint', 'queue', 'trim-range', 'version/diff', 'versions', 'views', 'media', 'otio'];
const POSTS = ['op', 'undo', 'redo', 'preview', 'hd', 'snippet', 'still', 'gfx/variant', 'gfx/finalize', 'version/save', 'version/restore', 'version/delete', 'view/render', 'view/suggest', 'otio'];

const JUNK_VALUES = [null, 1.5, true, [], {}, 'x'.repeat(10_000), 'a\u0000b', '../../etc', '__proto__', -1, 1e300];

test('junk to every /api/cut route: 4xx JSON with an error code, never a 500 or a hang', withSetup({}, async ({ call, roots }) => {
  const root = roots[0];
  const bad = [];
  const expect4xx = (what, res) => {
    if (!(res.status >= 400 && res.status < 500) || !res.json?.error) bad.push(`${what} -> ${res.status} ${res.text.slice(0, 160)}`);
  };
  const enc = encodeURIComponent;
  // GET routes: junk in every query value
  for (const r of GETS) {
    for (const q of [
      '',
      `?root=${enc('relative/path')}`,
      `?root=${enc('/etc')}`,
      `?root=${enc(`${root}/../../..`)}`,
      `?root=${enc('x'.repeat(5000))}`,
      `?root=${enc(root)}&slot=${enc('../x')}&id=%00&from=NaN&to=1e400&at_f=-5&frame=abc&rev=1.5&cand=${enc('{}')}&kind=${enc('<script>')}&name=${enc('../../x')}&file=${enc('../../../etc/passwd')}`,
    ]) {
      const res = await call('GET', `/api/cut/${r}${q}`);
      if (q.includes('&slot=') && res.status >= 200 && res.status < 300) continue; // a good root with junk in params it ignores
      expect4xx(`GET ${r}${q.slice(0, 60)}`, res);
    }
  }
  // POST routes: bodies that are not JSON, not objects, too big, or hold junk fields
  for (const r of POSTS) {
    for (const [what, body, raw] of [
      ['not json', '{oops', true],
      ['array', '[1,2]', true],
      ['string', '"x"', true],
      ['null', 'null', true],
      ['empty', '', true],
      ['no root', { op: 'lock' }],
      ['relative root', { root: 'a/b' }],
      ['root outside', { root: '/etc' }],
      ['root number', { root: 5 }],
      ['root object', { root: { a: 1 } }],
    ]) {
      expect4xx(`POST ${r} ${what}`, await call('POST', `/api/cut/${r}`, body, { raw }));
    }
    for (const field of ['op', 'args', 'actor', 'baseRev', 'slot', 'cand', 'item', 'name', 'frame', 'set', 'from', 'id']) {
      for (const v of JUNK_VALUES) {
        const body = { root, op: 'lock', args: { slot: 'a1-1' }, [field]: v };
        const res = await call('POST', `/api/cut/${r}`, body);
        if (res.status >= 200 && res.status < 300) continue; // junk in a field this route ignores: fine
        expect4xx(`POST ${r} ${field}=${JSON.stringify(v)?.slice(0, 30)}`, res);
      }
    }
  }
  // a body over the size limit
  const big = await call('POST', '/api/cut/op', JSON.stringify({ root, op: 'comment', args: { slot: 'a1-1', text: 'x'.repeat(400_000) } }), { raw: true });
  assert.equal(big.status, 413);
  assert.equal(big.json?.error, 'E_TOO_LARGE');
  // junk op args through the daemon: E_INVALID naming the field
  const nan = await call('POST', '/api/cut/op', JSON.stringify({ root, op: 'set-speed', args: { id: 'v1_001', speed: 1e400 } }), { raw: true });
  assert.equal(nan.status, 400);
  assert.equal(nan.json.error, 'E_INVALID');
  assert.equal(nan.json.field, 'set-speed args.speed');
  assert.equal(NO_CHROME.used, 0, 'junk never reached Chrome');
  assert.deepEqual(bad, [], `routes that did not answer 4xx JSON:\n${bad.join('\n')}`);
}));

test('damaged files through the routes: 409 with a message naming the file and the doctor command; doctor route reads them', withSetup({}, async ({ call, roots }) => {
  const root = roots[0];
  commit(root, { op: 'lock', args: { slot: 'a1-2' } });
  fs.appendFileSync(path.join(root, 'edit', 'timeline.ops.jsonl'), '{"seq":2,"rev":5,"op":"x');
  const t = await call('GET', `/api/cut/timeline?root=${encodeURIComponent(root)}`);
  assert.equal(t.status, 200, 'the cut still shows with a damaged log');
  const w = await call('POST', '/api/cut/op', { root, op: 'unlock', args: { slot: 'a1-2' } });
  assert.equal(w.status, 409);
  assert.equal(w.json.error, 'E_DAMAGED');
  assert.match(w.json.message, /half-written.*ai-cut doctor --root/);
  const d = await call('GET', `/api/cut/doctor?root=${encodeURIComponent(root)}`);
  assert.equal(d.status, 200);
  assert.equal(d.json.ok, false);
  assert.ok(d.json.checks.some((c) => c.id === 'log-tail' && c.status === 'error'));
  assert.deepEqual(d.json.repaired, [], 'the route never repairs');

  const mid = roots[1];
  commit(mid, { op: 'lock', args: { slot: 'a1-2' } });
  commit(mid, { op: 'lock', args: { slot: 'a2-1' } });
  const lines = fs.readFileSync(path.join(mid, 'edit', 'timeline.ops.jsonl'), 'utf8').split('\n');
  lines.splice(1, 0, 'garbage');
  fs.writeFileSync(path.join(mid, 'edit', 'timeline.ops.jsonl'), lines.join('\n'));
  const t2 = await call('GET', `/api/cut/timeline?root=${encodeURIComponent(mid)}`);
  assert.equal(t2.status, 200);
  assert.deepEqual(t2.json.changed, []);
  assert.match(t2.json.log_problem, /damaged line in the middle \(line 2\)/);

  fs.writeFileSync(path.join(root, 'edit', 'timeline.json'), '{"schema_version": 1, "rev"');
  const t3 = await call('GET', `/api/cut/timeline?root=${encodeURIComponent(root)}`);
  assert.equal(t3.status, 409);
  assert.equal(t3.json.error, 'E_DAMAGED');
  assert.match(t3.json.message, /timeline\.json is not valid JSON \(it looks cut off\)/);
  fs.writeFileSync(path.join(root, 'edit', 'timeline.json'), JSON.stringify({ schema_version: 9 }));
  assert.equal((await call('GET', `/api/cut/lint?root=${encodeURIComponent(root)}`)).json.error, 'E_SCHEMA');
  fs.rmSync(path.join(root, 'edit', 'timeline.json'));
  const d2 = await call('GET', `/api/cut/doctor?root=${encodeURIComponent(root)}`);
  assert.equal(d2.status, 200, 'doctor answers for an episode whose timeline.json is gone');
  assert.equal(d2.json.checks[0].status, 'error');
}));

test('a busy lock through the routes is a retryable 503; a stale base rev is 409 with what changed since', withSetup({}, async ({ call, roots }) => {
  const root = roots[0];
  commit(root, { op: 'lock', actor: 'editor', args: { slot: 'a1-2' } });
  const stale = await call('POST', '/api/cut/op', { root, baseRev: 3, op: 'unlock', args: { slot: 'a1-2' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.since.length, 1);
  assert.match(stale.json.message, /Changed since: rev 4 lock a1-2 by editor/);
  fs.writeFileSync(path.join(root, 'edit', '.timeline.lock'), JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'held' }));
  const busy = await call('POST', '/api/cut/op', { root, op: 'unlock', args: { slot: 'a1-2' } });
  assert.equal(busy.status, 503);
  assert.equal(busy.json.error, 'E_LOCK');
  assert.equal(busy.json.retryable, true);
  fs.rmSync(path.join(root, 'edit', '.timeline.lock'));
}));

test('a hanging python child in one episode never blocks another episode', withSetup({ timeouts: { media: 20_000, build: 20_000 } }, async ({ call, roots }) => {
  const [stuck, other] = roots;
  process.env.FAKE_PREVIEW_HD_DELAY_MS = '15000'; // hd hangs
  process.env.FAKE_PREVIEW_HD_FILE = path.join(stuck, 'x.mp4');
  try {
    const hangs = [0, 1, 2].map(() => call('POST', '/api/cut/hd', { root: stuck, item: 'v1_001' }, { timeoutMs: 30_000 }).catch((e) => ({ status: 0, err: e.message })));
    await new Promise((r) => setTimeout(r, 400));
    const t0 = Date.now();
    const st = await call('POST', '/api/cut/snippet', { root: other, slot: 'a1-1', cand: 'c1' }, { timeoutMs: 30_000 }).catch((e) => ({ status: 0, err: e.message }));
    const waited = Date.now() - t0;
    assert.ok(waited < 10_000, `the other episode waited ${waited} ms behind the stuck one`);
    assert.equal(st.status, 200, JSON.stringify(st.json));
    void hangs;
  } finally {
    delete process.env.FAKE_PREVIEW_HD_DELAY_MS;
    delete process.env.FAKE_PREVIEW_HD_FILE;
  }
}));

test('jobs left "running" by a daemon that died are marked failed with a reason when the episode is next opened', async () => {
  const s = await setup();
  try {
    const root = s.roots[0];
    fs.mkdirSync(path.join(root, 'edit', 'cut'), { recursive: true });
    fs.writeFileSync(path.join(root, 'edit', 'cut', 'jobs.json'), JSON.stringify({
      jobs: {
        'preview-build': { state: 'running', pid: 999999, daemon_pid: 999998, script: 'preview.py', started_at: '2026-12-07T00:00:00.000Z' },
        'view:s1': { state: 'running', pid: null, daemon_pid: 999998, script: 'compile.py' },
        'view:s2': { state: 'done', daemon_pid: 999998 },
      },
    }));
    const t = await s.call('GET', `/api/cut/timeline?root=${encodeURIComponent(root)}`);
    assert.equal(t.status, 200);
    assert.equal(t.json.jobs['preview-build'].state, 'failed');
    assert.match(t.json.jobs['preview-build'].error, /the ai-cut daemon stopped while this was running \(daemon 999998\)\. Start it again/);
    assert.equal(t.json.jobs['view:s1'].state, 'failed');
    assert.equal(t.json.jobs['view:s2'].state, 'done');
    const disk = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'cut', 'jobs.json'), 'utf8'));
    assert.equal(disk.jobs['preview-build'].state, 'failed');
    assert.ok(s.logs.some((l) => /marked jobs left running by a previous ai-cut daemon as failed/.test(l)));
  } finally {
    await s.close();
  }
});

test('a preview build is recorded in jobs.json while it runs and as done after', withSetup({}, async ({ call, roots }) => {
  const root = roots[0];
  process.env.FAKE_PREVIEW_DELAY_MS = '300';
  try {
    const r = await call('POST', '/api/cut/preview', { root });
    assert.ok(r.status < 300, r.text);
    const file = path.join(root, 'edit', 'cut', 'jobs.json');
    const until = async (pred) => {
      for (let i = 0; i < 100; i++) {
        try {
          const j = JSON.parse(fs.readFileSync(file, 'utf8')).jobs['preview-build'];
          if (pred(j)) return j;
        } catch {}
        await new Promise((res) => setTimeout(res, 30));
      }
      throw new Error('jobs.json never reached the state');
    };
    const running = await until((j) => j?.state === 'running');
    assert.equal(running.daemon_pid, process.pid);
    assert.ok(Number.isInteger(running.pid));
    await until((j) => j?.state === 'done');
  } finally {
    delete process.env.FAKE_PREVIEW_DELAY_MS;
  }
}));

test('an exception inside a route handler answers JSON and the server keeps serving', withSetup({}, async ({ call, roots, logs }) => {
  const root = roots[0];
  // a timeline that loads but breaks code paths deep inside the handlers (tracks hold junk)
  const tl = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'timeline.json'), 'utf8'));
  tl.tracks[0].items[0] = { id: 'v1_001', start_f: 'zero' };
  fs.writeFileSync(path.join(root, 'edit', 'timeline.json'), JSON.stringify(tl));
  for (const p of ['timeline', 'lint', 'queue', 'diff', 'trim-range', 'views', 'otio']) {
    const res = await call('GET', `/api/cut/${p}?root=${encodeURIComponent(root)}&id=v1_001`);
    assert.ok(res.json?.error || res.status < 300, `${p}: ${res.status} ${res.text.slice(0, 120)}`);
  }
  const ok = await call('GET', `/api/cut/timeline?root=${encodeURIComponent(roots[1])}`);
  assert.equal(ok.status, 200, 'the server is still up');
  void logs;
}));
