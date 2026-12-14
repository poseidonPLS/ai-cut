// ai-cut store: timeline.json + append-only ops log, guarded by a lockfile, written atomically.
//
// Robustness (7 Dec 2026): a damaged file is never written over. Every read names what is wrong and the command to run
// (ai-cut doctor); a write is refused (E_DAMAGED) while the log ends with a half-written line or a line for a rev the
// timeline never reached. Commits write the log line first (fsync), then timeline.json through a temp file (fsync,
// rename, fsync of the folder), so a crash at any point leaves the old or the new state; the store keeps backups in
// edit/cut/backups (lib/backups.mjs).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backupDue, fsyncFd, tryBackup, writeFileAtomic } from './backups.mjs';
import { timelineAt } from './history.mjs';
import { apply, touchedKeys } from './ops.mjs';
import { SCHEMA_VERSION, fail, validate } from './schema.mjs';

const STALE_LOCK_MS = 30_000;
const LOCK_POLL_MS = 25;

export function paths(root) {
  const dir = path.join(root, 'edit');
  return {
    dir,
    timeline: path.join(dir, 'timeline.json'),
    log: path.join(dir, 'timeline.ops.jsonl'),
    lock: path.join(dir, '.timeline.lock'),
    bad: path.join(dir, 'timeline.ops.bad.jsonl'),
  };
}

/** Stable on-disk form: apply then undo gives the same bytes. */
export const serialize = (timeline) => JSON.stringify(timeline, null, 1) + '\n';

// ---- plain-English damage messages ----

