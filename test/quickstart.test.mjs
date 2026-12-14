// The README quick start, end to end: generated media -> ai-cut new -> edits -> lint -> compile -> a playable MP4.
// Skips without ffmpeg. About 5 s.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'examples', 'quickstart.sh');
let HAS_FFMPEG = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  HAS_FFMPEG = false;
}

test('quick start compiles a playable master', { skip: !HAS_FFMPEG && 'no ffmpeg' }, () => {
  const ep = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-qs-'));
  try {
    const run = spawnSync('bash', [SCRIPT, ep], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1' } });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(run.stdout, /0 errors/);
    const master = path.join(ep, 'edit', 'cut', 'master.mp4');
    assert.ok(fs.existsSync(master));
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height',
      '-of', 'json', master], { encoding: 'utf8' }));
    assert.deepEqual(probe.streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
    assert.equal(probe.streams.find((s) => s.codec_type === 'video').width, 1280);
    assert.ok(Math.abs(Number(probe.format.duration) - 10.5) < 0.1, `duration ${probe.format.duration}`);
    execFileSync('ffmpeg', ['-v', 'error', '-i', master, '-f', 'null', '-']); // decodes start to end
  } finally {
    fs.rmSync(ep, { recursive: true, force: true });
  }
});
