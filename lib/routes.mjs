// ai-cut routes, mounted by server.mjs (ai-cut serve): /api/cut/* and /cut-ui/*. Contract: docs/DESIGN.md "P1 contract".
// The daemon is the single writer: writes go through the store's per-root async queue + lockfile.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './backups.mjs';
import { doctor } from './doctor.mjs';
import { compileCommand, planCommand, previewCommand, runPreview, stopChild, CUT_DIR } from './client.mjs';
import { changedSince, diffRevs } from './diff.mjs';
import { lint, viewFindings } from './lint.mjs';
import { defaultOtioFile, writeOtio } from './otio.mjs';
import { createAsk } from './ask.mjs';
import { dubPlacement, narratedLines, shortLengthF, shortPieces, suggestionRows, viewEntries } from './views.mjs';
import { deleteVersion, listVersions, restoreOp, saveVersion, versionDiff } from './versions.mjs';
import { trimRangeOf } from './ops.mjs';
import { binListing, heldCopyOf, peaksOf, sourcePlan, thumbOf } from './bin.mjs';
import { redoQueue } from './queue.mjs';
import { counts, endOf, logLine, touchedIds } from './query.mjs';
import { finalize as gfxFinalize, hits as gfxHits, info as gfxInfo, variant as gfxVariant } from './gfx.mjs';
import { ChromePool } from '../gfx/chrome.mjs';
import { fail, isId, isViewId, VIEW_ID_RULE } from './schema.mjs';
import { commitAsync, lastLogEntry, load, paths, pidAlive, readLog, redoAsync, undoAsync } from './store.mjs';

const UI_DIR = path.join(CUT_DIR, 'ui');
const MAX_CHILDREN = 2; // python children per episode
const MAX_CHILDREN_ALL = 4; // python children over all episodes: a stuck episode never takes every slot
const MAX_WAITING = 8; // queued preview requests beyond this get 503
const JOBS_FILE = 'edit/cut/jobs.json'; // long jobs (preview builds, view renders) as the daemon last saw them
const MAX_BODY = 256 * 1024;
const MAX_FRAME = 24 * 60 * 60 * 120; // 24 h at 120 fps: far past any real episode
const BUILD_TIMEOUT_MS = 15 * 60_000;
const MEDIA_TIMEOUT_MS = 3 * 60_000; // snippet, hd, still
const STATUS_TIMEOUT_MS = 30_000;
const GFX_BAKE_TIMEOUT_MS = 3 * 60_000; // one draft variant bake (docs/DESIGN.md P3 revision 7)
const GFX_FINAL_TIMEOUT_MS = 15 * 60_000;
const GFX_HITS_TIMEOUT_MS = 30_000;
const GFX_BAKE_WAITING = 4; // bakes queued beyond the running one get 503
const VIEW_SUGGEST_TIMEOUT_MS = 10 * 60_000; // P4: compile.py --suggest-shorts (plans the cut, reads the edl)
const VIEW_RENDER_TIMEOUT_MS = 30 * 60_000; // P4: one Short or dub render (may compile the main master first)
const PLAN_TIMEOUT_MS = 60_000; // U2: py/plan.py (cold: one ffprobe per new file)
const VIEW_KEY_TIMEOUT_MS = 30_000; // P4: compile.py --key-only
const LINT_TTL_MS = 2000; // lint depends on files on disk (missing files, page hashes): recomputed after this
const VIEW_KEY_TTL_MS = 5000; // P4: a view's render key reads take files on disk (a replaced take): asked again after this
const REGISTRY_EXPR_FIELDS = ['render', 'ready', 'duration_expr', 'duration-expr', 'shared_roots', 'shared-roots']; // CLI only (gfx register / gfx allow)
const EPISODE_SCAN_DEPTH = 5;
const BIN_TTL_MS = 5000; // U3 bin: loose files on disk change without a new rev
const LOG_MAX = 200; // U4 history rows per request
const SENTENCE_MAX = 40; // history rows that get a diff sentence (older ones get the op line)
const IMPORT_MAX = 200; // U3 import-media: paths per request
const EPISODE_CACHE_MS = 5000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'KIV', '.venv', 'venv', '__pycache__', 'not-used', 'rejected', 'superseded']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.vtt': 'text/vtt; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
};

// ---- small http helpers ---------------------------------------------------------------

function sendJSON(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return; // drain and drop the rest; the 413 goes out with connection: close
      total += c.length;
      if (total > maxBytes) {
        over = true;
        chunks.length = 0;
        reject(fail('E_TOO_LARGE', `request body over ${maxBytes} bytes`));
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      if (!total) return resolve({});
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(body && typeof body === 'object' && !Array.isArray(body) ? body : {});
      } catch {
        reject(fail('E_INVALID', 'invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const etagOf = (st) => `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;

/**
 * Serve an already-open regular file (fd) with HTTP Range, ETag and If-Range. Owns the fd: it is always closed.
 * The stream has an error handler, so a file deleted or truncated mid-flight ends this response, never the daemon.
 */
export function streamFd(req, res, fd, st, file) {
  const closeFd = () => fs.close(fd, () => {});
  const size = st.size;
  const etag = etagOf(st);
  const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store', etag, 'x-content-type-options': 'nosniff' };
  let range = req.headers.range;
  const ifRange = req.headers['if-range'];
  if (range && ifRange && ifRange.trim() !== etag) range = undefined; // the file changed: send it whole, never mix versions
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      } else {
        start = Math.max(0, size - Number(m[2]));
      }
    }
    if (!m || !(m[1] || m[2]) || start > end || start >= size) {
      closeFd();
      res.writeHead(416, { 'content-range': `bytes */${size}`, etag });
      return res.end();
    }
    status = 206;
    headers['content-range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['content-length'] = size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || size === 0) {
    closeFd();
    return res.end();
  }
  const stream = fs.createReadStream(null, { fd, start, end, autoClose: true });
  stream.on('error', (e) => {
    res.destroy(); // headers are out: cut the response short; the client sees an aborted transfer
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * Open `file` once and serve it, provided the opened file is a regular file whose realpath lies inside `allowedRoot`
 * (checked against the open fd's device and inode, so a swap between check and open is caught).
 */
export function streamFile(req, res, file, allowedRoot) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    throw fail('E_NOT_FOUND', 'no such file');
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw fail('E_NOT_FOUND', 'not a file');
    const real = realOrNull(file);
    if (!real || (allowedRoot && !within(real, allowedRoot))) throw fail('E_FORBIDDEN', 'path is outside the episode');
    const rst = fs.statSync(real);
    if (rst.ino !== st.ino || rst.dev !== st.dev) throw fail('E_FORBIDDEN', 'file changed while opening');
    return streamFd(req, res, fd, st, real);
  } catch (e) {
    fs.close(fd, () => {});
    throw e;
  }
}

const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

function realOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// ---- child process limiter -------------------------------------------------------------

function createLimiter(max, maxWaiting = MAX_WAITING, what = 'preview') {
  let active = 0;
  const waiting = [];
  const drop = (w) => {
    const i = waiting.indexOf(w);
    if (i >= 0) waiting.splice(i, 1);
    clearTimeout(w.timer);
    w.signal?.removeEventListener('abort', w.onAbort);
  };
  const next = () => {
    while (active < max && waiting.length) {
      const w = waiting.shift();
      drop(w);
      active++;
      w.resolve(release());
    }
  };
  const release = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      active--;
      next();
    };
  };
  return {
    /**
     * Resolves a release() once a slot is free. Rejects E_BUSY at once when MAX_WAITING are already queued, or after
     * waitMs (0 = no time limit); E_ABORTED when `signal` aborts first (the asking request went away).
     */
    acquire(waitMs = 0, signal = null) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(fail('E_ABORTED', 'request closed'));
        if (active < max && !waiting.length) {
          active++;
          return resolve(release());
        }
        if (waiting.length >= maxWaiting) return reject(fail('E_BUSY', `${what} queue is full, try again shortly`));
        const w = { resolve, reject, timer: null, signal, onAbort: null };
        if (waitMs > 0) {
          w.timer = setTimeout(() => {
            drop(w);
            reject(fail('E_BUSY', `${what} workers are busy`));
          }, waitMs);
        }
        if (signal) {
          w.onAbort = () => {
            drop(w);
            reject(fail('E_ABORTED', 'request closed'));
          };
          signal.addEventListener('abort', w.onAbort, { once: true });
        }
        waiting.push(w);
      });
    },
    rejectAll() {
      for (const w of waiting.splice(0)) {
        drop(w);
        w.reject(fail('E_CLOSED', 'cut routes closed'));
      }
    },
    get active() {
      return active;
    },
    get waiting() {
      return waiting.length;
    },
  };
}

/**
 * The graphics gate: ONE job at a time uses the warm Chrome (P3). Hits / info wait in front of queued bakes (they are
 * short and a person is waiting on them) and run as soon as nothing is running; a bake waits behind them. Each kind
 * has its own queue cap. Nothing here ever kills Chrome: each job stops itself (its own tab, its own ffmpeg) through
 * the AbortSignal it is given, and the slot is released only after that cleanup.
 */
