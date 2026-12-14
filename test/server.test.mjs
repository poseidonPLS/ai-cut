// ai-cut serve (server.mjs): health, pages, the write guard, and a CLI write that goes through the daemon.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { load } from '../lib/store.mjs';
import { item, removeDir, tempEpisode } from './_helpers.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');

async function withServer(fn) {
  const root = tempEpisode();
  const srv = await startServer({ roots: [path.dirname(root)], port: 0, log: () => {} });
  try {
    await fn({ root: fs.realpathSync(root), base: `http://127.0.0.1:${srv.port}`, port: srv.port });
  } finally {
    await srv.close();
    removeDir(root);
  }
}

test('serve: health, redirects and the two pages', () =>
  withServer(async ({ base }) => {
    const h = await (await fetch(`${base}/api/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.name, 'ai-cut');
    const home = await fetch(`${base}/`, { redirect: 'manual' });
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/cut-ui/nle/');
    const nle = await fetch(`${base}/cut-ui/nle/`);
    assert.equal(nle.status, 200);
    assert.match(await nle.text(), /<html/i);
    const dir = await fetch(`${base}/director`, { redirect: 'manual' });
    assert.equal(dir.status, 302);
    const page = await fetch(`${base}/cut-ui/director.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /director\.js/);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  }));

test('serve: writes from a foreign origin are refused', () =>
  withServer(async ({ base, root }) => {
    const res = await fetch(`${base}/api/cut/undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ root }),
    });
    assert.equal(res.status, 403);
  }));

test('serve: the CLI writes through the running daemon', () =>
  withServer(async ({ root, port, base }) => {
    // the daemon announces every write it makes on /api/events: proof the CLI did not fall back to the lockfile
    const before = load(root);
    const ac = new AbortController();
    const events = await fetch(`${base}/api/events`, { signal: ac.signal });
    const reader = events.body.getReader();
    let seen = '';
    const sawCut = (async () => {
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return false;
        seen += dec.decode(value);
        if (/event: cut\b/.test(seen)) return true;
      }
    })().catch(() => false);
    const out = await new Promise((resolve, reject) =>
      execFile(process.execPath, [CLI, 'trim', 'v1_002', '--out', '50', '--root', root, '--actor', 'agent'],
        { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: String(port) } },
        (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout))));
    assert.match(out, /rev \d+/);
    const after = load(root);
    assert.equal(after.rev, before.rev + 1);
    assert.notEqual(item(after, 'v1_002').dur_f, item(before, 'v1_002').dur_f);
    const got = await Promise.race([sawCut, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
    ac.abort();
    assert.equal(got, true, `no cut event from the daemon; saw: ${seen.slice(0, 300)}`);
  }));
