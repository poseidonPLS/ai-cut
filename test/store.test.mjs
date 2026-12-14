import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { commit, load, paths, readLog, redo, undo, withLock } from '../lib/store.mjs';
import { codeOf, removeDir, tempEpisode } from './_helpers.mjs';
import { doctor } from '../lib/doctor.mjs';

const withRoot = (fn) => () => {
  const root = tempEpisode();
  try {
    fn(root);
  } finally {
    removeDir(root);
  }
};

const normaliseRev = (text) => text.replace(/"rev": \d+/, '"rev": 0');
const timelineText = (root) => fs.readFileSync(paths(root).timeline, 'utf8');

test('commit raises rev, writes the file and appends one log line', withRoot((root) => {
  const done = commit(root, { op: 'lock', actor: 'editor', args: { slot: 'a2-1' } });
  assert.equal(done.rev, 4);
  assert.equal(load(root).rev, 4);
  assert.equal(load(root).slots['a2-1'].locked, true);
  const [line, ...rest] = readLog(root);
  assert.equal(rest.length, 0);
  assert.deepEqual([line.seq, line.rev, line.actor, line.op, line.args], [1, 4, 'editor', 'lock', { slot: 'a2-1' }]);
  assert.equal(line.inverse.op, 'restore');
  assert.ok(Date.parse(line.ts));
  assert.equal(fs.existsSync(paths(root).lock), false);
  assert.deepEqual(fs.readdirSync(paths(root).dir).sort(), ['cut', 'timeline.json', 'timeline.ops.jsonl']);
  // the first commit on an episode keeps its starting point (edit/cut/backups), nothing else is written
  assert.deepEqual(fs.readdirSync(path.join(paths(root).dir, 'cut', 'backups')), ['timeline.rev-3.json']);
}));

test('a refused op writes nothing and releases the lock', withRoot((root) => {
  const before = timelineText(root);
  assert.throws(() => commit(root, { op: 'remove', args: { id: 'v1_004' } }), codeOf('E_LOCKED'));
  assert.equal(timelineText(root), before);
  assert.equal(readLog(root).length, 0);
  assert.equal(fs.existsSync(paths(root).lock), false);
}));

test('a stale baseRev raises E_CONFLICT carrying the current rev', withRoot((root) => {
  commit(root, { op: 'lock', args: { slot: 'a2-1' } });
  assert.throws(
    () => commit(root, { op: 'unlock', args: { slot: 'a2-1' } }, { baseRev: 3 }),
    (e) => e.code === 'E_CONFLICT' && e.rev === 4,
  );
  assert.equal(commit(root, { op: 'unlock', args: { slot: 'a2-1' } }, { baseRev: 4 }).rev, 5);
}));

test('a lock from a dead pid is broken', withRoot((root) => {
  fs.writeFileSync(paths(root).lock, JSON.stringify({ pid: 2 ** 31 - 2, ts: Date.now() }));
  assert.equal(commit(root, { op: 'lock', args: { slot: 'a2-1' } }).rev, 4);
}));

test('a lock older than 30 s is broken even if its pid is alive', withRoot((root) => {
  fs.writeFileSync(paths(root).lock, JSON.stringify({ pid: process.pid, ts: Date.now() - 31_000 }));
  assert.equal(commit(root, { op: 'lock', args: { slot: 'a2-1' } }).rev, 4);
}));

