// ai-cut redo queue: what the editor flagged, and the command that would redo each one.
// Prints commands only: nothing here runs a tool, calls a network or spends credits.
// Commands for your own pipeline (re-render a shot, fix a take, re-record a line, find a replacement) come from
// <episode>/edit/redo.json (or the file named by AI_CUT_REDO_CONFIG); see docs/REDO.md. Built in: snip (ai-cut trim),
// code-made graphics (ai-cut gfx variant) and Shorts / dubs (ai-cut compile --view).

import fs from 'node:fs';
import path from 'node:path';
import { activeTake, fileInside, flaggedTargets, placements, voFile } from './lint.mjs';
import { isRelPath, REDO_VERDICTS, timecode } from './schema.mjs';
import { shortLengthF, shortPieces, viewEntries, viewName } from './views.mjs';

const HOOK_KEYS = { fix: 'fix', reroll: 'reroll', replace: 'replace', 'vo-retake': 'vo_retake' };
const PLACEHOLDER_RE = /\{(id|file|abs_file|note|need_s|kind|rev|root|text)\}/g;

/** POSIX shell single-quoting. Every value interpolated into a command goes through this. */
export const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** User text for a command line: newlines collapsed to spaces, trimmed. */
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
/** Free text passed as an option VALUE to a parser that reads a leading "--" as another flag: no leading dashes. */
const noDash = (s) => oneLine(s).replace(/^-+\s*/, '');
const OUTSIDE_HINT = 'the take path is outside the episode (absolute or ".."): fix the path first; no command built from it';

const PAID_NOTE = 'paid: ask before running';
const collOf = (target) => (target === 'slot' ? 'slots' : 'vo_lines');

/** The last log line that put the target's current verdict there (walk back from newest), else null. */
function flaggedBy(log, coll, id, verdict) {
  for (let i = log.length - 1; i >= 0; i--) {
    const line = log[i];
    const old = line.inverse?.args?.[coll];
    if (!old || !Object.hasOwn(old, id)) continue;
    const setsSame = line.op === 'set-verdict' && (line.args?.slot ?? line.args?.vo_line) === id && line.args?.verdict === verdict;
    if ((old[id]?.review?.verdict ?? '') !== verdict || setsSame) return { rev: line.rev, actor: line.actor };
  }
  return null;
}

/** The target as it was at `rev`: the old value held by the oldest later line that touched it, else as it is now. */
function targetAt(log, coll, id, rev, now) {
  const line = log.find((l) => l.rev > rev && l.inverse?.args?.[coll] && Object.hasOwn(l.inverse.args[coll], id));
  return line ? line.inverse.args[coll][id] : now;
}

/** The composition source of a code-made take, when it can be found on disk. */
function compositionSource(root, slotId, medium) {
  if (!root) return null;
  const tries = [];
  try {
    for (const group of fs.readdirSync(path.join(root, 'mograph'))) {
      for (const name of [slotId, `s${slotId}`]) for (const ext of ['js', 'mjs', 'html']) tries.push(`mograph/${group}/scenes/${name}.${ext}`);
    }
  } catch {
    /* no mograph folder */
  }
  const hit = tries.find((rel) => fileInside(root, rel));
  if (hit) return hit;
  if (medium === '3D' && fs.existsSync(path.join(root, 'gfx3d'))) return 'gfx3d/';
  return null;
}

const isCode = (take, medium) => ['code', 'gfx'].includes(take?.provenance?.engine) || ['MOGRAPH', 'GFX'].includes(take?.kind) || ['GFX', '3D', 'MOGRAPH'].includes(medium);

/** The log lines still in effect: undone lines dropped, redone ones back (same replay as the store's history). */
function effectiveLines(log) {
  const active = [];
  const undone = [];
  for (const line of log) {
    if (line.op === 'set-seen') continue;
    if (line.op === 'undo') {
      const l = active.pop();
      if (l) undone.push(l);
    } else if (line.op === 'redo') {
      const l = undone.pop();
      if (l) active.push(l);
    } else {
      active.push(line);
      undone.length = 0;
    }
  }
  return active;
}

