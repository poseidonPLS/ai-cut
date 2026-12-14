// ai-cut doctor (Robustness, 7 Dec 2026): checks an episode's timeline files and, with repair, does only safe,
// reversible fixes. It never deletes anything but a stale lock of a dead process; every line it takes out of the log
// is first appended to edit/timeline.ops.bad.jsonl, a broken timeline.json is copied aside before it is rebuilt.

import fs from 'node:fs';
import path from 'node:path';
import { backupsDir, listBackups, tryBackup, writeFileAtomic } from './backups.mjs';
import { earliestRev, replayForward, timelineAt } from './history.mjs';
import { isRelPath, validate } from './schema.mjs';
import { parseLogText, paths, pidAlive, readLock, readTimelineFile, serialize, shellPath, withLock } from './store.mjs';

const STALE_LOCK_MS = 30_000;
const CACHE_DIRS = ['preview', 'seg', 'snd', 'gfx']; // edit/cut folders that are rebuilt when needed
const SIZE_SCAN_MAX = 200_000; // stop counting a folder after this many entries

const rel = (root, file) => path.relative(root, file).split(path.sep).join('/');

function dirSize(dir) {
  let bytes = 0;
  let files = 0;
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < SIZE_SCAN_MAX) {
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      seen++;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        try {
          bytes += fs.lstatSync(p).size;
          files++;
        } catch {
          /* gone */
        }
      }
    }
  }
  return { bytes, files, partial: seen >= SIZE_SCAN_MAX };
}

const mb = (b) => `${(b / 1e6).toFixed(1)} MB`;

/** Read the timeline: {state: ok|missing|damaged|schema|invalid, tl?, text?, message}. */
function timelineState(root) {
  try {
    const { text, tl } = readTimelineFile(root);
    const v = validate(tl);
    if (!v.ok) return { state: 'invalid', tl, text, message: `edit/timeline.json fails the schema check: ${v.errors[0]}${v.errors.length > 1 ? ` (and ${v.errors.length - 1} more)` : ''}` };
    return { state: 'ok', tl, text };
  } catch (e) {
    const state = e.code === 'E_NOT_FOUND' ? 'missing' : e.code === 'E_SCHEMA' ? 'schema' : 'damaged';
    return { state, message: e.message.replace(/\. Nothing was changed\. Run: .*$/, '') };
  }
}

function readLogFile(root) {
  try {
    return { text: fs.readFileSync(paths(root).log, 'utf8') };
  } catch (e) {
    if (e.code === 'ENOENT') return { text: null };
    return { text: null, error: e.message };
  }
}

