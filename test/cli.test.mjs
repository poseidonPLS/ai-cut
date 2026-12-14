import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from '../lib/store.mjs';
import { removeDir, tempEpisode } from './_helpers.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');

function cli(root, ...args) {
  const run = spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1' } });
  return { code: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
}

const withRoot = (fn) => () => {
  const root = tempEpisode();
  try {
    fn(root);
  } finally {
    removeDir(root);
  }
};

test('help lists commands', () => {
  const run = spawnSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.match(run.stdout, /trim <item>/);
});

test('show and ls read the fixture', withRoot((root) => {
  const show = cli(root, 'show');
  assert.equal(show.code, 0);
  assert.match(show.out, /Mini Episode.*24 fps.*rev 3/);
  assert.match(show.out, /V1 5, G1 1, CAP 6, A_VO 5, A_MUS 1/);
  assert.match(show.out, /locked: 1/);
  const ls = cli(root, 'ls').out.split('\n');
  assert.equal(ls.length, 5);
  assert.match(ls[3], /^v1_004 b5-3 00:00:09:00 3\.38s h3\/clips\/b5-3\.mp4 x1\.2 - LOCK$/);
  assert.equal(JSON.parse(cli(root, 'ls', '--json').out).length, 5);
}));

test('trim, pick, verdict, comment accept frames and seconds', withRoot((root) => {
  assert.equal(cli(root, 'trim', 'v1_002', '--in', '12', '--out', '3.5s', '--actor', 'editor').code, 0);
  assert.deepEqual([load(root).tracks[0].items[1].src_in_f, load(root).tracks[0].items[1].src_out_f], [12, 84]);
  assert.equal(cli(root, 'pick', 'a1-2', 'c2').code, 0);
  assert.equal(load(root).slots['a1-2'].active, 'c2');
  assert.equal(cli(root, 'verdict', 'a1-2', 'reroll', '--note', 'drift').code, 0);
  assert.equal(load(root).slots['a1-2'].review.note, 'drift');
  assert.equal(cli(root, 'comment', 'b5-3', 'looks good', '--at-f', '5').code, 0);
  assert.equal(load(root).slots['b5-3'].comments[0].at_f, 5);
  assert.equal(cli(root, 'add-candidate', 'a1-1', '--file', 'h3/x.mp4', '--kind', 'H3', '--id', 'c9').code, 0);
  assert.equal(cli(root, 'marker', 'add', '--at-f', '2s', '--label', 'hi').code, 0);
  assert.equal(load(root).markers[1].at_f, 48);
  assert.equal(cli(root, 'lock', 'a1-1').code, 0);
}));

test('log, changed and since-actor', withRoot((root) => {
  cli(root, 'verdict', 'a1-2', 'approve', '--actor', 'editor');
  cli(root, 'trim', 'v1_002', '--out', '60', '--actor', 'agent');
  const log = cli(root, 'log').out.split('\n');
  assert.equal(log.length, 2);
  assert.match(log[1], /^#2 r5 agent trim/);
  assert.equal(cli(root, 'log', '--since-actor', 'editor').out.split('\n').length, 1);
  assert.equal(cli(root, 'log', '--since-rev', '4').out.split('\n').length, 1);
  const changed = JSON.parse(cli(root, 'changed', '--since-rev', '3', '--json').out);
  assert.ok(['a1-2', 'v1_002', 'v1_003', 'cap_004'].every((id) => changed.includes(id)));
}));

test('get returns item, slot and vo line', withRoot((root) => {
  const got = JSON.parse(cli(root, 'get', 'b5-3').out);
  assert.equal(got.slot.locked, true);
  assert.equal(got.vo_line.text, 'Subscribe.');
  assert.equal(JSON.parse(cli(root, 'get', 'v1_001').out).item.slot, 'a1-1');
}));

test('undo restores and validate passes', withRoot((root) => {
  cli(root, 'trim', 'v1_002', '--out', '60');
  assert.equal(cli(root, 'undo').code, 0);
  assert.equal(load(root).tracks[0].items[1].src_out_f, 82);
  assert.equal(cli(root, 'validate').out, 'ok');
  assert.equal(JSON.parse(cli(root, 'redo', '--json').out).op, 'redo');
}));

test('failures exit 1 with one stderr line', withRoot((root) => {
  const locked = cli(root, 'remove', 'v1_004');
  assert.equal(locked.code, 1);
  assert.match(locked.err, /^ai-cut: E_LOCKED: /);
  assert.equal(locked.err.split('\n').length, 1);
  assert.equal(cli(root, 'verdict', 'a1-2', 'meh').code, 1);
  assert.equal(cli(root, 'get', 'nope').code, 1);
  assert.equal(cli(root, 'bogus').code, 1);
  assert.equal(cli(root, 'trim', 'v1_002', '--in', 'x').code, 1);
  const conflict = cli(root, 'lock', 'a1-1', '--base-rev', '1');
  assert.equal(conflict.code, 1);
  assert.match(conflict.err, /E_CONFLICT/);
}));

test('add-candidate --has-audio and undo --base-rev', withRoot((root) => {
  assert.equal(cli(root, 'add-candidate', 'a1-1', '--file', 'x.mp4', '--has-audio', 'false').code, 0);
  assert.equal(load(root).slots['a1-1'].candidates.c2.has_audio, false);
  assert.equal(cli(root, 'add-candidate', 'a1-1', '--file', 'y.mp4', '--has-audio', 'maybe').code, 1);
  assert.equal(cli(root, 'add-candidate', 'a1-1', '--file', 'z.mp4').code, 0);
  assert.equal(load(root).slots['a1-1'].candidates.c3.has_audio, null);
  const stale = cli(root, 'undo', '--base-rev', '1');
  assert.equal(stale.code, 1);
  assert.match(stale.err, /E_CONFLICT/);
  assert.equal(cli(root, 'undo', '--base-rev', '5').code, 0);
  const help = spawnSync(process.execPath, [CLI, 'help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /--has-audio/);
  assert.match(help, /VO lines are addressed with --vo/);
}));

// ---- daemon forwarding (async spawn: the fake daemon lives in this process) ----

import { execFile } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';

function cliAsync(root, port, ...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: String(port) } }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, out: stdout.trim(), err: stderr.trim() }),
    );
  });
}

