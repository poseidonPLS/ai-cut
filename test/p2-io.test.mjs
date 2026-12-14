// P2 routes (queue, lint, diff), CLI (lint exit code, queue --write, approve, diff) and MCP tools.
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
const FAKE = path.join(HERE, 'fixtures', 'fake-preview.mjs');
const CLI = path.join(HERE, '..', 'cli.mjs');
const MCP = path.join(HERE, '..', 'mcp.mjs');

async function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-p2-')));
  const watched = path.join(base, 'watched');
  const root = path.join(watched, 'ep1');
  fs.mkdirSync(path.join(root, 'edit'), { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(root, 'edit', 'timeline.json'));
  const routes = createCutRoutes({ roots: () => [watched], previewCmd: [process.execPath, FAKE], buildDebounceMs: 60_000 });
  const server = http.createServer(async (req, res) => {
    if (await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const get = async (p) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`);
    return { status: res.status, json: await res.json() };
  };
  const close = async () => {
    routes.close();
    await new Promise((r) => server.close(r));
    removeDir(base);
  };
  return { base, root, get, close };
}

const withSetup = (fn) => async () => {
  const s = await setup();
  try {
    await fn(s);
  } finally {
    await s.close();
  }
};
const q = (root, extra = '') => `root=${encodeURIComponent(root)}${extra}`;

test('GET /api/cut/queue lists flagged shots with commands', withSetup(async ({ root, get }) => {
  fs.writeFileSync(path.join(root, 'edit', 'redo.json'), JSON.stringify({ fix: { command: 'fixer -- {abs_file}', paid: true } }));
  commit(root, { op: 'set-verdict', actor: 'editor', args: { slot: 'a1-1', verdict: 'fix' } });
  const res = await get(`/api/cut/queue?${q(root)}`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.entries.map((e) => [e.id, e.route, e.flagged_by, e.flagged_rev]), [['a1-1', 'fix', 'editor', 4]]);
  assert.equal(res.json.commands[0].command, `fixer -- '${path.join(root, 'h3/clips/a1-1.mp4')}'`);
  assert.equal((await get(`/api/cut/queue?${q(path.join(root, '..', '..', 'x'))}`)).json.error, 'E_ROOT');
}));

test('GET /api/cut/lint checks files under the root; final=1 adds the final rules', withSetup(async ({ root, get }) => {
  const res = await get(`/api/cut/lint?${q(root)}`);
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, false);
  assert.ok(res.json.findings.some((f) => f.rule === 'missing-file'), 'no media in the temp episode');
  assert.ok(!res.json.findings.some((f) => f.rule === 'unapproved'));
  const fin = await get(`/api/cut/lint?${q(root, '&final=1')}`);
  const un = fin.json.findings.filter((f) => f.rule === 'unapproved');
  assert.equal(un.length, 1, 'one finding for all unapproved shots');
  assert.equal(un[0].ids.length, 5);
}));

test('GET /api/cut/diff: default from = seen.editor, explicit from/to, 400 on bad revs', withSetup(async ({ root, get }) => {
  commit(root, { op: 'set-seen', actor: 'editor', args: { rev: 3 } });
  commit(root, { op: 'trim', actor: 'claude', args: { id: 'v1_002', out_f: 70 } });
  const res = await get(`/api/cut/diff?${q(root)}`);
  assert.equal(res.status, 200);
  assert.deepEqual([res.json.from_rev, res.json.to_rev], [3, 5]);
  assert.deepEqual(res.json.changes.map((c) => c.kind), ['item-trimmed', 'ripple']);
  assert.deepEqual(res.json.changes[0].actors, ['claude']);
  const part = await get(`/api/cut/diff?${q(root, '&from=4&to=5')}`);
  assert.equal(part.json.changes.length, 2);
  assert.deepEqual((await get(`/api/cut/diff?${q(root, '&from=5&to=4')}`)).json.from_rev, 5);
  for (const bad of ['&from=abc', '&from=-1', '&from=99', '&to=1.5', '&to=6']) {
    const r = await get(`/api/cut/diff?${q(root, bad)}`);
    assert.deepEqual([r.status, r.json.error], [400, 'E_INVALID'], bad);
  }
  assert.equal((await get(`/api/cut/diff?${q(root, '&from=1')}`)).status, 404, 'log does not reach rev 1');
}));

// ---- CLI ----

function cli(root, ...args) {
  const run = spawnSync(process.execPath, [CLI, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, AI_CUT_PORT: '1', AI_CUT_PREVIEW_CMD: JSON.stringify([process.execPath, FAKE]) },
  });
  return { code: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
}

test('CLI lint exits 0 with warnings only, 2 on errors, errors listed first', () => {
  const root = tempEpisode();
  try {
    const ok = cli(root, 'lint');
    assert.equal(ok.code, 2, 'temp episode has no media files');
    const tl = load(root);
    fs.rmSync(path.join(root, 'edit', 'timeline.json'));
    tl.tracks = tl.tracks.map((t) => ({ ...t, items: t.id === 'V1' ? t.items : [] }));
    for (const s of Object.values(tl.slots)) for (const c of Object.values(s.candidates)) {
      fs.mkdirSync(path.join(root, path.dirname(c.file)), { recursive: true });
      fs.writeFileSync(path.join(root, c.file), 'x');
    }
    fs.writeFileSync(path.join(root, 'edit', 'timeline.json'), JSON.stringify(tl));
    const clean = cli(root, 'lint');
    assert.equal(clean.code, 0, clean.out);
    assert.match(clean.out, /^warn .*hold/m);
    assert.match(clean.out.split('\n').at(-1), /^ok: 0 errors, 2 warnings, 0 info$/);
    const fin = cli(root, 'lint', '--final');
    assert.equal(fin.code, 2);
    assert.match(fin.out.split('\n')[0], /^error/);
    assert.equal(JSON.parse(cli(root, 'lint', '--final', '--json').out).ok, false);
  } finally {
    removeDir(root);
  }
});

test('CLI approve, diff and queue --write (markstill failure is skipped)', () => {
  const root = tempEpisode();
  try {
    fs.writeFileSync(path.join(root, 'edit', 'redo.json'), JSON.stringify({ fix: { command: 'fixer -- {abs_file}', paid: true } }));
    assert.equal(cli(root, 'verdict', 'a1-1', 'fix', '--actor', 'editor').code, 0);
    assert.equal(cli(root, 'mark', 'a1-1', '--marks', '[{"type":"box","x0":1,"y0":1,"x1":2,"y1":2}]', '--actor', 'editor').code, 0);
    assert.equal(cli(root, 'verdict', 'a1-2', 'snip', '--actor', 'editor').code, 0);
    assert.equal(cli(root, 'approve', 'a1-2', '--actor', 'editor').code, 0);
    assert.deepEqual([load(root).slots['a1-2'].locked, load(root).slots['a1-2'].review.verdict], [true, 'approve']);
    assert.equal(cli(root, 'approve', 'a1-2').code, 1, 'already locked');
    const d = cli(root, 'diff', '--from-rev', '3');
    assert.equal(d.code, 0);
    assert.match(d.out, /^rev 3 -> 7: /);
    assert.match(d.out, /a1-2: locked {2}\(editor\)/);
    assert.equal(cli(root, 'diff', '--from-rev', 'x').code, 1);
    const w = cli(root, 'queue', '--write');
    assert.equal(w.code, 0, w.err);
    assert.match(w.err, /markstill a1-1 skipped/);
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'cut', 'queue.json'), 'utf8'));
    assert.equal(saved.rev, 7);
    assert.deepEqual(saved.entries.map((e) => [e.id, e.markstill]), [['a1-1', null]]);
    assert.match(w.out, /paid: ask before running/);
    assert.deepEqual(fs.readdirSync(path.join(root, 'edit', 'cut')).filter((f) => f !== 'backups').sort(), ['queue.json'], 'no temp file left (backups is the store own folder)');
    const strip = cli(root, 'strip', '--item', 'v1_001');
    assert.equal(strip.code, 1, 'the fake preview does not know strip');
    assert.equal(cli(root, 'strip').code, 1);
  } finally {
    removeDir(root);
  }
});

// ---- MCP ----

test('MCP cut_queue, cut_lint and cut_diff', async () => {
  const root = tempEpisode();
  const child = spawn(process.execPath, [MCP], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, AI_CUT_PORT: '1' } });
  try {
    commit(root, { op: 'set-verdict', actor: 'editor', args: { vo_line: 'a1-1', verdict: 'reroll' } });
    const replies = [];
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c;
      const lines = buf.split('\n');
      buf = lines.pop();
      replies.push(...lines.filter(Boolean).map((l) => JSON.parse(l)));
    });
    const call = (id, name, args) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { root, ...args } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) + '\n');
    call(1, 'cut_queue', {});
    call(2, 'cut_lint', { final: true });
    call(3, 'cut_diff', { from_rev: 3 });
    const end = Date.now() + 5000;
    while (replies.length < 4 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    const by = Object.fromEntries(replies.map((r) => [r.id, r.result]));
    const names = by[0].tools.map((t) => t.name);
    for (const n of ['cut_queue', 'cut_lint', 'cut_diff']) assert.ok(names.includes(n));
    const data = (id) => JSON.parse(by[id].content[0].text);
    assert.equal(data(1).entries[0].route, 'vo-retake');
    assert.equal(data(2).ok, false);
    assert.deepEqual(data(3).changes.map((c) => c.kind), ['verdict']);
  } finally {
    child.kill();
    removeDir(root);
  }
});