test('a live lock makes commit wait, then fail with E_LOCK', withRoot((root) => {
  fs.writeFileSync(paths(root).lock, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  const started = Date.now();
  assert.throws(() => commit(root, { op: 'lock', args: { slot: 'a2-1' } }, { lockWaitMs: 300 }), codeOf('E_LOCK'));
  assert.ok(Date.now() - started >= 250);
  assert.equal(load(root).rev, 3);
}));

test('undo and redo walk the history; a new op clears redo', withRoot((root) => {
  assert.throws(() => undo(root), codeOf('E_NOT_FOUND'));
  commit(root, { op: 'lock', args: { slot: 'a2-1' } });
  commit(root, { op: 'lock', args: { slot: 'a1-1' } });
  undo(root, 'editor');
  assert.equal(load(root).slots['a1-1'].locked, false);
  assert.equal(load(root).slots['a2-1'].locked, true);
  const undoLine = readLog(root).at(-1);
  assert.deepEqual([undoLine.op, undoLine.args, undoLine.actor], ['undo', { undoes: 2 }, 'editor']);
  redo(root);
  assert.equal(load(root).slots['a1-1'].locked, true);
  undo(root);
  commit(root, { op: 'add-marker', args: { at_f: 5 } });
  assert.throws(() => redo(root), codeOf('E_NOT_FOUND'));
  undo(root);
  undo(root);
  assert.equal(load(root).slots['a2-1'].locked, false);
  assert.throws(() => undo(root), codeOf('E_NOT_FOUND'));
}));

const MIXED_OPS = [
  { op: 'trim', args: { id: 'v1_002', out_f: 80 } },
  { op: 'set-speed', args: { id: 'v1_001', speed: 2 } },
  { op: 'insert', args: { track: 'V1', item: { id: 'v1_006', slot: 'a1-1', start_f: 0, dur_f: 10, src_in_f: 0, src_out_f: 10, speed: 1, hold_f: 0 } } },
  { op: 'move', args: { id: 'cap_003', start_f: 90 } },
  { op: 'add-candidate', args: { slot: 'a1-1', file: 'h3/clips/a1-1-v2.mp4', kind: 'H3' } },
  { op: 'pick-candidate', args: { slot: 'a1-2', candidate: 'c2' } },
  { op: 'set-verdict', args: { slot: 'a1-2', verdict: 'reroll', note: 'drift' } },
  { op: 'mark', args: { slot: 'a1-2', marks: [{ kind: 'box', x: 1, y: 2, w: 3, h: 4 }], at_f: 7 } },
  { op: 'comment', args: { slot: 'b5-3', text: 'locked but commentable' } },
  { op: 'lock', args: { slot: 'a2-1' } },
  { op: 'unlock', args: { slot: 'a2-1' } },
  { op: 'add-marker', args: { at_f: 300, label: 'later' } },
  { op: 'remove-marker', args: { id: 'mk_1' } },
  { op: 'set-gain', args: { id: 'vo_001', gain: 0.8 } },
  { op: 'set-gain', args: { id: 'mus_a', gain_db: -20 } },
  { op: 'remove', args: { id: 'v1_003' } },
  { op: 'add-candidate', args: { vo_line: 'b5-3', file: 'vo/b5-3-take2.wav', kind: 'VO' } },
  { op: 'set-verdict', args: { vo_line: 'b5-4', verdict: 'approve' } },
  { op: 'trim', args: { id: 'v1_005', in_f: 10 } },
];

test('round trip: 19 ops, undo 19 gives the original bytes, redo 19 gives the final state', withRoot((root) => {
  const original = normaliseRev(timelineText(root));
  MIXED_OPS.forEach((op, i) => assert.equal(commit(root, { ...op, actor: 'agent' }).rev, 4 + i));
  const finalText = timelineText(root);
  assert.notEqual(normaliseRev(finalText), original);
  for (let i = 0; i < 19; i++) undo(root);
  assert.equal(normaliseRev(timelineText(root)), original);
  assert.equal(load(root).rev, 41);
  for (let i = 0; i < 19; i++) redo(root);
  assert.equal(normaliseRev(timelineText(root)), normaliseRev(finalText));
  assert.equal(readLog(root).length, 57);
}));

// ---- lock ownership, durability, history ----

test('lock file holds pid, time and a random token; stale lock is moved aside, not left behind', withRoot((root) => {
  fs.writeFileSync(paths(root).lock, JSON.stringify({ pid: 2 ** 31 - 2, ts: Date.now(), token: 'old' }));
  withLock(root, {}, () => {
    const info = JSON.parse(fs.readFileSync(paths(root).lock, 'utf8'));
    assert.equal(typeof info.pid, 'number');
    assert.ok(info.ts > 0);
    assert.match(info.token, /^[0-9a-f]{16,}$/);
    assert.notEqual(info.token, 'old');
  });
  assert.equal(fs.existsSync(paths(root).lock), false);
  assert.deepEqual(fs.readdirSync(paths(root).dir).sort(), ['timeline.json']);
}));

test('release only removes a lock that still holds our token', withRoot((root) => {
  withLock(root, {}, () => {
    fs.writeFileSync(paths(root).lock, JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'someone-else' }));
  });
  assert.equal(JSON.parse(fs.readFileSync(paths(root).lock, 'utf8')).token, 'someone-else');
}));