/** Every finding about one episode: [{id, status: ok|info|warn|error, message, fix?, file?}] plus parsed state. */
function inspect(root) {
  const p = paths(root);
  const checks = [];
  const add = (id, status, message, extra = {}) => checks.push({ id, status, message, ...extra });
  const cmdRepair = `ai-cut doctor --repair --root ${shellPath(root)}`;
  const t = timelineState(root);
  const backups = listBackups(root);

  // 1. timeline.json
  if (t.state === 'ok') add('timeline', 'ok', `edit/timeline.json reads and passes the schema check (rev ${t.tl.rev})`, { file: 'edit/timeline.json' });
  else if (t.state === 'schema') add('timeline', 'error', t.message, { file: 'edit/timeline.json', fix: `use the ai-cut that wrote it, or go back to a backup: ai-cut backups ls --root ${shellPath(root)}` });
  else {
    const can = backups.length ? `${cmdRepair} rebuilds it from the newest backup (rev ${backups[0].rev}) and the ops log, after copying the broken file aside` : 'there is no backup to rebuild it from (edit/cut/backups is empty)';
    add('timeline', 'error', t.message, { file: 'edit/timeline.json', fix: can });
  }

  // 2. the ops log
  const logRead = readLogFile(root);
  let parsed = { entries: [], bad: [], torn: null, rows: [] };
  if (logRead.error) add('log', 'error', `edit/timeline.ops.jsonl cannot be read: ${logRead.error}`, { file: 'edit/timeline.ops.jsonl' });
  else if (logRead.text == null) add('log', 'ok', 'no ops log yet (no edits since import)', { file: 'edit/timeline.ops.jsonl' });
  else {
    parsed = parseLogText(logRead.text);
    const { entries, bad, torn } = parsed;
    const tlRev = t.tl?.rev;
    let clean = true;
    if (torn) {
      clean = false;
      const whole = torn.entry && (tlRev == null || torn.entry.rev <= tlRev);
      add('log-tail', 'error', `edit/timeline.ops.jsonl ends with a half-written line (line ${torn.line}, ${torn.text.length} characters): a save was cut off. Edits are refused until it is fixed`, {
        file: 'edit/timeline.ops.jsonl',
        fix: whole ? `${cmdRepair} adds the missing line end (the line is complete)` : `${cmdRepair} moves it to edit/timeline.ops.bad.jsonl (that edit did not happen)`,
      });
    }
    if (bad.length) {
      clean = false;
      add('log-lines', 'error', `edit/timeline.ops.jsonl has ${bad.length} damaged line(s) in the middle (line ${bad.slice(0, 5).map((b) => b.line).join(', ')}${bad.length > 5 ? ', ...' : ''}). The timeline is not affected, but undo and "what changed" cannot reach past them`, {
        file: 'edit/timeline.ops.jsonl',
        fix: 'not repaired automatically (those lines are kept). Undo still works for edits after the damage',
      });
    }
    const seqs = entries.map((e) => e.seq);
    const dupSeq = seqs.filter((s, i) => seqs.indexOf(s) !== i);
    const revs = entries.map((e) => e.rev);
    const dupRev = [...new Set(revs.filter((r, i) => revs.indexOf(r) !== i))];
    const gaps = [];
    for (let i = 1; i < revs.length; i++) if (revs[i] !== revs[i - 1] + 1 && !dupRev.includes(revs[i])) gaps.push([revs[i - 1], revs[i]]);
    if (dupRev.length || dupSeq.length) {
      clean = false;
      add('log-revs', 'error', `edit/timeline.ops.jsonl has the same rev more than once (rev ${dupRev.slice(0, 5).join(', ')}${dupSeq.length ? `; seq ${[...new Set(dupSeq)].slice(0, 5).join(', ')} repeats` : ''}): two writers saved at once. Undo and "what changed" cannot reach past rev ${Math.max(...dupRev, 0)}`, {
        file: 'edit/timeline.ops.jsonl',
        fix: 'not repaired automatically; the timeline itself reads fine. Check the cut, then save a version (ai-cut version save) as a fresh starting point',
      });
    }
    if (gaps.length) {
      clean = false;
      add('log-gaps', 'warn', `edit/timeline.ops.jsonl skips revs (${gaps.slice(0, 3).map(([a, b]) => `${a} to ${b}`).join(', ')}): undo and "what changed" cannot reach past the gap`, { file: 'edit/timeline.ops.jsonl' });
    }
    if (tlRev != null && entries.length) {
      const last = entries.at(-1);
      const orphans = entries.filter((e) => e.rev > tlRev);
      if (orphans.length) {
        clean = false;
        add('log-ahead', 'error', `edit/timeline.ops.jsonl has ${orphans.length} line(s) for revs the timeline never reached (log ends at rev ${last.rev}, edit/timeline.json is at rev ${tlRev}): a save was cut off between the two files, those edits did not happen. Edits are refused until it is fixed`, {
          file: 'edit/timeline.ops.jsonl',
          fix: `${cmdRepair} moves them to edit/timeline.ops.bad.jsonl`,
        });
      } else if (last.rev < tlRev) {
        add('log-behind', 'warn', `edit/timeline.ops.jsonl ends at rev ${last.rev} but edit/timeline.json is at rev ${tlRev}: the log is missing its last lines (or timeline.json was put back by hand). Undo cannot reach past rev ${tlRev}`, { file: 'edit/timeline.ops.jsonl' });
      }
    }
    if (clean && checks.every((c) => !c.id.startsWith('log-'))) add('log', 'ok', `edit/timeline.ops.jsonl: ${entries.length} lines, revs ${entries[0]?.rev ?? '-'} to ${entries.at(-1)?.rev ?? '-'}`, { file: 'edit/timeline.ops.jsonl' });

    // 3. replay the inverses from the current timeline
    if (t.state === 'ok' && !bad.length) {
      const valid = entries.filter((e) => e.rev <= t.tl.rev);
      const lo = earliestRev(t.tl, valid);
      try {
        timelineAt(t.tl, valid, lo);
        add('replay', 'ok', lo < t.tl.rev ? `undo history rebuilds cleanly from rev ${t.tl.rev} back to rev ${lo}` : 'no undo history to replay');
      } catch (e) {
        add('replay', 'error', `walking the log back from rev ${t.tl.rev} fails: ${e.message}`, { fix: 'undo and "what changed" may refuse; the timeline itself reads fine' });
      }
    }
  }

  // 4. the lock
  const lock = fs.existsSync(p.lock) ? readLock(p.lock) : undefined;
  if (lock === undefined) add('lock', 'ok', 'no lock held');
  else if (lock === null) add('lock', 'warn', 'edit/.timeline.lock is unreadable (half-written); the next save breaks it after 30 s', { file: 'edit/.timeline.lock' });
  else {
    const age = Number.isFinite(lock.ts) ? (Date.now() - lock.ts) / 1000 : null;
    const ageText = age == null ? '' : ` for ${age.toFixed(1)} s`;
    if (!pidAlive(lock.pid)) add('lock', 'warn', `edit/.timeline.lock was left by process ${lock.pid}, which is no longer running${ageText} (a crash)`, { file: 'edit/.timeline.lock', fix: `${cmdRepair} removes it (the next save would also break it)` });
    else if (age != null && age * 1000 > STALE_LOCK_MS) add('lock', 'warn', `edit/.timeline.lock is held by running process ${lock.pid}${ageText}, far longer than a save takes: it may be stuck`, { file: 'edit/.timeline.lock', fix: `if that process is stuck, stop it (kill ${lock.pid}); the next save breaks a lock older than 30 s` });
    else add('lock', 'info', `a save is in progress (process ${lock.pid}${ageText})`, { file: 'edit/.timeline.lock' });
  }

  // 5. temp files left by a crash
  const temps = [];
  const scan = (dir, re) => {
    try {
      for (const n of fs.readdirSync(dir)) if (re.test(n)) temps.push(rel(root, path.join(dir, n)));
    } catch {
      /* no folder */
    }
  };
  scan(p.dir, /(\.tmp$)|(^\.timeline\.lock\.stale\.)/);
  scan(backupsDir(root), /\.tmp$/);
  scan(path.join(p.dir, 'versions'), /\.tmp$/);
  if (temps.length) add('temp', 'warn', `${temps.length} temp file(s) left by a crash: ${temps.slice(0, 5).join(', ')}${temps.length > 5 ? ', ...' : ''}`, { fix: 'safe to remove once no save is running (they are never read)' });
  else add('temp', 'ok', 'no temp files left by a crash');

  // 6. media the active takes name
  if (t.tl) {
    const missing = [];
    const check = (what, file) => {
      if (typeof file !== 'string' || !isRelPath(file)) return;
      if (!fs.existsSync(path.join(root, file))) missing.push(`${what}: ${file}`);
    };
    for (const [id, s] of Object.entries(t.tl.slots ?? {})) if (s?.active != null) check(`slot ${id}`, s.candidates?.[s.active]?.file);
    for (const [id, l] of Object.entries(t.tl.vo_lines ?? {})) check(`vo line ${id}`, l?.active != null ? l.candidates?.[l.active]?.file : l?.wav);
    for (const tr of t.tl.tracks ?? []) for (const it of tr?.items ?? []) if (it?.file) check(`item ${it.id}`, it.file);
    if (missing.length) add('media', 'warn', `${missing.length} media file(s) the cut plays are missing: ${missing.slice(0, 6).join('; ')}${missing.length > 6 ? '; ...' : ''}`, { fix: 'put the files back, or pick another take (ai-cut pick)', missing });
    else add('media', 'ok', 'every media file the cut plays is there');
  }

  // 7. caches that are safe to clear (size only)
  const caches = [];
  for (const d of CACHE_DIRS) {
    const dir = path.join(p.dir, 'cut', d);
    if (!fs.existsSync(dir)) continue;
    const s = dirSize(dir);
    caches.push({ dir: rel(root, dir), ...s });
  }
  if (caches.length) {
    const total = caches.reduce((n, c) => n + c.bytes, 0);
    add('cache', 'info', `${mb(total)} in caches that are safe to clear (rebuilt when needed): ${caches.map((c) => `${c.dir} ${mb(c.bytes)}${c.partial ? '+' : ''}`).join(', ')}`, { caches });
  }

  // 8. backups
  if (backups.length) add('backups', 'info', `${backups.length} backup(s) in edit/cut/backups, newest rev ${backups[0].rev} (${new Date(backups[0].mtimeMs).toISOString()})`);
  else add('backups', t.state === 'ok' ? 'info' : 'warn', 'no backups yet (the next save makes the first one)');

  return { checks, t, parsed, backups, lock };
}

