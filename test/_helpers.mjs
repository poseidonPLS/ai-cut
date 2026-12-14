import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/ops.mjs';

export const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mini.timeline.json');

export const fixture = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));

/** A temp episode dir holding a copy of the fixture at edit/timeline.json. */
export function tempEpisode() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-test-'));
  fs.mkdirSync(path.join(root, 'edit'));
  fs.copyFileSync(FIXTURE, path.join(root, 'edit', 'timeline.json'));
  return root;
}

export const removeDir = (root) => fs.rmSync(root, { recursive: true, force: true });

export const item = (tl, id) => tl.tracks.flatMap((t) => t.items).find((i) => i.id === id);

/** Apply an op, check the input was not mutated and the inverse restores it. Returns the new timeline. */
export function applyAndInvert(tl, op) {
  const snapshot = structuredClone(tl);
  const { timeline, inverse } = apply(tl, op);
  assert.deepEqual(tl, snapshot, 'input must not be mutated');
  assert.deepEqual(apply(timeline, inverse).timeline, tl, `inverse of ${op.op} must restore the original`);
  return timeline;
}

export const codeOf = (code) => (e) => e.code === code;
