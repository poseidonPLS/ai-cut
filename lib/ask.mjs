// Ask box: one `claude -p` per episode (Claude Code CLI, optional), in the episode folder, on AI_CUT_ASK_MODEL (default sonnet), with this repo's mcp.mjs as its only
// tool server (passed by --mcp-config for that run only; no app config is touched). Built-in tools are off (no Bash,
// no Edit, no web); only the ai-cut MCP tools are allowed. The MCP server runs with AI_CUT_ACTOR=claude-ask and
// AI_CUT_ROOT=<episode>, so its edits are logged as claude-ask and cannot reach another episode. Status lines stream
// as SSE `cut-ask`; Stop kills the whole process group; a run is stopped after 10 minutes.
// Command: AI_CUT_ASK_CMD (a JSON array, or one executable path), else `claude` on PATH (also ~/.local/bin,
// /opt/homebrew/bin, /usr/local/bin: a launchd daemon has a short PATH). Tests inject a fake.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopChild } from './client.mjs';
import { fail } from './schema.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MCP_PATH = path.join(HERE, '..', 'mcp.mjs');
export const ASK_ACTOR = 'claude-ask';
export const ASK_TIMEOUT_MS = 10 * 60_000;
export const ASK_DIR = 'edit/cut/ask';
const TEXT_MAX = 4000;
const LINES_KEPT = 60;
const LOG_MAX_BYTES = 5 * 1024 * 1024;

/** The ask command as argv (before our flags). */
export function askCommand(override) {
  if (Array.isArray(override) && override.length) return override;
  const env = process.env.AI_CUT_ASK_CMD;
  if (env) return env.trim().startsWith('[') ? JSON.parse(env) : [env];
  const dirs = [...(process.env.PATH ?? '').split(':'), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, 'claude');
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return [p];
    } catch {
      /* not here */
    }
  }
  return ['claude'];
}

/** claude flags for one ask. The prompt goes in on stdin (the variadic tool flags would swallow a trailing prompt). */
export function askArgs(mcpConfigFile) {
  return [
    '-p',
    '--model', process.env.AI_CUT_ASK_MODEL || 'sonnet',
    '--output-format', 'stream-json', '--verbose',
    '--mcp-config', mcpConfigFile, '--strict-mcp-config',
    '--tools', '',
    '--allowedTools', 'mcp__ai-cut',
    '--permission-mode', 'dontAsk',
    '--no-session-persistence',
  ];
}

/** The MCP config for one run: this repo's mcp.mjs over stdio, actor and episode pinned. */
export function mcpConfig(root, { node = process.execPath, mcpPath = MCP_PATH } = {}) {
  return { mcpServers: { 'ai-cut': { type: 'stdio', command: node, args: [mcpPath], env: { AI_CUT_ACTOR: ASK_ACTOR, AI_CUT_ROOT: root } } } };
}

const tcOf = (f, fps) => {
  const r = Math.max(1, Math.round(fps || 24));
  const n = Math.max(0, Math.round(f || 0));
  const s = Math.floor(n / r);
  const p2 = (v) => String(v).padStart(2, '0');
  return `${p2(Math.floor(s / 3600))}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}:${p2(n % r)}`;
};

/** Check and normalise the selection the page sends: {ids: [item ids], playhead_f, range: {in_f, out_f}}. */
export function checkSelection(sel) {
  if (sel == null) return { ids: [], playhead_f: 0, range: null };
  if (typeof sel !== 'object' || Array.isArray(sel)) throw fail('E_INVALID', 'selection must be an object {ids, playhead_f, range}');
  const ids = sel.ids ?? [];
  if (!Array.isArray(ids) || ids.length > 200 || !ids.every((i) => typeof i === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(i))) throw fail('E_INVALID', 'selection.ids must be a list of at most 200 item ids');
  const frame = (v, what) => {
    if (v == null) return null;
    if (!Number.isInteger(v) || v < 0 || v > 10_000_000) throw fail('E_INVALID', `${what} must be a frame number`);
    return v;
  };
  const playhead = frame(sel.playhead_f, 'selection.playhead_f') ?? 0;
  let range = null;
  if (sel.range != null) {
    const a = frame(sel.range.in_f, 'selection.range.in_f');
    const b = frame(sel.range.out_f, 'selection.range.out_f');
    if (a != null && b != null && b > a) range = { in_f: a, out_f: b };
  }
  return { ids, playhead_f: playhead, range };
}

