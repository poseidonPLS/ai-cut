// ai-cut writer front door for the CLI and the MCP server: the `ai-cut serve` daemon when it answers,
// else the store's lockfile path. Same result shape either way: {rev, seq, ids, via}.

import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBackup } from './backups.mjs';
import { restoreArgsTo } from './ops.mjs';
import { touchedIds } from './query.mjs';
import { fail, validate } from './schema.mjs';
import { commit, load, redo, undo } from './store.mjs';

export const CUT_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const daemonPort = () => Number(process.env.AI_CUT_PORT || 7878); // server.mjs DEFAULT_PORT

/** One HTTP call to the daemon on 127.0.0.1. Resolves {status, json}; rejects on network errors. */
function request(method, pathname, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port: daemonPort(),
        path: pathname,
        method,
        headers: {
          ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON (404 page, ...) */
          }
          resolve({ status: res.statusCode, json, text });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(data);
  });
}

// at most 5 s; AI_CUT_UP_CACHE_MS may only shorten it (tests)
const upCacheMs = () => Math.min(5000, Number(process.env.AI_CUT_UP_CACHE_MS ?? 5000) || 0);
let upCache = null; // {t, promise}

/** True when GET /api/health answers 200 within 300 ms. Cached for at most 5 s (a long-lived MCP server re-asks). */
export async function daemonUp() {
  if (!upCache || Date.now() - upCache.t >= upCacheMs()) {
    upCache = {
      t: Date.now(),
      promise: request('GET', '/api/health', undefined, 300).then(
        (r) => r.status === 200,
        () => false,
      ),
    };
  }
  return upCache.promise;
}

/** POST to the daemon. Returns the JSON on 200, null when the daemon cannot take it (fall back), else throws. */
async function viaDaemon(pathname, body) {
  let res;
  try {
    res = await request('POST', pathname, body, 60_000);
  } catch (e) {
    if (e.code === 'ECONNREFUSED') return null; // went away between health and now: nothing was sent
    throw fail('E_DAEMON', `ai-cut daemon did not answer: ${e.message}`);
  }
  if (res.status === 200 && res.json?.ok) return res.json;
  if (res.status === 404 && !res.json) return null; // a daemon without the cut routes
  if (res.json?.error === 'E_ROOT') return null; // episode outside its watched roots
  const err = res.json ?? {};
  throw fail(err.error ?? 'E_DAEMON', err.message ?? `daemon answered ${res.status}`, {
    ...(err.rev != null ? { rev: err.rev } : {}),
    ...(Array.isArray(err.since) ? { since: err.since } : {}),
    ...(typeof err.field === 'string' ? { field: err.field } : {}),
    ...(err.retryable ? { retryable: true } : {}),
  });
}

const localResult = (done) => ({ rev: done.rev, seq: done.seq, ids: touchedIds(done.entry), via: 'local', ...(done.vo_moved ? { vo_moved: done.vo_moved } : {}) });

/** Apply one op. op = {op, args, actor}. opts: {baseRev, local}. */
export async function writeOp(root, op, { baseRev, local = false } = {}) {
  const abs = path.resolve(root);
  if (!local && (await daemonUp())) {
    const json = await viaDaemon('/api/cut/op', { root: abs, baseRev, actor: op.actor, op: op.op, args: op.args ?? {} });
    if (json) return { rev: json.rev, seq: json.seq, ids: json.ids ?? [], via: 'daemon', ...(json.vo_moved ? { vo_moved: json.vo_moved } : {}) };
  }
  return localResult(commit(abs, op, { baseRev }));
}

/**
 * P4: go back to a saved version as ONE restore op (one Undo step). Through the daemon's version route when it is up
 * (it reads the version and the cut itself, so the request stays small), else computed here and committed.
 */
/** Go back to edit/cut/backups/timeline.rev-<rev>.json: ONE restore op through the normal commit path (one undo step). */
export async function restoreBackup(root, rev, actor, { baseRev, local = false } = {}) {
  const abs = path.resolve(root);
  const b = readBackup(abs, rev);
  const v = validate(b.timeline);
  if (!v.ok) throw fail('E_DAMAGED', `the backup ${b.file} fails the schema check (${v.errors[0]}); try another rev`);
  const current = load(abs);
  const args = restoreArgsTo(current, b.timeline);
  if (!Object.keys(args).length) throw fail('E_INVALID', `the cut already matches the backup of rev ${rev}`);
  const done = await writeOp(abs, { op: 'restore', args: { ...args, label: `backup rev ${rev}` }, actor }, { baseRev: baseRev ?? current.rev, local });
  return { ...done, backup: rev };
}

export async function restoreVersion(root, name, actor, { baseRev, local = false } = {}) {
  const abs = path.resolve(root);
  if (!local && (await daemonUp())) {
    const json = await viaDaemon('/api/cut/version/restore', { root: abs, name, actor, baseRev });
    if (json) return { rev: json.rev, seq: json.seq, ids: json.ids ?? [], via: 'daemon', label: json.label };
  }
  const { restoreOp } = await import('./versions.mjs');
  const op = restoreOp(abs, name);
  if (baseRev != null && baseRev !== op.base_rev) throw fail('E_CONFLICT', `base rev ${baseRev} is stale, timeline is at rev ${op.base_rev}`, { rev: op.base_rev });
  return { ...localResult(commit(abs, { op: op.op, args: op.args, actor }, { baseRev: op.base_rev })), label: op.args.label };
}