test('crash between log append and timeline write: reads ignore the orphan, writes refuse until doctor --repair', withRoot((root) => {
  commit(root, { op: 'lock', args: { slot: 'a2-1' } }); // seq 1, rev 4
  const orphan = { seq: 2, rev: 5, ts: new Date().toISOString(), actor: 'agent', op: 'lock', args: { slot: 'a1-1' }, inverse: { op: 'restore', args: {} } };
  fs.appendFileSync(paths(root).log, JSON.stringify(orphan) + '\n');
  fs.appendFileSync(paths(root).log, '{"seq":3,"rev":6,"ts"'); // torn tail, no newline
  const logBefore = fs.readFileSync(paths(root).log, 'utf8');
  assert.equal(load(root).rev, 4);
  assert.deepEqual(readLog(root).map((l) => l.seq), [1]);
  assert.throws(() => commit(root, { op: 'add-marker', args: { at_f: 1 } }), (e) => e.code === 'E_DAMAGED' && /half-written/.test(e.message) && /ai-cut doctor/.test(e.message));
  assert.equal(fs.readFileSync(paths(root).log, 'utf8'), logBefore, 'the damage is not written over');
  const r = doctor(root, { repair: true });
  assert.ok(r.ok, JSON.stringify(r.checks));
  assert.equal(r.repaired.length, 3, r.repaired.join('\n')); // backup, torn line, orphan
  const done = commit(root, { op: 'add-marker', args: { at_f: 1 } });
  assert.deepEqual([done.rev, done.seq], [5, 2]);
  const lines = fs.readFileSync(paths(root).log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.seq, l.rev, l.op]), [[1, 4, 'lock'], [2, 5, 'add-marker']]);
  assert.equal(load(root).slots['a1-1'].locked, false);
  const bad = fs.readFileSync(paths(root).bad, 'utf8');
  assert.match(bad, /"seq":2,"rev":5/);
  assert.match(bad, /\{"seq":3,"rev":6,"ts"/);
}));

test('a log line is written before timeline.json changes (log ahead, never behind)', withRoot((root) => {
  commit(root, { op: 'lock', args: { slot: 'a2-1' } });
  assert.equal(readLog(root).at(-1).rev, load(root).rev);
  assert.throws(() => readLogCorrupt(root), (e) => e.code === 'E_DAMAGED' && /line 2/.test(e.message));
}));

function readLogCorrupt(root) {
  fs.appendFileSync(paths(root).log, 'garbage\n{"seq":9,"rev":1}\n');
  return readLog(root);
}

test('set-seen is not undoable and does not clear the redo chain', withRoot((root) => {
  commit(root, { op: 'lock', args: { slot: 'a2-1' } });
  undo(root);
  commit(root, { op: 'set-seen', actor: 'editor', args: { rev: 5 } });
  assert.equal(load(root).seen.editor, 5);
  redo(root); // redo chain survived
  assert.equal(load(root).slots['a2-1'].locked, true);
  commit(root, { op: 'set-seen', actor: 'editor', args: { rev: 7 } });
  undo(root); // undoes the lock, not the set-seen
  assert.equal(load(root).slots['a2-1'].locked, false);
  assert.equal(load(root).seen.editor, 7);
  assert.throws(() => undo(root), codeOf('E_NOT_FOUND'));
}));

test('undo and redo honour baseRev', withRoot((root) => {
  commit(root, { op: 'lock', args: { slot: 'a2-1' } });
  assert.throws(() => undo(root, 'agent', { baseRev: 3 }), (e) => e.code === 'E_CONFLICT' && e.rev === 4);
  assert.equal(load(root).slots['a2-1'].locked, true);
  assert.equal(undo(root, 'agent', { baseRev: 4 }).rev, 5);
  assert.throws(() => redo(root, 'agent', { baseRev: 4 }), codeOf('E_CONFLICT'));
  assert.equal(redo(root, 'agent', { baseRev: 5 }).rev, 6);
}));

