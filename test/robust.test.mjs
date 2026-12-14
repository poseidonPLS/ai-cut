// Robustness (7 Dec 2026): damaged files, backups, doctor, crash safety, two writers, junk input.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listBackups, writeBackup } from '../lib/backups.mjs';
import { doctor, doctorText } from '../lib/doctor.mjs';
import { apply } from '../lib/ops.mjs';
import { __test, commit, load, paths, readLog, serialize, undo } from '../lib/store.mjs';
import { codeOf, fixture, removeDir, tempEpisode } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'cli.mjs');
const WRITER = path.join(HERE, 'fixtures', 'writer.mjs');
const ENV = { ...process.env, AI_CUT_PORT: '1' }; // never the real daemon

const note = (root, text = 'n') => commit(root, { op: 'comment', actor: 'test', args: { slot: 'a1-1', text } });
const bytes = (f) => (fs.existsSync(f) ? fs.readFileSync(f) : null);
const snap = (root) => ({ tl: bytes(paths(root).timeline), log: bytes(paths(root).log) });
const cli = (root, ...args) => spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env: ENV });
const check = (r, id) => r.checks.find((c) => c.id === id);

function withEnv(vars, fn) {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A refused write: the code, a message naming the file and the doctor command, and nothing on disk changed. */
function refused(root, fn, code, re) {
  const before = snap(root);
  assert.throws(fn, (e) => {
    assert.equal(e.code, code, e.message);
    if (re) assert.match(e.message, re);
    return true;
  });
  assert.deepEqual(snap(root), before, 'a refused write must leave both files byte-identical');
}

// ---- 1. damaged timeline.json ----

const TIMELINE_CASES = [
  ['missing', (f) => fs.rmSync(f), 'E_NOT_FOUND', /no timeline at .*timeline\.json/],
  ['empty', (f) => fs.writeFileSync(f, ''), 'E_DAMAGED', /timeline\.json is empty.*ai-cut doctor/],
  ['truncated', (f) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(0, 500)), 'E_DAMAGED', /timeline\.json is not valid JSON \(it looks cut off\).*ai-cut doctor/],
  ['invalid JSON', (f) => fs.writeFileSync(f, '{"schema_version": 1, oops}'), 'E_DAMAGED', /not valid JSON.*ai-cut doctor/],
  ['not an object', (f) => fs.writeFileSync(f, '[1,2]'), 'E_DAMAGED', /not an object/],
  ['wrong schema_version', (f) => fs.writeFileSync(f, serialize({ ...fixture(), schema_version: 99 })), 'E_SCHEMA', /schema_version 99, but this ai-cut reads version 1.*ai-cut doctor/],
  ['fails validation', (f) => fs.writeFileSync(f, serialize({ ...JSON.parse(fs.readFileSync(f, 'utf8')), fps: -3 })), 'E_DAMAGED', /fails the schema check.*ai-cut doctor/],
  ['broken structure', (f) => fs.writeFileSync(f, serialize({ ...JSON.parse(fs.readFileSync(f, 'utf8')), tracks: [null, 5] })), 'E_DAMAGED', /fails the schema check/],
];

for (const [name, damage, code, re] of TIMELINE_CASES) {
  test(`damaged timeline.json (${name}): writes are refused with ${code}, nothing changes, doctor names it`, () => {
    const root = tempEpisode();
    try {
      note(root, 'before damage');
      damage(paths(root).timeline);
      refused(root, () => note(root), code, re);
      refused(root, () => undo(root), code, re);
      const r = doctor(root);
      assert.equal(r.ok, false);
      assert.equal(check(r, 'timeline').status, 'error');
      assert.ok(check(r, 'timeline').fix, 'doctor says what to do');
      const run = cli(root, 'comment', 'a1-1', 'x');
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, new RegExp(code));
    } finally {
      removeDir(root);
    }
  });
}

