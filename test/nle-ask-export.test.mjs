// Cut.app U4 Ask box (lib/ask.mjs + /api/cut/agent/*) with a fake claude that calls the real mcp.mjs, the pinned
// MCP actor and root, U5 export routes (master compile with the fake compile, SRT, export info), and trim_edge.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { askArgs, askPrompt, checkSelection, mcpConfig, MCP_PATH, statusLine } from '../lib/ask.mjs';
import { apply } from '../lib/ops.mjs';
import { createCutRoutes } from '../lib/routes.mjs';
import { commit, load, readLog } from '../lib/store.mjs';
import { fixture, FIXTURE, item, removeDir } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_PREVIEW = path.join(HERE, 'fixtures', 'fake-preview.mjs');
const FAKE_COMPILE = path.join(HERE, 'fixtures', 'fake-compile.mjs');
const FAKE_CLAUDE = path.join(HERE, 'fixtures', 'fake-claude.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.env.AI_CUT_PORT = '9'; // the MCP children write through the lockfile, never a real daemon

async function setup({ timeouts = {} } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-ask-')));
  const watched = path.join(base, 'watched');
  const root = path.join(watched, 'ep1');
  const other = path.join(watched, 'ep2');
  for (const r of [root, other]) {
    fs.mkdirSync(path.join(r, 'edit'), { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(r, 'edit', 'timeline.json'));
  }
  const claudeLog = path.join(base, 'claude.json');
  process.env.FAKE_CLAUDE_LOG = claudeLog;
  process.env.FAKE_PREVIEW_LOG = path.join(base, 'calls.log');
  const events = [];
  const routes = createCutRoutes({
    roots: () => [watched], broadcast: (event, data) => events.push({ event, data }), previewCmd: [process.execPath, FAKE_PREVIEW],
    compileCmd: [process.execPath, FAKE_COMPILE], askCmd: [process.execPath, FAKE_CLAUDE], buildDebounceMs: 60_000, timeouts,
  });
  const server = http.createServer(async (req, res) => {
    if (await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1'))) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, json };
  };
  const waitFor = async (pred, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = events.find(pred);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`timed out; events: ${JSON.stringify(events.map((e) => [e.event, e.data.state ?? e.data.rev]))}`);
  };
  const close = async () => {
    routes.close();
    await new Promise((r) => server.close(r));
    await sleep(50);
    removeDir(base);
  };
  return { base, root, other, events, call, waitFor, close, claudeLog };
}
const withSetup = (opts, fn) => async () => {
  const s = await setup(opts);
  const saved = { ...process.env };
  try {
    await fn(s);
  } finally {
    for (const k of ['FAKE_CLAUDE_OP', 'FAKE_CLAUDE_SLEEP_MS', 'FAKE_CLAUDE_FAIL', 'FAKE_COMPILE_FAIL', 'FAKE_COMPILE_DELAY_MS', 'ANTHROPIC_API_KEY']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await s.close();
  }
};
const q = (root, extra = '') => `root=${encodeURIComponent(root)}${extra}`;

test('ask: flags, MCP config, prompt and selection checks', () => {
  const a = askArgs('/x/mcp.json');
  const after = (flag) => a[a.indexOf(flag) + 1];
  assert.ok(a.includes('-p'));
  assert.equal(after('--model'), 'sonnet');
  assert.equal(after('--output-format'), 'stream-json');
  assert.equal(after('--mcp-config'), '/x/mcp.json');
  assert.ok(a.includes('--strict-mcp-config'));
  assert.equal(after('--tools'), '', 'no built-in tools: no Bash, Edit or web');
  assert.equal(after('--allowedTools'), 'mcp__ai-cut');
  assert.equal(after('--permission-mode'), 'dontAsk');
  const c = mcpConfig('/ep');
  assert.deepEqual(c.mcpServers['ai-cut'].args, [MCP_PATH]);
  assert.deepEqual(c.mcpServers['ai-cut'].env, { AI_CUT_ACTOR: 'claude-ask', AI_CUT_ROOT: '/ep' });
  const tl = fixture();
  const p = askPrompt('/ep', tl, 'Shorten it', checkSelection({ ids: ['v1_002'], playhead_f: 60, range: { in_f: 48, out_f: 96 } }));
  assert.match(p, /The editor asks: Shorten it/);
  assert.match(p, /v1_002 on V1 \(shot a1-2/);
  assert.match(p, /Playhead: frame 60 \(00:00:02:12\)/);
  assert.match(p, /frames 48 to 96/);
  assert.match(p, /only through the ai-cut tools/);
  assert.match(p, /one or two plain sentences/);
  assert.throws(() => checkSelection({ ids: ['../x'] }), /item ids/);
  assert.throws(() => checkSelection({ playhead_f: -1 }), /frame/);
  assert.equal(statusLine({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__ai-cut__cut_op', input: { op: 'trim' } }] } }), 'Using cut_op trim.');
});

test('ask runs the fake claude in the episode; its edit goes through mcp.mjs as claude-ask; answer streams back', withSetup({}, async ({ root, call, waitFor, events, claudeLog }) => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-not-real';
  process.env.FAKE_CLAUDE_OP = JSON.stringify({ op: 'trim', args: { id: 'v1_002', out_f: 70 } });
  const r = await call('POST', '/api/cut/agent/ask', { root, text: 'Shorten the selected shot', selection: { ids: ['v1_002'], playhead_f: 60 } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.state, 'running');
  const done = await waitFor((e) => e.event === 'cut-ask' && e.data.state !== 'running');
  assert.equal(done.data.state, 'done', JSON.stringify(done.data));
  assert.equal(done.data.answer, 'I shortened the selected shot by half a second.');
  const lines = events.filter((e) => e.event === 'cut-ask' && e.data.line).map((e) => e.data.line);
  assert.ok(lines.includes('Using cut_op trim.') && lines.includes('Trimming the shot now.'), lines.join(' | '));
  const seen = JSON.parse(fs.readFileSync(claudeLog, 'utf8'));
  assert.equal(seen.cwd, root);
  assert.equal(seen.has_api_key, Boolean(process.env.ANTHROPIC_API_KEY), 'the environment passes through (plan login or API key, the user decides)');
  assert.match(seen.prompt, /Shorten the selected shot/);
  assert.equal(fs.readdirSync(path.join(root, 'edit', 'cut', 'ask')).filter((f) => f.startsWith('mcp-')).length, 0, 'the run config is removed');
  const last = readLog(root).at(-1);
  assert.deepEqual([last.op, last.actor], ['trim', 'claude-ask'], 'the pinned actor wins over the "editor" the caller sent');
  assert.equal(item(load(root), 'v1_002').src_out_f, 70);
  const st = await call('GET', `/api/cut/agent/status?${q(root)}`);
  assert.equal(st.json.state, 'done');
  assert.equal(st.json.answer, done.data.answer);
}));

test('one ask per episode; Stop kills it; the time limit stops it; failures are reported', withSetup({ timeouts: { ask: 700 } }, async ({ root, other, call, waitFor, events }) => {
  process.env.FAKE_CLAUDE_SLEEP_MS = '5000';
  assert.equal((await call('POST', '/api/cut/agent/ask', { root, text: '' })).status, 400);
  const a = await call('POST', '/api/cut/agent/ask', { root, text: 'one' });
  assert.equal(a.status, 200);
  const b = await call('POST', '/api/cut/agent/ask', { root, text: 'two' });
  assert.equal(b.status, 409);
  assert.equal(b.json.error, 'E_RUNNING');
  const s = await call('POST', '/api/cut/agent/stop', { root });
  assert.equal(s.json.stopped, true);
  const stopped = await waitFor((e) => e.event === 'cut-ask' && e.data.id === a.json.id && e.data.state !== 'running');
  assert.equal(stopped.data.state, 'stopped');
  // another episode may run at the same time; this one hits the 0.7 s limit
  const o = await call('POST', '/api/cut/agent/ask', { root: other, text: 'slow' });
  assert.equal(o.status, 200);
  const timedOut = await waitFor((e) => e.event === 'cut-ask' && e.data.id === o.json.id && e.data.state !== 'running');
  assert.equal(timedOut.data.state, 'stopped');
  assert.match(timedOut.data.error, /stopped after/);
  delete process.env.FAKE_CLAUDE_SLEEP_MS;
  process.env.FAKE_CLAUDE_FAIL = '1';
  const f = await call('POST', '/api/cut/agent/ask', { root, text: 'fail please' });
  const failed = await waitFor((e) => e.event === 'cut-ask' && e.data.id === f.json.id && e.data.state !== 'running');
  assert.equal(failed.data.state, 'failed');
  assert.match(failed.data.error, /fake failure/);
  assert.equal((await call('POST', '/api/cut/agent/stop', { root })).json.stopped, false);
  assert.ok(events.length);
}));

test('mcp.mjs with AI_CUT_ROOT refuses another episode and fills a missing root', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-pin-')));
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  for (const r of [a, b]) {
    fs.mkdirSync(path.join(r, 'edit'), { recursive: true });
    fs.copyFileSync(FIXTURE, path.join(r, 'edit', 'timeline.json'));
  }
  const child = spawn(process.execPath, [MCP_PATH], { env: { ...process.env, AI_CUT_ROOT: a, AI_CUT_ACTOR: 'claude-ask', AI_CUT_PORT: '9' }, stdio: ['pipe', 'pipe', 'ignore'] });
  const rl = readline.createInterface({ input: child.stdout });
  const replies = new Map();
  rl.on('line', (l) => {
    const m = JSON.parse(l);
    replies.get(m.id)?.(m);
  });
  const callTool = (id, name, args) => new Promise((resolve) => {
    replies.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  try {
    const bad = await callTool(1, 'cut_op', { root: b, op: 'trim', args: { id: 'v1_002', out_f: 70 } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /E_ROOT/);
    const ok = await callTool(2, 'cut_op', { op: 'trim', args: { id: 'v1_002', out_f: 70 }, actor: 'editor' });
    assert.ok(!ok.result.isError, ok.result.content[0].text);
    assert.equal(readLog(a).at(-1).actor, 'claude-ask');
    assert.equal(load(b).rev, 3, 'the other episode is untouched');
  } finally {
    child.stdin.end();
    removeDir(base);
  }
});

test('export: master compile job with progress, stale after an edit, failures; SRT; export info', withSetup({}, async ({ root, call, waitFor, events }) => {
  const info0 = await call('GET', `/api/cut/export?${q(root)}`);
  assert.equal(info0.status, 200);
  assert.equal(info0.json.master.state, 'none');
  assert.deepEqual(info0.json.srt.map((s) => s.lang), ['en']);
  assert.equal(info0.json.otio.exists, false);
  const r = await call('POST', '/api/cut/export/master', { root });
  assert.equal(r.status, 200);
  assert.equal((await call('POST', '/api/cut/export/master', { root })).json.error, 'E_RUNNING');
  await waitFor((e) => e.event === 'cut:export' && e.data.state === 'done');
  assert.ok(events.some((e) => e.event === 'cut:export' && e.data.state === 'running' && e.data.line), 'progress lines');
  let info = (await call('GET', `/api/cut/export?${q(root)}`)).json;
  assert.equal(info.master.state, 'done');
  assert.equal(info.master.rev, 3);
  assert.equal(info.master.stale, false);
  assert.equal(info.master.path, path.join(root, 'edit', 'cut', 'master.mp4'));
  const jobs = JSON.parse(fs.readFileSync(path.join(root, 'edit', 'cut', 'jobs.json'), 'utf8')).jobs;
  assert.equal(jobs.master.state, 'done');
  commit(root, { op: 'trim', actor: 'claude', args: { id: 'v1_002', out_f: 70 } });
  info = (await call('GET', `/api/cut/export?${q(root)}`)).json;
  assert.equal(info.master.stale, true);

  process.env.FAKE_COMPILE_FAIL = '1';
  await call('POST', '/api/cut/export/master', { root });
  const failed = await waitFor((e) => e.event === 'cut:export' && e.data.state === 'failed');
  assert.equal(failed.data.message, 'fake master failed');
  assert.equal((await call('GET', `/api/cut/export?${q(root)}`)).json.master.state, 'failed');

  const srt = await call('POST', '/api/cut/export/srt', { root, lang: 'en' });
  assert.equal(srt.status, 200, JSON.stringify(srt.json));
  assert.equal(srt.json.file, 'edit/cut/master.en.srt');
  const text = fs.readFileSync(path.join(root, srt.json.file), 'utf8');
  assert.match(text, /^1\n00:00:00,000 --> 00:00:01,667\nHello\.\n\n2\n/);
  assert.equal((await call('POST', '/api/cut/export/srt', { root, lang: 'zh' })).status, 400, 'no zh captions');
  assert.equal((await call('POST', '/api/cut/export/srt', { root, lang: 'fr' })).status, 400);
  assert.equal((await call('GET', `/api/cut/export?${q(root)}`)).json.srt[0].exists, true);
}));

test('cut events tint only what the op changed: rippled clips are listed as moved', withSetup({}, async ({ root, call, waitFor }) => {
  await call('POST', '/api/cut/op', { root, baseRev: 3, actor: 'claude', op: 'trim', args: { id: 'v1_002', out_f: 70 } });
  const ev = await waitFor((e) => e.event === 'cut' && e.data.rev === 4);
  assert.deepEqual(ev.data.direct, ['v1_002']);
  assert.ok(ev.data.moved.includes('v1_003') && ev.data.moved.includes('v1_005'), JSON.stringify(ev.data.moved));
  assert.ok(!ev.data.moved.includes('v1_002'));
  await call('POST', '/api/cut/op', { root, baseRev: 4, actor: 'claude', op: 'pick-candidate', args: { slot: 'a1-2', candidate: 'c2' } });
  const pick = await waitFor((e) => e.event === 'cut' && e.data.rev === 5);
  assert.ok(pick.data.direct.includes('v1_002'), 'a take pick names the slot: its clip is tinted');
}));

test('trim_edge and roll off V1: captions, music, overlays; refusals', () => {
  const tl = fixture();
  const run = (op, args) => apply(tl, { op, args }).timeline;
  assert.deepEqual([item(run('trim_edge', { item: 'cap_001', end_delta_f: -5 }), 'cap_001').dur_f], [35]);
  const mus = item(run('trim_edge', { item: 'mus_a', start_delta_f: 24 }), 'mus_a');
  assert.deepEqual([mus.start_f, mus.dur_f, mus.in_f], [24, 333, 24]);
  assert.throws(() => run('trim_edge', { item: 'cap_001', end_delta_f: 10 }), /run into cap_002/);
  assert.deepEqual([item(run('trim_edge', { item: 'vo_001', end_delta_f: -5 }), 'vo_001').dur_f], [35]); // narration trims since 8 Dec 2026
  assert.throws(() => run('trim_edge', { item: 'v1_002', end_delta_f: -5 }), /on V1/);
  assert.throws(() => run('trim_edge', { item: 'mus_a', start_delta_f: -1 }), /cannot start before/);
  assert.throws(() => run('trim_edge', { item: 'cap_001' }), /needs start_delta_f or end_delta_f/);
  // two captions that meet: roll the cut between them
  const t2 = fixture();
  item(t2, 'cap_002').dur_f = 32; // 48..80 meets cap_003 at 80
  const rolled = apply(t2, { op: 'roll', args: { left: 'cap_002', right: 'cap_003', delta_f: -6 } }).timeline;
  assert.deepEqual([item(rolled, 'cap_002').dur_f, item(rolled, 'cap_003').start_f, item(rolled, 'cap_003').dur_f], [26, 74, 36]);
  const back = apply(t2, { op: 'roll', args: { left: 'cap_002', right: 'cap_003', delta_f: 6 } }).timeline;
  assert.deepEqual([item(back, 'cap_002').dur_f, item(back, 'cap_003').start_f], [38, 86]);
  assert.throws(() => apply(t2, { op: 'roll', args: { left: 'cap_002', right: 'vo_002', delta_f: 2 } }), /same track/);
  // an imported crossfade overlap is tolerated: trimming the far edge works, growing into the neighbour is refused
  const t4 = fixture();
  const mt = t4.tracks.find((t) => t.items.some((i) => i.id === 'mus_a'));
  const ma = item(t4, 'mus_a');
  mt.items.push({ id: 'mus_x', file: 'x.wav', start_f: ma.start_f + ma.dur_f - 20, dur_f: 100 });
  assert.equal(item(apply(t4, { op: 'trim_edge', args: { item: 'mus_x', end_delta_f: -30 } }).timeline, 'mus_x').dur_f, 70);
  assert.equal(item(apply(t4, { op: 'trim_edge', args: { item: 'mus_x', start_delta_f: 5 } }).timeline, 'mus_x').dur_f, 95);
  assert.throws(() => apply(t4, { op: 'trim_edge', args: { item: 'mus_x', start_delta_f: -5 } }), /run into mus_a/);
  // an overlay clip with a source range keeps its picture in place (retarget)
  const t3 = fixture();
  t3.tracks.splice(1, 0, { id: 'V2', kind: 'video', items: [{ id: 'v2_001', slot: 'b5-4', start_f: 20, dur_f: 30, src_in_f: 10, src_out_f: 40, speed: 1, hold_f: 0 }] });
  const o = item(apply(t3, { op: 'trim_edge', args: { item: 'v2_001', start_delta_f: 4 } }).timeline, 'v2_001');
  assert.deepEqual([o.start_f, o.dur_f, o.src_in_f, o.src_out_f], [24, 26, 14, 40]);
});
