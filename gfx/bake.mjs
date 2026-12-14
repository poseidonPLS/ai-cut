// ai-cut gfx baker (docs/DESIGN.md "P3 contract" 3 + revisions 1, 2, 7, 8): loads a comp page that already exists inside the
// episode in headless Chrome, with the settings injected, and pipes its frames to ffmpeg.
// - Own static server on 127.0.0.1 (ephemeral port) serving ONLY files inside the episode (realpath check, no listings),
//   plus, read-only, the shared kit folders of sibling episodes listed in edit/gfx.json shared_roots (CLI gfx allow);
//   the comp's index.html is rewritten on the way out: a CSP that allows only this origin, window.__CUT_PARAMS in <head>,
//   the shim right after the kit script, the harness (ready / render / frames) at the end of <body>.
// - A fresh tab per bake. Frames come from the stage canvas (blitted to the output size for drafts) as raw RGBA, POSTed
//   to the same local server and written straight into ffmpeg's stdin: no second lossy step, no base64.
// - Outputs are content-addressed in edit/cut/gfx/<slot>/: key = page files + shim + harness + settings + mode.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, isRelPath } from '../lib/schema.mjs';
import { abortError, track, untrack } from './chrome.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SHIM_FILE = path.join(HERE, 'shim.js');

export const DRAFT = { fps: 12, size: [640, 360], timeoutMs: 3 * 60_000 };
export const FINAL_TIMEOUT_MS = 15 * 60_000;
export const MAX_DURATION_S = 600; // a comp longer than 10 min is a broken page, not a graphic
export const MAX_FPS = 120;
const MAX_FRAMES = MAX_DURATION_S * MAX_FPS;
const READY_TIMEOUT_MS = 60_000;
const READY_WAIT_MS = READY_TIMEOUT_MS - 5_000; // how long the baker waits for the page's scripts to get it ready
const READY_ROUND_MS = 1_000; // one __cut_ready round (it polls every 50 ms inside the page)
const READY_ERROR_GRACE_MS = 3_000; // a page with errors, or with nothing still building, that is not ready by then fails
// signs that a page builds itself after load (FoS mograph: a module script makes window.__hf and the canvas)
const READY_BUILDING_EXPR = "Boolean(document.querySelector('script[type=module]') || window.__hf || window.__cut || (window.__CUT_REG && window.__CUT_REG.ready))";
const PROGRESS_EVERY_MS = 2000;
const MEDIA_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.wav', '.mp3', '.m4a', '.aac', '.ogg', '.flac']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
};

