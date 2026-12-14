// VO re-timing (docs/DESIGN.md "VO re-timing contract", 7 Dec 2026): lines never collide, a line with no room waits
// (late_f), an edit that leaves no room at all is refused (E_NO_ROOM).
//
// Fixture at 24 fps, MIN_GAP_F = 4. Shots / narration (start..end):
//   v1_001 a1-1 0..48    vo_001 0..40     cap_001 0..40
//   v1_002 a1-2 48..120  vo_002 48..98    cap_002 48..78, cap_003 80..110
//   v1_003 a2-1 120..216 vo_003 120..190  cap_004 120..210   (speed 2, src 0..192)
//   v1_004 b5-3 216..297 vo_004 216..276  cap_005 216..297   (slot locked)
//   v1_005 b5-4 297..357 vo_005 297..337  cap_006 297..357   (hold 6, src 5..59)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { diff } from '../lib/diff.mjs';
import { lint } from '../lib/lint.mjs';
import { apply, trimRangeOf, voFloor } from '../lib/ops.mjs';
import { createCutRoutes } from '../lib/routes.mjs';
import { validate } from '../lib/schema.mjs';
import { commit, load, readLog, serialize, undo } from '../lib/store.mjs';
import { settleVo } from '../lib/vo.mjs';
import { trimRange } from '../ui/strip.js';
import { FIXTURE, applyAndInvert, codeOf, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'cli.mjs');
const track = (tl, id) => tl.tracks.find((t) => t.id === id);
const at = (tl, id) => [item(tl, id).start_f, item(tl, id).late_f ?? 0];

/** applyAndInvert plus a byte-level check of the undo; returns {tl, vo_moved}. */
function run(tl, op) {
  const out = applyAndInvert(tl, op);
  const r = apply(tl, op);
  assert.equal(serialize(apply(r.timeline, r.inverse).timeline), serialize(tl), 'undo is byte-identical');
  return { tl: out, vo_moved: r.vo_moved };
}

/** Line a2-1 loses its VO item: v1_003 (sound on, captions cap_004) becomes a talking clip. */
function withTalkingClip() {
  const tl = fixture();
  track(tl, 'A_VO').items = track(tl, 'A_VO').items.filter((i) => i.id !== 'vo_003');
  return tl;
}

test('settle is a strict no-op on the import fixture: direct call, no-change ops, apply of every no-timing op', () => {
  const raw = fs.readFileSync(FIXTURE, 'utf8');
  const tl = JSON.parse(raw);
  const c = structuredClone(tl);
  assert.deepEqual(settleVo(c, tl), []);
  assert.equal(serialize(c), raw);
  for (const op of [
    { op: 'trim', args: { id: 'v1_002' } },
    { op: 'set-speed', args: { id: 'v1_003', speed: 2 } },
    { op: 'set-gain', args: { id: 'vo_001', gain: 1 } },
  ]) {
    const r = apply(tl, op);
    assert.equal(serialize(r.timeline), raw, op.op);
    assert.equal(r.vo_moved, undefined);
  }
  const lengthen = apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 90 } });
  assert.equal(lengthen.vo_moved, undefined);
  assert.ok(!JSON.stringify(lengthen.timeline).includes('late_f'));
});

test('trim below the VO: the next line waits MIN_GAP after it and its captions go with it; the line before stays', () => {
  const { tl, vo_moved } = run(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 50 } }); // 72 -> 40, end 88
  assert.deepEqual(at(tl, 'vo_002'), [48, 0]); // still runs to 98, past its shot: narration is never cut
  assert.deepEqual(at(tl, 'vo_003'), [102, 14]); // home 88, waits for 98 + 4
  assert.equal(item(tl, 'cap_004').start_f, 102);
  assert.equal(item(tl, 'cap_003').start_f, 80); // a1-2's own captions do not move
  assert.deepEqual(at(tl, 'vo_004'), [184, 0]); // the slack after a2-1 absorbs it
  assert.deepEqual(vo_moved, [{ line: 'a2-1', by_f: 14, late_f: 14 }]);
  assert.ok(validate(tl).ok);
});

test('cascade through slack: each later line waits less until the slack absorbs it', () => {
  const { tl, vo_moved } = run(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 20 } }); // 72 -> 10, everything after -62
  assert.deepEqual(at(tl, 'vo_003'), [102, 44]);
  assert.deepEqual(at(tl, 'vo_004'), [176, 22]); // vo_003 ends 172, +4
  assert.deepEqual(at(tl, 'vo_005'), [240, 5]); // vo_004 ends 236, +4
  assert.deepEqual(['cap_004', 'cap_005', 'cap_006'].map((id) => item(tl, id).start_f), [102, 176, 240]);
  assert.deepEqual(vo_moved.map((m) => [m.line, m.late_f]), [['a2-1', 44], ['b5-3', 22], ['b5-4', 5]]);
  assert.equal(lint(tl).findings.filter((f) => f.rule === 'vo-overlap').length, 0);
});

