// Shared set-up for the P3 graphics tests: a temp episode with a kit A and a kit B fixture comp on V1.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome } from '../gfx/chrome.mjs';
import { FIXTURE } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GFX_FIX = path.join(HERE, 'fixtures', 'gfx');

/** Why Chrome tests cannot run here, or null. */
export function chromeMissing() {
  const found = findChrome();
  if (found && fs.existsSync(found.exe)) return null;
  return `no headless Chrome (${found ? `${found.exe} is missing` : 'none in ~/.cache/hyperframes or /Applications'}): skipping Chrome tests`;
}

const slotOf = (file, medium) => ({
  kind: 'video', chapter: 'gfx', medium, active: 'c1', locked: false,
  review: { verdict: '', tags: [], note: '', marks: [], marks_at_f: null }, comments: [],
  candidates: { c1: { file, kind: 'MOGRAPH', dur_f: 48, has_audio: false, provenance: { engine: 'code', licence: 'own-generated', credit: null } } },
});
const v1 = (id, slot, start) => ({ id, slot, start_f: start, dur_f: 48, src_in_f: 0, src_out_f: 48, speed: 1, hold_f: 0, transition: 'cut', audio: { enabled: false, gain: 1 } });

/** A temp episode: gx-a (kit A) and gx-b (kit B) on V1, 48 f each at 24 fps, with 2 s stand-in takes. */
export function gfxEpisode(base = null) {
  const root = base ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-gfx-')));
  const tl = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  tl.vo_lines = {};
  tl.slots = { 'gx-a': slotOf('mograph/out/scenes/gx-a.mp4', 'GFX'), 'gx-b': slotOf('mograph/out/scenes/gx-b.mp4', 'GFX') };
  for (const t of tl.tracks) t.items = [];
  tl.tracks.find((t) => t.id === 'V1').items = [v1('v1_a', 'gx-a', 0), v1('v1_b', 'gx-b', 48)];
  tl.markers = [];
  tl.rev = 0;
  delete tl.legacy;
  fs.mkdirSync(path.join(root, 'edit'), { recursive: true });
  fs.writeFileSync(path.join(root, 'edit', 'timeline.json'), JSON.stringify(tl, null, 1));
  fs.cpSync(path.join(GFX_FIX, 'kit-a'), path.join(root, 'mograph', 'a', 'build', 'gx-a'), { recursive: true });
  fs.cpSync(path.join(GFX_FIX, 'kit-b'), path.join(root, 'mograph', 'b', 'build', 'gx-b'), { recursive: true });
  const out = path.join(root, 'mograph', 'out', 'scenes');
  fs.mkdirSync(out, { recursive: true });
  for (const s of ['gx-a', 'gx-b']) {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=2', '-pix_fmt', 'yuv420p', path.join(out, `${s}.mp4`)]);
    if (r.status !== 0) throw new Error(`ffmpeg stand-in failed: ${r.stderr}`);
  }
  return root;
}

/** True when the process is alive. */
export const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
