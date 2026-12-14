// ai-cut gfx: headless Chrome over the DevTools protocol (Node's global WebSocket, no deps).
// Own temp profile, never a window, own process group, offline (see OFFLINE_ARGS). Every Chrome started here is
// registered so an exit (and, in the CLI, SIGINT/SIGTERM) kills its whole process group and removes its profile.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail } from '../lib/schema.mjs';

// chrome-headless-shell caches (newest version wins): Puppeteer's and HyperFrames'
const HEADLESS_BASES = [
  path.join(os.homedir(), '.cache', 'puppeteer', 'chrome-headless-shell'),
  path.join(os.homedir(), '.cache', 'hyperframes', 'chrome', 'chrome-headless-shell'),
];
const SYSTEM_CHROMES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
];
const LAUNCH_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 120_000;
export const POOL_IDLE_MS = 5 * 60_000;
const TAB_CLOSE_MS = 5000;

/** The error for an aborted signal: its own coded reason, E_TIMEOUT for AbortSignal.timeout, else E_ABORTED. */
export function abortError(signal, what = 'graphics job') {
  const r = signal?.reason;
  if (r && typeof r === 'object' && typeof r.code === 'string' && r.code.startsWith('E_')) return r;
  if (r?.name === 'TimeoutError') return fail('E_TIMEOUT', `${what} timed out`);
  return fail('E_ABORTED', `${what} was stopped`);
}

const verKey = (name) => (name.match(/\d+/g) ?? []).map(Number);
const cmpVer = (a, b) => {
  const [x, y] = [verKey(a), verKey(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/** {exe, headlessArg}: AI_CUT_CHROME, else the newest cached chrome-headless-shell, else a system Chrome / Chromium. */
export function findChrome() {
  if (process.env.AI_CUT_CHROME) return { exe: process.env.AI_CUT_CHROME, headlessArg: process.env.AI_CUT_CHROME.includes('headless-shell') ? null : '--headless=new' };
  for (const base of HEADLESS_BASES) {
    try {
      for (const v of fs.readdirSync(base).sort(cmpVer).reverse()) {
        for (const sub of fs.readdirSync(path.join(base, v))) {
          const exe = path.join(base, v, sub, 'chrome-headless-shell');
          if (fs.existsSync(exe)) return { exe, headlessArg: null };
        }
      }
    } catch {
      /* no cache here */
    }
  }
  const sys = SYSTEM_CHROMES.find((p) => fs.existsSync(p));
  return sys ? { exe: sys, headlessArg: '--headless=new' } : null;
}

// Offline: every host name resolves to nothing except loopback, and anything that still tries to leave goes to a dead
// proxy on 127.0.0.1:9 (loopback is never proxied). The served page also carries a CSP that allows only its own origin.
const OFFLINE_ARGS = [
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
  '--proxy-server=http://127.0.0.1:9',
  '--proxy-bypass-list=127.0.0.1',
];
const QUIET_ARGS = [
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-sync',
  '--disable-component-update', '--disable-default-apps', '--disable-breakpad', '--disable-crash-reporter', '--mute-audio',
  '--hide-scrollbars', '--force-color-profile=srgb', '--disable-features=Translate,MediaRouter,OptimizationHints',
  '--metrics-recording-only', '--password-store=basic', '--use-mock-keychain', '--no-pings',
];

// ---- cleanup registry: every live Chrome and helper child, killed on exit ----

const live = new Map(); // pid -> {dir, group}
let exitHook = false;
let signalHook = false;

function killGroup(pid, sig = 'SIGKILL') {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* gone */
    }
  }
}

function cleanupAllSync() {
  for (const [pid, info] of live) {
    killGroup(pid, 'SIGKILL');
    if (info.dir) fs.rmSync(info.dir, { recursive: true, force: true });
  }
  live.clear();
}

export function track(pid, dir = null) {
  live.set(pid, { dir });
  if (!exitHook) {
    exitHook = true;
    process.on('exit', cleanupAllSync);
  }
}
export function untrack(pid) {
  live.delete(pid);
}
/** Pids of every Chrome / helper process group this process still holds (tests). */
export const livePids = () => [...live.keys()];

/** CLI only: SIGINT / SIGTERM kill every registered process group and temp profile, then exit 130 / 143. */
export function installSignalCleanup() {
  if (signalHook) return;
  signalHook = true;
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(sig, () => {
      process.stderr.write(`ai-cut: ${sig}: stopping Chrome and ffmpeg\n`);
      cleanupAllSync();
      process.exit(code);
    });
  }
}

