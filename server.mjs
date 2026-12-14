// ai-cut serve: the local daemon behind the web UIs, Cut.app and fast CLI writes.
//
//   node server.mjs [--root <folder>]... [--port 7878]
//
// Serves /api/cut/* and /cut-ui/* (lib/routes.mjs), /api/health and /api/events (server-sent events), on 127.0.0.1 only.
// Every episode it touches must sit inside one of the --root folders (default: the current directory).
// One writer per timeline: while it runs, CLI writes go through it (lib/client.mjs), else through the lockfile.

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { createCutRoutes } from './lib/routes.mjs';

export const DEFAULT_PORT = 7878;

const isLoopback = (req) => {
  const a = req.socket.remoteAddress ?? '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
};

/** Loopback only; writes must come from our own pages (no cross-site form posts or foreign origins). */
function authorize(req) {
  if (!isLoopback(req)) return { ok: false, status: 403, reason: 'ai-cut serve answers 127.0.0.1 only' };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const site = req.headers['sec-fetch-site'];
    if (site && !['same-origin', 'same-site', 'none'].includes(site)) return { ok: false, status: 403, reason: 'Cross-site request blocked' };
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return { ok: false, status: 403, reason: 'Origin not allowed' };
  }
  return { ok: true };
}

/**
 * startServer({roots, port, log}) -> Promise<{server, port, close()}>. roots: folders that may hold episodes.
 * port 0 picks a free one (tests).
 */
export function startServer({ roots = [process.cwd()], port = DEFAULT_PORT, log = (m) => console.error(m) } = {}) {
  const realRoots = roots.map((r) => {
    const abs = path.resolve(r);
    if (!fs.existsSync(abs)) throw new Error(`root not found: ${abs}`);
    return fs.realpathSync(abs);
  });
  const clients = new Set();
  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try {
        res.write(frame);
      } catch {
        clients.delete(res);
      }
    }
  };
  const cut = createCutRoutes({ roots: () => realRoots, broadcast, log });
  const server = http.createServer(async (req, res) => {
    const auth = authorize(req);
    if (!auth.ok) {
      res.writeHead(auth.status, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(auth.reason);
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    try {
      if (await cut.handle(req, res, u)) return;
      if (u.pathname === '/' && req.method === 'GET') {
        res.writeHead(302, { location: '/cut-ui/nle/' });
        return res.end();
      }
      if (u.pathname === '/director' && req.method === 'GET') {
        res.writeHead(302, { location: '/cut-ui/director.html' });
        return res.end();
      }
      if (u.pathname === '/api/health' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, name: 'ai-cut', pid: process.pid, roots: realRoots }));
      }
      if (u.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    } catch (e) {
      log(`request failed: ${e?.stack ?? e}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('internal error');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      const close = () =>
        new Promise((done) => {
          try {
            cut.close();
          } catch {
            /* already closed */
          }
          for (const c of clients) c.end();
          server.close(() => done());
        });
      resolve({ server, port: actual, close });
    });
  });
}

/** CLI entry: `ai-cut serve` and `node server.mjs`. */
export async function serveMain(argv) {
  const roots = [];
  let port = Number(process.env.AI_CUT_PORT) || DEFAULT_PORT;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') roots.push(argv[++i]);
    else if (a.startsWith('--root=')) roots.push(a.slice(7));
    else if (a === '--port') port = Number(argv[++i]);
    else if (a.startsWith('--port=')) port = Number(a.slice(7));
    else if (a === '-h' || a === '--help') {
      console.log('ai-cut serve [--root <folder>]... [--port 7878]\n  Episodes must sit inside a --root folder (default: the current directory). 127.0.0.1 only.');
      return 0;
    } else throw new Error(`unknown option: ${a}`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be 0..65535');
  const { port: actual, close } = await startServer({ roots: roots.length ? roots : [process.cwd()], port });
  console.log(`ai-cut serving on http://127.0.0.1:${actual}/  (editor: /cut-ui/nle/  director: /director)`);
  const stop = () => close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return null;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/server.mjs')) {
  serveMain(process.argv.slice(2)).then(
    (code) => code != null && process.exit(code),
    (e) => {
      console.error(`ai-cut serve: ${e.message}`);
      process.exit(1);
    },
  );
}