/**
 * Hits the editor pointed at on a slot (click-to-point, P3) since it was last clean, taken from what is still ON the slot
 * (comments[].hit, review.marks_hit), so an undone comment or mark drops out. The log only says where "since it was
 * last clean" starts: the effective lines (undo / redo replayed) back to a set-verdict / approve that left it without
 * a redo verdict; the slot's last k comments are the k comments made since. No log: every hit on the slot.
 */
export function hitsSinceFlag(log, id, obj) {
  const comments = obj.comments ?? [];
  const markHit = obj.review?.marks_hit ?? null;
  if (!log.length) {
    const out = comments.filter((c) => c.hit).map((c) => ({ ...c.hit, via: 'comment', text: c.text, actor: c.actor }));
    if (markHit) out.push({ ...markHit, via: 'mark' });
    return out;
  }
  const touches = (l) => l.args?.slot === id && l.args?.vo_line == null;
  const lines = effectiveLines(log);
  const since = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!touches(l)) continue;
    if ((l.op === 'set-verdict' && !REDO_VERDICTS.includes(l.args.verdict)) || l.op === 'approve') break;
    since.unshift(l);
  }
  const commentLines = since.filter((l) => l.op === 'comment');
  const recent = commentLines.length ? comments.slice(-commentLines.length) : [];
  const out = [];
  recent.forEach((c, i) => {
    const l = commentLines[commentLines.length - recent.length + i];
    if (c.hit) out.push({ ...c.hit, via: 'comment', text: c.text, rev: l?.rev, actor: c.actor });
  });
  const markLine = since.filter((l) => l.op === 'mark').at(-1);
  if (markLine && markHit) out.push({ ...markHit, via: 'mark', rev: markLine.rev, actor: markLine.actor });
  return out;
}

/** The settings keys the editor pointed at (text and colour first), for the gfx variant template. */
const pointedKeys = (hits) => [...new Set(hits.flatMap((h) => h.keys ?? []))].filter((k) => /^(text|color)\./.test(k) || !k.includes(' '));

/**
 * The project's redo hooks: {fix, reroll, replace, vo_retake}, each a command template string or
 * {command, paid?, follow_up?, hint?}. Read from AI_CUT_REDO_CONFIG or <root>/edit/redo.json; missing = {}.
 * A broken file is reported on every entry instead of silently ignored.
 */
export function readHooks(root) {
  const file = process.env.AI_CUT_REDO_CONFIG || (root ? path.join(root, 'edit', 'redo.json') : null);
  if (!file || !fs.existsSync(file)) return { hooks: {}, file: null, error: null };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('top level must be an object');
    const hooks = {};
    for (const key of Object.values(HOOK_KEYS)) {
      const v = raw[key];
      if (v == null) continue;
      const h = typeof v === 'string' ? { command: v } : v;
      if (typeof h.command !== 'string' || !h.command.trim()) throw new Error(`${key}.command must be a non-empty string`);
      hooks[key] = { command: h.command, paid: h.paid === true, follow_up: typeof h.follow_up === 'string' ? h.follow_up : null, hint: typeof h.hint === 'string' ? h.hint : null };
    }
    return { hooks, file, error: null };
  } catch (e) {
    return { hooks: {}, file, error: `${file}: ${e.message}` };
  }
}

/** A hook template with every {placeholder} replaced by its shell-quoted value. Unknown names stay as they are. */
export function fillTemplate(template, values) {
  return template.replace(PLACEHOLDER_RE, (_, k) => sq(values[k] ?? ''));
}