/** Newest backup that reads and passes the schema check: {rev, file, text, timeline} or null. */
function newestGoodBackup(backups) {
  for (const b of backups) {
    try {
      const text = fs.readFileSync(b.file, 'utf8');
      const tl = JSON.parse(text);
      if (validate(tl).ok) return { ...b, text, timeline: tl };
    } catch {
      /* try an older one */
    }
  }
  return null;
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/** Append lines to the bad log, fsynced. */
function appendBad(file, lines, why) {
  const head = `${JSON.stringify({ moved_by: 'ai-cut doctor --repair', at: new Date().toISOString(), why })}\n`;
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, head + lines.map((l) => `${l}\n`).join(''));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** The safe repairs. Returns the list of plain sentences saying what was done (and what was not). */
function repairAll(root, found) {
  const p = paths(root);
  const did = [];
  // a stale lock of a dead process: the only thing doctor removes
  if (found.lock && !pidAlive(found.lock.pid)) {
    try {
      fs.rmSync(p.lock);
      did.push(`removed edit/.timeline.lock left by process ${found.lock.pid}, which is no longer running`);
    } catch (e) {
      did.push(`could not remove the stale lock: ${e.message}`);
    }
  }
  const needsTimeline = ['missing', 'damaged', 'invalid'].includes(found.t.state);
  const { torn } = found.parsed;
  const tlRevNow = found.t.tl?.rev;
  const orphansNow = tlRevNow != null ? found.parsed.entries.filter((e) => e.rev > tlRevNow) : [];
  if (!needsTimeline && !torn && !orphansNow.length) return did;
  try {
    withLock(root, { lockWaitMs: 2000 }, () => {
      if (found.t.state === 'ok') {
        const b = tryBackup(root, found.t.text, found.t.tl.rev);
        if (b) did.push(`kept a copy of edit/timeline.json at ${rel(root, b)}`);
      }
      // re-read under the lock: nothing may have changed since inspect, but be sure
      const logText = (() => {
        try {
          return fs.readFileSync(p.log, 'utf8');
        } catch {
          return '';
        }
      })();
      const parsed = parseLogText(logText);
      let tlRev = tlRevNow;
      if (needsTimeline) {
        const base = newestGoodBackup(listBackups(root));
        if (!base) {
          did.push('could not rebuild edit/timeline.json: there is no readable backup in edit/cut/backups');
          return;
        }
        const later = parsed.entries.filter((e) => e.rev > base.timeline.rev).sort((a, b) => a.rev - b.rev);
        const r = replayForward(base.timeline, later, parsed.entries);
        if (fs.existsSync(p.timeline)) {
          const aside = `${p.timeline}.broken-${stamp()}`;
          fs.copyFileSync(p.timeline, aside, fs.constants.COPYFILE_EXCL);
          did.push(`copied the broken edit/timeline.json to ${rel(root, aside)}`);
        }
        writeFileAtomic(p.timeline, serialize(r.timeline));
        tlRev = r.rev;
        did.push(`rebuilt edit/timeline.json at rev ${r.rev} from the backup of rev ${base.timeline.rev} (${rel(root, base.file)}) and ${r.replayed} log line(s)` +
          (r.stopped ? `; stopped at log seq ${r.stopped.seq} (rev ${r.stopped.rev}): ${r.stopped.why}` : ''));
      }
      // the log: a torn tail and lines for revs past the timeline go to the bad log; the rest keeps its bytes
      const keep = [];
      const move = [];
      for (const row of parsed.rows) {
        if (row.entry && tlRev != null && row.entry.rev > tlRev) move.push(row.text);
        else keep.push(row.text);
      }
      let tornFixed = null;
      if (parsed.torn) {
        const e = parsed.torn.entry;
        const lastKept = parsed.rows.filter((r) => r.entry && !(tlRev != null && r.entry.rev > tlRev)).at(-1)?.entry;
        if (e && tlRev != null && e.rev <= tlRev && (!lastKept || (e.seq > lastKept.seq && e.rev > lastKept.rev))) {
          keep.push(parsed.torn.text);
          tornFixed = 'end';
        } else {
          move.push(parsed.torn.text);
          tornFixed = 'moved';
        }
      }
      if (!move.length && tornFixed !== 'end') return;
      if (move.length) appendBad(p.bad, move, tlRev != null ? `log lines for revs past the timeline (rev ${tlRev}) or a half-written last line` : 'a half-written last line');
      writeFileAtomic(p.log, keep.map((l) => `${l}\n`).join(''));
      if (tornFixed === 'end') did.push('added the missing line end to the last line of edit/timeline.ops.jsonl (the line was complete)');
      const ahead = move.length - (tornFixed === 'moved' ? 1 : 0);
      if (tornFixed === 'moved') did.push('moved the half-written last line of edit/timeline.ops.jsonl to edit/timeline.ops.bad.jsonl');
      if (ahead) did.push(`moved ${ahead} log line(s) for revs the timeline never reached to edit/timeline.ops.bad.jsonl`);
    });
  } catch (e) {
    did.push(`did not touch the log or timeline: ${e.message}`);
  }
  return did;
}

/**
 * Check an episode (read-only) or, with repair, fix what is safe first and check again. Returns
 * {ok, root, rev, checks: [{id, status, message, fix?, file?}], repaired: [sentence]}. ok = no error left.
 */
export function doctor(rootIn, { repair = false } = {}) {
  const root = path.resolve(rootIn);
  if (!fs.existsSync(path.join(root, 'edit'))) {
    return { ok: false, root, rev: null, checks: [{ id: 'episode', status: 'error', message: `${root} has no edit folder: not an ai-cut episode` }], repaired: [] };
  }
  let found = inspect(root);
  let repaired = [];
  if (repair) {
    repaired = repairAll(root, found);
    if (repaired.length) found = inspect(root);
  }
  const { checks, t } = found;
  return { ok: !checks.some((c) => c.status === 'error'), root, rev: t.tl?.rev ?? null, checks, repaired };
}

/** Plain text for the CLI. */
export function doctorText(r) {
  const tag = { ok: 'ok   ', info: 'info ', warn: 'WARN ', error: 'ERROR' };
  const lines = r.checks.map((c) => `${tag[c.status]} ${c.id.padEnd(10)} ${c.message}${c.fix ? `\n${' '.repeat(17)}fix: ${c.fix}` : ''}`);
  if (r.repaired.length) lines.push('', 'repaired:', ...r.repaired.map((s) => `  - ${s}`));
  const errs = r.checks.filter((c) => c.status === 'error').length;
  const warns = r.checks.filter((c) => c.status === 'warn').length;
  lines.push('', errs ? `${errs} problem(s) need attention, ${warns} warning(s)` : `healthy${warns ? ` (${warns} warning(s))` : ''}`);
  return lines.join('\n');
}
