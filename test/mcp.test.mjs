import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from '../lib/store.mjs';
import { removeDir, tempEpisode } from './_helpers.mjs';
import { chromeMissing, gfxEpisode } from './_gfx.mjs';
import { scanRegistry } from '../lib/gfx.mjs';

const MCP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'mcp.mjs');

function startMcp(env = {}) {
  const child = spawn(process.execPath, [MCP], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, AI_CUT_PORT: '1', ...env } });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  const raw = (line) => child.stdin.write(line + '\n');
  const nextNull = () => new Promise((resolve) => waiting.set(null, resolve));
  const stop = () => new Promise((resolve) => {
    child.on('close', resolve);
    child.stdin.end();
  });
  return { rpc, notify, raw, nextNull, stop };
}

test('mcp: initialize, tools/list, cut_show and cut_op over stdio', async () => {
  const root = tempEpisode();
  const mcp = startMcp();
  try {
    const init = await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'ai-cut');
    assert.ok(init.result.capabilities.tools);
    mcp.notify('notifications/initialized');

    const list = await mcp.rpc('tools/list', {});
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
      'cut_backups', 'cut_changed', 'cut_diff', 'cut_doctor', 'cut_export_otio', 'cut_get', 'cut_gfx_hits', 'cut_gfx_info', 'cut_gfx_variant', 'cut_lint', 'cut_log', 'cut_ls', 'cut_op', 'cut_preview_status', 'cut_queue', 'cut_redo', 'cut_show', 'cut_tail_rule', 'cut_trim_range', 'cut_undo', 'cut_validate',
      'cut_version_restore', 'cut_version_save', 'cut_versions', 'cut_view_render', 'cut_views',
    ]);
    assert.ok(list.result.tools.every((t) => t.inputSchema.type === 'object' && t.inputSchema.required.includes('root')));

    const shown = await mcp.rpc('tools/call', { name: 'cut_show', arguments: { root } });
    assert.match(shown.result.content[0].text, /Mini Episode.*rev 3/);
    assert.equal(shown.result.structuredContent, undefined, 'no structuredContent without an outputSchema');

    const op = await mcp.rpc('tools/call', { name: 'cut_op', arguments: { root, op: 'lock', args: { slot: 'a2-1' }, actor: 'claude', base_rev: 3 } });
    assert.equal(op.result.isError, undefined);
    assert.deepEqual(JSON.parse(op.result.content[0].text), { ok: true, rev: 4, seq: 1, ids: ['a2-1'], via: 'local' });
    assert.equal(load(root).slots['a2-1'].locked, true);

    const stale = await mcp.rpc('tools/call', { name: 'cut_op', arguments: { root, op: 'unlock', args: { slot: 'a2-1' }, base_rev: 3 } });
    assert.equal(stale.result.isError, true);
    assert.equal(JSON.parse(stale.result.content[0].text).code, 'E_CONFLICT');

    const log = await mcp.rpc('tools/call', { name: 'cut_log', arguments: { root } });
    assert.equal(JSON.parse(log.result.content[0].text)[0].actor, 'claude');
    const undone = await mcp.rpc('tools/call', { name: 'cut_undo', arguments: { root } });
    assert.equal(JSON.parse(undone.result.content[0].text).rev, 5);
    const doc = JSON.parse((await mcp.rpc('tools/call', { name: 'cut_doctor', arguments: { root } })).result.content[0].text);
    assert.equal(doc.ok, true);
    assert.deepEqual(doc.repaired, []);
    const bl = JSON.parse((await mcp.rpc('tools/call', { name: 'cut_backups', arguments: { root } })).result.content[0].text);
    assert.equal(bl[0].rev, 3);
    const back = await mcp.rpc('tools/call', { name: 'cut_backups', arguments: { root, restore_rev: 3, actor: 'claude' } });
    assert.equal(back.result.isError, true, 'the cut already matches the rev 3 backup after the undo');
    assert.match(JSON.parse(back.result.content[0].text).error, /already matches the backup of rev 3/);
    assert.equal((await mcp.rpc('nope/method', {})).error.code, -32601);
  } finally {
    await mcp.stop();
    removeDir(root);
  }
});