/** A fake daemon: health answers `healthStatus`, cut routes record bodies. */
async function fakeDaemon({ healthStatus = 200, opStatus = 200, opBody = { ok: true, rev: 99, seq: 7, ids: ['a1-1'] } } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
      seen.push({ method: req.method, url: req.url, body, cookie: req.headers.cookie });
      if (req.url === '/api/health') {
        res.writeHead(healthStatus, { 'content-type': 'application/json' });
        return res.end('{"ok":true}');
      }
      res.writeHead(opStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify(opBody));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, close: () => new Promise((r) => server.close(r)) };
}

const withRootAsync = (fn) => async () => {
  const root = tempEpisode();
  try {
    await fn(root);
  } finally {
    removeDir(root);
  }
};

test('writes go to the daemon when its health answers', withRootAsync(async (root) => {
  const d = await fakeDaemon();
  try {
    const before = fs.readFileSync(`${root}/edit/timeline.json`, 'utf8');
    const res = await cliAsync(root, d.port, 'lock', 'a1-1', '--actor', 'claude', '--base-rev', '3');
    assert.equal(res.code, 0);
    assert.equal(res.out, 'rev 99 seq 7: lock a1-1');
    const op = d.seen.find((s) => s.url === '/api/cut/op');
    assert.deepEqual(op.body, { root, baseRev: 3, actor: 'claude', op: 'lock', args: { slot: 'a1-1' } });
    assert.equal(fs.readFileSync(`${root}/edit/timeline.json`, 'utf8'), before, 'nothing written locally');
    const undoRes = await cliAsync(root, d.port, 'undo', '--json');
    assert.equal(JSON.parse(undoRes.out).rev, 99);
    assert.equal(d.seen.at(-1).url, '/api/cut/undo');
  } finally {
    await d.close();
  }
}));