test('pull-back on lengthen: lines return home by themselves, no late_f left', () => {
  const short = apply(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 20 } }).timeline;
  const partly = apply(short, { op: 'trim', args: { id: 'v1_002', out_f: 60 } }); // 50 frames: a2-1 home 98
  assert.deepEqual(at(partly.timeline, 'vo_003'), [102, 4]); // still 4 frames behind vo_002's end
  assert.deepEqual(at(partly.timeline, 'vo_004'), [194, 0]);
  const back = apply(partly.timeline, { op: 'trim', args: { id: 'v1_002', out_f: 82 } });
  assert.deepEqual(track(back.timeline, 'A_VO'), track(fixture(), 'A_VO'));
  assert.ok(!JSON.stringify(back.timeline).includes('late_f'));
  assert.deepEqual(['cap_004', 'cap_005', 'cap_006'].map((id) => item(back.timeline, id).start_f), [120, 216, 297]);
  assert.deepEqual(back.vo_moved, [{ line: 'a2-1', by_f: -4, late_f: 0 }]);
});

test('refusal at a talking clip: E_NO_ROOM naming the shot and the line, timeline untouched', () => {
  const tl = withTalkingClip();
  const snap = serialize(tl);
  // v1_001 to 20 frames: a1-2 waits until 44 and runs to 94, but a2-1 (own sound) now starts at 92
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 20 } }), (e) =>
    e.code === 'E_NO_ROOM' && e.message === 'a1-1 cannot be that short: the narration after it has no room (line a1-2 would run into a2-1, which has its own sound)');
  assert.equal(serialize(tl), snap);
  // 22 frames: a2-1 starts at 94, exactly where a1-2 ends
  const ok = apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 22 } });
  assert.deepEqual(at(ok.timeline, 'vo_002'), [44, 22]);
  assert.equal(item(ok.timeline, 'v1_003').start_f, 94);
});

test('refusal at the end of V1, also for the shot\'s own line; an imported overrun is tolerated, never made worse', () => {
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'v1_005', out_f: 30, hold_f: 0 } }), (e) =>
    e.code === 'E_NO_ROOM' && e.message === 'b5-4 cannot be that short: the narration has no room (line b5-4 would run past the end of the picture)');
  const tl = fixture();
  item(tl, 'vo_005').dur_f = 64; // imported: runs 4 frames past the picture
  assert.equal(apply(tl, { op: 'comment', args: { slot: 'a1-1', text: 'ok' } }).vo_moved, undefined);
  assert.equal(item(apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 90 } }).timeline, 'v1_002').dur_f, 80); // lengthen: fine
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_005', hold_f: 5 } }), codeOf('E_NO_ROOM')); // 1 frame worse
});

test('reorder: lines that become neighbours keep MIN_GAP, the moved one travels with its shot', () => {
  const tl = fixture();
  item(tl, 'vo_005').dur_f = 58; // b5-4 almost fills its shot
  const { tl: out, vo_moved } = run(tl, { op: 'reorder', args: { id: 'v1_005', before: 'v1_002' } });
  assert.deepEqual(at(out, 'vo_005'), [48, 0]); // b5-4 now 48..106 in a 48..108 shot
  assert.deepEqual(at(out, 'vo_002'), [110, 2]); // a1-2 home 108, new neighbour: waits until 106 + 4
  assert.deepEqual([item(out, 'cap_002').start_f, item(out, 'cap_003').start_f], [110, 142]);
  assert.deepEqual(vo_moved, [{ line: 'a1-2', by_f: 2, late_f: 2 }]);
  // reorder back: no wait left
  assert.ok(!JSON.stringify(apply(out, { op: 'reorder', args: { id: 'v1_005', before: null } }).timeline).includes('late_f'));
});

test('set-speed: a faster shot makes the next line wait', () => {
  const { tl, vo_moved } = run(fixture(), { op: 'set-speed', args: { id: 'v1_002', speed: 2 } }); // 72 -> 36, end 84
  assert.deepEqual(at(tl, 'vo_003'), [102, 18]);
  assert.equal(item(tl, 'cap_004').start_f, 102);
  assert.deepEqual(vo_moved, [{ line: 'a2-1', by_f: 18, late_f: 18 }]);
});