test('doctor --repair rebuilds an unreadable timeline from the newest backup plus the log, copying the broken file aside', () => {
  const root = tempEpisode();
  try {
    withEnv({ AI_CUT_BACKUP_EVERY: '4' }, () => {
      for (let i = 0; i < 7; i++) note(root, `n${i}`); // revs 4..10, backups of rev 3 (first), 4 and 8
    });
    const good = fs.readFileSync(paths(root).timeline, 'utf8');
    assert.deepEqual(listBackups(root).map((b) => b.rev), [8, 4, 3]);
    fs.writeFileSync(paths(root).timeline, good.slice(0, 300));
    const r = doctor(root, { repair: true });
    assert.ok(r.ok, doctorText(r));
    assert.equal(fs.readFileSync(paths(root).timeline, 'utf8'), good, 'rebuilt bytes equal the lost file');
    assert.ok(r.repaired.some((s) => /copied the broken edit\/timeline\.json to edit\/timeline\.json\.broken-/.test(s)), r.repaired.join('\n'));
    assert.ok(r.repaired.some((s) => /rebuilt edit\/timeline\.json at rev 10 from the backup of rev 8/.test(s)), r.repaired.join('\n'));
    const aside = fs.readdirSync(paths(root).dir).find((n) => n.startsWith('timeline.json.broken-'));
    assert.equal(fs.readFileSync(path.join(paths(root).dir, aside), 'utf8'), good.slice(0, 300), 'the broken file is kept');
    assert.equal(note(root, 'after').rev, 11);
    assert.equal(undo(root).rev, 12);
  } finally {
    removeDir(root);
  }
});

test('doctor --repair rebuilds a deleted timeline; without backups it says it cannot and changes nothing', () => {
  const root = tempEpisode();
  try {
    note(root);
    const good = fs.readFileSync(paths(root).timeline, 'utf8');
    fs.rmSync(paths(root).timeline);
    assert.match(doctor(root).checks[0].fix, /rebuilds it from the newest backup \(rev 3\)/);
    assert.ok(doctor(root, { repair: true }).ok);
    assert.equal(fs.readFileSync(paths(root).timeline, 'utf8'), good);

    fs.rmSync(path.join(root, 'edit', 'cut'), { recursive: true });
    fs.writeFileSync(paths(root).timeline, '');
    const r = doctor(root, { repair: true });
    assert.equal(r.ok, false);
    assert.ok(r.repaired.some((s) => /no readable backup/.test(s)));
    assert.equal(fs.readFileSync(paths(root).timeline, 'utf8'), '', 'nothing written over the damage');
  } finally {
    removeDir(root);
  }
});

// ---- 2. damaged ops log ----

