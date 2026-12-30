#!/usr/bin/env node
// ai-cut MCP server: stdio, JSON-RPC 2.0, one JSON message per line. Plain Node, no SDK.
// Writes go through the ai-cut daemon (ai-cut serve) when it is up, else the lockfile (same as the CLI).
// Register it with your agent as a stdio server: node /path/to/ai-cut/mcp.mjs (see README "Agents").

import path from 'node:path';
import readline from 'node:readline';
import fs from 'node:fs';
import { compileCommand, restoreBackup, restoreVersion, runPreview, stepOp, writeOp } from './lib/client.mjs';
import { listBackups } from './lib/backups.mjs';
import { doctor } from './lib/doctor.mjs';
import { diffRevs } from './lib/diff.mjs';
import { lint, viewFindings } from './lib/lint.mjs';
import { writeOtio } from './lib/otio.mjs';
import { dubPlacement, narratedLines, shortLengthF, shortPieces, viewOf } from './lib/views.mjs';
import { listVersions, saveVersion, versionDiff } from './lib/versions.mjs';
import { trimRangeOf } from './lib/ops.mjs';
import { tailRule } from './lib/tailrule.mjs';
import { redoQueue } from './lib/queue.mjs';
import { changedIds, getEntity, listItems, selectLog, show } from './lib/query.mjs';
import { fail, validate } from './lib/schema.mjs';
import { load, readLog } from './lib/store.mjs';
import * as gfx from './lib/gfx.mjs';
import { ChromePool, installSignalCleanup } from './gfx/chrome.mjs';

// one offline headless Chrome for graphics tools, started on first use, closed after 5 min idle and on exit
installSignalCleanup();
const pool = new ChromePool({ log: (m) => process.stderr.write(`${m}\n`) });

const SERVER_INFO = { name: 'ai-cut', version: JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version };
// Protocol versions this server speaks; a client asking for another gets the latest of these.
const PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const LATEST_PROTOCOL = PROTOCOLS.at(-1);

const root = { type: 'string', description: 'Absolute path of the episode folder (holds edit/timeline.json)' };
const actor = { type: 'string', description: 'Who is editing (claude, gemini, editor...). Default agent.' };
const baseRev = { type: 'integer', description: 'Refuse with E_CONFLICT unless the timeline is still at this rev' };
const local = { type: 'boolean', description: 'Skip the ai-cut daemon and write through the lockfile' };
const schema = (props, required = ['root']) => ({ type: 'object', properties: { root, ...props }, required });