// The harness: how the baker drives any comp (docs/DESIGN.md revision 1, seek contract). Injected at the end of <body>, with
// or without the shim, so shim-on and shim-off frames go through the same path.
export const HARNESS = String.raw`(function () {
  'use strict';
  var REG = window.__CUT_REG || {};
  function stage() {
    if (window.__cut_stage) return window.__cut_stage();
    var best = null;
    document.querySelectorAll('canvas').forEach(function (c) { if (!best || c.width * c.height > best.width * best.height) best = c; });
    return best;
  }
  function root() { return document.querySelector('[data-composition-id][data-duration]') || document.querySelector('#root[data-duration]'); }
  function method() {
    if (window.__cut && typeof window.__cut.render === 'function') return 'cut';
    if (typeof window.__render === 'function' && window.SCENE_DUR > 0) return 'render';
    if (window.DUR > 0 || root()) return 'hf-seek';
    if (REG.render) return 'registry';
    return null;
  }
  var M = null;
  window.__cut_duration = function () {
    var m = M || method();
    if (m === 'cut') return Number(typeof window.__cut.duration === 'function' ? window.__cut.duration() : window.__cut.duration);
    if (m === 'render') return Number(window.SCENE_DUR);
    if (m === 'hf-seek') return Number(window.DUR > 0 ? window.DUR : root().getAttribute('data-duration'));
    if (m === 'registry' && REG.duration) return Number((0, eval)(REG.duration));
    return 0;
  };
  window.__cut_render = function (t) {
    var D = window.__cut_duration();
    t = Math.max(0, Math.min(t, D));
    if (M === 'cut') return window.__cut.render(t);
    if (M === 'render') return window.__render(t);
    if (M === 'hf-seek') return window.dispatchEvent(new CustomEvent('hf-seek', { detail: { time: t } }));
    if (M === 'registry') return (0, eval)('(function (t) { return ' + REG.render + '; })')(t);
  };
  function problems() {
    var out = [];
    if (Array.isArray(window.__problems)) out = out.concat(window.__problems.map(String));
    if (Array.isArray(window.MISSING)) out = out.concat(window.MISSING.map(function (m) { return 'missing cue: ' + m; }));
    return Array.from(new Set(out));
  }
  window.__cut_problems = problems;
  function pageError() { return window.__err ? String(window.__err).split('\n')[0].slice(0, 300) : null; }
  /**
   * Ready = the page's own readiness promises have settled AND it has a seek contract and a canvas. A module script may
   * set window.__hf (and build the canvas) after load, so this polls (every 50 ms, up to waitMs) instead of judging the
   * page once; a page that reports its own error (window.__err) fails at once with that error.
   */
  window.__cut_ready = async function (waitMs) {
    var deadline = Date.now() + (Number(waitMs) || 0), last = null;
    for (;;) {
      try {
        if (REG.ready) await (0, eval)(REG.ready);
        if (window.__cut && window.__cut.ready) await (typeof window.__cut.ready === 'function' ? window.__cut.ready() : window.__cut.ready);
        var br = window.__hf && window.__hf.buildReady;
        if (br) await Promise.all(Object.keys(br).map(function (k) { return br[k]; }));
        await document.fonts.ready;
        if (pageError()) throw new Error('the page reports an error: ' + pageError());
        var m = method();
        if (m && stage()) break;
        last = new Error(m ? 'this page has no canvas' : 'this page has no seek contract (__cut, __render + SCENE_DUR, hf-seek + DUR / data-duration, or registry render)');
      } catch (e) {
        if (pageError()) throw e instanceof Error && /reports an error/.test(e.message) ? e : new Error(e.message + ' (the page reports an error: ' + pageError() + ')');
        last = e;
      }
      if (Date.now() >= deadline) throw last;
      await new Promise(function (r) { setTimeout(r, 50); });
    }
    M = method();
    var D = window.__cut_duration();
    if (!(D > 0) || !isFinite(D) || D > ${MAX_DURATION_S}) throw new Error('this page reports a duration of ' + D + ' s (it must be more than 0 and at most ${MAX_DURATION_S} s)');
    var s = stage();
    if (!s) throw new Error('this page has no canvas');
    return { method: M, duration: D, width: s.width, height: s.height, kit: window.__cut_kit ? window.__cut_kit() : null, shim: Boolean(window.__cut_shim), problems: problems() };
  };
  var out = null, octx = null;
  function pixels(w, h) {
    var s = stage(), c2 = s.getContext('2d');
    if (c2 && s.width === w && s.height === h) return c2.getImageData(0, 0, w, h).data;
    if (!out || out.width !== w || out.height !== h) {
      out = document.createElement('canvas'); out.width = w; out.height = h;
      octx = out.getContext('2d', { willReadFrequently: true });
    }
    octx.setTransform(1, 0, 0, 1, 0, 0); octx.globalAlpha = 1; octx.globalCompositeOperation = 'copy';
    octx.imageSmoothingEnabled = true; octx.imageSmoothingQuality = 'high';
    octx.drawImage(s, 0, 0, w, h);
    return octx.getImageData(0, 0, w, h).data;
  }
  /** Render each time and POST its raw RGBA to url, in order. */
  window.__cut_frames = async function (times, w, h, url) {
    for (var i = 0; i < times.length; i++) {
      window.__cut_render(times[i]);
      var r = await fetch(url, { method: 'POST', body: pixels(w, h) });
      if (!r.ok) throw new Error('frame upload refused: ' + r.status);
    }
    return times.length;
  };
})();`;

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
let shimCache = null;
export function shimSource() {
  const st = fs.statSync(SHIM_FILE);
  if (!shimCache || shimCache.mtimeMs !== st.mtimeMs) {
    const text = fs.readFileSync(SHIM_FILE, 'utf8');
    shimCache = { mtimeMs: st.mtimeMs, text, hash: sha(text).slice(0, 16) };
  }
  return shimCache;
}
export const harnessHash = sha(HARNESS).slice(0, 16);
/** Changes whenever the shim or the harness changes: part of every schema and bake key. */
export const codeHash = () => sha(`${shimSource().hash}:${harnessHash}`).slice(0, 16);

// ---- page hash: every non-media file in the page's folder (content), dot folders skipped ----

const fileHashCache = new Map(); // abs -> {size, mtimeMs, hash}
function fileHash(abs, st) {
  const hit = fileHashCache.get(abs);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.hash;
  const hash = sha(fs.readFileSync(abs));
  fileHashCache.set(abs, { size: st.size, mtimeMs: st.mtimeMs, hash });
  return hash;
}

const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

// ---- shared kits (Trial follow-up, 7 Dec 2026): folders of sibling episodes a page may load from, read-only ----

export const GFX_REGISTRY = 'edit/gfx.json'; // same file as lib/gfx.mjs REGISTRY (no import: gfx.mjs imports this file)

/**
 * Check one shared root for episode `root`: an absolute path to an existing directory whose REAL path sits under the
 * same parent folder as the episode's real path (a sibling episode or a folder inside one), and is neither that parent,
 * nor the episode, nor a folder holding the episode. Returns the real path; throws E_FORBIDDEN / E_INVALID saying why.
 */
