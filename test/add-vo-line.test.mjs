// add-vo-line (9 Dec 2026: a beat added to a finished cut needed a hand-built version file + version restore) and
// trim on items off V1 (captions, music: a caption's length and a music bed could not be changed without remove + insert).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply } from '../lib/ops.mjs';
import { validate } from '../lib/schema.mjs';
import { applyAndInvert, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const run = (tl, op, args) => applyAndInvert(tl, { op, args });
const sane = (tl) => assert.deepEqual(validate(tl), { ok: true, errors: [] });
const track = (tl, id) => tl.tracks.find((t) => t.id === id);

/** The fixture with line b5-4 taken out (its VO item, caption and the V1 link), so v1_005 has no narration. */
function withoutB54() {
  const tl = fixture();
  delete tl.vo_lines['b5-4'];
  track(tl, 'A_VO').items = track(tl, 'A_VO').items.filter((i) => i.id !== 'vo_005');
  track(tl, 'CAP').items = track(tl, 'CAP').items.filter((i) => i.id !== 'cap_006');
  delete item(tl, 'v1_005').vo_line;
  sane(tl);
  return tl;
}

const NEW = { id: 'b5-4b', file: 'vo/lines/b5-4b.wav', text: 'A new line.', voice: 'Narrator', at_f: 300, dur_f: 40, slot: 'v1_005' };

test('add-vo-line writes the line, its VO item, captions and the V1 link; undo is exact', () => {
  const caps = [{ off_f: 0, dur_f: 20, zh: '新的一句', en: 'A new' }, { at_f: 322, dur_f: 15, en: 'line.' }];
  const tl = run(withoutB54(), 'add-vo-line', { ...NEW, captions: caps });
  assert.deepEqual(tl.vo_lines['b5-4b'], { speaker: 'VO', voice: 'Narrator', text: 'A new line.', wav: 'vo/lines/b5-4b.wav', dur_f: 40, candidates: {}, active: null, review: { verdict: '' }, locked: false });
  assert.deepEqual(item(tl, 'vo_b54b'), { id: 'vo_b54b', line: 'b5-4b', start_f: 300, dur_f: 40, gain: 1 });
  assert.deepEqual(item(tl, 'cap_b54b_1'), { id: 'cap_b54b_1', line: 'b5-4b', start_f: 300, dur_f: 20, zh: '新的一句', en: 'A new', en_dub: 'A new', pos: 'bottom' });
  assert.deepEqual([item(tl, 'cap_b54b_2').start_f, item(tl, 'cap_b54b_2').zh], [322, undefined]);
  assert.equal(item(tl, 'v1_005').vo_line, 'b5-4b');
  const vo = track(tl, 'A_VO').items.map((i) => i.start_f);
  assert.deepEqual(vo, [...vo].sort((a, b) => a - b), 'VO track stays in time order');
  sane(tl);
});

test('add-vo-line by slot name, no captions, no voice; slot is optional', () => {
  let tl = run(withoutB54(), 'add-vo-line', { ...NEW, voice: undefined, slot: 'b5-4' });
  assert.equal(item(tl, 'v1_005').vo_line, 'b5-4b');
  assert.equal('voice' in tl.vo_lines['b5-4b'], false);
  tl = run(withoutB54(), 'add-vo-line', { ...NEW, slot: undefined });
  assert.equal(item(tl, 'v1_005').vo_line, undefined);
  assert.equal(item(tl, 'vo_b54b').start_f, 300);
});

test('add-vo-line refusals: existing line, linked clip, unknown clip, bad captions, no room', () => {
  const tl = withoutB54();
  const no = (args, re) => assert.throws(() => apply(tl, { op: 'add-vo-line', args: { ...NEW, ...args } }), re);
  no({ id: 'a2-1' }, /already exists/);
  no({ slot: 'v1_004' }, /already belongs to vo line b5-3/);
  no({ slot: 'v1_999' }, /no V1 clip/);
  no({ text: ' ' }, /needs args.text/);
  no({ file: '../x.wav' }, /E_INVALID|relative/);
  no({ dur_f: 0 }, /dur_f/);
  no({ captions: [{ dur_f: 5, en: 'x' }] }, /exactly one of off_f/);
  no({ captions: [{ off_f: 0, dur_f: 5 }] }, /zh or en/);
  no({ captions: [{ off_f: 0, dur_f: 5, en: 'x', colour: 'red' }] }, /unknown field/);
  no({ captions: [{ id: 'cap_001', off_f: 0, dur_f: 5, en: 'x' }] }, /cap_001 already exists/);
  no({ item_id: 'vo_001' }, /vo_001 already exists/);
  no({ bogus: 1 }, /unknown arg/);
  no({ at_f: 340, dur_f: 200 }, (e) => e.code === 'E_NO_ROOM');
  const locked = withoutB54();
  locked.slots['b5-4'].locked = true;
  assert.throws(() => apply(locked, { op: 'add-vo-line', args: NEW }), (e) => e.code === 'E_LOCKED');
});

test('trim a caption: --dur sets its length, --start moves its start (end kept); it stays put after later ops', () => {
  let tl = run(fixture(), 'trim', { id: 'cap_002', dur_f: 20 });
  assert.deepEqual([item(tl, 'cap_002').start_f, item(tl, 'cap_002').dur_f], [48, 20]);
  tl = run(tl, 'trim', { id: 'cap_002', start_f: 52 });
  assert.deepEqual([item(tl, 'cap_002').start_f, item(tl, 'cap_002').dur_f], [52, 16]);
  tl = run(tl, 'trim', { id: 'cap_002', end_f: 70 });
  assert.equal(item(tl, 'cap_002').dur_f, 18);
  tl = run(tl, 'add-marker', { at_f: 3, label: 'x' });
  assert.equal(item(tl, 'cap_002').start_f, 52);
  sane(tl);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'cap_002', dur_f: 40 } }), /run into cap_003/);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'cap_002', in_f: 3 } }), /no file to trim into/);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'cap_002' } }), /needs a new start, end or length/);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'cap_002', dur_f: 5, end_f: 60 } }), /not both/);
});

