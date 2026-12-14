#!/usr/bin/env node
// Stand-in for py/preview.py in tests: same commands and stdout JSON as the docs/DESIGN.md contract.
// FAKE_PREVIEW_LOG: append one line per call ("<command> <root>"). FAKE_PREVIEW_DELAY_MS: build time (default 150).
// hd only: FAKE_PREVIEW_HD_DELAY_MS, FAKE_PREVIEW_HD_FILE (print this path), FAKE_PREVIEW_GRANDCHILD (pid file).

import fs from 'node:fs';
import path from 'node:path';

const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith('--')) continue;
  const eq = rest[i].indexOf('=');
  if (eq > 0) {
    flags[rest[i].slice(2, eq)] = rest[i].slice(eq + 1); // --flag=value, as argparse takes it
    continue;
  }
  const key = rest[i].slice(2);
  if (rest[i + 1] === undefined || rest[i + 1].startsWith('--')) flags[key] = true;
  else flags[key] = rest[++i];
}
const root = flags.root;
const dir = path.join(root, 'edit', 'cut', 'preview');
if (process.env.FAKE_PREVIEW_LOG) fs.appendFileSync(process.env.FAKE_PREVIEW_LOG, `${cmd} ${root}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (rel, data) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), data);
  return rel;
};

const tl = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'timeline.json'), 'utf8'));
const v1 = tl.tracks.find((t) => t.id === 'V1').items;

switch (cmd) {
  case 'build': {
    const delay = Number(process.env.FAKE_PREVIEW_DELAY_MS ?? 150);
    for (let i = 1; i <= v1.length; i++) {
      process.stderr.write(`segment ${i}/${v1.length}\n`);
      await sleep(delay / v1.length);
    }
    write('edit/cut/preview/preview.mp4', Buffer.alloc(4096, 7));
    const manifest = {
      rev: tl.rev, fps: tl.fps, total_f: 357, file: 'edit/cut/preview/preview.mp4', audio_key: 'a', built_at: new Date().toISOString(),
      items: v1.map((i) => ({ id: i.id, slot: i.slot, start_f: i.start_f, dur_f: i.dur_f, key: `k${i.id}`, thumb: `edit/cut/preview/thumbs/${i.id}.jpg` })),
      warnings: [],
    };
    write('edit/cut/preview/manifest.json', JSON.stringify(manifest));
    console.log(JSON.stringify(manifest));
    break;
  }
  case 'status': {
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    } catch {}
    const stale = !manifest || manifest.rev !== tl.rev;
    console.log(JSON.stringify({ built: Boolean(manifest), stale, stale_items: stale ? v1.map((i) => i.id) : [], manifest }));
    break;
  }
  case 'snippet': {
    if (!Object.hasOwn(tl.slots, flags.slot) && !Object.hasOwn(tl.vo_lines, flags.slot)) {
      process.stderr.write(`error: no slot ${flags.slot}\n`);
      console.log(JSON.stringify({ error: 'E_NOT_FOUND', message: `no slot ${flags.slot}` }));
      process.exit(1);
    }
    const file = write(`edit/cut/preview/snippet/${flags.slot}-${flags.cand}${flags.vo ? '-vo' : ''}.mp4`, Buffer.alloc(2048, 1));
    console.log(JSON.stringify({ file, lead_f: 36, dur_f: 72, tail_f: 36, delta_f: 0 }));
    break;
  }
  case 'hd': {
    // test knobs: a grandchild whose pid is written to a file (process-group kill), a delay, a forced output path
    if (process.env.FAKE_PREVIEW_GRANDCHILD) {
      const { spawn } = await import('node:child_process');
      const g = spawn('sleep', ['30'], { stdio: 'ignore' });
      fs.writeFileSync(process.env.FAKE_PREVIEW_GRANDCHILD, String(g.pid));
    }
    if (process.env.FAKE_PREVIEW_HD_DELAY_MS) await sleep(Number(process.env.FAKE_PREVIEW_HD_DELAY_MS));
    if (process.env.FAKE_PREVIEW_HD_FILE) {
      console.log(JSON.stringify({ file: process.env.FAKE_PREVIEW_HD_FILE, dur_f: 48 }));
      break;
    }
    const file = write(`edit/cut/preview/hd/${flags.item}.mp4`, Buffer.alloc(2048, 2));
    console.log(JSON.stringify({ file, dur_f: 48 }));
    break;
  }
  case 'still': {
    const file = write(`edit/cut/preview/still/f${flags.frame}.jpg`, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    console.log(JSON.stringify({ file, frame: Number(flags.frame) }));
    break;
  }
  case 'fail':
  default:
    process.stderr.write(`unknown command ${cmd}\n`);
    process.exit(2);
}