/** Route, paid flag and (for ungrouped routes) the command of one entry. */
function routeFor(e, ctx) {
  const { root, rootQ } = ctx;
  // absolute with a root; "./rel" without one, so a path can never read as a flag
  const abs = (rel) => (root ? path.join(root, rel) : `./${rel}`);
  const fileOk = e.file != null && isRelPath(e.file);
  const outside = e.file != null && !fileOk ? { command: null, hint: OUTSIDE_HINT } : {};
  const hookRoute = (route) => {
    const key = HOOK_KEYS[route];
    const h = ctx.hooks[key];
    if (ctx.hooksError) return { route, paid: false, command: null, hint: `redo hooks not read: ${ctx.hooksError}` };
    if (!h) return { route, paid: false, command: null, hint: `no "${key}" command in edit/redo.json (docs/REDO.md)` };
    if (e.file != null && !fileOk) return { route, paid: h.paid, ...outside };
    const values = {
      id: e.id, file: e.file ?? '', abs_file: e.file && fileOk ? abs(e.file) : '', note: noDash(e.note), need_s: e.need_s ?? '',
      kind: e.kind ?? e.medium ?? '', rev: ctx.rev, root: root ?? '.', text: noDash(e.vo_text),
    };
    return {
      route, paid: h.paid,
      command: fillTemplate(h.command, values),
      ...(h.follow_up ? { follow_up: fillTemplate(h.follow_up, values) } : {}),
      ...(h.hint ? { hint: h.hint } : {}),
    };
  };
  if (e.target === 'vo_line') return hookRoute('vo-retake');
  switch (e.verdict) {
    case 'snip':
      return {
        route: 'trim', paid: false,
        command: e.item ? `ai-cut trim --in ${sq(e.src_in_f)} --out ${sq(e.src_out_f)} --root ${rootQ} -- ${sq(e.item)}` : null,
        hint: 'current source in/out shown: change them to what the note asks',
      };
    case 'fix':
      return hookRoute('fix');
    case 'reroll': {
      if (isCode(e.take, e.medium)) {
        const src = compositionSource(root, e.id, e.medium);
        const keys = pointedKeys(e.hits ?? []);
        if (keys.length) {
          const sets = keys.map((k) => `--set ${sq(`${k}=...`)}`).join(' ');
          return {
            route: 'gfx-edit', paid: false, source: src,
            command: `ai-cut gfx variant ${sets} --root ${rootQ} -- ${sq(e.id)}`,
            hint: 'the editor pointed at these settings: replace each ... with the new value (ai-cut gfx info lists them); the variant comes back as a draft take',
          };
        }
        return { route: 'gfx-edit', paid: false, command: null, source: src, hint: src ? `change a setting with ai-cut gfx variant (ai-cut gfx info ${e.id}), or edit ${src} and re-render, then add-candidate` : `find the composition that renders ${e.file}` };
      }
      return hookRoute('reroll');
    }
    case 'reject':
      return hookRoute('replace');
    default:
      return { route: 'ask', paid: false, command: null, hint: 'no redo route for this verdict' };
  }
}

/**
 * redoQueue(tl, log, {root}) -> {entries, commands}. One entry per slot or VO line whose verdict asks for work.
 * `root` makes paths absolute and lets gfx-edit name the composition source; without it paths stay relative.
 */