function createGfxGate({ bakesWaiting = 4, hitsWaiting = MAX_WAITING } = {}) {
  let running = null; // 'bake' | 'hits'
  const queues = { hits: [], bake: [] };
  const caps = { hits: hitsWaiting, bake: bakesWaiting };
  const drop = (w) => {
    const q = queues[w.kind];
    const i = q.indexOf(w);
    if (i >= 0) q.splice(i, 1);
    clearTimeout(w.timer);
    w.signal?.removeEventListener('abort', w.onAbort);
  };
  const release = () => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      running = null;
      next();
    };
  };
  const next = () => {
    if (running) return;
    const w = queues.hits[0] ?? queues.bake[0];
    if (!w) return;
    drop(w);
    running = w.kind;
    w.resolve(release());
  };
  return {
    /** kind 'hits' | 'bake'. Rejects E_BUSY when its queue is full or after waitMs (0 = no limit), E_ABORTED on signal. */
    acquire(kind, waitMs = 0, signal = null) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(fail('E_ABORTED', 'request closed'));
        if (!running && !queues.hits.length && !queues.bake.length) {
          running = kind;
          return resolve(release());
        }
        if (queues[kind].length >= caps[kind]) return reject(fail('E_BUSY', `graphics ${kind === 'bake' ? 'bake' : 'hits'} queue is full, try again shortly`));
        const w = { kind, resolve, reject, timer: null, signal, onAbort: null };
        if (waitMs > 0) {
          w.timer = setTimeout(() => {
            drop(w);
            reject(fail('E_BUSY', `graphics are busy (${running === 'bake' ? 'a bake is running' : 'another graphics job is running'}), try again shortly`));
          }, waitMs);
        }
        if (signal) {
          w.onAbort = () => {
            drop(w);
            reject(fail('E_ABORTED', 'request closed'));
          };
          signal.addEventListener('abort', w.onAbort, { once: true });
        }
        queues[kind].push(w);
      });
    },
    rejectAll() {
      for (const q of Object.values(queues)) {
        for (const w of q.splice(0)) {
          clearTimeout(w.timer);
          w.signal?.removeEventListener('abort', w.onAbort);
          w.reject(fail('E_CLOSED', 'cut routes closed'));
        }
      }
    },
    get running() {
      return running;
    },
    waiting: (kind) => queues[kind].length,
  };
}

// ---- the routes ---------------------------------------------------------------------

/**
 * opts: {roots: () => string[], broadcast(event, data), previewCmd?: string[], buildDebounceMs?: number,
 *        uiDir?: string, log?(msg), timeouts?: {build, media, status} (ms, tests)}
 */