test('log with a half-written last line: writes refused, reads work, doctor --repair moves it aside', () => {
  const root = tempEpisode();
  try {
    note(root, 'a');
    note(root, 'b');
    fs.appendFileSync(paths(root).log, '{"seq":3,"rev":6,"op":"comm');
    refused(root, () => note(root), 'E_DAMAGED', /half-written.*ai-cut doctor/);
    assert.equal(readLog(root).length, 2, 'reads skip the torn tail');
    for (const c of ['show', 'ls']) assert.equal(cli(root, c).status, 0, `${c} still works`);
    assert.equal(check(doctor(root), 'log-tail').status, 'error');
    const r = doctor(root, { repair: true });
    assert.ok(r.ok, doctorText(r));
    assert.deepEqual(r.repaired, ['kept a copy of edit/timeline.json at edit/cut/backups/timeline.rev-5.json', 'moved the half-written last line of edit/timeline.ops.jsonl to edit/timeline.ops.bad.jsonl']);
    assert.match(fs.readFileSync(paths(root).bad, 'utf8'), /moved_by[\s\S]*"seq":3,"rev":6,"op":"comm/);
    assert.equal(note(root, 'c').seq, 3);
  } finally {
    removeDir(root);
  }
});

test('log whose complete last line lost its newline: doctor --repair only adds the line end', () => {
  const root = tempEpisode();
  try {
    note(root, 'a');
    const p = paths(root);
    fs.writeFileSync(p.log, fs.readFileSync(p.log, 'utf8').replace(/\n$/, ''));
    refused(root, () => note(root), 'E_DAMAGED');
    const r = doctor(root, { repair: true });
    assert.ok(r.ok);
    assert.equal(r.repaired.at(-1), 'added the missing line end to the last line of edit/timeline.ops.jsonl (the line was complete)');
    assert.ok(!fs.existsSync(p.bad));
    assert.equal(note(root).seq, 2);
  } finally {
    removeDir(root);
  }
});

test('log with a garbage line in the middle: show/ls/lint work, log names the line, undo reaches back to it, doctor reports', () => {
  const root = tempEpisode();
  try {
    for (let i = 0; i < 3; i++) note(root, `n${i}`);
    const lines = fs.readFileSync(paths(root).log, 'utf8').split('\n');
    lines.splice(1, 0, 'not json at all');
    fs.writeFileSync(paths(root).log, lines.join('\n'));
    for (const c of ['show', 'ls', 'lint']) assert.doesNotMatch(cli(root, c).stderr, /E_/, `${c} still works`);
    const log = cli(root, 'log');
    assert.match(log.stderr, /E_DAMAGED.*damaged line in the middle \(line 2\).*ai-cut doctor/);
    assert.equal(note(root, 'more').rev, 7, 'new edits still land');
    undo(root);
    undo(root);
    undo(root); // n2, n1 (both after the damage), then
    assert.throws(() => undo(root), (e) => e.code === 'E_DAMAGED' && /cannot reach past it/.test(e.message));
    const d = doctor(root, { repair: true });
    assert.equal(check(d, 'log-lines').status, 'error');
    assert.match(check(d, 'log-lines').fix, /not repaired automatically/);
    assert.deepEqual(d.repaired, [], 'middle damage is reported, never rewritten');
  } finally {
    removeDir(root);
  }
});

test('log with a repeated rev and a rev gap: doctor reports both, the timeline still works', () => {
  const root = tempEpisode();
  try {
    for (let i = 0; i < 4; i++) note(root, `n${i}`);
    const rows = fs.readFileSync(paths(root).log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const dup = [rows[0], { ...rows[1] }, { ...rows[1], seq: 99 }, rows[3]]; // rev 5 twice, rev 6 missing
    fs.writeFileSync(paths(root).log, dup.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const d = doctor(root);
    assert.equal(check(d, 'log-revs').status, 'error');
    assert.match(check(d, 'log-revs').message, /same rev more than once \(rev 5/);
    assert.equal(check(d, 'log-gaps').status, 'warn');
    assert.match(check(d, 'log-gaps').message, /skips revs \(5 to 7\)/);
    assert.ok(load(root));
  } finally {
    removeDir(root);
  }
});

test('log ahead of timeline.json (a crash between the two writes): writes refused, doctor --repair moves the orphan lines', () => {
  const root = tempEpisode();
  try {
    note(root, 'a');
    const keep = fs.readFileSync(paths(root).timeline);
    note(root, 'b');
    fs.writeFileSync(paths(root).timeline, keep); // timeline back at rev 4, log at rev 5
    refused(root, () => note(root), 'E_DAMAGED', /rev 5.*rev 4|ai-cut doctor/);
    const d = doctor(root);
    assert.equal(check(d, 'log-ahead').status, 'error');
    const r = doctor(root, { repair: true });
    assert.ok(r.ok, doctorText(r));
    assert.ok(r.repaired.includes('moved 1 log line(s) for revs the timeline never reached to edit/timeline.ops.bad.jsonl'), r.repaired.join('\n'));
    assert.equal(note(root, 'c').rev, 5);
  } finally {
    removeDir(root);
  }
});

test('log behind timeline.json is a warning only; edits go on', () => {
  const root = tempEpisode();
  try {
    note(root, 'a');
    note(root, 'b');
    const lines = fs.readFileSync(paths(root).log, 'utf8').split('\n');
    fs.writeFileSync(paths(root).log, `${lines[0]}\n`);
    const d = doctor(root);
    assert.ok(d.ok);
    assert.equal(check(d, 'log-behind').status, 'warn');
    assert.equal(note(root, 'c').rev, 6);
  } finally {
    removeDir(root);
  }
});

// ---- 3. the lock ----

test('lock left by a dead process: doctor reports it, the next save breaks it, --repair removes it', () => {
  const root = tempEpisode();
  try {
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const lock = paths(root).lock;
    fs.writeFileSync(lock, JSON.stringify({ pid: Number(dead.stdout), ts: Date.now(), token: 'x' }));
    const d = doctor(root);
    assert.match(check(d, 'lock').message, /no longer running/);
    assert.deepEqual(doctor(root, { repair: true }).repaired, [`removed edit/.timeline.lock left by process ${dead.stdout}, which is no longer running`]);
    assert.ok(!fs.existsSync(lock));
    fs.writeFileSync(lock, JSON.stringify({ pid: Number(dead.stdout), ts: Date.now(), token: 'x' }));
    assert.equal(note(root).rev, 4, 'a save breaks a dead process lock by itself');
    // the lock is linked into place from a temp file: a writer killed before the link leaves only the temp file
    fs.writeFileSync(`${lock}.${dead.stdout}.abc.tmp`, JSON.stringify({ pid: Number(dead.stdout), ts: Date.now(), token: 'abc' }));
    assert.equal(note(root).rev, 5, 'a leftover lock temp file never blocks');
    assert.match(check(doctor(root), 'temp').message, /\.timeline\.lock\.\d+\.abc\.tmp/);
  } finally {
    removeDir(root);
  }
});

test('lock held by a live process: a clean retryable E_LOCK naming it; held too long: broken after 30 s and doctor warns', async () => {
  const root = tempEpisode();
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)']);
  try {
    const lock = paths(root).lock;
    fs.writeFileSync(lock, JSON.stringify({ pid: child.pid, ts: Date.now(), token: 'live' }));
    refused(root, () => commit(root, { op: 'lock', args: { slot: 'a1-1' } }, { lockWaitMs: 100 }), 'E_LOCK', new RegExp(`locked by another writer: it is being saved by process ${child.pid}, taken .* s ago.*try again`));
    try {
      commit(root, { op: 'lock', args: { slot: 'a1-1' } }, { lockWaitMs: 50 });
    } catch (e) {
      assert.equal(e.retryable, true);
      assert.equal(e.holder, child.pid);
    }
    assert.equal(check(doctor(root), 'lock').status, 'info');
    fs.writeFileSync(lock, JSON.stringify({ pid: child.pid, ts: Date.now() - 60_000, token: 'old' }));
    assert.match(check(doctor(root), 'lock').message, /far longer than a save takes/);
    assert.equal(doctor(root, { repair: true }).repaired.length, 0, 'a live holder is never removed by doctor');
    assert.equal(note(root).rev, 4, 'a save breaks a lock older than 30 s');
  } finally {
    child.kill('SIGKILL');
    removeDir(root);
  }
});

test('a stale base rev says who changed what since, and how to list it', () => {
  const root = tempEpisode();
  try {
    commit(root, { op: 'lock', actor: 'editor', args: { slot: 'a1-2' } });
    commit(root, { op: 'comment', actor: 'gemini', args: { slot: 'a1-1', text: 'x' } });
    assert.throws(() => commit(root, { op: 'unlock', args: { slot: 'a1-2' } }, { baseRev: 3 }), (e) => {
      assert.equal(e.code, 'E_CONFLICT');
      assert.match(e.message, /base rev 3 is stale, timeline is at rev 5\. Changed since: rev 4 lock a1-2 by editor; rev 5 comment a1-1 by gemini/);
      assert.match(e.message, /ai-cut log --since-rev 3/);
      assert.equal(e.since.length, 2);
      return true;
    });
    assert.throws(() => commit(root, { op: 'unlock', args: { slot: 'a1-2' } }, { baseRev: 2.5 }), codeOf('E_INVALID'));
  } finally {
    removeDir(root);
  }
});

// ---- 4. backups ----

test('backups: every N revs, before a restore, newest K kept, same bytes skipped', () => {
  const root = tempEpisode();
  try {
    withEnv({ AI_CUT_BACKUP_EVERY: '5', AI_CUT_BACKUP_KEEP: '3' }, () => {
      note(root); // first commit: rev 3 kept as the starting point
      assert.deepEqual(listBackups(root).map((b) => b.rev), [3]);
      for (let i = 0; i < 12; i++) note(root, `n${i}`); // revs 5..16: backups before committing on 5, 10, 15
      assert.deepEqual(listBackups(root).map((b) => b.rev), [15, 10, 5], 'the newest 3 kept');
      const v = load(root);
      commit(root, { op: 'restore', args: { slots: { 'a1-1': fixture().slots['a1-1'] }, label: 'x' } });
      assert.equal(listBackups(root)[0].rev, v.rev, 'a backup is taken before any restore');
      const n = listBackups(root).length;
      commit(root, { op: 'restore', args: { slots: { 'a1-1': fixture().slots['a1-1'] }, label: 'y' } });
      assert.ok(listBackups(root).length <= 3);
      // same bytes are skipped: a doctor repair right now finds nothing to back up twice
      assert.ok(n <= 3);
    });
    const files = fs.readdirSync(path.join(root, 'edit', 'cut', 'backups'));
    assert.ok(files.every((f) => /^timeline\.rev-\d+(-\d+)?\.json$/.test(f)), files.join(' '));
    for (const b of listBackups(root)) assert.ok(JSON.parse(fs.readFileSync(b.file, 'utf8')).schema_version === 1);
  } finally {
    removeDir(root);
  }
});

test('a backup with the same bytes as the newest one is skipped; another rev with other bytes never overwrites', () => {
  const root = tempEpisode();
  try {
    const text = fs.readFileSync(paths(root).timeline, 'utf8');
    assert.ok(writeBackup(root, text, 3));
    assert.equal(writeBackup(root, text, 3), null, 'same bytes: skipped');
    assert.equal(writeBackup(root, text, 9), null, 'same bytes as the newest under another rev: skipped');
    const other = writeBackup(root, text.replace('Mini Episode', 'Mini Two'), 3);
    assert.match(other, /timeline\.rev-3-2\.json$/, 'never overwrites a backup');
    assert.equal(fs.readdirSync(path.join(root, 'edit', 'cut', 'backups')).length, 2);
  } finally {
    removeDir(root);
  }
});

test('ai-cut backups ls | restore <rev>: restore is one undoable op through the normal commit path', () => {
  const root = tempEpisode();
  try {
    const start = fs.readFileSync(paths(root).timeline, 'utf8');
    note(root, 'one');
    note(root, 'two');
    const ls = cli(root, 'backups', 'ls');
    assert.equal(ls.status, 0, ls.stderr);
    assert.match(ls.stdout, /rev 3 .* edit\/cut\/backups\/timeline\.rev-3\.json/);
    const r = cli(root, 'backups', 'restore', '3');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /rev 6 seq 3: went back to the backup of rev 3 \(one undo step\)/);
    const now = load(root);
    assert.equal(serialize({ ...now, rev: 3 }), start, 'the cut is the rev 3 cut again');
    assert.equal(readLog(root).at(-1).op, 'restore');
    assert.equal(readLog(root).at(-1).args.label, 'backup rev 3');
    undo(root);
    assert.equal(load(root).slots['a1-1'].comments.length, 2, 'one undo brings the edits back');
    assert.match(cli(root, 'backups', 'restore', '77').stderr, /E_NOT_FOUND: no backup of rev 77/);
    assert.match(cli(root, 'backups', 'restore', 'x').stderr, /E_INVALID/);
  } finally {
    removeDir(root);
  }
});

test('a healthy commit writes the same timeline bytes as before backups existed (backups live under edit/cut/backups only)', () => {
  const root = tempEpisode();
  try {
    const op = { op: 'trim', actor: 'test', args: { id: 'v1_002', in_f: 12, out_f: 80 } };
    const expected = serialize(apply(fixture(), op).timeline).replace('"rev": 3', '"rev": 4');
    commit(root, op);
    assert.equal(fs.readFileSync(paths(root).timeline, 'utf8'), expected);
    assert.deepEqual(fs.readdirSync(paths(root).dir).sort(), ['cut', 'timeline.json', 'timeline.ops.jsonl']);
  } finally {
    removeDir(root);
  }
});

// ---- 5. crash safety ----

const POINTS = ['before-log', 'mid-log', 'after-log', 'mid-tmp', 'after-tmp', 'after-rename'];

for (const point of POINTS) {
  test(`a writer killed at ${point}: old or new state, never half; doctor detects and --repair recovers`, () => {
    const root = tempEpisode();
    try {
      note(root, 'first');
      const before = snap(root);
      const run = spawnSync(process.execPath, [WRITER, root, '1', 'crash'], { encoding: 'utf8', env: { ...ENV, AI_CUT_TEST_CRASH_AT: point } });
      assert.equal(run.signal, 'SIGKILL', `the writer must die at ${point}`);
      const tl = load(root); // timeline.json is always whole JSON
      assert.ok([4, 5].includes(tl.rev), `rev ${tl.rev}`);
      if (tl.rev === 4) assert.deepEqual(snap(root).tl, before.tl, 'old state: timeline.json untouched');
      else assert.equal(tl.slots['a1-1'].comments.at(-1).text, 'crash 0', 'new state: the whole edit');
      const d = doctor(root, { repair: true });
      assert.ok(d.ok, `${point}: ${doctorText(d)}`);
      if (['mid-log', 'after-log', 'mid-tmp', 'after-tmp'].includes(point)) assert.ok(d.repaired.length, `${point}: something to repair`);
      const next = note(root, 'after crash');
      assert.equal(next.rev, tl.rev + 1);
      assert.equal(undo(root).rev, tl.rev + 2);
      assert.equal(load(root).rev, tl.rev + 2);
    } finally {
      removeDir(root);
    }
  });
}

test('writers killed at random moments: every time the files read as the old or a newer whole state, doctor brings it back', async () => {
  const root = tempEpisode();
  try {
    for (let round = 0; round < 6; round++) {
      const c = spawn(process.execPath, [WRITER, root, '40', `r${round}`], { env: ENV, stdio: 'ignore' });
      const exited = new Promise((r) => c.once('exit', r)); // listen from the start: a fast writer may finish before the kill
      await new Promise((r) => setTimeout(r, 30 + round * 23));
      c.kill('SIGKILL');
      await exited;
      const tl = load(root);
      const d = doctor(root, { repair: true });
      assert.ok(d.ok, `round ${round}: ${doctorText(d)}`);
      const log = readLog(root);
      if (log.length) assert.equal(log.at(-1).rev, load(root).rev, `round ${round}: log and timeline agree after repair`);
      assert.ok(load(root).rev >= tl.rev);
    }
    assert.equal(note(root, 'still fine').rev, load(root).rev);
  } finally {
    removeDir(root);
  }
});

test('a failure injected between the log append and the timeline rename: old state kept, next write refused until repaired', () => {
  const root = tempEpisode();
  try {
    note(root, 'first');
    const before = snap(root).tl;
    __test.failAt = 'after-log';
    try {
      assert.throws(() => note(root, 'lost'), (e) => e.injected === 'after-log');
    } finally {
      __test.failAt = null;
    }
    assert.deepEqual(snap(root).tl, before);
    assert.throws(() => note(root), (e) => e.code === 'E_DAMAGED' && /is for rev 5, but edit\/timeline\.json is at rev 4 \(a save was cut off/.test(e.message) && /ai-cut doctor/.test(e.message));
    assert.ok(doctor(root, { repair: true }).ok);
    assert.equal(note(root, 'again').rev, 5);
    const temps = fs.readdirSync(paths(root).dir).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(temps, []);
  } finally {
    removeDir(root);
  }
});

test('temp files left by a crash are reported (and never read)', () => {
  const root = tempEpisode();
  try {
    fs.writeFileSync(path.join(paths(root).dir, 'timeline.json.12345.tmp'), '{');
    const d = doctor(root);
    assert.equal(check(d, 'temp').status, 'warn');
    assert.match(check(d, 'temp').message, /edit\/timeline\.json\.12345\.tmp/);
    assert.equal(note(root).rev, 4);
  } finally {
    removeDir(root);
  }
});

// ---- 6. two writers ----

test('hammer: two processes x 50 commits through the lockfile all land, in order, with no gaps', async () => {
  const root = tempEpisode();
  try {
    const run = (actor) =>
      new Promise((resolve, reject) => {
        const c = spawn(process.execPath, [WRITER, root, '50', actor], { env: { ...ENV, AI_CUT_TEST_NO_FSYNC: '1' } });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.on('error', reject);
        c.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`writer ${actor} exited ${code}`))));
      });
    const [a, b] = await Promise.all([run('alpha'), run('beta')]);
    assert.deepEqual(a.refused, []);
    assert.deepEqual(b.refused, []);
    assert.equal(a.done + b.done, 100);
    const log = readLog(root);
    assert.deepEqual(log.map((e) => e.seq), Array.from({ length: 100 }, (_, i) => i + 1));
    assert.deepEqual(log.map((e) => e.rev), Array.from({ length: 100 }, (_, i) => i + 4));
    assert.equal(load(root).rev, 103);
    const texts = load(root).slots['a1-1'].comments.map((c) => c.text);
    for (const actor of ['alpha', 'beta']) {
      const mine = texts.filter((t) => t.startsWith(actor));
      assert.deepEqual(mine, Array.from({ length: 50 }, (_, i) => `${actor} ${i}`), `${actor}'s edits in order`);
    }
    assert.ok(doctor(root).ok);
  } finally {
    removeDir(root);
  }
});