test('a line waiting inside the next shot still belongs to its home shot', () => {
  const tl = fixture();
  item(tl, 'vo_004').dur_f = 20;
  item(tl, 'vo_005').dur_f = 20;
  const t1 = apply(tl, { op: 'trim', args: { id: 'v1_002', out_f: 20 } }).timeline; // a2-1 home 58, sits at 102
  const t2 = apply(t1, { op: 'set-speed', args: { id: 'v1_003', speed: 6 } }).timeline; // v1_003 58..90: a2-1 now plays over v1_004
  assert.deepEqual(at(t2, 'vo_003'), [102, 44]);
  // shortening v1_003 again ripples what starts after its end (90), but a2-1 belongs to v1_003: its home stays 58
  const t3 = apply(t2, { op: 'set-speed', args: { id: 'v1_003', speed: 8 } }).timeline; // 58..82
  assert.deepEqual(at(t3, 'vo_003'), [102, 44]);
  assert.equal(item(t3, 'cap_004').start_f, 102);
  const t4 = apply(t3, { op: 'trim', args: { id: 'v1_002', out_f: 82 } }).timeline; // a1-2's shot back to 72 frames
  assert.deepEqual(at(t4, 'vo_003'), [120, 0]);
  assert.equal(item(t4, 'cap_004').start_f, 120);
});

test('a waiting line keeps its home shot: later trims and removes find it by its home', () => {
  const short = apply(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 50 } }).timeline; // a2-1 home 88, sits at 102
  // v1_003 (a2-1's shot, 88..184) loses 20 frames from its end: a2-1 does not move (home 88 is before the cut)
  const t2 = apply(short, { op: 'set-speed', args: { id: 'v1_003', speed: 2.5 } }).timeline; // 192 / 2.5 = 77 frames
  assert.deepEqual(at(t2, 'vo_003'), [102, 14]);
  // removing a2-1's shot removes its narration and captions with it
  const t3 = apply(short, { op: 'remove', args: { id: 'v1_003' } }).timeline;
  assert.equal(item(t3, 'vo_003'), undefined);
  assert.equal(item(t3, 'cap_004'), undefined);
  assert.deepEqual(at(t3, 'vo_004'), [102, 14]); // b5-3 home 88 now waits for a1-2 (ends 98) + 4
  // moving a VO item by hand makes that its new home
  const t4 = apply(short, { op: 'move', args: { id: 'vo_003', start_f: 110 } }).timeline;
  assert.deepEqual(at(t4, 'vo_003'), [110, 0]);
});

test('tolerated imported overlap: kept, never made worse', () => {
  const tl = fixture();
  item(tl, 'vo_002').dur_f = 80; // 48..128, over a2-1 (120..) by 8
  assert.equal(serialize(apply(tl, { op: 'trim', args: { id: 'v1_002' } }).timeline), serialize(tl));
  const { tl: out, vo_moved } = run(tl, { op: 'trim', args: { id: 'v1_002', out_f: 78 } }); // 4 shorter, a2-1 home 116
  assert.deepEqual(at(out, 'vo_003'), [120, 4]); // overlap stays 8, not 12
  assert.deepEqual(vo_moved, [{ line: 'a2-1', by_f: 4, late_f: 4 }]);
  const vo = lint(out).findings.filter((f) => f.rule === 'vo-overlap');
  assert.equal(vo.length, 1);
  assert.match(vo[0].message, /overlap by 0\.3 s/);
});

test('undo through the store is byte-identical; vo_moved is in the result and the log line', () => {
  const root = tempEpisode();
  try {
    const file = path.join(root, 'edit', 'timeline.json');
    const before = fs.readFileSync(file, 'utf8');
    const done = commit(root, { op: 'trim', actor: 'claude', args: { id: 'v1_002', out_f: 50 } });
    assert.deepEqual(done.vo_moved, [{ line: 'a2-1', by_f: 14, late_f: 14 }]);
    assert.deepEqual(readLog(root).at(-1).vo_moved, done.vo_moved);
    const u = undo(root, 'claude');
    assert.equal(u.vo_moved, undefined);
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    after.rev = JSON.parse(before).rev;
    assert.equal(serialize(after), before);
  } finally {
    removeDir(root);
  }
});