// ---- async path (daemon) ----

test('20 concurrent async commits land in order with consecutive rev and seq', async () => {
  const root = tempEpisode();
  try {
    const { commitAsync } = await import('../lib/store.mjs');
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => commitAsync(root, { op: 'add-marker', actor: 'agent', args: { at_f: i, label: `m${i}` } })),
    );
    assert.deepEqual(results.map((r) => r.rev), Array.from({ length: 20 }, (_, i) => 4 + i));
    assert.deepEqual(results.map((r) => r.seq), Array.from({ length: 20 }, (_, i) => 1 + i));
    const log = readLog(root);
    assert.deepEqual(log.map((l) => [l.seq, l.rev, l.args.label]), results.map((r, i) => [r.seq, r.rev, `m${i}`]));
    assert.equal(load(root).rev, 23);
    assert.deepEqual(load(root).markers.slice(1).map((m) => m.label), log.map((l) => l.args.label));
    assert.equal(fs.existsSync(paths(root).lock), false);
  } finally {
    removeDir(root);
  }
});

test('async commits and sync CLI commits from a child process interleave safely', async () => {
  const root = tempEpisode();
  try {
    const { commitAsync } = await import('../lib/store.mjs');
    const { execFile } = await import('node:child_process');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
    const child = (i) =>
      new Promise((resolve, reject) =>
        execFile(process.execPath, [cli, 'marker', 'add', '--at-f', String(100 + i), '--label', `cli${i}`, '--root', root, '--local'], (err) =>
          err ? reject(err) : resolve(),
        ),
      );
    const asyncOps = Array.from({ length: 10 }, (_, i) => commitAsync(root, { op: 'add-marker', args: { at_f: i, label: `async${i}` } }));
    await Promise.all([...asyncOps, ...Array.from({ length: 5 }, (_, i) => child(i))]);
    const log = readLog(root);
    assert.equal(log.length, 15);
    assert.deepEqual(log.map((l) => l.seq), Array.from({ length: 15 }, (_, i) => i + 1));
    assert.deepEqual(log.map((l) => l.rev), Array.from({ length: 15 }, (_, i) => i + 4));
    assert.equal(load(root).rev, 18);
    assert.equal(load(root).markers.length, 16);
    assert.equal(new Set(load(root).markers.map((m) => m.label)).size, 16);
  } finally {
    removeDir(root);
  }
});

test('async commit reports E_CONFLICT and keeps the queue going', async () => {
  const root = tempEpisode();
  try {
    const { commitAsync, undoAsync } = await import('../lib/store.mjs');
    const bad = commitAsync(root, { op: 'lock', args: { slot: 'a2-1' } }, { baseRev: 1 });
    const good = commitAsync(root, { op: 'lock', args: { slot: 'a2-1' } }, { baseRev: 3 });
    await assert.rejects(bad, (e) => e.code === 'E_CONFLICT' && e.rev === 3);
    assert.equal((await good).rev, 4);
    assert.equal((await undoAsync(root, 'editor')).rev, 5);
    assert.equal(load(root).slots['a2-1'].locked, false);
  } finally {
    removeDir(root);
  }
});

test('commit reads only the log tail: a last line longer than the read window still gives the right seq', withRoot((root) => {
  // each comment's inverse holds the whole slot with every earlier comment: line 20 is far over 64 KB
  for (let i = 0; i < 20; i++) commit(root, { op: 'comment', args: { slot: 'a1-1', text: String(i % 10).repeat(3900) } });
  assert.ok(fs.readFileSync(paths(root).log, 'utf8').split('\n').at(-2).length > 70_000);
  assert.equal(commit(root, { op: 'comment', args: { slot: 'a1-1', text: 'y'.repeat(3000) } }).seq, 21);
  assert.equal(commit(root, { op: 'lock', args: { slot: 'a2-1' } }).seq, 22);
  assert.deepEqual(readLog(root).map((l) => l.seq), Array.from({ length: 22 }, (_, i) => i + 1));
}));
