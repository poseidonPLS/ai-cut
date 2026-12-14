// ai-cut automatic backups (Robustness, 7 Dec 2026): copies of timeline.json in edit/cut/backups/timeline.rev-<N>.json,
// taken by the store before a commit every N revs, before any restore op, and by `doctor --repair`. Never in the way of
// an edit: a backup that cannot be written is skipped (doctor reports how old the newest one is).

import fs from 'node:fs';
import path from 'node:path';
import { fail } from './schema.mjs';

export const BACKUP_EVERY = () => Math.max(1, Number(process.env.AI_CUT_BACKUP_EVERY) || 25);
export const BACKUP_KEEP = () => Math.max(1, Number(process.env.AI_CUT_BACKUP_KEEP) || 40);
const NAME_RE = /^timeline\.rev-(\d+)(?:-(\d+))?\.json$/;

export const backupsDir = (root) => path.join(root, 'edit', 'cut', 'backups');

/** fsync stays on; AI_CUT_TEST_NO_FSYNC=1 turns it off for the long fuzz runs in the tests only (never set it for real work). */
export const fsyncFd = (fd) => {
  if (process.env.AI_CUT_TEST_NO_FSYNC !== '1') fs.fsyncSync(fd);
};

/** fsync a directory so a rename inside it is on disk (best effort: some file systems refuse). */
export function fsyncDir(dir) {
  if (process.env.AI_CUT_TEST_NO_FSYNC === '1') return;
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    /* not supported here */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Write `text` to `file` through a temp file in the same folder: fsync, rename, fsync the folder. */
export function writeFileAtomic(file, text, { hook = null } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    if (hook) hook('tmp', fd, text);
    fs.writeSync(fd, text);
    fsyncFd(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (hook) hook('renamed-not-yet');
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

/** Every backup, newest first: [{rev, file, name, mtimeMs, size}]. */
export function listBackups(root) {
  const dir = backupsDir(root);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = NAME_RE.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      out.push({ rev: Number(m[1]), n: Number(m[2] ?? 0), name, file, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      /* removed while we looked */
    }
  }
  return out.sort((a, b) => b.rev - a.rev || b.n - a.n || b.mtimeMs - a.mtimeMs);
}

/** True when a backup should be taken before committing on top of `rev`. */
export function backupDue(root, rev, op) {
  if (op === 'restore') return true;
  if (rev % BACKUP_EVERY() === 0) return true;
  return !fs.existsSync(backupsDir(root)); // the first commit on an episode keeps its starting point
}

/**
 * Keep a copy of `text` (timeline.json at `rev`). Skipped when the newest backup holds the same bytes. Keeps the
 * newest BACKUP_KEEP. Returns the file written, or null when skipped.
 */
export function writeBackup(root, text, rev) {
  const dir = backupsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const all = listBackups(root);
  const newest = all[0];
  if (newest && newest.size === Buffer.byteLength(text)) {
    try {
      if (fs.readFileSync(newest.file, 'utf8') === text) return null;
    } catch {
      /* unreadable: write a fresh one */
    }
  }
  let name = `timeline.rev-${rev}.json`;
  for (let k = 2; fs.existsSync(path.join(dir, name)); k++) {
    // never overwrite a backup: the same rev with other bytes (a rebuilt timeline) gets its own name
    if (fs.readFileSync(path.join(dir, name), 'utf8') === text) return null;
    name = `timeline.rev-${rev}-${k}.json`;
  }
  const file = path.join(dir, name);
  writeFileAtomic(file, text);
  for (const old of listBackups(root).slice(BACKUP_KEEP())) fs.rmSync(old.file, { force: true });
  return file;
}

/** The same, but never throws: a backup that cannot be written must not stop an edit. */
export function tryBackup(root, text, rev) {
  try {
    return writeBackup(root, text, rev);
  } catch {
    return null;
  }
}

/** One backup's timeline by rev (the newest file for that rev). E_NOT_FOUND when there is none. */
export function readBackup(root, rev) {
  const hit = listBackups(root).find((b) => b.rev === rev);
  if (!hit) throw fail('E_NOT_FOUND', `no backup of rev ${rev} in ${backupsDir(root)} (ai-cut backups ls lists them)`);
  try {
    return { ...hit, timeline: JSON.parse(fs.readFileSync(hit.file, 'utf8')) };
  } catch (e) {
    throw fail('E_DAMAGED', `the backup ${hit.file} is not readable JSON (${e.message}); try another rev`);
  }
}
