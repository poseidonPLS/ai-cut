// Cut.app (U4/U5) routes: bin, peaks, thumb, source-plan, log, import-media, the `cut` SSE event, undo `mine`, nle/ index.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
let HAS_FFMPEG = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  HAS_FFMPEG = false;
}

/** 1 s test clip with a tone at h3/clips/b5-4.mp4 (the fixture's b5-4 take) and a 1 s wav. Free, local, ~0.3 s. */
function makeMedia(root) {
  fs.mkdirSync(path.join(root, 'h3', 'clips'), { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-shortest', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', '-y', path.join(root, 'h3', 'clips', 'b5-4.mp4')]);
}

async function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-nle-')));
  const watched = path.join(base, 'watched');
  const root = path.join(watched, 'show', 'ep1');
  fs.mkdirSync(path.join(root, 'edit'), { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(root, 'edit', 'timeline.json'));
  const uiDir = path.join(base, 'ui');
  fs.mkdirSync(path.join(uiDir, 'nle'), { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html>');
  fs.writeFileSync(path.join(uiDir, 'nle', 'index.html'), '<!doctype html><title>nle</title>');
  process.env.FAKE_PREVIEW_LOG = path.join(base, 'calls.log');
  process.env.FAKE_PREVIEW_DELAY_MS = '50';
  const events = [];
  const routes = createCutRoutes({ uiDir, roots: () => [watched], broadcast: (event, data) => events.push({ event, data }), previewCmd: [process.execPath, FAKE], buildDebounceMs: 60_000 });
  const server = http.createServer(async (req, res) => {
    if (await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const buf = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {}
    return { status: res.status, json, buf, headers: res.headers };
  };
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
  return { base, root, events, call, waitFor, close };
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

test('nle/ serves its index.html', withSetup(async ({ call }) => {
  const r = await call('GET', '/cut-ui/nle/');
  assert.equal(r.status, 200);
  assert.match(r.buf.toString('utf8'), /<title>nle<\/title>/);
}));

test('bin lists slots with takes, in-cut ids and narration lines', withSetup(async ({ call, root }) => {
  const r = await call('GET', `/api/cut/bin?${q(root)}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.rev, 3);
  assert.equal(r.json.fps, 24);
  const a12 = r.json.slots.find((s) => s.id === 'a1-2');
  assert.deepEqual(a12.takes.map((t) => t.id), ['c1', 'c2']);
  assert.deepEqual(a12.in_cut, ['v1_002']);
  assert.equal(a12.takes[0].file, 'h3/clips/a1-2.mp4');
  assert.ok(Array.isArray(r.json.vo) && Array.isArray(r.json.music) && Array.isArray(r.json.loose));
  assert.equal((await call('GET', '/api/cut/bin?root=/nope')).status >= 400, true);
}));

test('peaks, thumb and source-plan read real media and refuse paths outside the episode', { skip: !HAS_FFMPEG && 'no ffmpeg' }, withSetup(async ({ call, root, base }) => {
  makeMedia(root);
  const f = encodeURIComponent('h3/clips/b5-4.mp4');
  const p = await call('GET', `/api/cut/peaks?${q(root, `&file=${f}`)}`);
  assert.equal(p.status, 200);
  assert.equal(p.json.has_sound, true);
  assert.equal(p.json.pps, 50);
  assert.ok(p.json.peaks.length >= 45 && p.json.peaks.length <= 55, `about 50 peaks for 1 s, got ${p.json.peaks.length}`);
  assert.ok(Math.max(...p.json.peaks) > 20, 'a 440 Hz tone (ffmpeg sine, 1/8 scale) has level');
  assert.ok(fs.readdirSync(path.join(root, 'edit', 'cut', 'peaks')).length === 1, 'cached under edit/cut/peaks/');

  const t = await call('GET', `/api/cut/thumb?${q(root, `&file=${f}&t=0.5&h=72`)}`);
  assert.equal(t.status, 200);
  assert.equal(t.buf[0], 0xff, 'a JPEG');
  assert.equal(t.buf[1], 0xd8);
  assert.equal((await call('GET', `/api/cut/thumb?${q(root, `&file=${f}&t=abc`)}`)).status, 400);

  const sp = await call('GET', `/api/cut/source-plan?${q(root, `&file=${f}`)}`);
  assert.equal(sp.status, 200);
  assert.equal(sp.json.video.length, 1);
  assert.equal(sp.json.duration_f, 24);

  fs.writeFileSync(path.join(base, 'secret.mp4'), 'x');
  for (const bad of ['../../../secret.mp4', '/etc/hosts', 'edit/timeline.json', '.hidden/x.mp4']) {
    const r = await call('GET', `/api/cut/peaks?${q(root, `&file=${encodeURIComponent(bad)}`)}`);
    assert.ok(r.status >= 400 && r.status < 500, `${bad} refused, got ${r.status}`);
  }
}));

test('log rows carry who, what and a sentence, newest first', withSetup(async ({ call, root }) => {
  commit(root, { op: 'trim', actor: 'claude', args: { id: 'v1_002', out_f: 60 } });
  const r = await call('GET', `/api/cut/log?${q(root, '&limit=5')}`);
  assert.equal(r.status, 200);
  assert.equal(r.json.rev, 4);
  const top = r.json.rows[0];
  assert.deepEqual([top.rev, top.actor, top.op], [4, 'claude', 'trim']);
  assert.ok(top.ids.includes('v1_002'));
  assert.ok(typeof top.sentence === 'string' && top.sentence.length > 3);
  assert.equal((await call('GET', `/api/cut/log?${q(root, '&limit=x')}`)).status, 400);
}));

test('every write broadcasts a `cut` event with a sentence', withSetup(async ({ call, root, waitFor }) => {
  const ok = await call('POST', '/api/cut/op', { root, baseRev: 3, actor: 'claude', op: 'trim', args: { id: 'v1_002', out_f: 60 } });
  assert.equal(ok.status, 200);
  const ev = await waitFor((e) => e.event === 'cut' && e.data.rev === 4);
  assert.equal(ev.data.root, root);
  assert.equal(ev.data.actor, 'claude');
  assert.equal(ev.data.op, 'trim');
  assert.ok(ev.data.ids.includes('v1_002'));
  assert.ok(ev.data.sentence && ev.data.sentence !== 'trim', `a real sentence, got "${ev.data.sentence}"`);
}));

test('undo with mine undoes my newest change past an agent edit; bad mine is refused', withSetup(async ({ call, root }) => {
  const a = await call('POST', '/api/cut/op', { root, baseRev: 3, actor: 'editor', op: 'trim', args: { id: 'v1_002', out_f: 60 } });
  assert.equal(a.status, 200);
  const b = await call('POST', '/api/cut/op', { root, baseRev: 4, actor: 'claude', op: 'track_set', args: { track: 'A_MUS', mute: true } });
  assert.equal(b.status, 200);
  assert.equal((await call('POST', '/api/cut/undo', { root, actor: 'editor', mine: 'yes' })).json.error, 'E_INVALID');
  const u = await call('POST', '/api/cut/undo', { root, baseRev: 5, actor: 'editor', mine: true });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  const tl = load(root);
  assert.equal(tl.tracks[0].items[1].src_out_f, 82, 'my trim is undone');
  assert.equal(tl.tracks.find((t) => t.id === 'A_MUS').mute, true, "the agent's mute stays");
  const again = await call('POST', '/api/cut/undo', { root, actor: 'nobody', mine: true });
  assert.ok(again.status >= 400, 'an actor with nothing to undo gets an error');
}));

test('import-media validates paths and registers new files once', { skip: !HAS_FFMPEG && 'no ffmpeg' }, withSetup(async ({ call, root, base }) => {
  assert.equal((await call('POST', '/api/cut/import-media', { root, paths: [] })).status, 400);
  assert.equal((await call('POST', '/api/cut/import-media', { root, paths: ['relative.mp4'] })).status, 400);
  const src = path.join(base, 'drop');
  fs.mkdirSync(src);
  makeMedia(src);
  const file = path.join(src, 'h3', 'clips', 'b5-4.mp4');
  const missing = path.join(src, 'gone.mp4');
  const r = await call('POST', '/api/cut/import-media', { root, actor: 'editor', paths: [file, missing] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.added, 1, JSON.stringify(r.json));
  assert.equal(r.json.rev, 4);
  assert.deepEqual(r.json.skipped.map((s) => s.why), ['no such file']);
  const tl = load(root);
  assert.ok(Object.values(tl.slots).some((s) => s.candidates[s.active].file === r.json.files[0]));
  const again = await call('POST', '/api/cut/import-media', { root, actor: 'editor', paths: [file] });
  assert.equal(again.json.added, 0, 'the bin already holds it');
  assert.match(again.json.skipped[0].why, /already holds it as edit\/media\/b5-4\.mp4/);
  assert.equal(load(root).rev, 4);
  assert.deepEqual(fs.readdirSync(path.join(root, 'edit', 'media')), ['b5-4.mp4'], 'no second clone');
}));