export function createCutRoutes(opts) {
  const { roots, previewCmd = null } = opts;
  const log = opts.log ?? (() => {});
  const broadcast = (event, data) => {
    try {
      (opts.broadcast ?? (() => {}))(event, data);
    } catch (e) {
      log(`cut broadcast failed: ${e?.message ?? e}`);
    }
  };
  const timeouts = { build: BUILD_TIMEOUT_MS, media: MEDIA_TIMEOUT_MS, status: STATUS_TIMEOUT_MS, ...(opts.timeouts ?? {}) };
  const uiDir = opts.uiDir ?? UI_DIR;
  const buildDebounceMs = opts.buildDebounceMs ?? 1000;
  const cmd = previewCommand(previewCmd ?? undefined);
  const compileCmd = compileCommand(opts.compileCmd ?? undefined);
  const planCmd = planCommand(opts.planCmd ?? undefined);
  const planCache = new Map(); // root -> {rev, promise}: GET /api/cut/plan, one build per timeline rev (shared by concurrent requests)
  const viewJobs = new Map(); // root -> {chain, jobs: Map(view id -> {state, queued, error, at, promise})}
  const viewKeys = new Map(); // `${root}\0${id}` -> {stamp, key, t}: compile.py --key-only, per timeline rev + render.json, short TTL
  const viewKeyTtlMs = opts.viewKeyTtlMs ?? VIEW_KEY_TTL_MS;
  const limiters = new Map(); // root -> its own limiter: a stuck episode cannot block the others
  const limiterFor = (root) => {
    const key = root ?? '';
    if (!limiters.has(key)) limiters.set(key, createLimiter(MAX_CHILDREN));
    return limiters.get(key);
  };
  const allLimiter = createLimiter(MAX_CHILDREN_ALL, 64);
  // P3 graphics: one warm offline Chrome for the daemon, closed after 5 min idle and in close(); one bake at a time
  const gfxPool = opts.gfxPool ?? new ChromePool({ log, ...(opts.gfxIdleMs ? { idleMs: opts.gfxIdleMs } : {}) });
  const gfxGate = createGfxGate({ bakesWaiting: GFX_BAKE_WAITING });
  const lintTtlMs = opts.lintTtlMs ?? LINT_TTL_MS;
  const lintCache = new Map(); // `${root}\0${final}` -> {rev, t, value}: lint reads files on disk, so a short TTL, not per rev
  const gfxTimeouts = { bake: GFX_BAKE_TIMEOUT_MS, final: GFX_FINAL_TIMEOUT_MS, hits: GFX_HITS_TIMEOUT_MS, ...(opts.gfxTimeouts ?? {}) };
  const children = new Set();
  const watchers = new Map(); // root -> {watcher, timer}
  const knownRev = new Map(); // root -> last rev we broadcast or wrote
  const builds = new Map(); // root -> {running, again, promise}
  const buildTimers = new Map();
  const statusCache = new Map(); // root -> {key, value}
  const logCache = new Map(); // root -> {key, log}
  const readCache = new Map(); // root -> {rev, values: Map(key -> result)}: queue / lint / diff / changed, per timeline rev
  const sentenceCache = new Map(); // `${root}\0${rev}` -> diff sentence of that step (U4 cut event, History)
  const binCache = new Map(); // root -> {rev, t, promise}: GET /api/cut/bin
  // U4 Ask box: one claude -p per episode (lib/ask.mjs); opts.askCmd / AI_CUT_ASK_CMD replace `claude` in tests
  const asker = createAsk({ broadcast, log, command: opts.askCmd ?? undefined, timeoutMs: timeouts.ask, readTimeline: (r) => readTimeline(r) });

  /** Cached per root and timeline rev; a new rev drops every entry for that root. */
  function perRev(root, rev, key, compute) {
    let c = readCache.get(root);
    if (!c || c.rev !== rev) readCache.set(root, (c = { rev, values: new Map() }));
    if (!c.values.has(key)) c.values.set(key, compute());
    return c.values.get(key);
  }
  let episodesCache = { t: 0, data: null, pending: null };
  let closed = false;

  const watchedReal = () => (roots() ?? []).map((r) => realOrNull(typeof r === 'string' ? r : r?.realPath ?? r?.path)).filter(Boolean);

  /** A validated episode root: absolute, inside a watched root, holding edit/timeline.json. Returns its realpath. */
  function resolveRoot(input, { allowMissing = false } = {}) {
    if (typeof input !== 'string' || !input.trim()) throw fail('E_INVALID', 'root required');
    if (input.length > 4096 || input.includes('\0')) throw fail('E_INVALID', 'root is not a usable path');
    if (!path.isAbsolute(input)) throw fail('E_ROOT', 'root must be an absolute path');
    const real = realOrNull(input);
    if (!real || !watchedReal().some((w) => within(real, w))) throw fail('E_ROOT', 'root is not inside a watched folder');
    const tl = path.join(real, 'edit', 'timeline.json');
    try {
      if (!fs.statSync(tl).isFile()) throw new Error();
    } catch {
      let editDir = false;
      try {
        editDir = fs.statSync(path.join(real, 'edit')).isDirectory();
      } catch {
        /* none */
      }
      if (!(allowMissing && editDir)) throw fail('E_NOT_FOUND', 'no edit/timeline.json in root');
    }
    try {
      recoverJobs(real);
    } catch (e) {
      log(`cut: job recovery failed for ${real}: ${e?.message ?? e}`);
    }
    return real;
  }

  /** timeline.json through the store: a damaged file answers E_DAMAGED / E_SCHEMA with what to run, never a crash. */
  function readTimeline(root) {
    return load(root);
  }

  // ---- long jobs on disk (edit/cut/jobs.json): a restart never leaves one "running" ----

  const recovered = new Set();

  function readJobs(root) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(root, JOBS_FILE), 'utf8'));
      return data && typeof data === 'object' && data.jobs && typeof data.jobs === 'object' ? data : { jobs: {} };
    } catch {
      return { jobs: {} };
    }
  }

  function setJob(root, key, patch) {
    try {
      const data = readJobs(root);
      data.jobs[key] = { ...(data.jobs[key] ?? {}), ...patch, daemon_pid: process.pid };
      fs.mkdirSync(path.join(root, 'edit', 'cut'), { recursive: true });
      writeFileAtomic(path.join(root, JOBS_FILE), JSON.stringify(data, null, 1) + '\n');
    } catch (e) {
      log(`cut: could not record job ${key} for ${root}: ${e?.message ?? e}`);
    }
  }

  /** True when pid still runs one of our python children (so a recycled pid is never killed). */
  function looksLikeOurChild(pid, job) {
    if (!pidAlive(pid)) return false;
    const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
    const cmdline = (r.stdout ?? '').trim();
    return Boolean(cmdline) && (job.script ? cmdline.includes(job.script) : /preview\.py|compile\.py/.test(cmdline));
  }

  /**
   * First time this daemon touches an episode: every job jobs.json says is running, started by another daemon (one that
   * stopped or crashed), is marked failed with the reason; its child, if it still runs, is stopped (process group).
   */
  function recoverJobs(root) {
    if (recovered.has(root)) return;
    recovered.add(root);
    const data = readJobs(root);
    let changed = false;
    for (const [key, job] of Object.entries(data.jobs)) {
      if (job?.state !== 'running' || job.daemon_pid === process.pid) continue;
      let stopped = '';
      if (Number.isInteger(job.pid) && looksLikeOurChild(job.pid, job)) {
        try {
          process.kill(-job.pid, 'SIGTERM');
          stopped = `; its leftover process ${job.pid} was stopped`;
        } catch {
          /* gone */
        }
      }
      Object.assign(job, { state: 'failed', ended_at: new Date().toISOString(), error: `the ai-cut daemon stopped while this was running (daemon ${job.daemon_pid ?? '?'})${stopped}. Start it again` });
      changed = true;
    }
    if (changed) {
      try {
        writeFileAtomic(path.join(root, JOBS_FILE), JSON.stringify(data, null, 1) + '\n');
        log(`cut: marked jobs left running by a previous ai-cut daemon as failed in ${root}`);
      } catch (e) {
        log(`cut: could not update ${JOBS_FILE} in ${root}: ${e?.message ?? e}`);
      }
    }
  }

  /** The jobs for the Director: {key: {state, error, started_at, ended_at}}. */
  function jobSummary(root) {
    const out = {};
    for (const [key, j] of Object.entries(readJobs(root).jobs)) out[key] = { state: j.state, error: j.error ?? null, started_at: j.started_at ?? null, ended_at: j.ended_at ?? null };
    return out;
  }

  const scriptOf = (command) => command.find((a) => /\.(py|mjs|js)$/.test(a)) ?? command[0];
  /** onSpawn for preview(): records the child in jobs.json as running. */
  const trackJob = (root, key, command) => (child) => setJob(root, key, { state: 'running', pid: child.pid ?? null, script: path.basename(scriptOf(command)), started_at: new Date().toISOString(), ended_at: null, error: null });
  const endJob = (root, key, error = null) => setJob(root, key, { state: error ? 'failed' : 'done', pid: null, ended_at: new Date().toISOString(), error });

  function cachedLog(root) {
    const file = paths(root).log;
    let st = null;
    try {
      st = fs.statSync(file);
    } catch {
      /* no log yet */
    }
    const tlStat = fs.statSync(paths(root).timeline);
    const key = st ? `${st.size}:${st.mtimeMs}:${tlStat.mtimeMs}` : 'none';
    const hit = logCache.get(root);
    if (hit?.key === key) return hit.log;
    const log = st ? readLog(root) : [];
    logCache.set(root, { key, log });
    return log;
  }

  // ---- child processes ----

  async function preview(args, { onStderrLine, timeoutMs = timeouts.media, waitMs = 0, signal = null, command = cmd, what = null, onSpawn = null } = {}) {
    const at = args.indexOf('--root');
    const releaseRoot = await limiterFor(at >= 0 ? args[at + 1] : null).acquire(waitMs, signal);
    let releaseAll;
    try {
      releaseAll = await allLimiter.acquire(waitMs, signal);
    } catch (e) {
      releaseRoot();
      throw e;
    }
    const release = () => {
      releaseAll();
      releaseRoot();
    };
    if (closed) {
      release();
      throw fail('E_CLOSED', 'cut routes closed');
    }
    let child = null;
    try {
      return await runPreview(args, {
        cmd: command,
        what,
        onStderrLine,
        timeoutMs,
        group: true,
        onChild: (c) => {
          child = c;
          children.add(c);
          try {
            onSpawn?.(c);
          } catch (e) {
            log(`cut: job bookkeeping failed: ${e?.message ?? e}`);
          }
        },
      });
    } finally {
      if (child) children.delete(child);
      release();
    }
  }

  async function previewStatus(root) {
    const st = fs.statSync(paths(root).timeline);
    let manifestMtime = 0;
    try {
      manifestMtime = fs.statSync(path.join(root, 'edit', 'cut', 'preview', 'manifest.json')).mtimeMs;
    } catch {
      /* not built */
    }
    const key = `${st.mtimeMs}:${st.size}:${manifestMtime}`;
    const hit = statusCache.get(root);
    if (hit?.key === key) return hit.value;
    try {
      const value = await preview(['status', '--root', root], { timeoutMs: timeouts.status, waitMs: 2000 });
      statusCache.set(root, { key, value });
      return value;
    } catch (e) {
      const value = hit?.value ? { ...hit.value, error: e.message } : { built: false, stale: true, stale_items: [], manifest: null, error: e.message };
      return value; // not cached: try again next time
    }
  }

  // ---- preview builds: one per root, repeated requests coalesce into one follow-up ----

  function buildState(root) {
    let st = builds.get(root);
    if (!st) builds.set(root, (st = { running: false, again: false, promise: null }));
    return st;
  }

  function requestBuild(root) {
    const st = buildState(root);
    if (st.running) {
      st.again = true;
      return 'queued';
    }
    startBuild(root, st);
    return 'building';
  }

  function startBuild(root, st) {
    st.running = true;
    st.again = false;
    let done = 0;
    let total = 0;
    broadcast('cut:preview', { root, state: 'building', done, total });
    st.promise = preview(['build', '--root', root], {
      timeoutMs: timeouts.build,
      onSpawn: trackJob(root, 'preview-build', cmd),
      onStderrLine(line) {
        const m = /(\d+)\s*\/\s*(\d+)/.exec(line);
        if (!m) return;
        const [d, t] = [Number(m[1]), Number(m[2])];
        if (d === done && t === total) return;
        [done, total] = [d, t];
        broadcast('cut:preview', { root, state: 'building', done, total });
      },
    })
      .then(
        (manifest) => {
          endJob(root, 'preview-build');
          statusCache.delete(root);
          const n = Array.isArray(manifest?.items) ? manifest.items.length : total;
          broadcast('cut:preview', { root, state: 'ready', done: n, total: n });
        },
        (e) => {
          if (e.code === 'E_CLOSED') return;
          endJob(root, 'preview-build', e.message);
          broadcast('cut:preview', { root, state: 'error', done, total, message: e.message });
          log(`cut preview build failed for ${root}: ${e.message}`);
        },
      )
      .finally(() => {
        st.running = false;
        st.promise = null;
        if (st.again && !closed) startBuild(root, st);
      })
      .catch((e) => log(`cut preview build bookkeeping failed for ${root}: ${e?.message ?? e}`));
  }

  function scheduleBuild(root) {
    clearTimeout(buildTimers.get(root));
    buildTimers.set(
      root,
      setTimeout(() => {
        buildTimers.delete(root);
        try {
          if (!closed) requestBuild(root);
        } catch (e) {
          log(`cut: could not start preview build for ${root}: ${e?.message ?? e}`);
        }
      }, buildDebounceMs),
    );
  }

  // ---- outside changes to timeline.json ----

  function watchRoot(root) {
    if (watchers.has(root) || closed) return;
    try {
      knownRev.set(root, readTimeline(root).rev);
    } catch {
      /* unreadable now; the first change will broadcast */
    }
    const entry = { watcher: null, timer: null };
    try {
      entry.watcher = fs.watch(path.join(root, 'edit'), { persistent: false }, () => {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          try {
            checkOutside(root);
          } catch (e) {
            log(`cut: outside-change check failed for ${root}: ${e?.message ?? e}`);
          }
        }, 250);
      });
      entry.watcher.on('error', () => {});
    } catch (e) {
      log(`cut: cannot watch ${root}: ${e.message}`);
    }
    watchers.set(root, entry);
  }

  function checkOutside(root) {
    if (closed) return;
    let rev;
    try {
      rev = readTimeline(root).rev;
    } catch {
      return; // mid-write or removed; the next event will tell
    }
    if (rev === knownRev.get(root)) return;
    knownRev.set(root, rev);
    let last = null;
    try {
      last = lastLogEntry(root).entry;
    } catch {
      /* ignore */
    }
    const fromLog = last && last.rev === rev;
    broadcast('cut:updated', {
      root,
      rev,
      actor: fromLog ? last.actor : null,
      op: fromLog ? last.op : null,
      ids: fromLog ? touchedIds(last) : [],
      external: true,
    });
    announce(root, rev, fromLog ? last.actor : null, fromLog ? last.op : null, fromLog ? touchedIds(last) : []);
  }

  // ---- episodes ----

  async function scanEpisodes() {
    const found = new Map();
    async function walk(dir, depth) {
      if (closed) return;
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      if (entries.some((e) => e.isDirectory() && e.name === 'edit')) {
        try {
          if ((await fs.promises.stat(path.join(dir, 'edit', 'timeline.json'))).isFile()) {
            found.set(realOrNull(dir) ?? dir, true);
            return; // an episode: do not look inside it for more
          }
        } catch {
          /* not an ai-cut episode */
        }
      }
      if (depth >= EPISODE_SCAN_DEPTH) return;
      const subdirs = entries.filter(
        (e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name) && !e.name.includes('-junk-delete-after-'),
      );
      for (let i = 0; i < subdirs.length; i += 16) {
        await Promise.all(subdirs.slice(i, i + 16).map((e) => walk(path.join(dir, e.name), depth + 1)));
      }
    }
    await Promise.all(watchedReal().map((r) => walk(r, 0)));
    const out = [];
    for (const root of found.keys()) {
      try {
        const tl = readTimeline(root);
        out.push({ root, episode_id: tl.episode_id, title: tl.title, rev: tl.rev, fps: tl.fps, total_f: endOf(tl), ...counts(tl) });
      } catch (e) {
        out.push({ root, error: `unreadable timeline: ${e.message}` });
      }
    }
    out.sort((a, b) => a.root.localeCompare(b.root));
    return out;
  }

  async function episodes() {
    if (episodesCache.data && Date.now() - episodesCache.t < EPISODE_CACHE_MS) return episodesCache.data;
    if (!episodesCache.pending) {
      episodesCache.pending = scanEpisodes().finally(() => (episodesCache.pending = null));
    }
    const data = await episodesCache.pending;
    episodesCache = { t: Date.now(), data, pending: null };
    return data;
  }

  // ---- media + static ----

  const mediaUrl = (root, rel) => `/api/cut/media?root=${encodeURIComponent(root)}&p=${encodeURIComponent(rel)}`;

  /** The child's output path as a media path, only if it really resolves (symlinks included) to a file inside the episode. */
  function relFile(root, file) {
    if (typeof file !== 'string' || !file || file.includes('\0')) throw fail('E_PREVIEW', 'preview printed no file');
    const abs = path.resolve(root, file);
    if (!within(abs, root)) throw fail('E_PREVIEW', 'preview wrote outside the episode');
    const real = realOrNull(abs);
    if (!real || !within(real, root)) throw fail('E_PREVIEW', 'preview output is missing or resolves outside the episode');
    return path.relative(root, abs).split(path.sep).join('/');
  }

  function serveMedia(req, res, url) {
    const root = resolveRoot(url.searchParams.get('root'));
    const p = url.searchParams.get('p');
    if (typeof p !== 'string' || !p || p.includes('\0')) throw fail('E_INVALID', 'p required');
    if (path.isAbsolute(p)) throw fail('E_FORBIDDEN', 'p must be relative to the root');
    const abs = path.resolve(root, p);
    if (!within(abs, root)) throw fail('E_FORBIDDEN', 'path is outside the episode');
    const real = realOrNull(abs);
    if (!real) throw fail('E_NOT_FOUND', 'no such file');
    if (!within(real, root) || !watchedReal().some((w) => within(real, w))) throw fail('E_FORBIDDEN', 'path is outside the episode');
    return streamFile(req, res, real, root);
  }

  function serveUi(req, res, url) {
    let rel;
    try {
      rel = decodeURIComponent(url.pathname.slice('/cut-ui/'.length));
    } catch {
      throw fail('E_INVALID', 'bad path');
    }
    if (!rel || rel.endsWith('/')) rel += 'index.html'; // /cut-ui/nle/ -> nle/index.html (Cut.app)
    if (rel.includes('\0') || rel.split('/').some((part) => part.startsWith('.'))) throw fail('E_FORBIDDEN', 'not allowed');
    const uiReal = realOrNull(uiDir);
    const real = uiReal && realOrNull(path.resolve(uiReal, rel));
    if (!real) throw fail('E_NOT_FOUND', 'not found');
    if (!within(real, uiReal) || real === uiReal) throw fail('E_FORBIDDEN', 'not allowed');
    if (!fs.statSync(real).isFile()) throw fail('E_NOT_FOUND', 'not found');
    const buf = fs.readFileSync(real);
    res.writeHead(200, {
      'content-type': MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream',
      'content-length': buf.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }

  // ---- U4: one `cut` event per commit, with a plain sentence of what changed (lib/diff.mjs) ----

  /** The diff sentence for the step to `rev` (cached per root+rev), or a short op line when the log cannot say. */
  /**
   * What one rev did, from the diff: {text, direct, moved}. `direct` = items the op changed itself (trimmed, added,
   * taken, moved by hand; a slot change names that slot's items); `moved` = items that only slid in time to make room
   * (ripple rows). Cut.app tints `direct` and gives `moved` a faint mark.
   */
  function revInfo(root, rev, actor, op) {
    const k = `${root}\0${rev}`;
    if (sentenceCache.has(k)) return sentenceCache.get(k);
    let text = '';
    const direct = new Set();
    const moved = new Set();
    try {
      const tl = readTimeline(root);
      if (rev >= 1 && rev <= tl.rev) {
        const d = diffRevs(tl, cachedLog(root), { from: rev - 1, to: rev });
        const parts = d.changes.filter((c) => c.kind !== 'ripple').map((c) => c.text).filter(Boolean);
        const ripples = d.changes.filter((c) => c.kind === 'ripple');
        text = parts.slice(0, 3).join('; ') + (parts.length > 3 ? `; and ${parts.length - 3} more` : '');
        if (!text && ripples.length) text = ripples[0].text ?? '';
        const items = new Map();
        const bySlot = new Map();
        for (const t of tl.tracks) {
          for (const i of t.items) {
            items.set(i.id, i);
            if (i.slot != null) bySlot.set(i.slot, [...(bySlot.get(i.slot) ?? []), i.id]);
          }
        }
        for (const c of d.changes) {
          if (c.kind === 'ripple') {
            for (const id of c.ids ?? []) moved.add(id);
            continue;
          }
          if (c.id != null && items.has(c.id)) direct.add(c.id);
          else if (c.slot != null && c.id === c.slot) for (const id of bySlot.get(c.slot) ?? []) direct.add(id);
        }
        for (const id of direct) moved.delete(id);
      }
    } catch {
      /* fall back below */
    }
    if (!text) text = op ? `${op}` : 'changed the cut';
    const info = { text, direct: [...direct].slice(0, 200), moved: [...moved].slice(0, 400) };
    if (sentenceCache.size > 2000) sentenceCache.clear();
    sentenceCache.set(k, info);
    return info;
  }
  const sentenceFor = (root, rev, actor, op) => revInfo(root, rev, actor, op).text;

  /** Broadcast `cut` {root, rev, actor, op, ids, sentence} after the response went out (the diff is not on the write path). */
  function announce(root, rev, actor, op, ids) {
    setImmediate(() => {
      if (closed) return;
      let info = { text: '', direct: [], moved: [] };
      try {
        info = revInfo(root, rev, actor, op);
      } catch (e) {
        log(`cut: sentence for rev ${rev} failed: ${e?.message ?? e}`);
      }
      broadcast('cut', { root, rev, actor: actor ?? null, op: op ?? null, ids: ids ?? [], sentence: info.text, direct: info.direct, moved: info.moved });
    });
  }

  /** U4 History: the newest log lines, newest first, with who / what / when and the sentence. */
  function historyRows(root, limit) {
    const entries = cachedLog(root);
    const rows = [];
    for (let i = entries.length - 1; i >= 0 && rows.length < limit; i--) {
      const e = entries[i];
      if (e.op === 'set-seen') continue;
      rows.push({
        seq: e.seq, rev: e.rev, ts: e.ts ?? null, actor: e.actor ?? null, op: e.op, ids: touchedIds(e).slice(0, 40),
        sentence: rows.length < SENTENCE_MAX ? sentenceFor(root, e.rev, e.actor, e.op) : logLine(e),
      });
    }
    return rows;
  }

  // ---- U3: media bin (cached per rev, short TTL: loose files on disk change without a rev) ----

  async function bin(root) {
    const tl = readTimeline(root);
    const hit = binCache.get(root);
    if (hit && hit.rev === tl.rev && Date.now() - hit.t < BIN_TTL_MS) return hit.promise;
    const entry = { rev: tl.rev, t: Date.now(), promise: binListing(root, tl) };
    entry.promise.catch(() => binCache.get(root) === entry && binCache.delete(root));
    binCache.set(root, entry);
    return entry.promise;
  }

  /** POST /api/cut/import-media: absolute media files (a Finder drop) -> add_media through the store (files cloned into edit/media/). */
  async function importMedia(root, list, actor, baseRev) {
    if (!Array.isArray(list) || !list.length || list.length > IMPORT_MAX) throw fail('E_INVALID', `paths must be a list of 1 to ${IMPORT_MAX} absolute file paths`);
    const { importArgs } = await import('./media.mjs'); // U3 import code (lib/media.mjs), loaded on first use
    const tl = readTimeline(root);
    const files = [];
    const skipped = [];
    for (const p of list) {
      if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 4096 || p.includes('\0')) throw fail('E_INVALID', 'each path must be an absolute file path');
      if (path.basename(p).startsWith('.')) { // the file itself; a dot-folder above it (a temp dir) is fine
        skipped.push({ path: p, why: 'hidden files are not imported' });
        continue;
      }
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        skipped.push({ path: p, why: 'no such file' });
        continue;
      }
      if (!st.isFile()) {
        skipped.push({ path: p, why: 'not a file' });
        continue;
      }
      const held = heldCopyOf(root, tl, p);
      if (held) {
        skipped.push({ path: p, why: `the bin already holds it as ${held}` });
        continue;
      }
      try {
        for (const f of importArgs(root, p, tl.fps).files) if (!files.some((x) => x.file === f.file)) files.push(f);
      } catch (e) {
        skipped.push({ path: p, why: e.message });
      }
    }
    if (!files.length) return { ok: true, added: 0, files: [], skipped, rev: tl.rev };
    const fresh = files.filter((f) => !Object.values(tl.slots ?? {}).some((s) => s.candidates?.[s.active]?.file === f.file));
    if (!fresh.length) return { ok: true, added: 0, files: files.map((f) => f.file), skipped, rev: tl.rev, note: 'the bin already holds these files' };
    const done = await commitAsync(root, { op: 'add_media', args: { files: fresh }, actor }, { baseRev });
    const out = await afterWrite(root, done, 'add_media');
    binCache.delete(root);
    return { ...out, added: fresh.length, files: fresh.map((f) => f.file), skipped };
  }

  // ---- writes ----

  // Ops that cannot change picture or sound: no preview rebuild after them.
  const NO_PICTURE_OPS = new Set(['comment', 'set-verdict', 'mark', 'lock', 'unlock', 'add-candidate', 'add-marker', 'remove-marker', 'set-seen', 'approve', 'view-add', 'view-set', 'view-remove']);

  async function afterWrite(root, done, op) {
    knownRev.set(root, done.rev);
    logCache.delete(root);
    watchRoot(root);
    const ids = touchedIds(done.entry);
    broadcast('cut:updated', { root, rev: done.rev, actor: done.entry.actor, op, ids });
    announce(root, done.rev, done.entry.actor, op, ids);
    if (!NO_PICTURE_OPS.has(op)) scheduleBuild(root);
    return { ok: true, rev: done.rev, seq: done.seq, ids, ...(done.vo_moved ? { vo_moved: done.vo_moved } : {}) };
  }

  const baseRevOf = (body) => {
    const v = body.baseRev ?? body.base_rev;
    if (v == null) return undefined;
    if (!Number.isInteger(v)) throw fail('E_INVALID', 'baseRev must be an integer');
    return v;
  };
  const actorOf = (body) => (typeof body.actor === 'string' && body.actor ? body.actor : 'editor');

  // ---- P4: Short and dub renders (compile.py --view), one at a time per root, sharing the python child limit ----

  const viewDirRel = (kind, id) => `edit/cut/views/${kind}/${id}`;

  function viewState(root) {
    let st = viewJobs.get(root);
    if (!st) viewJobs.set(root, (st = { chain: Promise.resolve(), jobs: new Map() }));
    return st;
  }

  /** render.json of a view as {key, rev, files, built_at, mtime}, or null when it was never rendered (or is unreadable). */
  function readRender(root, kind, id) {
    const file = path.join(root, viewDirRel(kind, id), 'render.json');
    const real = realOrNull(file);
    if (!real || !within(real, root)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(real, 'utf8'));
      return { ...data, mtime: fs.statSync(real).mtimeMs };
    } catch {
      return null;
    }
  }

  /** {name: media url} for render files that really sit inside the episode. */
  function fileUrls(root, files) {
    const out = {};
    for (const [k, v] of Object.entries(files ?? {})) {
      if (typeof v !== 'string' || !v || v.includes('\0')) continue;
      const abs = path.resolve(root, v);
      const real = realOrNull(abs);
      if (real && within(real, root) && within(abs, root)) out[k] = mediaUrl(root, path.relative(root, abs).split(path.sep).join('/'));
    }
    return out;
  }

  /**
   * compile.py --key-only for a view, cached per timeline rev and render.json for viewKeyTtlMs (the key also covers
   * take and media files on disk, which change without a new rev); null when it cannot say.
   */
  async function viewKey(root, tl, id, rendered) {
    const k = `${root}\0${id}`;
    const stamp = `${tl.rev}:${rendered?.mtime ?? 0}`;
    const hit = viewKeys.get(k);
    if (hit?.stamp === stamp && Date.now() - hit.t < viewKeyTtlMs) return hit.key;
    try {
      const out = await preview(['--root', root, `--view=${id}`, '--key-only'], { command: compileCmd, what: 'render key', timeoutMs: VIEW_KEY_TIMEOUT_MS, waitMs: 2000 });
      const key = typeof out?.key === 'string' ? out.key : null;
      viewKeys.set(k, { stamp, key, t: Date.now() });
      return key;
    } catch (e) {
      log(`cut: render key for view ${id} failed: ${e.message}`);
      return null; // not cached: try again next time
    }
  }

  /** {state: none|running|done|failed, stale, files, urls, error, built_at, queued} for one view. */
  async function renderInfo(root, tl, id, view) {
    let job = viewJobs.get(root)?.jobs.get(id);
    const rendered = readRender(root, view.kind, id);
    if (!job) {
      // nothing in memory (the daemon restarted): what jobs.json says, failed jobs only (done renders read render.json)
      const disk = readJobs(root).jobs[`view:${id}`];
      if (disk?.state === 'failed') job = { state: 'failed', error: disk.error, at: Date.parse(disk.ended_at ?? '') || 0 };
    }
    const files = rendered?.files ?? {};
    const base = { files, urls: fileUrls(root, files), built_at: rendered?.built_at ?? null, error: null, queued: false };
    if (job?.state === 'running') return { ...base, state: 'running', stale: null, queued: job.queued };
    const failedLater = job?.state === 'failed' && (!rendered || job.at > (rendered.mtime ?? 0));
    if (failedLater) return { ...base, state: 'failed', stale: null, error: job.error };
    if (!rendered) return { ...base, state: 'none', stale: false };
    const key = await viewKey(root, tl, id, rendered);
    return { ...base, state: 'done', stale: key == null ? null : key !== rendered.key };
  }

  async function listViews(root) {
    const tl = readTimeline(root);
    const views = [];
    for (const [id, view] of viewEntries(tl)) {
      const shape = view.kind === 'short'
        ? { length_f: shortLengthF(tl, view), pieces_f: shortPieces(tl, view) }
        : { lines: dubPlacement(tl, view), missing: narratedLines(tl).filter((l) => !Object.hasOwn(view.takes ?? {}, l)) };
      views.push({ id, kind: view.kind, title: view.title ?? '', view, ...shape, lint: viewFindings(tl, id, view, { root }), render: await renderInfo(root, tl, id, view) });
    }
    return { rev: tl.rev, views };
  }

  function startViewRender(root, id, tiktok) {
    const tl = readTimeline(root);
    if (!tl.views || !Object.hasOwn(tl.views, id)) throw fail('E_NOT_FOUND', `view ${id} not found`);
    const st = viewState(root);
    if (st.jobs.get(id)?.state === 'running') throw fail('E_RUNNING', `view ${id} is already rendering`);
    const queued = [...st.jobs.values()].some((j) => j.state === 'running');
    const job = { state: 'running', queued, error: null, at: Date.now(), promise: null };
    st.jobs.set(id, job);
    const args = ['--root', root, `--view=${id}`, ...(tiktok ? ['--tiktok'] : [])];
    const run = async () => {
      job.queued = false;
      broadcast('cut:view', { root, id, state: 'running' });
      try {
        const out = await preview(args, { command: compileCmd, what: `render of view ${id}`, timeoutMs: timeouts.render ?? VIEW_RENDER_TIMEOUT_MS, onSpawn: trackJob(root, `view:${id}`, compileCmd) });
        if (out?.ok === false) throw fail(typeof out.error === 'string' && out.error.startsWith('E_') ? out.error : 'E_RENDER', out.message ?? `render of view ${id} failed`);
        endJob(root, `view:${id}`);
        Object.assign(job, { state: 'done', at: Date.now() });
        viewKeys.delete(`${root}\0${id}`);
        broadcast('cut:view', { root, id, state: 'done', files: out?.files ?? {} });
      } catch (e) {
        if (e.code !== 'E_CLOSED') endJob(root, `view:${id}`, e.message);
        Object.assign(job, { state: 'failed', error: e.message, at: Date.now() });
        if (e.code !== 'E_CLOSED') {
          broadcast('cut:view', { root, id, state: 'failed', message: e.message });
          log(`cut: render of view ${id} failed for ${root}: ${e.message}`);
        }
      }
    };
    job.promise = st.chain = st.chain.then(run, run);
    return { ok: true, id, state: 'running', queued };
  }

  /**
   * POST /api/cut/view/suggest: compile.py --suggest-shorts (same child limit and compile command as a view render),
   * windows -> Short views (suggestionRows). With add, one view-add per suggestion whose id is free; a taken id is
   * skipped and listed in `skipped`, never renamed.
   */
  async function suggestViews(root, add, actor) {
    const out = await preview(['--root', root, '--suggest-shorts'], { command: compileCmd, what: 'suggest shorts', timeoutMs: timeouts.suggest ?? VIEW_SUGGEST_TIMEOUT_MS });
    if (out?.ok === false) throw fail(typeof out.error === 'string' && out.error.startsWith('E_') ? out.error : 'E_RENDER', out.message ?? 'suggest failed');
    const { rows, skipped } = suggestionRows(readTimeline(root), out);
    const suggestions = rows.map(({ id, title, pieces, hook, length_f }) => ({ id, title, pieces, hook, length_f }));
    if (!add) return { ok: true, suggestions, skipped };
    const added = [];
    for (const r of rows) {
      const tl = readTimeline(root);
      if (tl.views && Object.hasOwn(tl.views, r.id)) {
        skipped.push({ suggestion: r.id, why: `view ${r.id} already exists`, taken: true });
        continue;
      }
      const done = await commitAsync(root, { op: 'view-add', args: { id: r.id, view: r.view }, actor });
      await afterWrite(root, done, 'view-add');
      added.push({ id: r.id, rev: done.rev });
    }
    return { ok: true, suggestions, skipped, added, rev: readTimeline(root).rev };
  }

  // ---- U5 export: the full-size master (compile.py), SRT, plus the views and .otio routes above ----

  const masterJobs = new Map(); // root -> {state, line, error, at, rev}
  const MASTER_REL = 'edit/cut/master.mp4';

  function masterInfo(root, tl) {
    let st = null;
    try {
      st = fs.statSync(path.join(root, MASTER_REL));
    } catch {
      /* not built */
    }
    const mem = masterJobs.get(root);
    const disk = readJobs(root).jobs.master ?? null;
    const builtRev = disk?.state === 'done' && Number.isInteger(disk.rev) ? disk.rev : null;
    const base = {
      file: st ? MASTER_REL : null, path: st ? path.join(root, MASTER_REL) : null, url: st ? mediaUrl(root, MASTER_REL) : null,
      built_at: st ? new Date(st.mtimeMs).toISOString() : null, size: st?.size ?? null, rev: builtRev,
      stale: st ? (builtRev == null ? null : builtRev !== tl.rev) : null, line: mem?.line ?? null, error: null,
    };
    if (mem?.state === 'running') return { ...base, state: 'running', queued: Boolean(mem.queued) };
    const failed = mem?.state === 'failed' ? mem : disk?.state === 'failed' ? { error: disk.error } : null;
    if (failed && (!st || (mem?.at ?? 0) > st.mtimeMs || (!mem && Date.parse(disk.ended_at ?? '') > st.mtimeMs))) return { ...base, state: 'failed', error: failed.error ?? 'failed' };
    return { ...base, state: st ? 'done' : 'none' };
  }

  /** Run compile.py --root R (the full-size master) as a tracked job; stdout "[ 12.3s] stage" lines are its progress. */
  async function runMaster(root, job) {
    const releaseRoot = await limiterFor(root).acquire(0, null);
    let releaseAll;
    try {
      releaseAll = await allLimiter.acquire(0, null);
    } catch (e) {
      releaseRoot();
      throw e;
    }
    try {
      if (closed) throw fail('E_CLOSED', 'cut routes closed');
      const [exe, ...pre] = compileCmd;
      await new Promise((resolve, reject) => {
        const child = spawn(exe, [...pre, '--root', root], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, shell: false });
        child.cutGroup = true;
        children.add(child);
        trackJob(root, 'master', compileCmd)(child);
        setJob(root, 'master', { rev: job.rev });
        let out = '';
        let lastErr = '';
        let lastSent = 0;
        let timedOut = false;
        const limit = timeouts.render ?? VIEW_RENDER_TIMEOUT_MS;
        const timer = setTimeout(() => {
          timedOut = true;
          stopChild(child);
        }, limit);
        const onLine = (raw) => {
          const line = raw.replace(/^\[\s*[\d.]+s\]\s*/, '').trim();
          if (!line) return;
          job.line = line.slice(0, 200);
          const now = Date.now();
          if (now - lastSent > 400) {
            lastSent = now;
            broadcast('cut:export', { root, what: 'master', state: 'running', line: job.line });
          }
        };
        child.stdout.on('data', (c) => {
          out += c;
          const parts = out.split(/\r?\n/);
          out = parts.pop();
          parts.forEach(onLine);
        });
        child.stderr.on('data', (c) => {
          for (const l of String(c).split(/\r?\n/)) if (l.trim()) lastErr = l.trim().replace(/^error:\s*/, '');
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          children.delete(child);
          reject(fail('E_RENDER', `could not start compile: ${e.message}`));
        });
        child.on('close', (code, signal) => {
          clearTimeout(timer);
          children.delete(child);
          if (out.trim()) onLine(out);
          if (timedOut) return reject(fail('E_TIMEOUT', `the master compile was stopped after ${Math.round(limit / 60000)} minutes`));
          if (closed) return reject(fail('E_CLOSED', 'cut routes closed'));
          if (code !== 0) return reject(fail('E_RENDER', lastErr || `compile exited ${signal ?? code}`));
          if (!fs.existsSync(path.join(root, MASTER_REL))) return reject(fail('E_RENDER', 'compile finished without edit/cut/master.mp4'));
          resolve();
        });
      });
    } finally {
      releaseAll();
      releaseRoot();
    }
  }

  function startMaster(root) {
    const tl = readTimeline(root);
    if (masterJobs.get(root)?.state === 'running') throw fail('E_RUNNING', 'the master is already being made');
    const st = viewState(root);
    const queued = [...st.jobs.values()].some((j) => j.state === 'running');
    const job = { state: 'running', queued, line: queued ? 'Waiting for a render to finish' : 'Starting', error: null, at: Date.now(), rev: tl.rev };
    masterJobs.set(root, job);
    broadcast('cut:export', { root, what: 'master', state: 'running', line: job.line });
    const run = async () => {
      job.queued = false;
      try {
        await runMaster(root, job);
        endJob(root, 'master');
        setJob(root, 'master', { rev: job.rev });
        Object.assign(job, { state: 'done', at: Date.now(), line: 'Done' });
        broadcast('cut:export', { root, what: 'master', state: 'done', file: MASTER_REL, path: path.join(root, MASTER_REL) });
      } catch (e) {
        if (e.code !== 'E_CLOSED') endJob(root, 'master', e.message);
        Object.assign(job, { state: 'failed', error: e.message, at: Date.now() });
        if (e.code !== 'E_CLOSED') {
          broadcast('cut:export', { root, what: 'master', state: 'failed', message: e.message });
          log(`cut: master compile failed for ${root}: ${e.message}`);
        }
      }
    };
    // one chain with the view renders: they build the master too (compile.py holds .master.lock), so never side by side
    st.chain = st.chain.then(run, run);
    return { ok: true, state: 'running', queued };
  }

  /** SubRip text of the CAP track in one language (same rules as py/views.py srt_text: 0-frame captions are skipped). */
  function srtText(tl, lang) {
    const fps = tl.fps || 24;
    const cap = tl.tracks.find((t) => t.id === 'CAP');
    const rows = [...(cap?.items ?? [])]
      .sort((a, b) => a.start_f - b.start_f)
      .map((c) => [c.start_f, c.start_f + c.dur_f, String(c[lang] ?? '').trim(), c.dur_f])
      .filter(([, , t, d]) => t && d > 0);
    const tcs = (f) => {
      const ms = Math.round((f * 1000) / fps);
      const p = (v, n = 2) => String(v).padStart(n, '0');
      return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
    };
    return rows.map(([a, b, t], n) => `${n + 1}\n${tcs(a)} --> ${tcs(b)}\n${t}\n\n`).join('');
  }
  const srtLangs = (tl) => {
    const cap = tl.tracks.find((t) => t.id === 'CAP');
    return ['en', 'zh'].filter((l) => (cap?.items ?? []).some((c) => String(c[l] ?? '').trim()));
  };
  const srtRel = (lang) => `edit/cut/master.${lang}.srt`;

  function writeSrt(root, lang) {
    const tl = readTimeline(root);
    const langs = srtLangs(tl);
    const want = lang ?? (String(tl.lang ?? '').startsWith('zh') && langs.includes('zh') ? 'zh' : langs[0] ?? 'en');
    if (!['en', 'zh'].includes(want)) throw fail('E_INVALID', 'lang must be en or zh');
    const text = srtText(tl, want);
    if (!text) throw fail('E_INVALID', `no ${want} captions in this cut`);
    const rel = srtRel(want);
    fs.mkdirSync(path.join(root, 'edit', 'cut'), { recursive: true });
    writeFileAtomic(path.join(root, rel), text);
    return { ok: true, lang: want, file: rel, path: path.join(root, rel), url: mediaUrl(root, rel), cues: text.split('\n\n').filter(Boolean).length, rev: tl.rev };
  }

  function exportInfo(root) {
    const tl = readTimeline(root);
    const fileRow = (rel) => {
      const abs = path.join(root, rel);
      try {
        const st = fs.statSync(abs);
        return { file: rel, path: abs, url: mediaUrl(root, rel), built_at: new Date(st.mtimeMs).toISOString(), exists: true };
      } catch {
        return { file: rel, path: abs, url: null, built_at: null, exists: false };
      }
    };
    let otioRel = null;
    try {
      otioRel = defaultOtioFile(tl);
    } catch {
      /* no default name */
    }
    return {
      rev: tl.rev, title: tl.title ?? '', root,
      master: masterInfo(root, tl),
      srt: srtLangs(tl).map((lang) => ({ lang, ...fileRow(srtRel(lang)) })),
      otio: otioRel ? fileRow(otioRel) : null,
    };
  }

  // ---- dispatch ----

  const STATUS = {
    E_CONFLICT: 409, E_ROOT: 403, E_FORBIDDEN: 403, E_BUSY: 503, E_CLOSED: 503, E_ABORTED: 499, E_PREVIEW: 502, E_FAILED: 502,
    E_RENDER: 502, E_TIMEOUT: 504, E_TOO_LARGE: 413,
    E_STALE: 409, E_RUNNING: 409, E_EXISTS: 409, E_KIT: 502, E_CHROME: 502, E_PAGE: 502, E_FFMPEG: 502, E_NO_CHROME: 503,
    E_DAMAGED: 409, E_SCHEMA: 409, E_LOCK: 503,
  };

  /**
   * Run fn(signal) as one graphics job: wait for the gate (hits / info in front of queued bakes, at most waitMs), then
   * run with a time limit passed down as an AbortSignal. The job stops its own tab and ffmpeg on abort; the slot is
   * released only once fn has settled, i.e. after that cleanup. `reqSignal` (the asking request) also aborts it.
   */
  async function gfxJob(kind, ms, reqSignal, fn, { waitMs = 0 } = {}) {
    const release = await gfxGate.acquire(kind, waitMs, reqSignal);
    try {
      if (closed) throw fail('E_CLOSED', 'cut routes closed');
      const timeout = AbortSignal.timeout(ms);
      const signal = reqSignal ? AbortSignal.any([reqSignal, timeout]) : timeout;
      try {
        return await fn(signal);
      } catch (e) {
        if (timeout.aborted) throw fail('E_TIMEOUT', `graphics ${kind === 'bake' ? 'bake' : 'job'} timed out after ${Math.round(ms / 1000)} s`);
        throw e;
      }
    } finally {
      release();
    }
  }
  /** Registry expressions run JS inside the comp page: only `ai-cut gfx register` (CLI) may set them. */
  const noRegistryFields = (body) => {
    const bad = REGISTRY_EXPR_FIELDS.filter((k) => Object.hasOwn(body, k));
    if (bad.length) throw fail('E_INVALID', `${bad.join(', ')} cannot be set over HTTP (ai-cut gfx register on the command line only)`);
  };
  const gfxWriter = (root, actor) => async (op) => {
    const done = await commitAsync(root, { ...op, actor }, {});
    await afterWrite(root, done, op.op);
    return done;
  };
  const frameParam = (v) => {
    if (v == null || !/^\d+$/.test(String(v)) || Number(v) > MAX_FRAME) throw fail('E_INVALID', `at_f must be an integer from 0 to ${MAX_FRAME}`);
    return Number(v);
  };

  const needId = (v, what) => {
    if (!isId(v)) throw fail('E_INVALID', `${what} must match [A-Za-z0-9._-]{1,80} (not "." or "..")`);
    return v;
  };

  async function route(req, res, url, signal) {
    const p = url.pathname;
    const m = req.method;
    if (p.startsWith('/cut-ui/') || p === '/cut-ui') {
      if (m !== 'GET' && m !== 'HEAD') return sendJSON(res, 405, { error: 'E_METHOD' });
      if (p === '/cut-ui') {
        res.writeHead(302, { location: '/cut-ui/' });
        return res.end();
      }
      return serveUi(req, res, url);
    }
    if (p === '/api/cut/episodes' && m === 'GET') return sendJSON(res, 200, await episodes());
    if (p === '/api/cut/timeline' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      watchRoot(root);
      const timeline = readTimeline(root);
      // from the diff since seen.editor: shots that only slid in time after someone else's edit are not "changed"
      let changed = [];
      let logProblem = null;
      try {
        changed = perRev(root, timeline.rev, `changed:${timeline.seen?.editor}`, () =>
          changedSince(timeline, cachedLog(root), timeline.seen?.editor, { exceptActor: 'editor' }));
      } catch (e) {
        logProblem = e.message; // a damaged ops log must not hide the cut: show it, say what is wrong
      }
      const status = await previewStatus(root);
      const build = builds.get(root);
      return sendJSON(res, 200, {
        root, // the real path: SSE events carry this form
        timeline,
        preview: { ...status, building: Boolean(build?.running) },
        changed,
        jobs: jobSummary(root),
        ...(logProblem ? { log_problem: logProblem } : {}),
      });
    }
    if (p === '/api/cut/plan' && m === 'GET') {
      // U2: the playback plan for Cut.app's live viewer, cached per timeline file stamp (rev + mtime + size, so an import --force or
      // doctor --repair at the same rev rebuilds); ?refresh=1 re-resolves (files that appeared on disk). A plan whose rev is not the
      // one asked for (a write landed meanwhile) or an {ok:false} answer is never kept.
      const root = resolveRoot(url.searchParams.get('root'));
      const refresh = ['1', 'true'].includes(url.searchParams.get('refresh') ?? '');
      let plan = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const tl = readTimeline(root);
        let st = null;
        try {
          st = fs.statSync(path.join(root, 'edit', 'timeline.json'));
        } catch {
          /* readTimeline already succeeded; a vanished file shows on the next call */
        }
        const stamp = `${tl.rev}:${st?.mtimeMs}:${st?.size}`;
        let hit = planCache.get(root);
        if (!hit || hit.stamp !== stamp || (refresh && attempt === 0)) {
          const entry = { rev: tl.rev, stamp, promise: null };
          entry.promise = preview(['--root', root], { command: planCmd, what: 'plan', timeoutMs: timeouts.plan ?? PLAN_TIMEOUT_MS, waitMs: 2000 }).then(
            (out) => {
              if (out?.ok === false || out?.rev !== entry.rev) {
                if (planCache.get(root) === entry) planCache.delete(root);
              }
              return out;
            },
            (e) => {
              if (planCache.get(root) === entry) planCache.delete(root); // a failure is never cached
              throw e;
            },
          );
          planCache.set(root, (hit = entry));
        }
        plan = await hit.promise;
        if (plan?.ok === false || plan?.rev === hit.rev) break; // else: built for another rev than we asked for: ask again once
      }
      if (plan?.ok === false) throw fail(typeof plan.error === 'string' && plan.error.startsWith('E_') ? plan.error : 'E_RENDER', plan.message ?? 'plan failed');
      return sendJSON(res, 200, plan);
    }
    if (p === '/api/cut/queue' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      const tl = readTimeline(root);
      return sendJSON(res, 200, perRev(root, tl.rev, 'queue', () => redoQueue(tl, cachedLog(root), { root })));
    }
    if (p === '/api/cut/lint' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      const final = ['1', 'true'].includes(url.searchParams.get('final') ?? '');
      const tl = readTimeline(root);
      const k = `${root}\0${final}`;
      const hit = lintCache.get(k);
      if (hit && hit.rev === tl.rev && Date.now() - hit.t < lintTtlMs) return sendJSON(res, 200, hit.value);
      const value = lint(tl, { root, final });
      lintCache.set(k, { rev: tl.rev, t: Date.now(), value });
      return sendJSON(res, 200, value);
    }
    if (p === '/api/cut/trim-range' && m === 'GET') {
      // VO re-timing: how short (and long) a V1 shot may get before the narration has no room
      const root = resolveRoot(url.searchParams.get('root'));
      const id = needId(url.searchParams.get('id'), 'id');
      const tl = readTimeline(root);
      return sendJSON(res, 200, perRev(root, tl.rev, `trim-range:${id}`, () => trimRangeOf(tl, id)));
    }
    if (p === '/api/cut/doctor' && m === 'GET') {
      // read-only: the repairs are CLI only (ai-cut doctor --repair)
      return sendJSON(res, 200, doctor(resolveRoot(url.searchParams.get('root'), { allowMissing: true })));
    }
    if (p === '/api/cut/views' && m === 'GET') return sendJSON(res, 200, await listViews(resolveRoot(url.searchParams.get('root'))));
    if (p === '/api/cut/versions' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      return sendJSON(res, 200, { rev: readTimeline(root).rev, versions: listVersions(root) });
    }
    if (p === '/api/cut/version/diff' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      return sendJSON(res, 200, versionDiff(root, url.searchParams.get('name'), readTimeline(root)));
    }
    if (p === '/api/cut/diff' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      const timeline = readTimeline(root);
      const revParam = (name, fallback) => {
        const v = url.searchParams.get(name);
        if (v == null || v === '') return fallback;
        if (!/^\d+$/.test(v) || Number(v) > timeline.rev) throw fail('E_INVALID', `${name} must be a rev from 0 to ${timeline.rev}`);
        return Number(v);
      };
      const from = revParam('from', undefined); // default: seen.editor, clamped into what the log can rebuild
      const to = revParam('to', timeline.rev);
      const key = `diff:${from ?? `seen${timeline.seen?.editor}`}:${to}`;
      return sendJSON(res, 200, perRev(root, timeline.rev, key, () => diffRevs(timeline, cachedLog(root), { from, to })));
    }
    if (p === '/api/cut/gfx' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      const slot = needId(url.searchParams.get('slot'), 'slot');
      const cand = url.searchParams.get('cand');
      const c = cand ? needId(cand, 'cand') : null;
      const out = await gfxJob('hits', gfxTimeouts.hits * 4, signal, (sig) => gfxInfo(gfxPool, root, readTimeline(root), slot, { cand: c, signal: sig }), { waitMs: gfxTimeouts.hits * 4 });
      return sendJSON(res, 200, out);
    }
    if (p === '/api/cut/gfx/hits' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      const slot = needId(url.searchParams.get('slot'), 'slot');
      const atF = frameParam(url.searchParams.get('at_f'));
      const cand = url.searchParams.get('cand');
      const c = cand ? needId(cand, 'cand') : null;
      const out = await gfxJob('hits', gfxTimeouts.hits, signal, (sig) => gfxHits(gfxPool, root, readTimeline(root), { slot, atF, cand: c, signal: sig }), { waitMs: gfxTimeouts.hits });
      return sendJSON(res, 200, out);
    }
    if (p === '/api/cut/media' && (m === 'GET' || m === 'HEAD')) return serveMedia(req, res, url);
    if (p === '/api/cut/agent/status' && m === 'GET') return sendJSON(res, 200, asker.status(resolveRoot(url.searchParams.get('root'))));
    if (p === '/api/cut/export' && m === 'GET') return sendJSON(res, 200, exportInfo(resolveRoot(url.searchParams.get('root'))));
    if (p === '/api/cut/bin' && m === 'GET') return sendJSON(res, 200, await bin(resolveRoot(url.searchParams.get('root'))));
    if (p === '/api/cut/peaks' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      return sendJSON(res, 200, await peaksOf(root, url.searchParams.get('file')));
    }
    if (p === '/api/cut/thumb' && (m === 'GET' || m === 'HEAD')) {
      const root = resolveRoot(url.searchParams.get('root'));
      const t = url.searchParams.get('t');
      if (t != null && !/^\d{1,6}(\.\d{1,3})?$/.test(t)) throw fail('E_INVALID', 't must be seconds, e.g. 2.5');
      const h = url.searchParams.get('h');
      if (h != null && !/^\d{1,3}$/.test(h)) throw fail('E_INVALID', 'h must be a height in pixels');
      const file = await thumbOf(root, url.searchParams.get('file'), { t: t == null ? null : Number(t), h: h == null ? 90 : Number(h) });
      return streamFile(req, res, file, root);
    }
    if (p === '/api/cut/source-plan' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      return sendJSON(res, 200, await sourcePlan(root, url.searchParams.get('file'), readTimeline(root)));
    }
    if (p === '/api/cut/log' && m === 'GET') {
      const root = resolveRoot(url.searchParams.get('root'));
      const lim = url.searchParams.get('limit');
      if (lim != null && !/^\d{1,4}$/.test(lim)) throw fail('E_INVALID', 'limit must be a number');
      const limit = Math.max(1, Math.min(LOG_MAX, lim == null ? 50 : Number(lim)));
      const tl = readTimeline(root);
      return sendJSON(res, 200, { rev: tl.rev, rows: perRev(root, tl.rev, `log:${limit}`, () => historyRows(root, limit)) });
    }
    if (m !== 'POST') return sendJSON(res, 404, { error: 'E_NOT_FOUND', message: 'no such cut route' });

    const body = await readBody(req);
    const root = resolveRoot(body.root);
    switch (p) {
      case '/api/cut/op': {
        if (typeof body.op !== 'string' || !body.op) throw fail('E_INVALID', 'op required');
        if (body.args != null && (typeof body.args !== 'object' || Array.isArray(body.args))) throw fail('E_INVALID', 'args must be an object');
        const done = await commitAsync(root, { op: body.op, args: body.args ?? {}, actor: actorOf(body) }, { baseRev: baseRevOf(body) });
        return sendJSON(res, 200, await afterWrite(root, done, body.op));
      }
      case '/api/cut/undo':
      case '/api/cut/redo': {
        const kind = p.endsWith('undo') ? 'undo' : 'redo';
        if (body.mine != null && typeof body.mine !== 'boolean') throw fail('E_INVALID', 'mine must be true or false');
        const mine = kind === 'undo' && body.mine === true; // Cut.app's Cmd+Z: only the caller's own last edit (E_CONFLICT if others built on it)
        const done = await (kind === 'undo' ? undoAsync : redoAsync)(root, actorOf(body), { baseRev: baseRevOf(body), ...(mine ? { mine: true } : {}) });
        return sendJSON(res, 200, await afterWrite(root, done, kind));
      }
      case '/api/cut/preview':
        return sendJSON(res, 200, { ok: true, state: requestBuild(root) });
      case '/api/cut/import-media':
        return sendJSON(res, 200, await importMedia(root, body.paths, actorOf(body), baseRevOf(body)));
      case '/api/cut/view/render': {
        if (!isViewId(body.id)) throw fail('E_INVALID', `id must be a view id (${VIEW_ID_RULE})`);
        return sendJSON(res, 200, startViewRender(root, body.id, Boolean(body.tiktok)));
      }
      case '/api/cut/view/suggest': {
        if (body.add != null && typeof body.add !== 'boolean') throw fail('E_INVALID', 'add must be true or false');
        return sendJSON(res, 200, await suggestViews(root, body.add === true, actorOf(body)));
      }
      case '/api/cut/version/save':
        return sendJSON(res, 200, { ok: true, ...saveVersion(root, { name: body.name, note: body.note ?? '', force: Boolean(body.force), actor: actorOf(body) }) });
      case '/api/cut/version/delete':
        return sendJSON(res, 200, { ok: true, ...deleteVersion(root, body.name) });
      case '/api/cut/version/restore': {
        const baseRev = baseRevOf(body);
        const op = restoreOp(root, body.name, readTimeline(root));
        if (baseRev != null && baseRev !== op.base_rev) throw fail('E_CONFLICT', `base rev ${baseRev} is stale, timeline is at rev ${op.base_rev}`, { rev: op.base_rev });
        const done = await commitAsync(root, { op: op.op, args: op.args, actor: actorOf(body) }, { baseRev: op.base_rev });
        return sendJSON(res, 200, { ...(await afterWrite(root, done, 'restore')), label: op.args.label });
      }
      case '/api/cut/agent/ask':
        return sendJSON(res, 200, { ok: true, ...asker.ask(root, { text: body.text, selection: body.selection }) });
      case '/api/cut/agent/stop':
        return sendJSON(res, 200, asker.stop(root));
      case '/api/cut/export/master':
        return sendJSON(res, 200, startMaster(root));
      case '/api/cut/export/srt': {
        if (body.lang != null && !['en', 'zh'].includes(body.lang)) throw fail('E_INVALID', 'lang must be en or zh');
        return sendJSON(res, 200, writeSrt(root, body.lang ?? null));
      }
      case '/api/cut/otio': {
        const file = writeOtio(root, readTimeline(root));
        return sendJSON(res, 200, { ok: true, file: path.relative(root, file).split(path.sep).join('/'), path: file });
      }
      case '/api/cut/gfx/variant': {
        const slot = needId(body.slot, 'slot');
        const from = body.from == null ? [] : Array.isArray(body.from) ? body.from.map((c) => needId(c, 'from')) : [needId(body.from, 'from')];
        if (body.set == null || typeof body.set !== 'object') throw fail('E_INVALID', 'set must be an object {key: value} or a list of "key=value"');
        const name = body.name == null ? null : needId(body.name, 'name');
        noRegistryFields(body);
        const actor = actorOf(body);
        const baseRev = baseRevOf(body);
        // no request signal: once queued, a bake finishes even if the asking page goes away (the take still lands)
        const out = await gfxJob('bake', gfxTimeouts.bake, null, (sig) =>
          gfxVariant(gfxPool, root, { slot, set: body.set, from, name, actor, log, baseRev, signal: sig, load: () => readTimeline(root), write: gfxWriter(root, actor) }));
        return sendJSON(res, 200, out);
      }
      case '/api/cut/gfx/finalize': {
        const slot = body.slot == null ? null : needId(body.slot, 'slot');
        const cand = body.cand == null ? null : needId(body.cand, 'cand');
        noRegistryFields(body);
        const actor = actorOf(body);
        const baseRev = baseRevOf(body);
        const out = await gfxJob('bake', gfxTimeouts.final, null, (sig) =>
          gfxFinalize(gfxPool, root, { slot, cand, log, baseRev, signal: sig, load: () => readTimeline(root), write: gfxWriter(root, actor) }));
        return sendJSON(res, 200, out);
      }
      case '/api/cut/snippet': {
        // --flag=value: an id may start with "-" (argparse would read "--slot -intro" as a missing value)
        const args = ['snippet', '--root', root, `--slot=${needId(body.slot, 'slot')}`, `--cand=${needId(body.cand, 'cand')}`, ...(body.vo ? ['--vo'] : [])];
        const out = await preview(args, { signal });
        return sendJSON(res, 200, { url: mediaUrl(root, relFile(root, out.file)), lead_f: out.lead_f, dur_f: out.dur_f, tail_f: out.tail_f, delta_f: out.delta_f });
      }
      case '/api/cut/hd': {
        const out = await preview(['hd', '--root', root, `--item=${needId(body.item, 'item')}`], { signal });
        return sendJSON(res, 200, { url: mediaUrl(root, relFile(root, out.file)), dur_f: out.dur_f });
      }
      case '/api/cut/still': {
        if (!Number.isInteger(body.frame) || body.frame < 0 || body.frame > MAX_FRAME) throw fail('E_INVALID', `frame must be an integer from 0 to ${MAX_FRAME}`);
        const args = ['still', '--root', root, '--frame', String(body.frame), ...(body.overlays === false ? ['--no-overlays'] : [])];
        const out = await preview(args, { signal });
        return sendJSON(res, 200, { url: mediaUrl(root, relFile(root, out.file)), frame: out.frame ?? body.frame });
      }
      default:
        return sendJSON(res, 404, { error: 'E_NOT_FOUND', message: 'no such cut route' });
    }
  }

  return {
    /**
     * True when the request was a cut route (answered here). extraHeaders (e.g. the host's auth Set-Cookie) are set on
     * every response this produces. Never rejects: every failure becomes a JSON error (or a cut connection).
     */
    async handle(req, res, url, extraHeaders = null) {
      if (!url.pathname.startsWith('/api/cut/') && !url.pathname.startsWith('/cut-ui')) return false;
      if (url.pathname.startsWith('/cut-ui') && !/^\/cut-ui(\/|$)/.test(url.pathname)) return false;
      const ac = new AbortController();
      try {
        for (const [k, v] of Object.entries(extraHeaders ?? {})) res.setHeader(k, v);
        res.on('close', () => {
          if (!res.writableFinished) ac.abort();
        });
        await route(req, res, url, ac.signal);
      } catch (e) {
        try {
          if (res.headersSent || res.destroyed) {
            res.destroy();
            return true;
          }
          if (e?.code === 'E_ABORTED') {
            res.destroy();
            return true;
          }
          if (typeof e?.code === 'string' && e.code.startsWith('E_')) {
            const status = (typeof e.code === 'string' && Object.hasOwn(STATUS, e.code) ? STATUS[e.code] : undefined) ?? (e.code === 'E_NOT_FOUND' && req.method === 'GET' ? 404 : 400);
            if (e.code === 'E_TOO_LARGE') res.setHeader('connection', 'close');
            sendJSON(res, status, {
              error: e.code, message: e.message,
              ...(e.rev != null ? { rev: e.rev } : {}),
              ...(Array.isArray(e.since) ? { since: e.since } : {}),
              ...(typeof e.field === 'string' ? { field: e.field } : {}),
              ...(e.retryable ? { retryable: true } : {}),
            });
          } else {
            log(`cut route error ${url.pathname}: ${e?.stack ?? e}`);
            sendJSON(res, 500, { error: 'E_INTERNAL', message: e?.message ?? String(e) });
          }
        } catch (e2) {
          log(`cut route could not answer ${url.pathname}: ${e2?.message ?? e2}`);
          try {
            res.destroy();
          } catch {
            /* gone */
          }
        }
      }
      return true;
    },

    /** Child slots in use and requests waiting for one (tests, health). */
    stats() {
      let active = 0;
      let waiting = 0;
      for (const l of limiters.values()) {
        active += l.active;
        waiting += l.waiting;
      }
      return { active, waiting };
    },

    /** Graphics bakes running / queued and the warm Chrome's pid (tests, health). */
    gfxStats() {
      return { bakes: gfxGate.running === 'bake' ? 1 : 0, waiting: gfxGate.waiting('bake'), hits: gfxGate.running === 'hits' ? 1 : 0, hits_waiting: gfxGate.waiting('hits'), chrome_pid: gfxPool.pid };
    },

    /** Resolves when no preview build is running, queued or debounced, and no view render is running (tests). */
    async whenIdle() {
      for (const st of viewJobs.values()) await st.chain;
      for (;;) {
        const busy = [...builds.values()].filter((b) => b.running);
        if (!busy.length && !buildTimers.size) return;
        if (busy.length) await Promise.all(busy.map((b) => b.promise));
        else await new Promise((r) => setTimeout(r, 50));
      }
    },

    close() {
      closed = true;
      for (const t of buildTimers.values()) clearTimeout(t);
      buildTimers.clear();
      for (const { watcher, timer } of watchers.values()) {
        clearTimeout(timer);
        try {
          watcher?.close();
        } catch {
          /* already closed */
        }
      }
      watchers.clear();
      for (const l of limiters.values()) l.rejectAll();
      allLimiter.rejectAll();
      gfxGate.rejectAll();
      if (!opts.gfxPool) gfxPool.close().catch((e) => log(`cut: chrome close failed: ${e?.message ?? e}`));
      for (const c of children) stopChild(c);
      children.clear();
      asker.close();
    },
  };
}