/** Undo or redo. */
export async function stepOp(kind, root, actor, { baseRev, local = false, mine = false } = {}) {
  const abs = path.resolve(root);
  // `mine` is forwarded by /api/cut/undo (routes.mjs), so per-actor undo also goes through the daemon (single writer)
  if (!local && (await daemonUp())) {
    const json = await viaDaemon(`/api/cut/${kind}`, { root: abs, baseRev, actor, ...(mine ? { mine: true } : {}) });
    if (json) return { rev: json.rev, seq: json.seq, ids: json.ids ?? [], via: 'daemon' };
  }
  return localResult((kind === 'undo' ? undo : redo)(abs, actor, { baseRev, ...(mine ? { mine: true } : {}) }));
}

// ---- py/preview.py ----------------------------------------------------------------

/** The preview command as argv: AI_CUT_PREVIEW_CMD (a JSON array, or one executable path), else python3 py/preview.py. */
export function previewCommand(override) {
  if (Array.isArray(override) && override.length) return override;
  const env = process.env.AI_CUT_PREVIEW_CMD;
  if (env) {
    if (env.trim().startsWith('[')) return JSON.parse(env);
    return [env];
  }
  return ['python3', path.join(CUT_DIR, 'py', 'preview.py')];
}

/** P4: the compile command as argv: AI_CUT_COMPILE_CMD (a JSON array, or one executable path), else python3 py/compile.py. */
export function compileCommand(override) {
  if (Array.isArray(override) && override.length) return override;
  const env = process.env.AI_CUT_COMPILE_CMD;
  if (env) {
    if (env.trim().startsWith('[')) return JSON.parse(env);
    return [env];
  }
  return ['python3', path.join(CUT_DIR, 'py', 'compile.py')];
}

/** U2: the playback-plan command as argv: AI_CUT_PLAN_CMD (a JSON array, or one executable path), else python3 py/plan.py. */
export function planCommand(override) {
  if (Array.isArray(override) && override.length) return override;
  const env = process.env.AI_CUT_PLAN_CMD;
  if (env) {
    if (env.trim().startsWith('[')) return JSON.parse(env);
    return [env];
  }
  return ['python3', path.join(CUT_DIR, 'py', 'plan.py')];
}

const KILL_GRACE_MS = 3000;

/**
 * Stop a preview child: SIGTERM, then SIGKILL after 3 s if it has not exited. A child started with group=true
 * (detached, its own process group) is signalled as a whole group, so ffmpeg grandchildren go too.
 */
export function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const signal = (sig) => {
    try {
      if (child.cutGroup && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      /* already gone */
    }
  };
  signal('SIGTERM');
  if (!child.cutKillTimer) {
    child.cutKillTimer = setTimeout(() => signal('SIGKILL'), KILL_GRACE_MS);
    child.cutKillTimer.unref?.();
    child.once('exit', () => clearTimeout(child.cutKillTimer));
  }
}

/**
 * Run preview.py once. Resolves its stdout JSON. opts: {cmd, onStderrLine, timeoutMs, inheritStderr, onChild, group}.
 * argv array, never a shell. group=true: own process group (detached) so a timeout kills the whole tree.
 * Rejects with code E_PREVIEW (non-zero exit / bad JSON) carrying the last stderr line, E_TIMEOUT after timeoutMs.
 */
export function runPreview(args, { cmd, onStderrLine, timeoutMs = 0, inheritStderr = false, onChild, group = false, what = null } = {}) {
  const label = what ?? `preview ${args[0]}`; // P4: compile runs through here too, named by `what`
  const [exe, ...pre] = previewCommand(cmd);
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [...pre, ...args], { stdio: ['ignore', 'pipe', inheritStderr ? 'inherit' : 'pipe'], detached: group, shell: false });
    child.cutGroup = group;
    onChild?.(child);
    let out = '';
    let lastErr = '';
    let partial = '';
    let timer = null;
    let timedOut = false;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        stopChild(child);
      }, timeoutMs);
    }
    child.stdout.on('data', (c) => (out += c));
    child.stderr?.on('data', (c) => {
      partial += c;
      const lines = partial.split(/\r?\n|\r/);
      partial = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        lastErr = line.trim();
        onStderrLine?.(line);
      }
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(fail('E_PREVIEW', `could not start ${what ?? 'preview'}: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (partial.trim()) {
        lastErr = partial.trim();
        onStderrLine?.(partial);
      }
      if (timedOut) return reject(fail('E_TIMEOUT', `${label} timed out after ${Math.round(timeoutMs / 1000)} s`));
      if (code !== 0) {
        let err = null;
        try {
          err = JSON.parse(out.trim().split('\n').filter(Boolean).at(-1));
        } catch {
          /* no JSON error */
        }
        if (err?.error && typeof err.error === 'string') {
          return reject(fail(err.error, err.message ?? lastErr ?? `${label} failed`, { exitCode: code, preview: true }));
        }
        return reject(fail('E_PREVIEW', lastErr || `${label} exited ${signal ?? code}`, { exitCode: code }));
      }
      const text = out.trim();
      try {
        return resolve(JSON.parse(text));
      } catch {
        const last = text.split('\n').filter(Boolean).at(-1);
        try {
          return resolve(JSON.parse(last));
        } catch {
          return reject(fail('E_PREVIEW', `${label} printed no JSON`));
        }
      }
    });
  });
}