export function redoQueue(tl, log = [], { root = null } = {}) {
  const fps = tl.fps;
  const { hooks, error: hooksError } = readHooks(root);
  const ctx = { root, rootQ: sq(root ?? '.'), fps, rev: tl.rev, hooks, hooksError };
  const entries = [];
  for (const t of flaggedTargets(tl)) {
    const coll = collOf(t.target);
    const obj = t.obj;
    const review = obj.review ?? {};
    const take = activeTake(obj);
    const items = placements(tl, t.target, t.id); // V1 / dialogue first, else any track (a slot placed on G1)
    const durF = items.reduce((s, i) => s + i.dur_f, 0);
    const flag = flaggedBy(log, coll, t.id, review.verdict);
    const then = targetAt(log, coll, t.id, flag?.rev ?? 0, obj);
    const newCandidates = Object.keys(obj.candidates ?? {}).filter((c) => !Object.hasOwn(then?.candidates ?? {}, c));
    const e = {
      id: t.id, target: t.target, item: t.item?.id ?? null, at_f: t.at_f, tc: t.at_f != null ? timecode(t.at_f, fps) : null,
      dur_f: durF, need_s: t.target === 'slot' ? Math.round((durF / fps + 2) * 10) / 10 : null,
      verdict: review.verdict, note: review.note ?? '', tags: review.tags ?? [], marks: review.marks ?? [], marks_at_f: review.marks_at_f ?? null,
      comments: obj.comments ?? [], medium: obj.medium ?? null, active: obj.active ?? null,
      file: t.target === 'slot' ? take?.file ?? null : voFile(obj),
      prompt_file: take?.provenance?.prompt_file ?? null, engine: take?.provenance?.engine ?? null,
      flagged_rev: flag?.rev ?? null, flagged_by: flag?.actor ?? null,
      status: newCandidates.length ? 'take_ready' : 'todo', new_candidates: newCandidates,
    };
    if (t.target === 'slot' && isCode(take, obj.medium)) e.hits = hitsSinceFlag(log, t.id, obj);
    const extra = { take, kind: take?.kind ?? null, src_in_f: t.item?.src_in_f, src_out_f: t.item?.src_out_f, vo_text: obj.text, chapter: obj.chapter };
    const r = routeFor({ ...e, ...extra }, ctx);
    Object.assign(e, { route: r.route, paid: r.paid, command: r.command ?? null });
    for (const k of ['follow_up', 'hint', 'source']) if (r[k] !== undefined) e[k] = r[k];
    entries.push(e);
  }

  // views: a Short or dub the editor asked to redo (or left a note on) is re-rendered from the cut, free and local
  for (const [id, view] of viewEntries(tl)) {
    const review = view.review ?? {};
    if (!(review.verdict === 'redo' || (review.note && review.verdict !== 'approve'))) continue;
    const at = view.kind === 'short' ? shortPieces(tl, view).find((p) => p.ok)?.start_f ?? null : null;
    entries.push({
      id, target: 'view', view_kind: view.kind, name: viewName(id, view), item: null, at_f: at, tc: at != null ? timecode(at, fps) : null,
      dur_f: view.kind === 'short' ? shortLengthF(tl, view) : null, need_s: null,
      verdict: review.verdict ?? '', note: review.note ?? '', tags: [], marks: [], marks_at_f: null, comments: [], medium: null, active: null, file: null,
      prompt_file: null, engine: null, flagged_rev: null, flagged_by: null, status: 'todo', new_candidates: [],
      route: 'view-render', paid: false,
      command: `ai-cut compile --root ${ctx.rootQ} --view=${sq(id)}`,
      hint: view.kind === 'short' ? 'change the pieces, hook or end lines first (ai-cut view set), then render again' : 'replace the takes the note names (ai-cut view set), then render again',
    });
  }

  // grouped routes: one command covers every entry of the route
  const commands = [];
  const groups = new Map();
  for (const e of entries) {
    if (!e.command || e.status !== 'todo') continue;
    const key = `${e.route}\n${e.command}`;
    if (!groups.has(key)) groups.set(key, { route: e.route, paid: e.paid, ids: [], command: e.command });
    groups.get(key).ids.push(e.id);
  }
  for (const g of groups.values()) commands.push({ ...g, note: g.paid ? PAID_NOTE : 'free' });
  return { entries, commands };
}

/** Text form: one line per entry, then the commands (paid ones marked). */
export function queueText(q) {
  if (!q.entries.length) return 'redo queue empty';
  const lines = q.entries.map((e) =>
    [e.tc ?? '--:--:--:--', e.target === 'vo_line' ? `VO ${e.id}` : e.target === 'view' ? e.name : e.id, e.verdict, e.status === 'take_ready' ? `NEW TAKE ${e.new_candidates.join(',')}` : 'todo', e.route, e.paid ? 'paid' : 'free', e.note ? `"${e.note}"` : '',
      e.hits?.length ? `pointed at: ${e.hits.map((h) => h.label ?? h.id).join(', ')}` : '']
      .filter(Boolean).join('  '));
  lines.push('', 'commands (nothing has been run):');
  for (const c of q.commands) lines.push(`# ${c.route} ${c.ids.join(',')} (${c.note})`, c.command);
  for (const e of q.entries) if (!e.command && e.status === 'todo') lines.push(`# ${e.route} ${e.id}: ${e.hint ?? 'no command'}`);
  return lines.join('\n');
}
