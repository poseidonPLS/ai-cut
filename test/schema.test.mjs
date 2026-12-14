import assert from 'node:assert/strict';
import test from 'node:test';
import { VERDICTS, parseTime, secondsToFrames, timecode, validate, framesToSeconds } from '../lib/schema.mjs';
import { fixture } from './_helpers.mjs';

const errorsFor = (mutate) => {
  const tl = fixture();
  mutate(tl);
  return validate(tl).errors.join('\n');
};

test('fixture is valid', () => {
  assert.deepEqual(validate(fixture()), { ok: true, errors: [] });
});

test('frame helpers', () => {
  assert.equal(secondsToFrames(3.5, 24), 84);
  assert.equal(framesToSeconds(48, 24), 2);
  assert.equal(timecode(10051, 24), '00:06:58:19');
  assert.equal(parseTime('120', 24), 120);
  assert.equal(parseTime('3.5s', 24), 84);
  assert.throws(() => parseTime('-4', 24), { code: 'E_INVALID' });
  assert.throws(() => parseTime('abc', 24), { code: 'E_INVALID' });
});

test('verdicts', () => {
  assert.deepEqual(VERDICTS, ['', 'approve', 'snip', 'fix', 'reroll', 'reject', 'superseded']);
});

test('missing top-level keys', () => {
  assert.match(errorsFor((tl) => delete tl.slots), /missing top-level keys: slots/);
});

test('wrong schema_version and fps', () => {
  assert.match(errorsFor((tl) => { tl.schema_version = 2; }), /schema_version/);
  assert.match(errorsFor((tl) => { tl.fps = 0; }), /fps/);
});

test('frame fields must be non-negative integers, null allowed', () => {
  assert.match(errorsFor((tl) => { tl.tracks[0].items[0].start_f = 1.5; }), /start_f must be a non-negative integer/);
  assert.match(errorsFor((tl) => { tl.tracks[0].items[0].src_in_f = -1; }), /src_in_f/);
  assert.match(errorsFor((tl) => { tl.markers[0].at_f = '10'; }), /markers\[0\]\.at_f/);
  assert.equal(errorsFor((tl) => { tl.slots['a1-1'].candidates.c1.dur_f = null; }), '');
});

test('duplicate ids across tracks', () => {
  assert.match(errorsFor((tl) => { tl.tracks[2].items[0].id = 'v1_001'; }), /duplicate item id v1_001/);
});

test('unresolved references', () => {
  assert.match(errorsFor((tl) => { tl.tracks[0].items[0].slot = 'nope'; }), /slot "nope" does not exist/);
  assert.match(errorsFor((tl) => { tl.tracks[0].items[0].vo_line = 'nope'; }), /vo_line "nope"/);
  assert.match(errorsFor((tl) => { tl.tracks[2].items[0].line = 'nope'; }), /line "nope"/);
  assert.match(errorsFor((tl) => { tl.tracks[3].items[0].line = 'nope'; }), /line "nope"/);
});

test('GFX may reference an absent slot only with a file', () => {
  assert.match(errorsFor((tl) => delete tl.tracks[1].items[0].file), /slot "5.3-subscribe" does not exist/);
});

test('active must be null or a candidate', () => {
  assert.match(errorsFor((tl) => { tl.slots['a1-1'].active = 'c9'; }), /active "c9"/);
  assert.match(errorsFor((tl) => { tl.vo_lines['a1-1'].active = 'c1'; }), /vo_lines\.a1-1: active/);
  assert.equal(errorsFor((tl) => { tl.slots['a1-1'].active = null; }), '');
});

test('V1 must be sorted and non-overlapping', () => {
  assert.match(errorsFor((tl) => tl.tracks[0].items.reverse()), /V1 not sorted/);
  assert.match(errorsFor((tl) => { tl.tracks[0].items[1].start_f = 40; }), /V1 overlap/);
});

test('illegal verdicts', () => {
  assert.match(errorsFor((tl) => { tl.slots['a1-1'].review.verdict = 'great'; }), /illegal verdict "great"/);
  assert.match(errorsFor((tl) => { tl.vo_lines['a1-1'].review.verdict = 'x'; }), /vo_lines\.a1-1: illegal verdict/);
});

test('ids must be safe: [A-Za-z0-9._-]{1,80}, not "." or ".."', () => {
  assert.match(errorsFor((tl) => { tl.slots['../x'] = tl.slots['a1-1']; }), /slots id "\.\.\/x" is not a safe id/);
  assert.match(errorsFor((tl) => { tl.vo_lines['..'] = tl.vo_lines['a1-1']; }), /vo_lines id "\.\."/);
  assert.match(errorsFor((tl) => { tl.slots['a1-1'].candidates['c 1'] = tl.slots['a1-1'].candidates.c1; }), /candidate id "c 1"/);
  assert.match(errorsFor((tl) => { tl.tracks[0].items[0].id = 'v1/001'; }), /item id "v1\/001"/);
  assert.match(errorsFor((tl) => { tl.tracks[0].id = 'x'.repeat(81); }), /track id/);
  assert.match(errorsFor((tl) => { tl.markers.push({ id: '.', at_f: 1 }); }), /marker id "\."/);
});

test('media paths must be relative, inside the episode', () => {
  const bad = ['/etc/passwd', '~/x.mp4', '../x.mp4', 'a/../../x.mp4', 'a\\b.mp4', 'a\0b.mp4', 'C:/x.mp4'];
  for (const p of bad) {
    assert.match(errorsFor((tl) => { tl.slots['a1-1'].candidates.c1.file = p; }), /file is not a safe relative path/, p);
    assert.match(errorsFor((tl) => { tl.vo_lines['a1-1'].wav = p; }), /wav is not a safe relative path/, p);
    assert.match(errorsFor((tl) => { tl.tracks[1].items[0].file = p; }), /file is not a safe relative path/, p);
    assert.match(errorsFor((tl) => { tl.slots['a1-1'].candidates.c1.provenance.prompt_file = p; }), /prompt_file/, p);
    assert.match(errorsFor((tl) => { tl.slots['a1-1'].candidates.c1.provenance.refs = ['ok.png', p]; }), /refs\[1\]/, p);
  }
  assert.equal(errorsFor((tl) => { tl.slots['a1-1'].candidates.c1.file = 'h3/clips/a..b.mp4'; }), '');
  assert.equal(errorsFor((tl) => { tl.vo_lines['a1-1'].wav = null; }), '');
});