test('voFloor agrees with the first refused trim (talking clip, end of V1, speed 2), trimRangeOf folds in 2 s and the take end', () => {
  const tl = withTalkingClip();
  const f = voFloor(tl, 'v1_001');
  assert.equal(f.min_dur_f, 22);
  assert.match(f.why, /^a1-1 cannot be that short: the narration after it has no room \(line a1-2 would run into a2-1/);
  assert.deepEqual(f.vo_push, [{ line: 'a1-2', by_f: 22, late_f: 22 }]);
  assert.doesNotThrow(() => apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 22 } }));
  assert.throws(() => apply(tl, { op: 'trim', args: { id: 'v1_001', out_f: 21 } }), codeOf('E_NO_ROOM'));
  // trim-range: 22 frames is under 2 s, so the 2 s floor wins and says so; the push at 2 s is reported
  const r = trimRangeOf(tl, 'v1_001');
  assert.deepEqual([r.min_dur_f, r.why], [48, 'Clips stay at least 2 s']);
  // end of V1 with hold: b5-4 runs 40 frames, the shot is 54 + 6 hold
  const end = voFloor(fixture(), 'v1_005');
  assert.equal(end.min_dur_f, 40);
  assert.doesNotThrow(() => apply(fixture(), { op: 'trim', args: { id: 'v1_005', out_f: 45, hold_f: 0 } }));
  assert.throws(() => apply(fixture(), { op: 'trim', args: { id: 'v1_005', out_f: 44, hold_f: 0 } }), codeOf('E_NO_ROOM'));
  // speed 2 shot (a2-1 at its end of a cascade): agree with the real op
  const t = fixture();
  item(t, 'vo_005').dur_f = 58; // b5-4 leaves 2 frames of slack at the end
  const g = voFloor(t, 'v1_003');
  const at2 = (d) => ({ id: 'v1_003', out_f: Math.round(d * 2), hold_f: 0 });
  assert.doesNotThrow(() => apply(t, { op: 'trim', args: at2(g.min_dur_f) }));
  assert.throws(() => apply(t, { op: 'trim', args: at2(g.min_dur_f - 1) }), codeOf('E_NO_ROOM'));
  const range = trimRangeOf(t, 'v1_003');
  assert.equal(range.min_dur_f, g.min_dur_f);
  assert.match(range.why, /^a2-1 cannot be that short/);
  // take length known: max = the end of the take
  t.slots['a2-1'].candidates.c1.dur_f = 240;
  assert.equal(trimRangeOf(t, 'v1_003').max_dur_f, 120);
  assert.equal(trimRangeOf(fixture(), 'v1_002').max_dur_f, undefined);
  assert.equal(trimRangeOf(fixture(), 'v1_004').locked, true); // P4 review fix: a read-only range answers on a locked shot
  assert.throws(() => trimRangeOf(fixture(), 'vo_001'), codeOf('E_INVALID'));
});

test('lint vo-late: info, warn above 1.0 s; schema checks late_f', () => {
  const small = apply(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 50 } }).timeline;
  const f = lint(small).findings.filter((x) => x.rule === 'vo-late');
  assert.deepEqual(f.map((x) => [x.severity, x.ids]), [['info', ['vo_003', 'a2-1']]]);
  assert.equal(f[0].message, 'VO a2-1 starts 0.6 s after its mark (it waits for the line before)');
  const big = apply(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 20 } }).timeline;
  assert.deepEqual(lint(big).findings.filter((x) => x.rule === 'vo-late').map((x) => x.severity), ['warn', 'info', 'info']);
  for (const bad of [0, -1, 1.5]) {
    const tl = fixture();
    item(tl, 'vo_002').late_f = bad;
    assert.equal(validate(tl).ok, false);
  }
  const notVo = fixture();
  item(notVo, 'cap_002').late_f = 2;
  assert.match(validate(notVo).errors[0], /only for VO/);
});

test('diff: a waiting line is one sentence (not a ripple row) and counts as changed; pull-back reads plainly', () => {
  const a = fixture();
  const b = apply(a, { op: 'trim', args: { id: 'v1_002', out_f: 50 } }).timeline;
  b.rev = a.rev + 1;
  const d = diff(a, b);
  const late = d.changes.find((c) => c.kind === 'vo-late');
  assert.equal(late.text, 'Narration a2-1 starts 0.6 s later (waits for a1-2)');
  assert.equal(late.id, 'vo_003');
  assert.ok(!d.changes.some((c) => c.kind === 'ripple' && c.ids.includes('vo_003')));
  assert.ok(!d.changes.some((c) => c.kind === 'ripple' && c.ids.includes('cap_004')), 'its captions go with the sentence');
  assert.ok(d.changes.some((c) => c.kind === 'ripple' && c.ids.includes('v1_003')), 'the picture still ripples');
  const back = apply(b, { op: 'trim', args: { id: 'v1_002', out_f: 82 } }).timeline;
  back.rev = b.rev + 1;
  assert.equal(diff(b, back).changes.find((c) => c.kind === 'vo-late').text, 'Narration a2-1 starts on its mark again');
});