/** The prompt: the request, where the editor is in the cut, what they selected, and the rules. */
export function askPrompt(root, tl, text, sel) {
  const fps = tl.fps || 24;
  const lines = [];
  const find = (id) => {
    for (const t of tl.tracks ?? []) for (const i of t.items) if (i.id === id) return { t, i };
    return null;
  };
  for (const id of sel.ids) {
    const h = find(id);
    if (!h) continue;
    const { t, i } = h;
    const what = [i.slot ? `shot ${i.slot}` : '', i.line ? `VO line ${i.line}` : '', i.kind === 'text' ? `text "${String(i.text ?? '').slice(0, 60)}"` : '', t.kind === 'captions' ? `caption "${String(i.en || i.zh || '').slice(0, 60)}"` : ''].filter(Boolean).join(', ');
    lines.push(`- ${i.id} on ${t.id}${what ? ` (${what})` : ''}, ${tcOf(i.start_f, fps)} to ${tcOf(i.start_f + i.dur_f, fps)} (frames ${i.start_f} to ${i.start_f + i.dur_f})`);
  }
  return [
    `You are an editor's assistant inside Cut.app, working on one video episode with the ai-cut tools.`,
    `Episode folder (pass it as "root" to every ai-cut tool): ${root}`,
    `Title: ${tl.title ?? tl.episode_id ?? ''}. Timeline rev ${tl.rev}, ${fps} fps. Times are whole frames.`,
    `Playhead: frame ${sel.playhead_f} (${tcOf(sel.playhead_f, fps)}).`,
    sel.range ? `Range marked: frames ${sel.range.in_f} to ${sel.range.out_f} (${tcOf(sel.range.in_f, fps)} to ${tcOf(sel.range.out_f, fps)}).` : 'No range marked.',
    lines.length ? `Selected:\n${lines.join('\n')}` : 'Nothing is selected.',
    '',
    `The editor asks: ${text}`,
    '',
    'Rules:',
    '- Look first (cut_show, cut_get, cut_ls, cut_trim_range), then change the cut only through the ai-cut tools (cut_op, cut_undo). No other way of editing exists here.',
    '- Do only what the editor asked. Never touch approved (locked) shots. If the request is unclear or would need something the tools cannot do, change nothing and say so.',
    '- When you are done, answer in one or two plain sentences: what you changed (or the answer to the question). No lists, no markdown.',
  ].join('\n');
}

/** One status line from a stream-json event, or null. */
export function statusLine(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.type === 'system' && ev.subtype === 'init') return 'Started.';
  if (ev.type === 'assistant') {
    const out = [];
    for (const c of ev.message?.content ?? []) {
      if (c.type === 'text' && c.text?.trim()) out.push(c.text.trim().replace(/\s+/g, ' ').slice(0, 300));
      if (c.type === 'tool_use') {
        const name = String(c.name ?? '').replace(/^mcp__ai-cut__/, '');
        const op = c.input?.op ? ` ${c.input.op}` : '';
        out.push(`Using ${name}${op}.`);
      }
    }
    return out.join(' ') || null;
  }
  return null;
}