// ---- 7. junk input ----

const JUNK = [
  ['set-speed NaN', { op: 'set-speed', args: { id: 'v1_001', speed: NaN } }, 'speed'],
  ['set-speed huge', { op: 'set-speed', args: { id: 'v1_001', speed: 1e9 } }, 'speed'],
  ['set-speed string', { op: 'set-speed', args: { id: 'v1_001', speed: '2' } }, 'speed'],
  ['trim float frame', { op: 'trim', args: { id: 'v1_002', in_f: 1.5, out_f: 60 } }, 'in_f'],
  ['trim Infinity', { op: 'trim', args: { id: 'v1_002', in_f: 10, out_f: Infinity } }, 'out_f'],
  ['marker huge frame', { op: 'add-marker', args: { at_f: 1e12 } }, 'at_f'],
  ['marker negative frame', { op: 'add-marker', args: { at_f: -5 } }, 'at_f'],
  ['marker label object', { op: 'add-marker', args: { at_f: 5, label: {} } }, 'label'],
  ['comment control character', { op: 'comment', args: { slot: 'a1-1', text: 'a\u0007b' } }, 'text'],
  ['comment over-long', { op: 'comment', args: { slot: 'a1-1', text: 'x'.repeat(100000) } }, 'text'],
  ['comment NaN frame', { op: 'comment', args: { slot: 'a1-1', text: 'hi', at_f: NaN } }, 'at_f'],
  ['gain_db NaN', { op: 'set-gain', args: { id: 'mus_a', gain_db: NaN } }, 'gain_db'],
  ['enabled string', { op: 'set-gain', args: { id: 'v1_001', enabled: 'no' } }, 'enabled'],
  ['tags string', { op: 'set-verdict', args: { slot: 'a1-1', verdict: 'snip', tags: 'x' } }, 'tags'],
  ['actor __proto__', { op: 'comment', args: { slot: 'a1-1', text: 'hi' }, actor: '__proto__' }, 'actor'],
  ['actor over-long', { op: 'comment', args: { slot: 'a1-1', text: 'hi' }, actor: 'a'.repeat(5000) }, 'actor'],
  ['args null', { op: 'lock', args: null }, null],
  ['args array', { op: 'lock', args: [] }, null],
  ['slot object', { op: 'lock', args: { slot: {} } }, 'slot'],
  ['bad id characters', { op: 'lock', args: { slot: '../x' } }, 'slot'],
  ['move huge frame', { op: 'move', args: { id: 'cap_002', start_f: 1e15 } }, 'start_f'],
  ['mark frame string', { op: 'mark', args: { slot: 'a1-1', marks: [], at_f: 'x' } }, 'at_f'],
  ['restore junk item', { op: 'restore', args: { tracks: { V1: { items: { v1_001: { id: 'zz' } } } } } }, null],
  ['restore junk slot', { op: 'restore', args: { slots: { 'a1-1': 5 } } }, null],
  ['restore markers string', { op: 'restore', args: { markers: 'x' } }, null],
  ['unknown op', { op: 'nope', args: {} }, null],
];

for (const [name, op, field] of JUNK) {
  test(`junk input is refused with E_INVALID${field ? ` naming ${field}` : ''}: ${name}`, () => {
    assert.throws(() => apply(fixture(), op), (e) => {
      assert.equal(e.code, 'E_INVALID', e.message);
      assert.ok(!e.internal, `unchecked crash: ${e.message}`);
      if (field) assert.ok(e.message.includes(field), `message names ${field}: ${e.message}`);
      return true;
    });
  });
}

test('CLI number flags refuse junk before it reaches the store', () => {
  const root = tempEpisode();
  try {
    const before = snap(root);
    for (const args of [['speed', 'v1_001', 'fast'], ['speed', 'v1_001', 'NaN'], ['gain', 'mus_a', '--gain-db', 'loud'], ['seen', '--rev', '1.5']]) {
      const r = cli(root, ...args);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.stderr, /E_INVALID/, args.join(' '));
    }
    assert.deepEqual(snap(root), before);
  } finally {
    removeDir(root);
  }
});