test('cli: trim-range, a trim that makes a line wait, E_NO_ROOM, diff', () => {
  const root = tempEpisode();
  try {
    const cli = (...args) => spawnSync(process.execPath, [CLI, ...args, '--root', root, '--local'], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1' } });
    const range = cli('trim-range', 'v1_005', '--json');
    assert.equal(range.status, 0, range.stderr);
    assert.equal(JSON.parse(range.stdout).min_dur_f, 48);
    const t = cli('trim', 'v1_002', '--out', '50');
    assert.equal(t.status, 0, t.stderr);
    assert.match(t.stdout, /narration a2-1 now starts 0\.6 s later than its mark \(waits 14 f\)/);
    const no = cli('trim', 'v1_005', '--out', '30', '--hold', '0');
    assert.equal(no.status, 1);
    assert.match(no.stderr, /E_NO_ROOM: b5-4 cannot be that short/);
    const d = cli('diff', '--from-rev', '3');
    assert.match(d.stdout, /Narration a2-1 starts 0\.6 s later \(waits for a1-2\)/);
  } finally {
    removeDir(root);
  }
});

test('routes: GET /api/cut/trim-range, POST op returns vo_moved, E_NO_ROOM is 400 with the plain message', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-vo-')));
  const root = path.join(base, 'watched', 'ep');
  fs.mkdirSync(path.join(root, 'edit'), { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(root, 'edit', 'timeline.json'));
  const routes = createCutRoutes({
    uiDir: path.join(base, 'ui'),
    roots: () => [path.join(base, 'watched')],
    broadcast: () => {},
    previewCmd: [process.execPath, path.join(HERE, 'fixtures', 'fake-preview.mjs')],
    buildDebounceMs: 60_000,
  });
  const server = http.createServer(async (req, res) => {
    if (await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json() };
  };
  try {
    const q = (id) => `/api/cut/trim-range?root=${encodeURIComponent(root)}&id=${id}`;
    const r = await call('GET', q('v1_005'));
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.min_dur_f, r.json.dur_f, r.json.why], [48, 60, 'Clips stay at least 2 s']);
    assert.equal((await call('GET', q('nope'))).status, 404);
    assert.equal((await call('GET', q('..'))).json.error, 'E_INVALID');
    const ok = await call('POST', '/api/cut/op', { root, actor: 'editor', op: 'trim', args: { id: 'v1_002', out_f: 50 } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.vo_moved, [{ line: 'a2-1', by_f: 14, late_f: 14 }]);
    assert.ok(ok.json.ids.includes('vo_003') && ok.json.ids.includes('cap_004'));
    const no = await call('POST', '/api/cut/op', { root, actor: 'editor', op: 'trim', args: { id: 'v1_005', out_f: 30, hold_f: 0 } });
    assert.equal(no.status, 400);
    assert.equal(no.json.error, 'E_NO_ROOM');
    assert.equal(no.json.message, 'b5-4 cannot be that short: the narration has no room (line b5-4 would run past the end of the picture)');
    assert.equal(load(root).rev, 4, 'refused: nothing written');
  } finally {
    routes.close();
    await new Promise((r) => server.close(r));
    removeDir(base);
  }
});

test('ui trimRange: the handle stops at the server floor and says why; the 2 s floor still wins when higher', () => {
  const it = { src_in_f: 0, src_out_f: 266, speed: 1, hold_f: 0, dur_f: 266 };
  const floor = { min_dur_f: 238, why: 'The narration needs this room' };
  assert.deepEqual(trimRange(it, 'out', -40, { floor }), { in_f: 0, out_f: 238, hold_f: 0, dur_f: 238, why: 'The narration needs this room' });
  assert.deepEqual(trimRange(it, 'out', -20, { floor }), { in_f: 0, out_f: 246, hold_f: 0, dur_f: 246, why: '' });
  assert.deepEqual(trimRange(it, 'in', 40, { floor }), { in_f: 28, out_f: 266, hold_f: 0, dur_f: 238, why: 'The narration needs this room' });
  const held = { src_in_f: 0, src_out_f: 262, speed: 1, hold_f: 4, dur_f: 266 };
  assert.deepEqual(trimRange(held, 'out', -2, { floor: { min_dur_f: 265, why: 'x' } }), { in_f: 0, out_f: 262, hold_f: 3, dur_f: 265, why: 'x' });
  assert.equal(trimRange(it, 'out', -260, { floor: { min_dur_f: 10, why: 'x' } }).why, 'Clips stay at least 2 s');
});
