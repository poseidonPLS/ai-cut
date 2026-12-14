// ai-cut P4 versions (docs/DESIGN.md "P4 contract"): named copies of the cut in <episode>/edit/versions/<name>.json.
// Saving never touches the timeline or the ops log. Restoring is ONE `restore` op (one Undo step) through the normal
// commit path, labelled "version <name>". Deleting moves the file into edit/versions/.trash/ (never unlinks).

import fs from 'node:fs';
import path from 'node:path';
import { diff } from './diff.mjs';
import { restoreArgsTo } from './ops.mjs';
import { endOf } from './query.mjs';
import { fail, validate } from './schema.mjs';
import { load } from './store.mjs';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/;

/** A version name: letters, digits, . _ -, at most 60, starting with a letter or digit. */
export function assertVersionName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw fail('E_INVALID', `version name must be 1 to 60 letters, digits, ".", "_" or "-", starting with a letter or digit, got ${JSON.stringify(name)}`);
  }
  return name;
}

const within = (child, parent) => child === parent || child.startsWith(parent + path.sep);

/** The real path of `p` or of its nearest parent that exists (what a mkdir -p of `p` would build under). */
function nearestReal(p) {
  for (let cur = p; ; cur = path.dirname(cur)) {
    try {
      return fs.realpathSync(cur);
    } catch (e) {
      if (e.code !== 'ENOENT' || path.dirname(cur) === cur) throw e;
    }
  }
}

/** mkdir -p `dir`, refused (nothing made) when the nearest existing parent already resolves outside `inside`. */
function mkdirInside(dir, inside, what) {
  if (!within(nearestReal(dir), inside)) throw fail('E_FORBIDDEN', `${what} resolves outside the episode`);
  fs.mkdirSync(dir, { recursive: true });
}

/** edit/versions of an episode, made if missing, refused if it (or edit/) resolves outside the episode. */
function versionsDir(root, { create = false } = {}) {
  const realRoot = fs.realpathSync(root);
  const dir = path.join(realRoot, 'edit', 'versions');
  if (create) mkdirInside(dir, realRoot, 'edit/versions');
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return null; // none yet
  }
  if (!within(real, realRoot)) throw fail('E_FORBIDDEN', 'edit/versions resolves outside the episode');
  return real;
}

function fileOf(root, name, { mustExist = true } = {}) {
  assertVersionName(name);
  const dir = versionsDir(root);
  const file = dir ? path.join(dir, `${name}.json`) : null;
  if (!file || !fs.existsSync(file)) {
    if (mustExist) throw fail('E_NOT_FOUND', `no version named ${name}`);
    return file;
  }
  const real = fs.realpathSync(file);
  if (!within(real, dir) || !fs.statSync(real).isFile()) throw fail('E_FORBIDDEN', `version ${name} is not a plain file inside edit/versions`);
  return real;
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** The saved document {name, note, rev, saved_at, actor, timeline}; its timeline is checked. */
export function readVersion(root, name) {
  const file = fileOf(root, name);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw fail('E_INVALID', `version ${name} is not readable JSON`);
  }
  const { ok, errors } = validate(doc?.timeline);
  if (!ok) throw fail('E_INVALID', `version ${name} does not hold a valid timeline: ${errors[0]}`, { errors });
  return doc;
}

/** Save the cut as it is now. Refuses an existing name unless force. Returns {name, rev, saved_at, file}. */
export function saveVersion(root, { name, note = '', force = false, actor = 'agent' } = {}) {
  assertVersionName(name);
  if (typeof note !== 'string' || note.length > 2000) throw fail('E_INVALID', 'note must be text of at most 2000 characters');
  const timeline = load(root);
  const dir = versionsDir(root, { create: true });
  const file = path.join(dir, `${name}.json`);
  if (fs.existsSync(file) && !force) throw fail('E_EXISTS', `a version named ${name} already exists (use force to replace it)`);
  if (fs.existsSync(file)) fileOf(root, name); // a replaced version must be a plain file inside the folder
  const doc = { name, note, rev: timeline.rev, saved_at: new Date().toISOString(), actor, timeline };
  writeAtomic(file, JSON.stringify(doc, null, 1) + '\n');
  return { name, rev: timeline.rev, saved_at: doc.saved_at, file: path.relative(fs.realpathSync(root), file).split(path.sep).join('/') };
}

/** Every saved version, oldest first: [{name, note, rev, saved_at, actor, dur_f}] (unreadable ones carry error). */
export function listVersions(root) {
  const dir = versionsDir(root);
  if (!dir) return [];
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json') || !NAME_RE.test(f.slice(0, -5))) continue;
    const name = f.slice(0, -5);
    try {
      const doc = readVersion(root, name);
      out.push({ name, note: doc.note ?? '', rev: doc.rev ?? doc.timeline.rev, saved_at: doc.saved_at ?? null, actor: doc.actor ?? null, dur_f: endOf(doc.timeline) });
    } catch (e) {
      out.push({ name, error: e.message });
    }
  }
  return out.sort((a, b) => String(a.saved_at ?? '').localeCompare(String(b.saved_at ?? '')) || a.name.localeCompare(b.name));
}

/** What changed from the version to the cut now: diff() sentences, plus {name}. */
export function versionDiff(root, name, current = load(root)) {
  const doc = readVersion(root, name);
  return { name, ...diff(doc.timeline, current, { log: [] }) };
}

/**
 * The one op that takes the cut back to the version: {op: 'restore', args: {..., label: "version <name>"}, base_rev}.
 * Refused when the cut already matches it.
 */
export function restoreOp(root, name, current = load(root)) {
  const doc = readVersion(root, name);
  const args = restoreArgsTo(current, doc.timeline);
  if (!Object.keys(args).length) throw fail('E_INVALID', `the cut already matches version ${name}`);
  return { op: 'restore', args: { ...args, label: `version ${name}` }, base_rev: current.rev };
}

/** Move a version into edit/versions/.trash/ (kept, never unlinked). Returns {name, trashed} (episode-relative). */
export function deleteVersion(root, name) {
  const file = fileOf(root, name);
  const dir = path.dirname(file); // the real edit/versions (fileOf checked it)
  mkdirInside(path.join(dir, '.trash'), dir, 'edit/versions/.trash');
  const trash = fs.realpathSync(path.join(dir, '.trash'));
  if (!within(trash, dir) || trash === dir || !fs.statSync(trash).isDirectory()) throw fail('E_FORBIDDEN', 'edit/versions/.trash resolves outside edit/versions');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let dest = path.join(trash, `${name}.${stamp}.json`);
  for (let k = 2; fs.existsSync(dest); k++) dest = path.join(trash, `${name}.${stamp}-${k}.json`);
  fs.renameSync(file, dest);
  return { name, trashed: path.relative(fs.realpathSync(root), dest).split(path.sep).join('/') };
}
