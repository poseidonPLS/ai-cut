#!/usr/bin/env node
// Stand-in for `claude -p ... --output-format stream-json` in tests (lib/ask.mjs). Never calls a model.
// FAKE_CLAUDE_LOG: write {argv, cwd, prompt, env} as JSON. FAKE_CLAUDE_SLEEP_MS: wait before answering (stop/timeout
// tests). FAKE_CLAUDE_OP: a JSON {op, args} sent as cut_op through the MCP server named in --mcp-config (the real
// mcp.mjs with its pinned env), the way Claude would call it. FAKE_CLAUDE_FAIL=1: exit 1 with an error result.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const at = argv.indexOf('--mcp-config');
const cfg = JSON.parse(fs.readFileSync(argv[at + 1], 'utf8'));
let prompt = '';
for await (const c of process.stdin) prompt += c;
if (process.env.FAKE_CLAUDE_LOG) {
  fs.writeFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, cwd: process.cwd(), prompt, cfg, has_api_key: 'ANTHROPIC_API_KEY' in process.env }));
}
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
say({ type: 'system', subtype: 'init', model: 'sonnet', tools: ['mcp__ai-cut__cut_op'] });
if (process.env.FAKE_CLAUDE_SLEEP_MS) await sleep(Number(process.env.FAKE_CLAUDE_SLEEP_MS));
let toolText = '';
if (process.env.FAKE_CLAUDE_OP) {
  const { op, args } = JSON.parse(process.env.FAKE_CLAUDE_OP);
  const srv = cfg.mcpServers['ai-cut'];
  say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__ai-cut__cut_op', input: { op, args } }] } });
  const child = spawn(srv.command, srv.args, { env: { ...process.env, ...srv.env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const rl = readline.createInterface({ input: child.stdout });
  const replies = new Map();
  rl.on('line', (l) => {
    const m = JSON.parse(l);
    replies.get(m.id)?.(m);
  });
  const call = (id, method, params) => new Promise((resolve) => {
    replies.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await call(1, 'initialize', { protocolVersion: '2025-06-18' });
  // asks as "editor" on purpose: the pinned actor must win
  const r = await call(2, 'tools/call', { name: 'cut_op', arguments: { root: srv.env.AI_CUT_ROOT, op, args, actor: 'editor' } });
  toolText = r.result?.content?.[0]?.text ?? '';
  child.stdin.end();
  say({ type: 'user', message: { content: [{ type: 'tool_result', content: toolText }] } });
}
if (process.env.FAKE_CLAUDE_FAIL) {
  say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'fake failure' });
  process.exit(1);
}
say({ type: 'assistant', message: { content: [{ type: 'text', text: 'Trimming the shot now.' }] } });
say({ type: 'result', subtype: 'success', is_error: false, result: toolText.includes('"ok": false') || toolText.includes('"ok":false') ? `It did not work: ${toolText}` : 'I shortened the selected shot by half a second.' });
