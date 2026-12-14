#!/usr/bin/env node
// Stand-in for py/compile.py's P4 view commands in tests (docs/DESIGN.md "P4 contract" section 2): --view [--tiktok]
// [--key-only] and --suggest-shorts, same final JSON line. The key is a digest of the view and the V1 items only.
// FAKE_COMPILE_LOG: append "<args>" per call. FAKE_COMPILE_DELAY_MS: render time (default 100). FAKE_COMPILE_FAIL=1: fail.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name) => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(`--${name}`);
const root = flag('root');
if (process.env.FAKE_COMPILE_LOG) fs.appendFileSync(process.env.FAKE_COMPILE_LOG, `${argv.filter((a) => a !== root).join(' ')}\n`);
const tl = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'timeline.json'), 'utf8'));
const v1 = tl.tracks.find((t) => t.id === 'V1').items;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (has('suggest-shorts') && process.env.FAKE_SUGGEST) {
  console.log(process.env.FAKE_SUGGEST); // a test's own suggest answer (JSON line)
  process.exit(0);
}
if (has('suggest-shorts')) {
  console.log(JSON.stringify({ ok: true, suggestions: [{ id: 's1', shots: [v1[0].slot, v1.at(-1).slot], hook: [['WHY IT MATTERS', 'YELLOW']], end: [['FULL EPISODE', 'WHITE']] }] }));
  process.exit(0);
}

const id = flag('view');
if (!id) {
  // U5: no --view = the full-size master, like compile.py: "[ 0.1s] stage" lines on stdout, error: on stderr
  console.log('[   0.0s] plan: fake');
  await sleep(Number(process.env.FAKE_COMPILE_DELAY_MS ?? 100));
  if (process.env.FAKE_COMPILE_FAIL) {
    process.stderr.write('error: fake master failed\n');
    process.exit(1);
  }
  console.log('[   0.1s] segments 1/1');
  fs.mkdirSync(path.join(root, 'edit', 'cut'), { recursive: true });
  fs.writeFileSync(path.join(root, 'edit', 'cut', 'master.mp4'), Buffer.alloc(2048, 7));
  console.log(`[   0.2s] master: ${path.join(root, 'edit', 'cut', 'master.mp4')}`);
  process.exit(0);
}
const view = tl.views?.[id];
if (!view) {
  console.log(JSON.stringify({ ok: false, error: 'E_NOT_FOUND', message: `no view ${id}` }));
  process.exit(1);
}
const key = crypto.createHash('sha1').update(JSON.stringify([view, v1])).digest('hex').slice(0, 16);
if (has('key-only')) {
  console.log(JSON.stringify({ key }));
  process.exit(0);
}
await sleep(Number(process.env.FAKE_COMPILE_DELAY_MS ?? 100));
if (process.env.FAKE_COMPILE_FAIL) {
  process.stderr.write('ffmpeg said no\n');
  console.log(JSON.stringify({ ok: false, error: 'E_RENDER', message: 'fake render failed' }));
  process.exit(1);
}
const dir = `edit/cut/views/${view.kind}/${id}`;
fs.mkdirSync(path.join(root, dir), { recursive: true });
const files = view.kind === 'short'
  ? { short: `${dir}/${id}.mp4`, preview: `${dir}/${id}-preview.mp4`, ...(has('tiktok') ? { tiktok: `${dir}/${id}-tiktok.mp4` } : {}) }
  : { m4a: `${dir}/${id}.m4a`, wav: `${dir}/${id}.wav` };
for (const f of Object.values(files)) fs.writeFileSync(path.join(root, f), Buffer.alloc(1024, 3));
fs.writeFileSync(path.join(root, dir, 'render.json'), JSON.stringify({ key, rev: tl.rev, files, built_at: new Date().toISOString() }));
process.stderr.write('render 1/1\n');
console.log(JSON.stringify({ ok: true, view: id, kind: view.kind, key, files, dur_s: 15 }));