export function createAsk({ broadcast = () => {}, log = () => {}, command, timeoutMs = ASK_TIMEOUT_MS, readTimeline } = {}) {
  const jobs = new Map(); // root -> {id, state, child, lines, answer, error, started_at, ended_at, stopReason}
  let closed = false;

  function status(root) {
    const j = jobs.get(root);
    if (!j) return { state: 'idle' };
    const { id, state, lines, answer, error, started_at, ended_at, text } = j;
    return { id, state, text, lines: lines.slice(-LINES_KEPT), answer, error, started_at, ended_at };
  }

  function emit(root, j, extra) {
    broadcast('cut-ask', { root, id: j.id, state: j.state, ...extra });
  }

  function ask(root, body) {
    if (closed) throw fail('E_CLOSED', 'ask closed');
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > TEXT_MAX) throw fail('E_INVALID', `text must be 1 to ${TEXT_MAX} characters`);
    const sel = checkSelection(body?.selection);
    const cur = jobs.get(root);
    if (cur?.state === 'running') throw fail('E_RUNNING', 'an ask is already running for this episode: wait for it or stop it');
    const tl = readTimeline(root);
    const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = path.join(root, ASK_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const cfgFile = path.join(dir, `mcp-${id}.json`);
    fs.writeFileSync(cfgFile, JSON.stringify(mcpConfig(root), null, 1) + '\n');
    const logFile = path.join(dir, 'last.jsonl');
    fs.writeFileSync(logFile, '');
    const argv = [...askCommand(command), ...askArgs(cfgFile)];
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
    const j = { id, state: 'running', text, lines: [], answer: null, error: null, started_at: new Date().toISOString(), ended_at: null, child: null, stopReason: null, logBytes: 0 };
    jobs.set(root, j);
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, shell: false });
    } catch (e) {
      fs.rmSync(cfgFile, { force: true });
      Object.assign(j, { state: 'failed', error: `could not start claude: ${e.message}`, ended_at: new Date().toISOString() });
      emit(root, j, { error: j.error });
      return status(root);
    }
    child.cutGroup = true;
    j.child = child;
    const push = (line) => {
      j.lines.push(line);
      if (j.lines.length > LINES_KEPT * 2) j.lines.splice(0, j.lines.length - LINES_KEPT);
      emit(root, j, { line });
    };
    push('Asking Claude (Sonnet)...');
    const timer = setTimeout(() => {
      j.stopReason = `stopped after ${Math.round(timeoutMs / 60000) || 1} minutes`;
      stopChild(child);
    }, timeoutMs);
    timer.unref?.();
    let out = '';
    let lastErr = '';
    child.stdout.on('data', (c) => {
      if (j.logBytes < LOG_MAX_BYTES) {
        j.logBytes += c.length;
        try {
          fs.appendFileSync(logFile, c);
        } catch {
          /* log only */
        }
      }
      out += c;
      const parts = out.split('\n');
      out = parts.pop();
      for (const raw of parts) {
        if (!raw.trim()) continue;
        let ev;
        try {
          ev = JSON.parse(raw);
        } catch {
          continue;
        }
        if (ev.type === 'result') {
          j.answer = typeof ev.result === 'string' ? ev.result.trim() : null;
          if (ev.is_error || (ev.subtype && ev.subtype !== 'success')) j.error = j.answer || `claude stopped: ${ev.subtype ?? 'error'}`;
          continue;
        }
        const line = statusLine(ev);
        if (line) push(line);
      }
    });
    child.stderr.on('data', (c) => {
      const l = String(c).trim().split('\n').filter(Boolean).at(-1);
      if (l) lastErr = l.slice(0, 300);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(askPrompt(root, tl, text, sel));
    const done = (code, signal, startErr) => {
      clearTimeout(timer);
      fs.rmSync(cfgFile, { force: true });
      j.child = null;
      j.ended_at = new Date().toISOString();
      if (j.stopReason) {
        j.state = 'stopped';
        j.error = j.stopReason;
      } else if (startErr) {
        j.state = 'failed';
        j.error = startErr;
      } else if (code === 0 && !j.error && j.answer != null) {
        j.state = 'done';
      } else {
        j.state = 'failed';
        j.error = j.error || lastErr || `claude exited ${signal ?? code}`;
      }
      emit(root, j, { answer: j.answer, error: j.error });
      log(`cut: ask ${j.id} in ${root}: ${j.state}${j.error ? ` (${j.error})` : ''}`);
    };
    child.on('error', (e) => !j.ended_at && done(null, null, e.code === 'ENOENT' ? 'claude was not found (install Claude Code, or set AI_CUT_ASK_CMD)' : `could not start claude: ${e.message}`));
    child.on('close', (code, signal) => {
      if (j.ended_at) return;
      done(code, signal);
    });
    return status(root);
  }

  function stop(root) {
    const j = jobs.get(root);
    if (!j || j.state !== 'running' || !j.child) return { ok: true, stopped: false };
    j.stopReason = 'stopped';
    stopChild(j.child);
    return { ok: true, stopped: true, id: j.id };
  }

  function close() {
    closed = true;
    for (const j of jobs.values()) {
      if (j.child) {
        j.stopReason = 'stopped (the daemon closed)';
        stopChild(j.child);
      }
    }
  }

  return { ask, stop, status, close };
}