export function checkSharedRoot(root, dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\0') || dir.length > 1024) throw fail('E_INVALID', `a shared root must be an absolute folder path, got ${JSON.stringify(dir)}`);
  const realRoot = fs.realpathSync(root);
  const parent = path.dirname(realRoot);
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    throw fail('E_NOT_FOUND', `shared root ${dir} does not exist`);
  }
  if (!fs.statSync(real).isDirectory()) throw fail('E_INVALID', `shared root ${dir} is not a folder`);
  const shown = real === dir ? dir : `${dir} (really ${real})`;
  if (within(realRoot, real)) throw fail('E_FORBIDDEN', `shared root ${shown} is the episode or a folder that holds it: only folders of sibling episodes can be shared`);
  if (within(real, realRoot)) throw fail('E_FORBIDDEN', `shared root ${shown} is inside the episode: its pages can read it already`);
  if (!within(real, parent)) throw fail('E_FORBIDDEN', `shared root ${shown} is not inside ${parent} (the folder that holds this episode): only folders of sibling episodes can be shared`);
  return real;
}

/** The valid shared roots of an episode (real paths) from edit/gfx.json shared_roots; entries that fail the check are ignored. */
export function sharedRoots(root) {
  let list;
  try {
    list = JSON.parse(fs.readFileSync(path.join(root, GFX_REGISTRY), 'utf8'))?.shared_roots;
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const dir of list) {
    try {
      out.push(checkSharedRoot(root, dir));
    } catch {
      /* not valid (moved, edited by hand): refused like any other outside path */
    }
  }
  return out;
}

/** True when real path `real` may be read for episode `realRoot`: inside it, or inside one of its shared roots. */
const readable = (real, realRoot, shared) => within(real, realRoot) || shared.some((r) => within(real, r));

/** The E_FORBIDDEN message for a link out of the episode: names the file, where it goes and the command that allows it. */
function outsideMessage(root, rel, real) {
  const realRoot = fs.realpathSync(root);
  const parent = path.dirname(realRoot);
  if (!within(real, parent) || within(realRoot, real)) return `${rel} points outside the episode (${real}), and that folder cannot be shared`;
  const sibling = path.join(parent, path.relative(parent, real).split(path.sep)[0]);
  return `${rel} points outside the episode (${real}); if that kit is meant to be shared, run: ai-cut gfx allow "${suggestRoot(real, sibling)}" --root "${root}" (ai-cut gfx scan lists every such link)`;
}

/** The folder to suggest for a linked file: its kit folder (the deepest folder named kit or assets' parent), else its folder. */
export function suggestRoot(real, sibling) {
  const parts = path.relative(sibling, real).split(path.sep);
  const k = parts.lastIndexOf('kit');
  if (k >= 0 && k < parts.length - 1) return path.join(sibling, ...parts.slice(0, k + 1));
  return fs.statSync(real).isDirectory() ? real : path.dirname(real);
}

/** Real path of a comp page, which must be a file inside the real episode root (symlinks resolved). */
export function resolvePage(realRoot, pageRel) {
  if (!isRelPath(pageRel)) throw fail('E_INVALID', `page must be a relative path inside the episode, got ${JSON.stringify(pageRel)}`);
  let real;
  try {
    real = fs.realpathSync(path.join(realRoot, pageRel));
  } catch {
    throw fail('E_NOT_FOUND', `no comp page at ${pageRel}`);
  }
  if (!within(real, realRoot)) throw fail('E_FORBIDDEN', `comp page ${pageRel} resolves outside the episode`);
  if (!fs.statSync(real).isFile()) throw fail('E_NOT_FOUND', `no comp page at ${pageRel}`);
  return real;
}

/**
 * Hash of the files that make a comp page: its (real) folder's code, fonts and images, symlinks followed (media files
 * and dot folders skipped). Every file and folder walked must resolve inside the real episode root or one of its shared
 * roots (E_FORBIDDEN); the shared files a page links to are part of the hash, so gfx-stale sees them change.
 */
export function pageHash(root, pageRel) {
  const realRoot = fs.realpathSync(root);
  const shared = sharedRoots(root);
  const dir = path.dirname(resolvePage(realRoot, pageRel));
  const rows = [];
  const seen = new Set([dir]);
  const walk = (d, depth) => {
    if (depth > 6) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const abs = path.join(d, e.name);
      let real;
      try {
        real = fs.realpathSync(abs);
      } catch {
        continue; // dangling link: the server cannot serve it either
      }
      if (!readable(real, realRoot, shared)) throw fail('E_FORBIDDEN', outsideMessage(root, path.relative(realRoot, abs), real));
      const st = fs.statSync(real);
      if (st.isDirectory()) {
        if (seen.has(real)) continue; // link loop or a second link to the same folder
        seen.add(real);
        walk(abs, depth + 1);
      } else if (st.isFile() && !MEDIA_EXT.has(path.extname(e.name).toLowerCase())) {
        rows.push(`${path.relative(dir, abs)}\0${fileHash(real, st)}`);
      }
    }
  };
  try {
    walk(dir, 0);
  } catch (e) {
    if (e.code === 'E_FORBIDDEN') throw e;
    throw fail('E_NOT_FOUND', `comp page folder unreadable: ${e.message}`);
  }
  if (!rows.length) throw fail('E_NOT_FOUND', `no comp page at ${pageRel}`);
  return sha(rows.join('\n')).slice(0, 16);
}