/** A path as one shell word (episode paths here hold spaces). */
export const shellPath = (p) => (/^[A-Za-z0-9_./-]+$/.test(p) ? p : `'${String(p).replace(/'/g, `'\\''`)}'`);
const relName = (root, file) => path.relative(root, file).split(path.sep).join('/') || file;

/** E_DAMAGED: what is wrong, that nothing was changed, and the command that checks (and with --repair fixes) it. */
export function damaged(root, what, extra = {}) {
  const cmd = `ai-cut doctor --root ${shellPath(path.resolve(root))}`;
  return fail('E_DAMAGED', `${what}. Nothing was changed. Run: ${cmd} (add --repair to fix what can be fixed safely)`, { root: path.resolve(root), ...extra });
}

// ---- test hooks: crash or fail at a named point of a commit (tests only) ----

/** In-process failure injection for tests: set failAt to a point name and the commit throws there. */
export const __test = { failAt: null };
const CRASH_AT = process.env.AI_CUT_TEST_CRASH_AT || null; // a child process kills itself there (crash tests)

function point(name) {
  if (CRASH_AT === name) process.kill(process.pid, 'SIGKILL');
  if (__test.failAt === name) throw Object.assign(new Error(`injected failure at ${name}`), { injected: name });
}

// ---- reading ----

/**
 * timeline.json as {text, tl}. Missing: E_NOT_FOUND. Empty, cut off, not JSON or not an object: E_DAMAGED. Another
 * schema_version: E_SCHEMA. Does not validate the content (reads keep working); writes check it before committing.
 */
export function readTimelineFile(root) {
  const file = paths(root).timeline;
  const name = relName(root, file);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      const hasBackups = fs.existsSync(path.join(root, 'edit', 'cut', 'backups'));
      const hint = hasBackups ? `. Backups exist: ai-cut doctor --repair --root ${shellPath(path.resolve(root))} can rebuild it` : '';
      throw fail('E_NOT_FOUND', `no timeline at ${file}${hint}`);
    }
    throw damaged(root, `${name} cannot be read (${e.code ?? e.message})`, { file });
  }
  if (!text.trim()) throw damaged(root, `${name} is empty (${Buffer.byteLength(text)} bytes): a save was cut off or the file was cleared`, { file });
  let tl;
  try {
    tl = JSON.parse(text);
  } catch (e) {
    const cut = !text.trimEnd().endsWith('}');
    throw damaged(root, `${name} is not valid JSON${cut ? ' (it looks cut off)' : ''}: ${e.message}`, { file });
  }
  if (tl === null || typeof tl !== 'object' || Array.isArray(tl)) throw damaged(root, `${name} does not hold a timeline (it is JSON, but not an object)`, { file });
  if (tl.schema_version !== SCHEMA_VERSION) {
    throw fail(
      'E_SCHEMA',
      `${name} has schema_version ${JSON.stringify(tl.schema_version ?? null)}, but this ai-cut reads version ${SCHEMA_VERSION}. ` +
        `It was written by another ai-cut or edited by hand. Nothing was changed. Run: ai-cut doctor --root ${shellPath(path.resolve(root))}`,
      { file },
    );
  }
  return { text, tl };
}

export const load = (root) => readTimelineFile(root).tl;

/**
 * Parse log text leniently: {entries, bad: [{line, text}], torn: {line, text, entry} | null}. A line that is not a
 * JSON object with whole-number seq and rev is bad; the last line is torn instead when the file does not end with a
 * newline or that line does not parse (a save cut off mid-append). torn.entry is set when the text is a whole entry.
 */
const lastNonBlank = (lines) => {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return i + 1;
  return 0;
};

export function parseLogText(text) {
  const raw = text.split('\n');
  const endsClean = text === '' || text.endsWith('\n');
  raw.pop(); // '' after the final newline, or the unterminated tail (handled below)
  const tail = endsClean ? null : text.slice(text.lastIndexOf('\n') + 1);
  const entries = [];
  const bad = [];
  const rows = []; // every non-blank complete line: {line, text, entry | null}, for doctor --repair (keeps bytes)
  const parse = (line) => {
    try {
      const e = JSON.parse(line);
      return e && typeof e === 'object' && !Array.isArray(e) && Number.isInteger(e.seq) && Number.isInteger(e.rev) ? e : null;
    } catch {
      return null;
    }
  };
  raw.forEach((line, i) => {
    if (!line.trim()) return; // blank lines carry nothing (and never did)
    const e = parse(line);
    rows.push({ line: i + 1, text: line, entry: e });
    if (e) entries.push(e);
    else bad.push({ line: i + 1, text: line });
  });
  let torn = null;
  if (tail != null) {
    if (tail.trim()) torn = { line: raw.length + 1, text: tail, entry: parse(tail) };
  } else if (bad.length && bad.at(-1).line === lastNonBlank(raw)) {
    // a clean-ended file whose last line does not parse is a torn tail too (the newline made it, the text did not)
    const last = bad.pop();
    rows.pop();
    torn = { line: last.line, text: last.text, entry: null };
  }
  return { entries, bad, torn, rows };
}

/**
 * Valid log entries for reading: no torn tail, nothing newer than timeline.json (a crash between the two writes).
 * A damaged line in the middle is E_DAMAGED naming the line (show, ls and lint do not read the log, so they still work).
 */
export function readLog(root) {
  const p = paths(root);
  let text;
  try {
    text = fs.readFileSync(p.log, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw damaged(root, `${relName(root, p.log)} cannot be read (${e.code ?? e.message})`);
  }
  const { entries, bad } = parseLogText(text);
  if (bad.length) {
    const n = bad.length > 1 ? ` and ${bad.length - 1} more` : '';
    throw damaged(root, `${relName(root, p.log)} has a damaged line in the middle (line ${bad[0].line}${n}): undo history around it is lost, the timeline itself is not affected`);
  }
  let rev;
  try {
    rev = load(root).rev;
  } catch {
    return entries; // timeline unreadable: show what the log holds
  }
  return entries.filter((e) => e.rev <= rev);
}

/**
 * Undo and redo with a damaged line in the middle of the log: only the lines after the last damaged one count (the
 * edits before it cannot be undone any more, the ones after it still can). {entries, cutAt: line number | null}.
 */
function logAfterDamage(root, rev) {
  let text;
  try {
    text = fs.readFileSync(paths(root).log, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { entries: [], cutAt: null };
    throw damaged(root, `edit/timeline.ops.jsonl cannot be read (${e.code ?? e.message})`);
  }
  const { rows, bad } = parseLogText(text);
  const cutAt = bad.length ? bad.at(-1).line : null;
  const entries = rows.filter((r) => r.entry && (cutAt == null || r.line > cutAt) && r.entry.rev <= rev).map((r) => r.entry);
  return { entries, cutAt };
}

// ---- the lock ----

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function readLock(lockFile) {
  try {
    return JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  } catch {
    return null; // half-written or gone
  }
}

/** Returns {stale, token} for the lock as it is now; stale=false if it vanished. */
function lockIsStale(lockFile) {
  try {
    const info = readLock(lockFile);
    const since = info?.ts ?? fs.statSync(lockFile).mtimeMs;
    const stale = Date.now() - since > STALE_LOCK_MS || (info != null && !pidAlive(info.pid));
    return { stale, token: info?.token };
  } catch {
    return { stale: false }; // the holder released it while we looked
  }
}

/** Move a stale lock aside, then delete it. False if someone else already broke it. */
function breakStale(lockFile, seenToken) {
  const aside = `${lockFile}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockFile, aside);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (readLock(aside)?.token !== seenToken) {
    // we moved a lock that was replaced after we looked: put it back if the name is still free
    try {
      fs.linkSync(aside, lockFile);
    } catch {
      /* someone else holds the name now; nothing safe left to do */
    }
  }
  fs.rmSync(aside, { force: true });
}