test('daemon errors keep their code; E_ROOT and a daemon without cut routes fall back to the lockfile', withRootAsync(async (root) => {
  const conflict = await fakeDaemon({ opStatus: 409, opBody: { error: 'E_CONFLICT', rev: 12, message: 'stale' } });
  try {
    const res = await cliAsync(root, conflict.port, 'lock', 'a1-1');
    assert.equal(res.code, 1);
    assert.match(res.err, /^ai-cut: E_CONFLICT: stale$/);
  } finally {
    await conflict.close();
  }
  const outside = await fakeDaemon({ opStatus: 403, opBody: { error: 'E_ROOT', message: 'not watched' } });
  try {
    assert.equal((await cliAsync(root, outside.port, 'lock', 'a1-1')).out, 'rev 4 seq 1: lock a1-1');
  } finally {
    await outside.close();
  }
  assert.equal(load(root).slots['a1-1'].locked, true);
}));

test('falls back to the lockfile when health does not answer; --local skips the daemon', withRootAsync(async (root) => {
  const sick = await fakeDaemon({ healthStatus: 500 });
  try {
    assert.equal((await cliAsync(root, sick.port, 'lock', 'a1-1')).out, 'rev 4 seq 1: lock a1-1');
    assert.ok(!sick.seen.some((s) => s.url.startsWith('/api/cut')));
  } finally {
    await sick.close();
  }
  const up = await fakeDaemon();
  try {
    assert.equal((await cliAsync(root, up.port, 'unlock', 'a1-1', '--local')).out, 'rev 5 seq 2: unlock a1-1');
    assert.equal(up.seen.length, 0, '--local does not even ask for health');
  } finally {
    await up.close();
  }
  assert.equal((await cliAsync(root, 1, 'undo')).out, 'rev 6 seq 3: undo');
}));

test('preview commands are thin calls to the preview command', withRootAsync(async (root) => {
  const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-preview.mjs');
  const env = { ...process.env, AI_CUT_PORT: '1', AI_CUT_PREVIEW_CMD: JSON.stringify([process.execPath, fake]), FAKE_PREVIEW_DELAY_MS: '0' };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--root', root, '--json'], { encoding: 'utf8', env });
  assert.equal(JSON.parse(run('preview', 'status').stdout).built, false);
  const built = run('preview');
  assert.equal(built.status, 0);
  assert.equal(JSON.parse(built.stdout).items.length, 5);
  assert.equal(JSON.parse(run('preview', 'status').stdout).stale, false);
  assert.equal(JSON.parse(run('snippet', 'a1-2', 'c2').stdout).file, 'edit/cut/preview/snippet/a1-2-c2.mp4');
  assert.equal(JSON.parse(run('hd', 'v1_001').stdout).dur_f, 48);
  assert.equal(JSON.parse(run('still', '2s').stdout).frame, 48);
  assert.equal(run('preview', 'nope').status, 1);
}));

test('daemonUp() result is cached for at most the cache window, then asked again', async () => {
  const { daemonUp } = await import('../lib/client.mjs');
  let hits = 0;
  let status = 200;
  const server = http.createServer((req, res) => {
    hits++;
    res.writeHead(status);
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const saved = [process.env.AI_CUT_PORT, process.env.AI_CUT_UP_CACHE_MS];
  process.env.AI_CUT_PORT = String(server.address().port);
  process.env.AI_CUT_UP_CACHE_MS = '200';
  try {
    await new Promise((r) => setTimeout(r, 250)); // let any earlier cached answer expire
    assert.equal(await daemonUp(), true);
    status = 500;
    assert.equal(await daemonUp(), true, 'cached');
    assert.equal(hits, 1);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await daemonUp(), false, 'asked again after the window');
    assert.equal(hits, 2);
    process.env.AI_CUT_UP_CACHE_MS = '999999';
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await daemonUp(), false);
  } finally {
    for (const [k, v] of [['AI_CUT_PORT', saved[0]], ['AI_CUT_UP_CACHE_MS', saved[1]]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise((r) => server.close(r));
  }
});