/**
 * Links in a comp page's folder (walked like pageHash) that lead outside the episode and outside its shared roots:
 * [{link (relative to the episode), target (real path), allow (folder to share, or null when it cannot be shared)}].
 */
export function outsideLinks(root, pageRel) {
  const realRoot = fs.realpathSync(root);
  const parent = path.dirname(realRoot);
  const shared = sharedRoots(root);
  const dir = path.dirname(resolvePage(realRoot, pageRel));
  const out = [];
  const seen = new Set([dir]);
  const walk = (d, depth) => {
    if (depth > 6) return;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const abs = path.join(d, e.name);
      let real;
      try {
        real = fs.realpathSync(abs);
      } catch {
        continue;
      }
      if (!readable(real, realRoot, shared)) {
        const ok = within(real, parent) && !within(realRoot, real);
        out.push({ link: path.relative(realRoot, abs), target: real, allow: ok ? suggestRoot(real, path.join(parent, path.relative(parent, real).split(path.sep)[0])) : null });
        continue;
      }
      let st;
      try {
        st = fs.statSync(real);
      } catch {
        continue;
      }
      if (st.isDirectory() && !seen.has(real)) {
        seen.add(real);
        walk(abs, depth + 1);
      }
    }
  };
  walk(dir, 0);
  return out;
}

// ---- html rewrite ----

// Sent as a header on every response of the bake server (pages, scripts, workers) and as a meta tag in the comp page.
export const CSP_POLICY = "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; form-action 'self'; base-uri 'self'";
const CSP = `<meta http-equiv="Content-Security-Policy" content="${CSP_POLICY}">`;
const jsonForScript = (v) => JSON.stringify(v ?? null).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);