const TOOLS = [
  {
    name: 'cut_show',
    description: 'One-screen summary of an ai-cut timeline: title, fps, rev, duration, track sizes, slot verdicts, locks.',
    inputSchema: schema({}),
    run: (a) => show(load(a.root)),
  },
  {
    name: 'cut_ls',
    description: 'List the items of one track (default V1) with timecode, length, active file, speed, verdict and lock.',
    inputSchema: schema({ track: { type: 'string', description: 'Track id, default V1' } }),
    run: (a) => listItems(load(a.root), a.track ?? 'V1'),
  },
  {
    name: 'cut_get',
    description: 'Full JSON of an item, slot or VO line by id.',
    inputSchema: schema({ id: { type: 'string' } }, ['root', 'id']),
    run: (a) => wrap(getEntity(load(a.root), a.id)),
  },
  {
    name: 'cut_op',
    description:
      'Apply one timeline op (frames, not seconds). ops: insert, remove, move, reorder {id, before: item id or null = to the end} ' +
      '(changes the shot order on V1; captions, VO and overlays travel with their shot, music stays), trim {id,in_f,out_f} (off V1: start_f/end_f/dur_f too), set-speed, add-candidate, add-vo-line {id, file, text, at_f, dur_f, voice?, slot?, captions?: [{off_f|at_f, dur_f, zh, en}]}, ' +
      'pick-candidate {slot|vo_line,candidate}, set-verdict, mark {.., hit?}, comment {.., hit?} (hit = one part from cut_gfx_hits: {id,label,keys,cand}), ' +
      'lock, unlock, approve {slot|vo_line}, add-marker, remove-marker, set-gain, set-seen, finalize-candidate {slot,candidate,file} (use cut_gfx_* instead), ' +
      'set-gain-points {id, points: [[frame, dB], ...]} (volume shape from the item start; [] removes it), slip {id, by_f} (V1 clip, source frames, length stays), ' +
      'view-add {id, view: {kind: "short", title, pieces: [[from item, to item]], hook: [[text, colour]], end, captions, review} or {kind: "dub", lang, title, takes: {line: {file, dur_f}}, max_speed, mute_clip_lines, review}}, ' +
      'view-set {id, patch} (shallow merge, kind cannot change), view-remove {id}. ' +
      'Returns {rev, seq, ids, vo_moved?} (vo_moved: narration lines made to wait [{line, by_f, late_f}]). ' +
      'Errors carry a code (E_LOCKED, E_CONFLICT, E_INVALID, E_NOT_FOUND, E_OVERLAP, E_NO_ROOM = the narration would have no room).',
    inputSchema: schema(
      { op: { type: 'string' }, args: { type: 'object', description: 'Op arguments, see docs/DESIGN.md "Ops"' }, actor, base_rev: baseRev, local },
      ['root', 'op'],
    ),
    run: async (a) => {
      const done = await writeOp(a.root, { op: a.op, args: a.args ?? {}, actor: a.actor ?? 'agent' }, { baseRev: a.base_rev, local: a.local });
      return wrap({ ok: true, ...done });
    },
  },
  {
    name: 'cut_undo',
    description: 'Undo the last edit (any actor; set-seen is not part of history).',
    inputSchema: schema({ actor, base_rev: baseRev, local, mine: { type: 'boolean', description: 'Undo only this actor\'s own last edit (E_CONFLICT if someone else changed what it touched since)' } }),
    run: async (a) => wrap({ ok: true, ...(await stepOp('undo', a.root, a.actor ?? 'agent', { baseRev: a.base_rev, local: a.local, mine: a.mine === true })) }),
  },
  {
    name: 'cut_redo',
    description: 'Redo the last undone edit.',
    inputSchema: schema({ actor, base_rev: baseRev, local }),
    run: async (a) => wrap({ ok: true, ...(await stepOp('redo', a.root, a.actor ?? 'agent', { baseRev: a.base_rev, local: a.local })) }),
  },
  {
    name: 'cut_log',
    description: 'Ops log lines, optionally after a rev or after an actor\'s own last edit (what others changed since).',
    inputSchema: schema({ since_rev: { type: 'integer' }, since_actor: { type: 'string' } }),
    run: (a) => wrap(selectLog(readLog(a.root), { 'since-rev': a.since_rev, 'since-actor': a.since_actor })),
  },
  {
    name: 'cut_changed',
    description: 'Ids of items, slots and VO lines touched after a rev.',
    inputSchema: schema({ since_rev: { type: 'integer' } }, ['root', 'since_rev']),
    run: (a) => wrap(changedIds(readLog(a.root), a.since_rev)),
  },
  {
    name: 'cut_validate',
    description: 'Check the timeline against the schema rules.',
    inputSchema: schema({}),
    run: (a) => {
      const result = validate(load(a.root));
      if (!result.ok) throw fail('E_INVALID', result.errors.join('\n'), { errors: result.errors });
      return wrap(result);
    },
  },
  {
    name: 'cut_queue',
    description:
      'Redo queue: every slot or VO line with a redo verdict (snip, fix, reroll, reject), its status ' +
      '(todo / take_ready), route and the command that would redo it. Commands are never run; paid ones need a yes from the editor.',
    inputSchema: schema({}),
    run: (a) => wrap(redoQueue(load(a.root), readLog(a.root), { root: path.resolve(a.root) })),
  },
  {
    name: 'cut_trim_range',
    description:
      'How short and long a V1 shot may get: {min_dur_f, max_dur_f?, why, vo_push}. min = the 2 s floor or the narration floor ' +
      '(shorter refuses with E_NO_ROOM); vo_push = which narration lines would wait, and by how much, at the floor.',
    inputSchema: schema({ id: { type: 'string', description: 'V1 item id' } }, ['root', 'id']),
    run: (a) => wrap(trimRangeOf(load(a.root), a.id)),
  },
  {
    name: 'cut_tail_rule',
    description:
      'Cut each narrated V1 shot soon after its last word: gfx seconds on a graphic (default 1.5), video seconds on footage (default 1.0). ' +
      'Without apply it only answers the plan: [{id, slot, kind, cur_f, new_f, tail_s, new_tail_s}], refused, unmeasured, vo_moved (lines that would wait). ' +
      'apply=true writes it as ONE undo step. Locked shots and shots in skip are left alone. Measures narration files with ffmpeg once, then caches.',
    inputSchema: schema({
      apply: { type: 'boolean' }, gfx: { type: 'number' }, video: { type: 'number' },
      skip: { type: 'array', items: { type: 'string' }, description: 'Slot or item ids to leave alone' }, actor, base_rev: baseRev, local,
    }),
    run: async (a) => wrap(await tailRule(path.resolve(a.root), load(a.root), {
      gfx: a.gfx, video: a.video, skip: a.skip, apply: a.apply === true, baseRev: a.base_rev ?? null,
      write: (op, opts) => writeOp(a.root, { ...op, actor: a.actor ?? 'agent' }, { ...opts, local: a.local }),
    })),
  },
  {
    name: 'cut_lint',
    description: 'Rule checks (clip reuse, short pieces, gaps, missing files, overlaps, credits, Shorts and dubs...). final=true adds approve+lock and no-redo checks; view=<id> checks only that view among the views (a missing dub take is then an error). ok=false means errors.',
    inputSchema: schema({ final: { type: 'boolean' }, view: { type: 'string' } }),
    run: (a) => wrap(lint(load(a.root), { root: path.resolve(a.root), final: Boolean(a.final), view: a.view ?? null })),
  },
  {
    name: 'cut_diff',
    description: 'What changed between two revs, one plain sentence per change with actors. Default from = seen.editor (clamped to what the log reaches), to = current rev.',
    inputSchema: schema({ from_rev: { type: 'integer' }, to_rev: { type: 'integer' } }),
    run: (a) => {
      const tl = load(a.root);
      return wrap(diffRevs(tl, readLog(a.root), { from: a.from_rev, to: a.to_rev }));
    },
  },
  {
    name: 'cut_preview_status',
    description: 'Whether the 640x360 preview is built and which V1 items are stale (no rendering).',
    inputSchema: schema({}),
    run: async (a) => wrap(await runPreview(['status', '--root', path.resolve(a.root)], { timeoutMs: 60_000 })),
  },
  {
    name: 'cut_gfx_info',
    description:
      'Settings of a code-made graphics slot (needs edit/gfx.json: run `ai-cut gfx scan` once): every text (key text.<words>), palette colour ' +
      '(color.<palette>.<name>) and declared param with default and current value, plus its variants and takes (draft, stale). ' +
      'A shot with no graphics page (3D, video, unmapped) answers {mapped: false, why}.',
    inputSchema: schema({ slot: { type: 'string' }, cand: { type: 'string', description: 'Show the values of this take (default the active one)' } }, ['root', 'slot']),
    run: async (a) => wrap(await gfx.info(pool, path.resolve(a.root), load(a.root), a.slot, { cand: a.cand ?? null })),
  },
  {
    name: 'cut_gfx_variant',
    description:
      'New graphics take: set some keys from cut_gfx_info, bake a 640x360 draft offline (up to ~3 min) and add it as a candidate with ' +
      'provenance (engine gfx, params_file, draft). Does not pick it. Unknown keys fail with near matches. Run `ai-cut gfx finalize` before a full compile.',
    inputSchema: schema(
      {
        slot: { type: 'string' },
        set: { type: 'object', description: '{"text.cloudflare": "Cloudflare Inc", "color.P.red": "#c0392b"}', additionalProperties: true },
        from: { type: 'array', items: { type: 'string' }, description: 'Start from these gfx takes\' settings, in order' },
        name: { type: 'string', description: 'Variant name (default v<N>)' },
        actor, local, base_rev: baseRev,
      },
      ['root', 'slot', 'set'],
    ),
    run: async (a) => {
      const r = path.resolve(a.root);
      const who = a.actor ?? 'agent';
      return wrap(await gfx.variant(pool, r, {
        slot: a.slot, set: a.set, from: a.from ?? [], name: a.name ?? null, actor: who, baseRev: a.base_rev ?? null, load: () => load(r),
        write: (op) => writeOp(r, { ...op, actor: who }, { local: a.local }), log: (m) => process.stderr.write(`${m}\n`),
      }));
    },
  },
  {
    name: 'cut_gfx_hits',
    description:
      'What is under each part of a graphics shot at one timeline frame: [{id, label, keys, x0, y0, x1, y1}] with boxes in 0..10000 of the frame. ' +
      'keys are the settings that part reads; pass one hit to cut_op comment/mark so the redo queue names what to change.',
    inputSchema: schema({ slot: { type: 'string' }, at_f: { type: 'integer' }, cand: { type: 'string' } }, ['root', 'slot', 'at_f']),
    run: async (a) => wrap(await gfx.hits(pool, path.resolve(a.root), load(a.root), { slot: a.slot, atF: a.at_f, cand: a.cand ?? null })),
  },
  // ---- P4: views, versions, .otio ----
  {
    name: 'cut_views',
    description:
      'Shorts and dub views of the cut: each view, its length and pieces (Short) or placed takes with speed and frames over (dub), ' +
      'its lint findings, and render {state: none|done|failed, files, built_at} read from edit/cut/views/<kind>/<id>/render.json. ' +
      'check_stale=true also asks py/compile.py --key-only whether a done render is out of date (stale).',
    inputSchema: schema({ check_stale: { type: 'boolean' } }),
    run: async (a) => {
      const r = path.resolve(a.root);
      const tl = load(r);
      const views = [];
      for (const [id, view] of Object.entries(tl.views ?? {})) {
        const rendered = readRender(r, view.kind, id);
        let stale = null;
        if (rendered && a.check_stale) {
          try {
            const k = await runPreview(['--root', r, `--view=${id}`, '--key-only'], { cmd: compileCommand(), what: 'render key', timeoutMs: 60_000, group: true });
            stale = typeof k?.key === 'string' ? k.key !== rendered.key : null;
          } catch {
            stale = null;
          }
        }
        views.push({
          id, kind: view.kind, title: view.title ?? '', view,
          ...(view.kind === 'short' ? { length_f: shortLengthF(tl, view), pieces_f: shortPieces(tl, view) } : { lines: dubPlacement(tl, view), missing: narratedLines(tl).filter((l) => !Object.hasOwn(view.takes ?? {}, l)) }),
          lint: viewFindings(tl, id, view, { root: r }),
          render: { state: rendered ? 'done' : 'none', stale: rendered ? stale : false, files: rendered?.files ?? {}, built_at: rendered?.built_at ?? null, error: null },
        });
      }
      return wrap({ rev: tl.rev, views });
    },
  },
  {
    name: 'cut_view_render',
    description:
      'Render one Short or dub with py/compile.py --view (free, local; a Short first makes sure the main master is current, so it can take minutes). ' +
      'Short: 1080x1920 MP4 + 360x640 preview (+ TikTok copy with tiktok=true) under edit/cut/views/short/<id>/. Dub: m4a + wav + srt under edit/cut/views/dub/<id>/. Returns the final JSON line.',
    inputSchema: schema({ id: { type: 'string' }, tiktok: { type: 'boolean' } }, ['root', 'id']),
    run: async (a) => {
      const r = path.resolve(a.root);
      viewOf(load(r), a.id);
      const out = await runPreview(['--root', r, `--view=${a.id}`, ...(a.tiktok ? ['--tiktok'] : [])], { cmd: compileCommand(), what: `render of view ${a.id}`, timeoutMs: 30 * 60_000, group: true });
      if (out?.ok === false) throw fail(typeof out.error === 'string' && out.error.startsWith('E_') ? out.error : 'E_RENDER', out.message ?? `render of view ${a.id} failed`);
      return wrap(out);
    },
  },
  {
    name: 'cut_versions',
    description: 'Saved versions of the cut (edit/versions/): [{name, note, rev, saved_at, actor, dur_f}]. diff=<name> instead answers what changed from that version to now, one sentence each.',
    inputSchema: schema({ diff: { type: 'string', description: 'Version name to compare with the cut now' } }),
    run: (a) => {
      const r = path.resolve(a.root);
      if (a.diff != null) return wrap(versionDiff(r, a.diff, load(r)));
      return wrap({ rev: load(r).rev, versions: listVersions(r) });
    },
  },
  {
    name: 'cut_version_save',
    description: 'Save the cut as it is now under a name (letters, digits, . _ -). Does not change the timeline or its log. Refuses an existing name unless force=true.',
    inputSchema: schema({ name: { type: 'string' }, note: { type: 'string' }, force: { type: 'boolean' }, actor }, ['root', 'name']),
    run: (a) => wrap({ ok: true, ...saveVersion(path.resolve(a.root), { name: a.name, note: a.note ?? '', force: Boolean(a.force), actor: a.actor ?? 'agent' }) }),
  },
  {
    name: 'cut_version_restore',
    description: 'Go back to a saved version: ONE restore op labelled "version <name>" (one undo step; cut_undo brings the cut back). Locks do not stop it.',
    inputSchema: schema({ name: { type: 'string' }, actor, base_rev: baseRev, local }, ['root', 'name']),
    run: async (a) => wrap({ ok: true, ...(await restoreVersion(a.root, a.name, a.actor ?? 'agent', { baseRev: a.base_rev, local: a.local })) }),
  },
  {
    name: 'cut_doctor',
    description: 'Health check of the episode files (timeline.json, ops log, lock, temp files, backups, media, caches). Read-only: repairs are CLI only (ai-cut doctor --repair). Returns {ok, checks:[{id, status, message, fix}]}.',
    inputSchema: schema({}),
    run: (a) => wrap(doctor(path.resolve(a.root))),
  },
  {
    name: 'cut_backups',
    description: 'Automatic backups of timeline.json (edit/cut/backups, one every 25 revs and before restores and repairs). Without restore_rev: the list, newest first. With restore_rev: go back to that backup as ONE restore op (one undo step).',
    inputSchema: schema({ restore_rev: { type: 'integer' }, actor, base_rev: baseRev, local }),
    run: async (a) => {
      if (a.restore_rev == null) return wrap(listBackups(path.resolve(a.root)).map(({ rev, name, mtimeMs, size }) => ({ rev, file: `edit/cut/backups/${name}`, saved_at: new Date(mtimeMs).toISOString(), bytes: size })));
      return wrap({ ok: true, ...(await restoreBackup(a.root, a.restore_rev, a.actor ?? 'agent', { baseRev: a.base_rev, local: a.local })) });
    },
  },
  {
    name: 'cut_export_otio',
    description: 'Write the cut as an OpenTimelineIO file (one-way; picture, overlays, VO, music, captions and markers as markers). Default edit/cut/<episode>.otio. Returns {file}.',
    inputSchema: schema({ out: { type: 'string', description: 'Episode-relative or absolute path (default edit/cut/<episode_id>.otio)' } }),
    run: (a) => wrap({ ok: true, file: writeOtio(path.resolve(a.root), load(a.root), a.out ?? null) }),
  },
];