test('trim a music bed: --out / --dur lengthen or shorten it, --in moves the start with the file', () => {
  let tl = run(fixture(), 'trim', { id: 'mus_a', out_f: 300 });
  assert.deepEqual([item(tl, 'mus_a').start_f, item(tl, 'mus_a').dur_f], [0, 300]);
  tl = run(tl, 'trim', { id: 'mus_a', dur_f: 400 });
  assert.equal(item(tl, 'mus_a').dur_f, 400);
  tl = run(tl, 'trim', { id: 'mus_a', in_f: 24 });
  assert.deepEqual([item(tl, 'mus_a').start_f, item(tl, 'mus_a').dur_f, item(tl, 'mus_a').in_f], [24, 376, 24]);
  sane(tl);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'mus_a', hold_f: 3 } }), /frozen frame/);
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'v1_001', end_f: 30 } }), /is on V1/);
});

// ---- CLI ----

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const cli = (root, ...args) => spawnSync(process.execPath, [CLI, ...args, '--root', root, '--local'], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1' } });

/** A silent 16-bit mono WAV of `secs` seconds. */
function writeWav(file, secs, rate = 8000) {
  const n = Math.round(secs * rate);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, b);
}

test('CLI add-vo-line reads the WAV length, takes captions in seconds, refuses an existing id; trim refuses a bed past its file', () => {
  const root = tempEpisode();
  try {
    const tlPath = path.join(root, 'edit', 'timeline.json');
    fs.writeFileSync(tlPath, JSON.stringify(withoutB54(), null, 1));
    writeWav(path.join(root, 'vo', 'lines', 'b5-4b.wav'), 1.5); // 36 frames at 24 fps
    const ok = cli(root, 'add-vo-line', 'b5-4b', '--file', 'vo/lines/b5-4b.wav', '--text', 'A new line.', '--voice', 'Narrator', '--at', '300', '--slot', 'b5-4',
      '--captions', '[{"off_f":"0.5s","dur_f":"1s","en":"new"}]');
    assert.equal(ok.status, 0, ok.stderr);
    const tl = JSON.parse(fs.readFileSync(tlPath, 'utf8'));
    assert.equal(tl.vo_lines['b5-4b'].dur_f, 36);
    assert.deepEqual([item(tl, 'cap_b54b_1').start_f, item(tl, 'cap_b54b_1').dur_f], [312, 24]);
    assert.equal(item(tl, 'v1_005').vo_line, 'b5-4b');
    const again = cli(root, 'add-vo-line', 'b5-4b', '--file', 'vo/lines/b5-4b.wav', '--text', 'x', '--at', '300');
    assert.notEqual(again.status, 0);
    assert.match(again.stderr, /already exists/);
    assert.equal(cli(root, 'undo').status, 0);
    assert.equal(JSON.parse(fs.readFileSync(tlPath, 'utf8')).vo_lines['b5-4b'], undefined);
    writeWav(path.join(root, 'audio', 'bed-a.wav'), 15); // 360 frames; mus_a is 357
    const long = cli(root, 'trim', 'mus_a', '--dur', '400');
    assert.notEqual(long.status, 0);
    assert.match(long.stderr, /only 360 frames/);
    assert.equal(cli(root, 'trim', 'mus_a', '--out', '360').status, 0);
    assert.equal(item(JSON.parse(fs.readFileSync(tlPath, 'utf8')), 'mus_a').dur_f, 360);
    assert.equal(cli(root, 'trim', 'cap_002', '--dur', '0.5s').status, 0);
    assert.equal(item(JSON.parse(fs.readFileSync(tlPath, 'utf8')), 'cap_002').dur_f, 12);
  } finally {
    removeDir(root);
  }
});