/** index.html as served to the baker. Returns {html, shimAt: 'after-kit'|'head'|null}. */
export function rewriteHtml(html, { params = {}, keys = null, reg = null, shim = true } = {}) {
  const head = `${CSP}<script>window.__CUT_PARAMS=${jsonForScript(params)};window.__CUT_KEYS=${jsonForScript(keys)};window.__CUT_REG=${jsonForScript(reg ?? {})};</script>`;
  let out = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + head) : head + html;
  let shimAt = null;
  if (shim) {
    const tagRe = /<script\b[^>]*\bsrc\s*=\s*["']?[^"'>\s]*kit\.js(?:\?[^"'>\s]*)?["']?[^>]*>\s*<\/script>/i;
    const shimTag = '<script src="/__cut/shim.js"></script>';
    if (tagRe.test(out)) {
      out = out.replace(tagRe, (m) => m + shimTag);
      shimAt = 'after-kit';
    } else {
      out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, `${shimTag}</head>`) : shimTag + out;
      shimAt = 'head';
    }
  }
  const harness = '<script src="/__cut/harness.js"></script>';
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${harness}</body>`) : out + harness;
  return { html: out, shimAt };
}

// ---- static server ----

/**
 * Serve the episode on 127.0.0.1:<ephemeral>. Only GET/HEAD of regular files inside the episode (realpath), no
 * directory listings; `page` (relative) is served rewritten; POST /__cut/frame/<token> hands raw frames to onFrame.
 */
export async function serveEpisode(root, { page, params = {}, keys = null, reg = null, shim = true, onFrame = null, frameBytes = 0, log = () => {} }) {
  const realRoot = fs.realpathSync(root);
  const shared = sharedRoots(root); // read-only: the server only ever answers GET / HEAD
  const pageAbs = resolvePage(realRoot, page); // real path: a link to the page is still served rewritten
  const token = crypto.randomBytes(12).toString('hex');
  const framePath = `/__cut/frame/${token}`;
  let shimAt = null;
  const served = new Set();

  const headers = (type, extra = {}) => ({ 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': CSP_POLICY, ...extra });
  const send = (res, status, body, type = 'text/plain; charset=utf-8') => {
    res.writeHead(status, headers(type));
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    } catch {
      return send(res, 400, 'bad path');
    }
    if (pathname.includes('\0')) return send(res, 400, 'bad path');
    if (req.method === 'POST' && pathname === framePath && onFrame) {
      const chunks = [];
      let n = 0;
      let over = false;
      req.on('data', (c) => {
        n += c.length;
        if (frameBytes && n > frameBytes) over = true;
        else chunks.push(c);
      });
      req.on('end', () => {
        if (over || (frameBytes && n !== frameBytes)) return send(res, 400, `frame must be ${frameBytes} bytes, got ${n}`);
        Promise.resolve(onFrame(Buffer.concat(chunks))).then(
          () => send(res, 204, ''),
          (e) => send(res, 500, e.message),
        );
      });
      return undefined;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
    if (pathname === '/__cut/shim.js') return send(res, 200, req.method === 'HEAD' ? '' : shimSource().text, MIME['.js']);
    if (pathname === '/__cut/harness.js') return send(res, 200, req.method === 'HEAD' ? '' : HARNESS, MIME['.js']);
    const abs = path.resolve(realRoot, `.${pathname}`);
    if (!within(abs, realRoot)) return send(res, 403, 'outside the episode');
    let real;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return send(res, 404, 'not found');
    }
    if (!readable(real, realRoot, shared)) return send(res, 403, 'outside the episode');
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      return send(res, 404, 'not found');
    }
    if (!st.isFile()) return send(res, 404, 'not found'); // no directory listings
    served.add(path.relative(realRoot, real));
    const type = MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream';
    if (real === pageAbs) {
      const r = rewriteHtml(fs.readFileSync(real, 'utf8'), { params, keys, reg, shim });
      shimAt = r.shimAt;
      return send(res, 200, req.method === 'HEAD' ? '' : r.html, MIME['.html']);
    }
    res.writeHead(200, headers(type, { 'content-length': st.size }));
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(real);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return undefined;
  });
  server.on('clientError', (e, sock) => sock.destroy());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    port,
    origin,
    pageUrl: `${origin}/${page.split('/').map(encodeURIComponent).join('/')}`,
    frameUrl: `${origin}${framePath}`,
    served,
    get shimAt() {
      return shimAt;
    },
    close: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(() => r());
    }),
  };
}

// ---- params ----

/** settings [{key, default, value}] -> window.__CUT_PARAMS. */
export function paramsFrom(settings = []) {
  const out = {};
  for (const s of settings) out[s.key] = s.key.startsWith('text.') ? { default: s.default, value: s.value } : s.value;
  return out;
}

/** Settings whose default is no longer in the page (revision 4): [{key, why}]. */
export function staleSettings(settings = [], schema = []) {
  const out = [];
  for (const s of settings) {
    if (s.key.startsWith('text.')) {
      if (!schema.some((e) => e.type === 'text' && e.default === s.default)) out.push({ key: s.key, why: `the text ${JSON.stringify(s.default)} is no longer in the page` });
    } else if (!schema.some((e) => e.key === s.key)) out.push({ key: s.key, why: 'this setting is no longer in the page' });
  }
  return out;
}

/** {text: {default: key}, colors: [key]} for __CUT_KEYS, from a schema. */
export function keysFrom(schema) {
  if (!schema) return null;
  const text = {};
  for (const e of schema) if (e.type === 'text') text[e.default] = e.key;
  return { text, colors: schema.filter((e) => e.key.startsWith('color.')).map((e) => e.key) };
}

const regOf = (comp) => (comp.render || comp.ready || comp.duration_expr ? { render: comp.render ?? null, ready: comp.ready ?? null, duration: comp.duration_expr ?? null } : null);

// ---- one loaded comp page ----

/**
 * Load the comp in a fresh tab of `pool` (a ChromePool) and run fn({page, info, server}). info = what __cut_ready
 * returned. Fails on kit problems (E_KIT) and on a page that never gets ready (E_PAGE / E_TIMEOUT).
 */
export async function withComp(pool, root, comp, { settings = [], keys = null, shim = true, onFrame = null, frameBytes = 0, allowProblems = false, signal = null } = {}, fn) {
  const server = await serveEpisode(root, { page: comp.page, params: paramsFrom(settings), keys, reg: regOf(comp), shim, onFrame, frameBytes });
  try {
    return await pool.withPage({ width: 1920, height: 1080 }, async (page) => {
      await page.restrictTo(server.origin);
      await page.goto(server.pageUrl, READY_TIMEOUT_MS);
      let info;
      try {
        info = await waitReady(page);
      } catch (e) {
        if (page.dead) throw e;
        const own = await page.evaluate('window.__err ? String(window.__err).split("\\n")[0].slice(0, 300) : null', 5000).catch(() => null);
        const errs = [...new Set([...(own && !e.message.includes(own) ? [`window.__err: ${own}`] : []), ...page.errors, ...(page.consoleErrors ?? [])])];
        const extra = errs.length ? ` (page errors: ${errs.slice(0, 4).join('; ')})` : '';
        throw fail(e.code === 'E_TIMEOUT' ? 'E_TIMEOUT' : 'E_PAGE', `${comp.page}: not ready: ${e.message}${extra}`);
      }
      checkDuration(comp, info.duration);
      if (info.problems?.length && !allowProblems) throw fail('E_KIT', `${comp.page}: the kit reports problems: ${info.problems.join('; ')}`);
      return fn({ page, info, server });
    }, { signal });
  } finally {
    await server.close();
  }
}

/**
 * Wait for the page to be ready: __cut_ready polls inside the page in 1 s rounds (its scripts may build the canvas
 * and window.__hf after load), up to READY_WAIT_MS. After READY_ERROR_GRACE_MS a page that has thrown or logged an
 * error, or shows no sign of still building (READY_BUILDING_EXPR), fails then instead of at the full timeout; a page
 * that sets its own window.__err fails at once (the harness throws "reports an error").
 */
async function waitReady(page) {
  const t0 = Date.now();
  const deadline = t0 + READY_WAIT_MS;
  for (;;) {
    try {
      return await page.evaluate(`window.__cut_ready(${READY_ROUND_MS})`, Math.max(READY_ROUND_MS, deadline - Date.now()) + 5_000);
    } catch (e) {
      if (page.dead || e.code === 'E_TIMEOUT' || /reports an error/.test(e.message)) throw e;
      if (Date.now() >= deadline) throw e;
      if (Date.now() - t0 < READY_ERROR_GRACE_MS) continue;
      const errs = page.errors.length + (page.consoleErrors?.length ?? 0);
      if (errs) throw e;
      // past the grace, keep waiting only for a page that is still building itself (module scripts, a kit object)
      const building = await page.evaluate(READY_BUILDING_EXPR, 5_000).catch(() => false);
      if (!building) throw e;
    }
  }
}

/** A comp duration the baker can use: finite, > 0, at most MAX_DURATION_S. */
function checkDuration(comp, D) {
  if (typeof D !== 'number' || !Number.isFinite(D) || D <= 0 || D > MAX_DURATION_S) {
    throw fail('E_PAGE', `${comp.page}: the page reports a duration of ${D} s (it must be more than 0 and at most ${MAX_DURATION_S} s)`);
  }
}

/** The settings this page offers (revision 4 scan). */
export function schemaFor(pool, root, comp, { signal = null } = {}) {
  return withComp(pool, root, comp, { signal }, async ({ page, info }) => {
    const schema = await page.evaluate('window.__cut_schema()', 120_000);
    const problems = await page.evaluate('window.__cut_problems()');
    if (problems.length) throw fail('E_KIT', `${comp.page}: the kit reports problems: ${problems.join('; ')}`);
    return { schema, info };
  });
}

/** Hits of the frame at comp time t, with these settings applied (the take on screen). */
export function hitsAt(pool, root, comp, t, { settings = [], keys = null, signal = null } = {}) {
  return withComp(pool, root, comp, { settings, keys, signal }, async ({ page, info }) => {
    const tt = Math.max(0, Math.min(t, info.duration - 0.001));
    const hits = await page.evaluate(`window.__cut_hits(${JSON.stringify(tt)})`, 120_000);
    return { t: tt, duration: info.duration, hits };
  });
}

/** Raw RGBA frames at the given times (tests and checks). size = [w, h], default the stage size. */
export function grabFrames(pool, root, comp, times, { settings = [], shim = true, size = null } = {}) {
  const frames = [];
  return withComp(pool, root, comp, { settings, shim, onFrame: (buf) => frames.push(buf) }, async ({ page, info, server }) => {
    const [w, h] = size ?? [info.width, info.height];
    await page.evaluate(`window.__cut_frames(${JSON.stringify(times)}, ${w}, ${h}, ${JSON.stringify(server.frameUrl)})`, 120_000);
    return { frames, width: w, height: h, info };
  });
}

// ---- ffmpeg ----

function ffmpegArgs(mode, [w, h], fps, out) {
  const input = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-framerate', String(fps), '-i', 'pipe:0', '-an'];
  const colour = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
  // setparams tags the frames too: without it the encoder writes only the matrix, not primaries / transfer
  const vf = ['-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709'];
  const enc = mode === 'final'
    ? ['-c:v', 'libx264', '-crf', '15', '-preset', 'slow', '-pix_fmt', 'yuv420p']
    : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-profile:v', 'main', '-g', String(fps * 2), '-bf', '0', '-pix_fmt', 'yuv420p'];
  return [...input, ...vf, ...enc, ...colour, '-r', String(fps), '-movflags', '+faststart', '-f', 'mp4', out];
}

/**
 * ffmpeg reading raw frames on stdin. write(buf) resolves when ffmpeg took the frame and rejects AT ONCE when ffmpeg
 * exits or its stdin breaks (also while waiting for drain). kill() resolves once ffmpeg has exited.
 */
export function startFfmpeg(args, { exe = process.env.AI_CUT_FFMPEG || 'ffmpeg' } = {}) {
  const proc = spawn(exe, args, { stdio: ['pipe', 'ignore', 'pipe'], detached: true });
  track(proc.pid);
  let tail = '';
  let stopped = null; // why ffmpeg can take no more frames
  const waiters = new Set();
  const stop = (err) => {
    stopped ??= err;
    for (const w of [...waiters]) w(stopped);
  };
  proc.stderr.on('data', (c) => (tail = (tail + c).slice(-2000)));
  const lastLine = () => tail.trim().split('\n').at(-1) ?? '';
  proc.once('exit', (code, sig) => {
    untrack(proc.pid);
    stop(fail('E_FFMPEG', `ffmpeg ${code === 0 ? 'finished' : `exited ${sig ?? code}`} before it had every frame: ${lastLine()}`));
  });
  // gone for good: exited and its pipes closed (kill() resolves on this, at most 3 s)
  const exited = new Promise((resolve) => {
    proc.once('close', () => resolve());
    proc.once('error', () => resolve());
  });
  const done = new Promise((resolve, reject) => {
    proc.once('error', (e) => {
      stop(fail('E_FFMPEG', `could not start ffmpeg: ${e.message}`));
      untrack(proc.pid);
      reject(fail('E_FFMPEG', `could not start ffmpeg: ${e.message}`));
    });
    proc.once('close', (code, sig) => {
      untrack(proc.pid);
      if (code === 0) resolve();
      else reject(fail('E_FFMPEG', `ffmpeg exited ${sig ?? code}: ${lastLine()}`));
    });
  });
  done.catch(() => {});
  proc.stdin.on('error', (e) => stop(fail('E_FFMPEG', `ffmpeg stopped reading frames (${e.code ?? e.message}): ${lastLine()}`)));
  const write = (buf) => new Promise((resolve, reject) => {
    if (stopped) return reject(stopped);
    if (proc.stdin.write(buf)) return resolve();
    const finish = (err) => {
      proc.stdin.off('drain', onDrain);
      waiters.delete(finish);
      if (err) reject(err);
      else resolve();
    };
    const onDrain = () => finish(null);
    proc.stdin.once('drain', onDrain);
    waiters.add(finish);
  });
  const kill = () => {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
    return Promise.race([exited, new Promise((r) => setTimeout(r, 3000).unref?.())]);
  };
  return { proc, write, done, exited, kill, end: () => proc.stdin.end() };
}

// ---- bake ----

const canon = (settings) => [...settings].sort((a, b) => (a.key < b.key ? -1 : 1)).map((s) => [s.key, s.default ?? null, s.value]);

/** Content key of a bake (cache name): page files, shim + harness, registry expressions, settings, mode, fps, size. */
export function bakeKey({ pageHash: ph, settings = [], mode, fps, size, reg = null }) {
  return sha(JSON.stringify({ ph, code: codeHash(), reg: reg ?? null, settings: canon(settings), mode, fps, size })).slice(0, 16);
}
export { regOf };

const fmtS = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** Write a file atomically: unique temp name in the same folder, then rename. */
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** A cache entry's meta, or null when missing, unreadable or truncated (the bake is then done again). */
function readMeta(metaFile) {
  try {
    const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    return m && Number.isInteger(m.frames) && m.frames > 0 && Number(m.fps) > 0 && Array.isArray(m.size) ? m : null;
  } catch {
    return null;
  }
}

/** Duration in seconds of the video stream of a file (ffprobe), null when it cannot tell. */
function probeSeconds(abs) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', abs], { encoding: 'utf8', timeout: 15_000 });
  const v = Number.parseFloat((r.stdout ?? '').trim());
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** Frames to render for duration D at fps: never shorter than D, capped. */
export const frameCount = (D, fps) => Math.min(MAX_FRAMES, Math.max(1, Math.ceil(D * fps - 1e-6)));

/**
 * Bake one comp. opts: {pool, root, slot, comp, settings, mode: 'draft'|'final', fps?, size, tlFps, schema?, log,
 * timeoutMs?, signal?, ffmpeg?}. Drafts are 12 fps; a final renders at the comp's own fps (comp.fps, else tlFps), so its
 * motion matches the render that was approved. dur_f is in project frames (tlFps), from the file's real duration.
 * The time limit and `signal` stop it: ffmpeg is killed and the tab closed before this rejects (E_TIMEOUT / E_ABORTED).
 * Returns {file (relative to root), key, cached, frames, fps, size, duration_s, dur_f, page_hash, ms}.
 */
export async function bake(opts) {
  const { pool, root, slot, comp, settings = [], mode = 'draft', tlFps, log = (m) => process.stderr.write(`${m}\n`) } = opts;
  const fps = Number(opts.fps ?? (mode === 'final' ? (Number(comp.fps) > 0 ? comp.fps : tlFps) : DRAFT.fps));
  if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_FPS) throw fail('E_INVALID', `${slot}: bake fps ${fps} is not usable (1 to ${MAX_FPS})`);
  const size = opts.size ?? DRAFT.size;
  const timeoutMs = opts.timeoutMs ?? (mode === 'final' ? FINAL_TIMEOUT_MS : DRAFT.timeoutMs);
  const ph = pageHash(root, comp.page);
  const reg = regOf(comp);
  const key = bakeKey({ pageHash: ph, settings, mode, fps, size, reg });
  const relDir = `edit/cut/gfx/${slot}`;
  const rel = `${relDir}/${key}-${mode}.mp4`;
  const abs = path.join(root, rel);
  const metaFile = path.join(root, relDir, `${key}.json`);
  const t0 = Date.now();
  if (fs.existsSync(abs) && fs.statSync(abs).size > 0) {
    const meta = readMeta(metaFile);
    if (meta) {
      log(`gfx ${slot} ${mode}: cached ${rel}`);
      return { ...meta, file: rel, key, cached: true, ms: Date.now() - t0 };
    }
    log(`gfx ${slot} ${mode}: cache entry ${key} has no usable meta: baking again`);
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp.mp4`;
  const [w, h] = size;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let ff = null;
  let ffErr = null;
  const onAbort = () => {
    log(`gfx ${slot} ${mode}: ${timeout.aborted ? `timed out after ${fmtS(timeoutMs)}` : 'stopped'}: stopping ffmpeg and the tab`);
    ff?.kill();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const onFrame = (buf) => ff.write(buf).catch((e) => {
    ffErr ??= e;
    throw e;
  });
  try {
    if (signal.aborted) throw abortError(signal, `gfx ${slot} ${mode} bake`);
    const result = await withComp(pool, root, comp, { settings, keys: keysFrom(opts.schema), onFrame, frameBytes: w * h * 4, signal }, async ({ page, info, server }) => {
      if (settings.length) {
        const schema = opts.schema ?? (await page.evaluate('window.__cut_schema()', 120_000));
        const stale = staleSettings(settings, schema);
        if (stale.length) throw fail('E_STALE', `stale setting${stale.length > 1 ? 's' : ''}: ${stale.map((s) => `${s.key} (${s.why})`).join('; ')}`);
      }
      const D = info.duration;
      checkDuration(comp, D);
      const n = frameCount(D, fps);
      const times = Array.from({ length: n }, (_, i) => Math.min(i / fps, D - 0.001));
      log(`gfx ${slot} ${mode}: ${n} frames ${w}x${h} @ ${fps} fps (${D.toFixed(2)} s, ${info.method}${info.kit ? `, kit ${info.kit}` : ''})`);
      ff = startFfmpeg(ffmpegArgs(mode, size, fps, tmp), { exe: opts.ffmpeg });
      const chunk = Math.max(1, Math.min(Math.round(fps), 12));
      let last = Date.now();
      for (let i = 0; i < n; i += chunk) {
        if (signal.aborted) throw abortError(signal);
        await page.evaluate(`window.__cut_frames(${JSON.stringify(times.slice(i, i + chunk))}, ${w}, ${h}, ${JSON.stringify(server.frameUrl)})`, timeoutMs);
        const done = Math.min(n, i + chunk);
        if (Date.now() - last >= PROGRESS_EVERY_MS || done === n) {
          log(`gfx ${slot} ${mode}: ${done}/${n} frames ${Math.round((done / n) * 100)}% ${fmtS(Date.now() - t0)}`);
          last = Date.now();
        }
      }
      const problems = await page.evaluate('window.__cut_problems()');
      if (problems.length) throw fail('E_KIT', `${comp.page}: the kit reports problems: ${problems.join('; ')}`);
      const used = new Set(await page.evaluate('window.__cut_used()'));
      const unused = settings.filter((s) => s.key.startsWith('text.') && !used.has(s.default)).map((s) => s.key);
      if (unused.length) log(`gfx ${slot} ${mode}: note: ${unused.join(', ')} not drawn at ${fps} fps (shown too briefly?)`);
      ff.end();
      await ff.done;
      return { frames: n, duration_s: D, method: info.method, kit: info.kit };
    });
    fs.renameSync(tmp, abs);
    const seconds = probeSeconds(abs) ?? result.frames / fps;
    const meta = {
      frames: result.frames, fps, size, mode, duration_s: result.duration_s, file_s: Math.round(seconds * 1e6) / 1e6,
      dur_f: tlFps ? Math.round(seconds * tlFps) : null,
      page_hash: ph, method: result.method, kit: result.kit, settings: canon(settings),
    };
    writeAtomic(metaFile, JSON.stringify(meta, null, 1) + '\n');
    log(`gfx ${slot} ${mode}: done ${rel} in ${fmtS(Date.now() - t0)}`);
    return { ...meta, file: rel, key, cached: false, ms: Date.now() - t0 };
  } catch (e) {
    if (ff) await ff.kill(); // the tab is already closed (withComp), ffmpeg is gone after this line
    if (signal.aborted) {
      if (timeout.aborted) throw fail('E_TIMEOUT', `gfx ${slot} ${mode} bake timed out after ${fmtS(timeoutMs)}`);
      throw abortError(opts.signal, `gfx ${slot} ${mode} bake`);
    }
    if (ffErr && e !== ffErr) throw ffErr; // ffmpeg died: say so, not "frame upload refused"
    throw e;
  } finally {
    signal.removeEventListener('abort', onAbort);
    fs.rmSync(tmp, { force: true });
  }
}