/** edit/cut/views/<kind>/<id>/render.json, or null. */
function readRender(root, kind, id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'edit', 'cut', 'views', kind, id, 'render.json'), 'utf8'));
  } catch {
    return null;
  }
}

const wrap = (data) => ({ text: JSON.stringify(data, null, 1), data });
const byName = new Map(TOOLS.map((t) => [t.name, t]));

/**
 * Cut.app's Ask box starts this server with AI_CUT_ACTOR (every edit is logged as that actor, whatever the caller
 * says) and AI_CUT_ROOT (the one episode it may touch; a missing root means that one).
 */
function pinned(args) {
  const out = { ...args };
  if (process.env.AI_CUT_ACTOR) out.actor = process.env.AI_CUT_ACTOR;
  const only = process.env.AI_CUT_ROOT;
  if (only) {
    if (out.root == null) out.root = only;
    const real = (p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    if (typeof out.root !== 'string' || real(out.root) !== real(only)) throw fail('E_ROOT', `this session may only work on ${only}`);
  }
  return out;
}

async function callTool(name, args) {
  if (args == null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) return { content: [{ type: 'text', text: 'arguments must be an object' }], isError: true };
  const tool = byName.get(name);
  if (!tool) return { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true };
  try {
    args = pinned(args);
    if (typeof args.root !== 'string' || !path.isAbsolute(args.root)) throw fail('E_INVALID', 'root must be an absolute path');
    const result = await tool.run(args);
    // text content only: structuredContent would need a declared outputSchema
    return { content: [{ type: 'text', text: result.text }] };
  } catch (e) {
    const err = {
      ok: false, code: e.code ?? 'ERROR', error: e.message,
      ...(e.rev != null ? { rev: e.rev } : {}),
      ...(Array.isArray(e.since) ? { since: e.since } : {}),
      ...(typeof e.field === 'string' ? { field: e.field } : {}),
      ...(e.retryable ? { retryable: true } : {}),
    };
    return { content: [{ type: 'text', text: JSON.stringify(err) }], isError: true };
  }
}

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : LATEST_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: 'ai-cut timeline tools. Times are integer frames. Read docs/DESIGN.md in the ai-cut repo for the schema and ops.',
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call':
      return callTool(params?.name, params?.arguments);
    default:
      throw Object.assign(new Error(`method not found: ${method}`), { rpc: -32601, id });
  }
}

const send = (obj) => {
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch {
    /* stdout gone: the client left */
  }
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pending = Promise.resolve();
const validId = (id) => typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
  }
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request: expected one JSON-RPC object per line' } });
  }
  if (msg.method === undefined) return; // a response to us: we never ask, ignore
  const isRequest = Object.hasOwn(msg, 'id');
  if (typeof msg.method !== 'string' || (isRequest && !validId(msg.id))) {
    if (isRequest) send({ jsonrpc: '2.0', id: validId(msg.id) ? msg.id : null, error: { code: -32600, message: 'invalid request' } });
    return;
  }
  // one at a time, in order (writes to one timeline stay ordered); a failure never wedges the chain
  pending = pending
    .then(async () => {
      try {
        const result = await handle(msg);
        if (isRequest) send({ jsonrpc: '2.0', id: msg.id, result });
      } catch (e) {
        if (isRequest) send({ jsonrpc: '2.0', id: msg.id, error: { code: e.rpc ?? -32603, message: e.message } });
      }
    })
    .catch(() => {});
});
rl.on('close', () => pending.then(() => pool.close()).finally(() => process.exit(0)));