/**
 * One attempt at the lock: true when taken, false when someone else holds it (a stale one is broken first). The lock
 * is written to a temp file and linked into place, so it never exists half-written: a writer killed while taking it
 * leaves either no lock or a whole one naming its (dead) pid, which the next writer breaks at once.
 */
function tryAcquire(lockFile, token) {
  const tmp = `${lockFile}.${process.pid}.${token}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, ts: Date.now(), token }));
    try {
      fs.linkSync(tmp, lockFile);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const { stale, token: seen } = lockIsStale(lockFile);
    if (stale) breakStale(lockFile, seen);
    return false;
  }
}

function release(lockFile, token) {
  if (readLock(lockFile)?.token === token) fs.rmSync(lockFile, { force: true });
}

/** E_LOCK (retryable): who holds the lock and for how long. */
function lockBusy(lockFile) {
  const info = readLock(lockFile);
  const who = info?.pid ? `process ${info.pid}${pidAlive(info.pid) ? '' : ' (no longer running)'}` : 'another writer';
  const age = info?.ts ? `, taken ${((Date.now() - info.ts) / 1000).toFixed(1)} s ago` : '';
  return fail('E_LOCK', `timeline is locked by another writer: it is being saved by ${who}${age} (${lockFile}). Nothing was changed: try again in a moment`, { retryable: true, holder: info?.pid ?? null });
}

/** Refuse to write when our lock was broken meanwhile (this save was too slow: another writer may have saved since). */
function assertOwner(lockFile, token) {
  if (token == null) return;
  if (readLock(lockFile)?.token !== token) throw fail('E_LOCK', `the save took too long and its lock was taken over (${lockFile}). Nothing was changed: try again`, { retryable: true });
}

let heldToken = null; // the token of the lock this process holds for the current sync commit (null outside)

/** Sync lock for the CLI: blocks the thread while it waits. */
export function withLock(root, { lockWaitMs = 5000 } = {}, fn) {
  const lockFile = paths(root).lock;
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + lockWaitMs;
  while (!tryAcquire(lockFile, token)) {
    if (Date.now() >= deadline) throw lockBusy(lockFile);
    sleep(LOCK_POLL_MS);
  }
  const prev = heldToken;
  heldToken = token;
  try {
    return fn(token);
  } finally {
    heldToken = prev;
    release(lockFile, token);
  }
}

/** Async lock for long-lived processes: waits with timers, never blocks the event loop. fn gets the lock token. */
export async function withLockAsync(root, { lockWaitMs = 5000 } = {}, fn) {
  const lockFile = paths(root).lock;
  const token = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + lockWaitMs;
  while (!tryAcquire(lockFile, token)) {
    if (Date.now() >= deadline) throw lockBusy(lockFile);
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
  try {
    return await fn(token);
  } finally {
    release(lockFile, token);
  }
}

// ---- writing ----

/** Append one line and fsync it. */
function appendDurable(file, text) {
  const fd = fs.openSync(file, 'a');
  try {
    if (CRASH_AT === 'mid-log' || __test.failAt === 'mid-log') {
      fs.writeSync(fd, text.slice(0, Math.max(1, Math.floor(text.length / 2))));
      fs.fsyncSync(fd);
      point('mid-log');
    }
    fs.writeSync(fd, text);
    fsyncFd(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** timeline.json through a temp file (fsync, rename, fsync of the folder); crash points inside for the tests. */
function writeTimeline(file, text) {
  writeFileAtomic(file, text, {
    hook: (stage, fd, body) => {
      if (stage === 'tmp' && (CRASH_AT === 'mid-tmp' || __test.failAt === 'mid-tmp')) {
        fs.writeSync(fd, body.slice(0, Math.floor(body.length / 2)));
        point('mid-tmp');
      }
      if (stage === 'renamed-not-yet') point('after-tmp');
    },
  });
}

const TAIL_CHUNK = 64 * 1024;

/**
 * The last complete log line, read from the end of the file only.
 * Returns {entry} or {entry: null} for an empty/missing log, or {torn: true} when the tail is not a clean line.
 */
export function lastLogEntry(root) {
  const file = paths(root).log;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return { entry: null };
    throw e;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { entry: null };
    for (let chunk = TAIL_CHUNK; ; chunk *= 2) {
      const len = Math.min(size, chunk);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const text = buf.toString('utf8');
      if (!text.endsWith('\n')) return { torn: true };
      const body = text.replace(/\s+$/, ''); // blank lines at the end carry nothing
      if (!body) {
        if (len < size) continue;
        return { entry: null };
      }
      const nl = body.lastIndexOf('\n');
      if (nl < 0 && len < size) continue; // the last line is longer than the window
      try {
        const entry = JSON.parse(body.slice(nl + 1));
        if (!entry || typeof entry !== 'object' || !Number.isInteger(entry.seq) || !Number.isInteger(entry.rev)) return { torn: true };
        return { entry };
      } catch {
        return { torn: true };
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The next seq, after checking the end of the log against the timeline (reads the log tail only). Refuses with
 * E_DAMAGED (nothing written) when the last line is half-written or is for a rev the timeline never reached.
 */
function nextSeq(root, rev) {
  const logName = relName(root, paths(root).log);
  const { entry, torn } = lastLogEntry(root);
  if (torn) throw damaged(root, `${logName} ends with a half-written line (a save was cut off)`);
  if (entry && entry.rev > rev) {
    throw damaged(root, `the last line of ${logName} is for rev ${entry.rev}, but edit/timeline.json is at rev ${rev} (a save was cut off between the two files, so that edit did not happen)`);
  }
  return (entry?.seq ?? 0) + 1;
}

/**
 * Log first (fsynced), then replace timeline.json (temp file, fsync, rename, fsync of the folder): a crash between
 * them leaves an extra log line for a rev the timeline never reached, which reads ignore and writes refuse until
 * `ai-cut doctor --repair` moves it aside.
 */
function persist(root, before, after, fields, token) {
  const p = paths(root);
  const seq = nextSeq(root, before.rev);
  after.rev = before.rev + 1;
  const entry = { seq, rev: after.rev, ts: new Date().toISOString(), ...fields };
  assertOwner(p.lock, token);
  point('before-log');
  appendDurable(p.log, JSON.stringify(entry) + '\n');
  point('after-log');
  writeTimeline(p.timeline, serialize(after));
  point('after-rename');
  return { rev: after.rev, seq, timeline: after, entry, ...(entry.vo_moved ? { vo_moved: entry.vo_moved } : {}) };
}

/** apply(), turning a refusal caused by a broken timeline.json (not by the op) into E_DAMAGED. */
function applyChecked(root, before, op) {
  try {
    return apply(before, op);
  } catch (e) {
    if (e.code === 'E_INVALID') {
      const { ok, errors } = validate(before);
      if (!ok) throw damaged(root, `edit/timeline.json fails the schema check (${errors[0]})`);
    }
    throw e;
  }
}

/** What changed after `baseRev` (for E_CONFLICT): [{rev, actor, op, ids}], oldest first, the last 8 at most. */
function changesSince(root, baseRev) {
  try {
    return readLog(root)
      .filter((l) => l.rev > baseRev)
      .slice(-8)
      .map((l) => {
        const a = l.inverse?.args ?? {};
        const ids = [...Object.keys(a.slots ?? {}), ...Object.keys(a.vo_lines ?? {}), ...Object.values(a.tracks ?? {}).flatMap((c) => Object.keys(c?.items ?? {}))];
        return { rev: l.rev, actor: l.actor ?? null, op: l.op, ids: [...new Set(ids)].slice(0, 6) };
      });
  } catch {
    return [];
  }
}

/** E_CONFLICT: the base rev is stale; says who changed what since and the command that lists it. */
function conflict(root, baseRev, rev) {
  const since = changesSince(root, baseRev);
  const said = since.map((c) => `rev ${c.rev} ${c.op}${c.ids.length ? ` ${c.ids.join(', ')}` : ''} by ${c.actor ?? 'someone'}`).join('; ');
  const msg = `base rev ${baseRev} is stale, timeline is at rev ${rev}${said ? `. Changed since: ${said}` : ''}. ` +
    `Reload and try again (ai-cut log --since-rev ${baseRev} --root ${shellPath(path.resolve(root))} lists the changes)`;
  return fail('E_CONFLICT', msg, { rev, since });
}

function checkBase(root, baseRev, rev) {
  if (baseRev == null) return;
  if (!Number.isInteger(baseRev)) throw fail('E_INVALID', `base rev must be a whole number, got ${JSON.stringify(baseRev)}`, { field: 'base_rev' });
  if (baseRev !== rev) throw conflict(root, baseRev, rev);
}

function commitBody(root, op, opts, token) {
  const { text, tl: before } = readTimelineFile(root);
  checkBase(root, opts.baseRev ?? op.base_rev, before.rev);
  nextSeq(root, before.rev); // refuse a damaged log before doing any work
  const { timeline, inverse, vo_moved: voMoved } = applyChecked(root, before, op);
  if (backupDue(root, before.rev, op.op)) tryBackup(root, text, before.rev);
  // vo_moved (VO re-timing): narration lines this op made wait or let back, kept in the log line for callers
  return persist(root, before, timeline, { actor: op.actor ?? 'agent', op: op.op, args: op.args ?? {}, inverse, ...(voMoved ? { vo_moved: voMoved } : {}) }, token);
}

/** Apply one op under the lock. opts: {baseRev, lockWaitMs}. */
export function commit(root, op, opts = {}) {
  return withLock(root, opts, (token) => commitBody(root, op, opts, token));
}

/** Active (undo) and undone (redo) lines, replayed from the log. set-seen is not part of history. */
export function history(log) {
  const undoStack = [];
  const redoStack = [];
  for (const line of log) {
    if (line.op === 'set-seen') continue;
    if (line.op === 'undo') {
      // per-actor undo can take a line from the middle of the stack: remove the one it names (else the top)
      const at = undoStack.findLastIndex((l) => l.seq === line.args?.undoes);
      undoStack.splice(at < 0 ? undoStack.length - 1 : at, 1);
      redoStack.push(line);
    } else if (line.op === 'redo') {
      const at = redoStack.findLastIndex((l) => l.seq === line.args?.redoes);
      redoStack.splice(at < 0 ? redoStack.length - 1 : at, 1);
      undoStack.push(line);
    } else {
      undoStack.push(line);
      redoStack.length = 0;
    }
  }
  return { undoStack, redoStack };
}

function stepBody(root, kind, actor, opts, token) {
  const { text, tl: before } = readTimelineFile(root);
  checkBase(root, opts.baseRev, before.rev);
  nextSeq(root, before.rev);
  const { entries, cutAt } = logAfterDamage(root, before.rev);
  const stack = history(entries)[kind === 'undo' ? 'undoStack' : 'redoStack'];
  let line = stack.at(-1);
  if (opts.mine && kind === 'undo') line = mineLine(entries, stack, actor, before);
  if (!line) {
    if (cutAt) throw damaged(root, `nothing to ${kind} after the damaged line ${cutAt} of edit/timeline.ops.jsonl: undo cannot reach past it`);
    throw fail('E_NOT_FOUND', `nothing to ${kind}`);
  }
  if (line.inverse?.op !== 'restore') throw damaged(root, `the log line seq ${line.seq} has no inverse to ${kind} with`);
  let done;
  try {
    done = applyChecked(root, before, { ...line.inverse, actor });
  } catch (e) {
    if (opts.mine && (e.code === 'E_INVALID' || e.code === 'E_OVERLAP')) {
      throw fail('E_CONFLICT', `cannot undo your ${line.op} (rev ${line.rev}) on its own: later edits build on it (${e.message}). Plain undo steps back through everything`, { rev: before.rev });
    }
    throw e;
  }
  const { timeline, inverse } = done;
  if (backupDue(root, before.rev, kind)) tryBackup(root, text, before.rev);
  const args = { [kind === 'undo' ? 'undoes' : 'redoes']: line.seq };
  return persist(root, before, timeline, { actor, op: kind, args, inverse }, token);
}

/**
 * Per-actor undo: the actor's own last op that is not undone, unless a later line by someone else changed anything its
 * inverse puts back (E_CONFLICT naming who changed what). set-seen lines are not history.
 */
function mineLine(entries, stack, actor, current) {
  const line = stack.findLast((l) => l.actor === actor);
  if (!line) throw fail('E_NOT_FOUND', `nothing of ${actor}'s to undo`);
  const mine = touchedKeys(line);
  // by value: what the op's inverse restores must still be what the op left (later edits that cancelled out are no clash)
  let atOp;
  try {
    atOp = timelineAt(current, entries, line.rev);
  } catch {
    atOp = null; // the log cannot rebuild that rev: fall back to comparing every later edit by the keys it touched
  }
  const differs = atOp ? new Set([...mine].filter((k) => !same(valueOfKey(atOp, k), valueOfKey(current, k)))) : mine;
  const clashes = [];
  if (differs.size) {
    for (const later of entries) {
      if (later.seq <= line.seq || later.actor === actor || later.op === 'set-seen') continue;
      const hit = [...touchedKeys(later)].filter((k) => differs.has(k));
      if (hit.length) clashes.push({ rev: later.rev, actor: later.actor ?? 'someone', op: later.op, keys: hit.slice(0, 4) });
    }
    if (!clashes.length) clashes.push({ rev: current.rev, actor: 'someone', op: 'edit', keys: [...differs].slice(0, 4) });
  }
  if (clashes.length) {
    const said = clashes.slice(0, 4).map((c) => `${c.actor} changed ${c.keys.map((k) => k.replace(/^[a-z]+:/, '')).join(', ')} (rev ${c.rev} ${c.op})`).join('; ');
    throw fail('E_CONFLICT', `cannot undo your ${line.op} (rev ${line.rev}): ${said} since. Undo that first, or use plain undo`, { rev: line.rev, since: clashes });
  }
  return line;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The value a touchedKeys key stands for in `tl` (undefined when absent). */
function valueOfKey(tl, key) {
  const [kind, ...rest] = key.split(':');
  const id = rest.join(':');
  switch (kind) {
    case 'slot': return Object.hasOwn(tl.slots, id) ? tl.slots[id] : undefined;
    case 'vo': return Object.hasOwn(tl.vo_lines, id) ? tl.vo_lines[id] : undefined;
    case 'view': return tl.views && Object.hasOwn(tl.views, id) ? tl.views[id] : undefined;
    case 'markers': return tl.markers;
    case 'item': {
      for (const t of tl.tracks) {
        const it = t.items.find((i) => i.id === id);
        if (it) return { track: t.id, item: it };
      }
      return undefined;
    }
    case 'order': return tl.tracks.find((t) => t.id === id)?.items.map((i) => i.id);
    case 'track': { const t = tl.tracks.find((x) => x.id === id); return t && { at: tl.tracks.indexOf(t), t }; }
    case 'trackfield': { const t = tl.tracks.find((x) => x.id === id); if (!t) return undefined; const { items: _i, ...rest2 } = t; return rest2; }
    default: return undefined;
  }
}

export const undo = (root, actor = 'agent', opts = {}) => withLock(root, opts, (token) => stepBody(root, 'undo', actor, opts, token));
export const redo = (root, actor = 'agent', opts = {}) => withLock(root, opts, (token) => stepBody(root, 'redo', actor, opts, token));

// ---- async path (the ai-cut daemon): one in-process queue per root, then the shared lockfile ----

const queues = new Map();

/** Run fn after every earlier job for the same root has settled (a failure does not stop the queue). */
function enqueue(root, fn) {
  const key = path.resolve(root);
  const prev = queues.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

export const commitAsync = (root, op, opts = {}) =>
  enqueue(root, () => withLockAsync(root, opts, (token) => commitBody(root, op, opts, token)));
export const undoAsync = (root, actor = 'agent', opts = {}) =>
  enqueue(root, () => withLockAsync(root, opts, (token) => stepBody(root, 'undo', actor, opts, token)));
export const redoAsync = (root, actor = 'agent', opts = {}) =>
  enqueue(root, () => withLockAsync(root, opts, (token) => stepBody(root, 'redo', actor, opts, token)));