/** Pids of processes still in process group `pgid` (macOS / Linux ps). */
export function groupMembers(pgid) {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').map((l) => l.trim().split(/\s+/).map(Number)).filter(([p, g]) => g === pgid && p).map(([p]) => p);
}

// ---- CDP connection ----

class Connection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.calls = new Map();
    this.handlers = new Set();
    this.closed = false;
    ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    ws.addEventListener('close', () => this.onClose());
    ws.addEventListener('error', () => this.onClose());
  }

  onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    } catch {
      return;
    }
    if (msg.id != null && this.calls.has(msg.id)) {
      const c = this.calls.get(msg.id);
      this.calls.delete(msg.id);
      clearTimeout(c.timer);
      if (msg.error) c.reject(fail('E_CHROME', `${c.method}: ${msg.error.message}`));
      else c.resolve(msg.result);
      return;
    }
    if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId) {
      this.rejectSession(msg.params.sessionId, fail('E_CHROME', 'the tab went away'));
    }
    if (msg.method) for (const h of this.handlers) h(msg);
  }

  /** Reject every pending call of one tab (closed or crashed tab: its answers will never come). */
  rejectSession(sessionId, err) {
    for (const [id, c] of this.calls) {
      if (c.sessionId !== sessionId) continue;
      this.calls.delete(id);
      clearTimeout(c.timer);
      c.cleanup?.();
      c.reject(err);
    }
  }

  onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const c of this.calls.values()) {
      clearTimeout(c.timer);
      c.cleanup?.();
      c.reject(fail('E_CHROME', `Chrome went away during ${c.method}`));
    }
    this.calls.clear();
  }

  /** One CDP call. `signal` (optional) rejects it at once when aborted (the answer, if any, is dropped). */
  send(method, params = {}, sessionId = undefined, timeoutMs = CALL_TIMEOUT_MS, signal = null) {
    if (this.closed) return Promise.reject(fail('E_CHROME', 'Chrome connection is closed'));
    if (signal?.aborted) return Promise.reject(abortError(signal, method));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const call = { resolve, reject, timer: null, method, sessionId, cleanup: null };
      call.timer = setTimeout(() => {
        this.calls.delete(id);
        call.cleanup?.();
        reject(fail('E_TIMEOUT', `${method} got no answer in ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      call.timer.unref?.();
      if (signal) {
        const onAbort = () => {
          if (!this.calls.delete(id)) return;
          clearTimeout(call.timer);
          reject(abortError(signal, method));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        call.cleanup = () => signal.removeEventListener('abort', onAbort);
        const done = (fn) => (v) => {
          call.cleanup();
          fn(v);
        };
        call.resolve = done(resolve);
        call.reject = done(reject);
      }
      this.calls.set(id, call);
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* closed */
    }
    this.onClose();
  }
}

/** One tab: attached flat session. */
export class Page {
  constructor(conn, targetId, sessionId) {
    this.conn = conn;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.errors = [];
    this.consoleErrors = [];
    this.closed = false;
    this.detached = false;
    this.signal = null; // set by ChromePool.withPage: aborts every call of this tab
    this.allowed = null; // origin this tab may load from (restrictTo)
    this.blocked = []; // urls refused by restrictTo
    this.onEvent = (msg) => {
      if (msg.method === 'Target.detachedFromTarget' && msg.params?.sessionId === this.sessionId) {
        this.detached = true;
        return;
      }
      if (msg.sessionId !== this.sessionId) return;
      if (msg.method === 'Fetch.requestPaused' && this.allowed) {
        this.onPaused(msg.params);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.errors.push(d?.exception?.description?.split('\n')[0] ?? d?.text ?? 'page error');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error' && this.consoleErrors.length < 20) {
        // console.error from the page (a kit that catches its own failure and logs it): named in "not ready" messages
        const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ').split('\n')[0].slice(0, 300);
        if (text) this.consoleErrors.push(`console: ${text}`);
      }
    };
    conn.handlers.add(this.onEvent);
  }

  send(method, params, timeoutMs) {
    return this.conn.send(method, params, this.sessionId, timeoutMs, this.signal);
  }

  /** True when this tab can no longer answer (closed, detached, Chrome gone, or its job was stopped). */
  get dead() {
    return this.closed || this.detached || this.conn.closed || Boolean(this.signal?.aborted);
  }

  /**
   * Allow only `origin` (plus data:, blob:, about:blank). Every other request this tab makes is failed before it
   * leaves Chrome: other 127.0.0.1 ports, file://, top-level navigations elsewhere, images, scripts, frames.
   * fetch / XHR / EventSource / WebSocket are left to the bake server's Content-Security-Policy header (connect-src
   * 'self'): intercepting them here would copy every frame upload (8 MB at 1080p) through the DevTools socket and make
   * a final bake ~40x slower (measured, Chrome 158). Chrome's "EventSource" filter also catches fetch, so it is skipped.
   */
  async restrictTo(origin) {
    this.allowed = origin;
    const types = ['Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'Ping', 'CSPViolationReport', 'Other'];
    await this.send('Fetch.enable', { patterns: types.map((resourceType) => ({ urlPattern: '*', resourceType })) });
  }

  onPaused(params) {
    const url = String(params.request?.url ?? '');
    const ok = url.startsWith(`${this.allowed}/`) || url === this.allowed || /^(data|blob):/i.test(url) || url === 'about:blank';
    if (!ok) this.blocked.push(url.slice(0, 200));
    const p = ok
      ? this.conn.send('Fetch.continueRequest', { requestId: params.requestId }, this.sessionId, 10_000)
      : this.conn.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }, this.sessionId, 10_000);
    p.catch(() => {}); // the tab may be gone
  }

  /** Evaluate an expression (awaiting a promise). Returns the value; a page exception rejects with E_PAGE. */
  async evaluate(expression, timeoutMs = CALL_TIMEOUT_MS) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: false }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw fail('E_PAGE', d.exception?.description?.split('\n')[0] ?? d.text ?? 'page exception');
    }
    return r.result?.value;
  }

  /** Navigate and wait for document.readyState === 'complete'. */
  async goto(url, timeoutMs = 30_000) {
    const nav = await this.send('Page.navigate', { url }, timeoutMs);
    if (nav.errorText) throw fail('E_PAGE', `could not load ${url}: ${nav.errorText}`);
    const end = Date.now() + timeoutMs;
    for (;;) {
      // only transient errors (the context is being swapped mid-navigation) are retried; a dead tab or Chrome fails now
      const state = await this.evaluate('document.readyState').catch((e) => {
        if (this.dead) throw this.signal?.aborted ? abortError(this.signal, 'page load') : fail('E_CHROME', `Chrome or the tab went away while loading: ${e.message}`);
        return null;
      });
      if (state === 'complete') return;
      if (Date.now() > end) throw fail('E_TIMEOUT', `page did not finish loading in ${Math.round(timeoutMs / 1000)} s`);
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  /** Close the tab. Resolves true when it is gone (or Chrome is), false when Chrome did not close it in time. */
  async close() {
    if (this.closed) return true;
    this.closed = true;
    this.conn.handlers.delete(this.onEvent);
    if (this.conn.closed || this.detached) return true;
    return this.conn.send('Target.closeTarget', { targetId: this.targetId }, undefined, TAB_CLOSE_MS).then(() => true, () => this.conn.closed);
  }
}

/** A running headless Chrome. */
export class Chrome {
  constructor(proc, conn, dir) {
    this.proc = proc;
    this.conn = conn;
    this.dir = dir;
    this.pid = proc.pid;
    this.closed = false;
    this.exited = new Promise((r) => proc.once('exit', r));
  }

  get alive() {
    return !this.closed && this.proc.exitCode === null && this.proc.signalCode === null && !this.conn.closed;
  }

  /** A fresh tab with the given viewport. */
  async newPage({ width = 1920, height = 1080 } = {}) {
    const { targetId } = await this.conn.send('Target.createTarget', { url: 'about:blank' }); // size comes from the override below: newer Chrome refuses width/height here for a tab
    const { sessionId } = await this.conn.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this.conn, targetId, sessionId);
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    return page;
  }

  /** Close Chrome: polite Browser.close, then kill the whole process group, then remove the profile. */
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.conn.closed) await this.conn.send('Browser.close', {}, undefined, 2000).catch(() => {});
    this.conn.close();
    const exited = await Promise.race([this.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))]);
    killGroup(this.pid, exited ? 'SIGKILL' : 'SIGTERM'); // helpers (renderer, gpu) share the group
    if (!exited) {
      await Promise.race([this.exited, new Promise((r) => setTimeout(r, 1500))]);
      killGroup(this.pid, 'SIGKILL');
    }
    untrack(this.pid);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  /** Hard stop (timeouts, crashes): kill the group at once, drop its profile. Resolves when it has exited (max 3 s). */
  kill() {
    this.closed = true;
    this.conn.close();
    killGroup(this.pid, 'SIGKILL');
    untrack(this.pid);
    fs.rmSync(this.dir, { recursive: true, force: true });
    return Promise.race([this.exited, new Promise((r) => setTimeout(r, 3000).unref?.())]);
  }
}

/** Start one headless Chrome (offline, own profile, own process group). */
export async function launchChrome({ log = () => {} } = {}) {
  const found = findChrome();
  if (!found) throw fail('E_NO_CHROME', 'no headless Chrome found: set AI_CUT_CHROME, or install Chrome / Chromium (npx @puppeteer/browsers install chrome-headless-shell)');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-chrome-'));
  const args = [
    ...(found.headlessArg ? [found.headlessArg] : []),
    '--remote-debugging-port=0', `--user-data-dir=${dir}`, ...QUIET_ARGS, ...OFFLINE_ARGS, 'about:blank',
  ];
  const proc = spawn(found.exe, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  track(proc.pid, dir);
  let stderrTail = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(fail('E_CHROME', `Chrome did not start in ${LAUNCH_TIMEOUT_MS / 1000} s: ${stderrTail.slice(-300)}`)), LAUNCH_TIMEOUT_MS);
    proc.stderr.on('data', (c) => {
      stderrTail = (stderrTail + c).slice(-4000);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderrTail);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code, sig) => {
      clearTimeout(timer);
      reject(fail('E_CHROME', `Chrome exited (${sig ?? code}) before it was ready: ${stderrTail.slice(-300)}`));
    });
    proc.once('error', (e) => {
      clearTimeout(timer);
      reject(fail('E_CHROME', `could not start Chrome: ${e.message}`));
    });
  }).catch((e) => {
    killGroup(proc.pid);
    untrack(proc.pid);
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  });
  proc.stderr.resume(); // keep draining
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(fail('E_CHROME', 'could not connect to Chrome DevTools')), { once: true });
  }).catch((e) => {
    killGroup(proc.pid);
    untrack(proc.pid);
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  });
  log(`chrome: started ${path.basename(path.dirname(path.dirname(found.exe)))} pid ${proc.pid}`);
  return new Chrome(proc, new Connection(ws), dir);
}

/**
 * One warm Chrome for the daemon. withPage(fn) runs fn on a fresh tab (kits cache drawings, so never reuse a tab) and
 * closes the tab after. Chrome closes after `idleMs` without use and on close(). A Chrome that died is killed for good
 * (process group, temp profile, cleanup entry) before a new one starts; kill() during a launch kills that instance as
 * soon as the launch resolves.
 */
export class ChromePool {
  constructor({ idleMs = POOL_IDLE_MS, log = () => {}, launch = launchChrome } = {}) {
    this.idleMs = idleMs;
    this.log = log;
    this.launch = launch;
    this.chrome = null;
    this.starting = null; // {promise, doomed}
    this.users = 0;
    this.idleTimer = null;
    this.closed = false;
  }

  startLaunch() {
    const st = { doomed: false, promise: null };
    st.promise = this.launch({ log: this.log }).then((c) => {
      if (st.doomed || this.closed) {
        c.kill();
        throw fail(this.closed ? 'E_CLOSED' : 'E_CHROME', this.closed ? 'Chrome pool is closed' : 'Chrome was stopped while it was starting');
      }
      return c;
    });
    st.promise.then(() => {}, () => {}).finally(() => {
      if (this.starting === st) this.starting = null;
    });
    this.starting = st;
    return st;
  }

  async get() {
    if (this.closed) throw fail('E_CLOSED', 'Chrome pool is closed');
    if (this.chrome?.alive) return this.chrome;
    if (this.chrome) {
      const dead = this.chrome; // crashed or its socket dropped: make sure nothing of it is left
      this.chrome = null;
      this.log(`chrome: pid ${dead.pid} went away, starting a new one`);
      dead.kill();
    }
    const st = this.starting ?? this.startLaunch();
    const c = await st.promise;
    if (this.closed) {
      c.kill();
      throw fail('E_CLOSED', 'Chrome pool is closed');
    }
    if (!c.alive) throw fail('E_CHROME', 'Chrome was stopped while it was starting');
    this.chrome = c;
    return c;
  }

  /**
   * Run fn(page, chrome) on a fresh tab; the tab is closed after (also on error or abort). opts.signal aborts every
   * call of the tab at once. A tab Chrome will not close in time takes the whole Chrome down (kill), so a stuck page
   * never outlives its job.
   */
  async withPage(opts, fn, { signal = null } = {}) {
    this.users++;
    clearTimeout(this.idleTimer);
    let page = null;
    try {
      if (signal?.aborted) throw abortError(signal);
      const chrome = await this.get();
      page = await chrome.newPage(opts);
      page.signal = signal;
      if (signal?.aborted) throw abortError(signal);
      return await fn(page, chrome);
    } finally {
      if (page && !(await page.close())) {
        this.log('chrome: a tab would not close: stopping Chrome');
        await this.kill();
      }
      this.users--;
      this.armIdle();
    }
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    if (this.users > 0 || !this.chrome || this.closed) return;
    this.idleTimer = setTimeout(() => {
      if (this.users > 0) return;
      const c = this.chrome;
      this.chrome = null;
      this.log('chrome: idle, closing');
      c?.close();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  /** Kill the warm Chrome now (a stuck tab), and any Chrome still launching: the next use starts a new one. */
  kill() {
    const c = this.chrome;
    this.chrome = null;
    if (this.starting) {
      this.starting.doomed = true;
      this.starting = null;
    }
    return c ? c.kill() : Promise.resolve();
  }

  get pid() {
    return this.chrome?.pid ?? null;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    const st = this.starting;
    if (st) {
      st.doomed = true;
      await st.promise.catch(() => {}); // the launching instance is killed as it resolves
    }
    const c = this.chrome;
    this.chrome = null;
    await c?.close();
  }
}

/** A pool-shaped one-shot for the CLI: one Chrome for this command, closed by close(). */
export const oneShot = (opts = {}) => new ChromePool({ ...opts, idleMs: 24 * 3600_000 });