test('mcp: bad lines get JSON-RPC errors and never wedge the queue; notifications get no reply; protocol negotiation', async () => {
  const root = tempEpisode();
  const mcp = startMcp();
  try {
    for (const [line, code] of [['{not json', -32700], ['null', -32600], ['5', -32600], ['[1,2]', -32600], ['"x"', -32600]]) {
      const reply = mcp.nextNull();
      mcp.raw(line);
      assert.equal((await reply).error.code, code, line);
    }
    // notifications (known or not) are silent: the next answer is for the next request
    mcp.notify('notifications/initialized');
    mcp.notify('nope/notify');
    assert.deepEqual((await mcp.rpc('ping', {})).result, {});

    assert.equal((await mcp.rpc('initialize', { protocolVersion: '2024-11-05' })).result.protocolVersion, '2024-11-05');
    assert.equal((await mcp.rpc('initialize', { protocolVersion: '2099-01-01' })).result.protocolVersion, '2025-06-18');
    assert.equal((await mcp.rpc('initialize', {})).result.protocolVersion, '2025-06-18');

    const bad = await mcp.rpc('tools/call', { name: 'cut_show', arguments: { root: 'relative' } });
    assert.equal(bad.result.isError, true);
    const unknown = await mcp.rpc('tools/call', { name: 'cut_nope', arguments: { root } });
    assert.equal(unknown.result.isError, true);
    assert.equal((await mcp.rpc('tools/call', { name: 'cut_show', arguments: [] })).result.isError, true);
    assert.equal((await mcp.rpc('nope/method', {})).error.code, -32601);
    assert.match((await mcp.rpc('tools/call', { name: 'cut_show', arguments: { root } })).result.content[0].text, /Mini Episode/);
  } finally {
    await mcp.stop();
    removeDir(root);
  }
});

test('mcp: cut_gfx_info, cut_gfx_variant, cut_gfx_hits; the server stops its Chrome on exit', { skip: chromeMissing() ?? false }, async () => {
  const root = gfxEpisode();
  scanRegistry(root, load(root));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-mcp-tmp-'))); // the child's Chrome profile lands here
  const mcp = startMcp({ TMPDIR: tmp });
  const call = async (name, args) => {
    const r = await mcp.rpc('tools/call', { name, arguments: { root, ...args } });
    assert.equal(r.result.isError, undefined, r.result.content[0].text);
    return JSON.parse(r.result.content[0].text);
  };
  try {
    await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const info = await call('cut_gfx_info', { slot: 'gx-b' });
    assert.ok(info.schema.some((e) => e.key === 'text.for-decades'));
    const v = await call('cut_gfx_variant', { slot: 'gx-b', set: { 'text.for-decades': 'for ever', 'color.PP.teal': '#000000' }, actor: 'claude' });
    assert.equal(load(root).slots['gx-b'].candidates[v.candidate].provenance.draft, true);
    const h = await call('cut_gfx_hits', { slot: 'gx-b', at_f: 80, cand: v.candidate });
    assert.equal(h.hits.find((x) => x.id === 'text.for-decades').label, 'for ever');
    const bad = await mcp.rpc('tools/call', { name: 'cut_gfx_variant', arguments: { root, slot: 'gx-b', set: { 'text.nope': 'x' } } });
    assert.equal(bad.result.isError, true);
  } finally {
    await mcp.stop();
    removeDir(root);
  }
  const { execSync } = await import('node:child_process');
  const left = execSync('ps -axo command', { encoding: 'utf8' }).split('\n').filter((l) => l.includes(tmp));
  assert.deepEqual(left, [], 'no Chrome of this MCP server left after it exits');
  assert.deepEqual(fs.readdirSync(tmp), [], 'its temp profile is removed');
  removeDir(tmp);
});
