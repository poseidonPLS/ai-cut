// Tail rule: a shot that a narration line ends on should not linger. It cuts `gfx` seconds after the last word when it
// shows a graphic (people are still reading), `video` seconds when it shows footage.
//
// The last word of a line = its sound file minus the trailing silence (ffmpeg silencedetect, -40 dB, 0.12 s), measured
// once and cached in edit/cut/speech-ends.json, keyed by file, size and mtime. The same file remembers the settings of
// the last `--apply`, which is what switches lint's `vo-tail` rule on: an episode that never applied the rule gets no
// findings. Speech inside a clip's own sound is not measured (there is no word timing without a transcript).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './backups.mjs';
import { apply } from './ops.mjs';
import { fail } from './schema.mjs';

export const TAIL_DEFAULT = Object.freeze({ gfx: 1.5, video: 1.0 });
const TAIL_MAX_S = 60;
const MIN_PIECE_S = 2; // lint's short-piece floor
const CACHE = path.join('edit', 'cut', 'speech-ends.json');

const isPlain = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const endOf = (i) => i.start_f + i.dur_f;
const isDialogue = (t) => t.kind === 'audio' && t.role === 'dialogue';
const lineOf = (i) => i.line ?? i.vo_line ?? null;
const round2 = (x) => Math.round(x * 100) / 100;

function activeTake(tl, slot) {
  const s = slot != null && Object.hasOwn(tl.slots ?? {}, slot) ? tl.slots[slot] : null;
  return s?.active != null ? s.candidates?.[s.active] ?? null : null;
}

/** The sound file a narration item plays: its line's active take, else the recorded file. */
export function voFile(tl, item) {
  const id = lineOf(item);
  const line = id != null && Object.hasOwn(tl.vo_lines ?? {}, id) ? tl.vo_lines[id] : null;
  if (!line) return null;
  return (line.active != null ? line.candidates?.[line.active]?.file : null) ?? line.wav ?? null;
}

const isGfxTake = (c) =>
  Boolean(c) && (String(c.kind ?? '').toUpperCase() === 'GFX' || c.provenance?.engine === 'gfx' || /(^|\/)(gfx|mograph)\//.test(c.file ?? ''));

/** A graphic is on screen when this V1 item ends: its own take is one, or an enabled overlay graphic covers its end. */
export function isGfxItem(tl, item) {
  if (isGfxTake(activeTake(tl, item.slot))) return true;
  if (['GFX', 'MOGRAPH', 'CODE'].includes(String(tl.slots?.[item.slot]?.medium ?? '').toUpperCase())) return true;
  const e = endOf(item);
  return (tl.tracks ?? []).some((t) =>
    t.id !== 'V1' && !t.hidden && (t.kind === 'video' || t.kind === 'gfx') &&
    (t.items ?? []).some((o) => o.enabled !== false && o.start_f < e && endOf(o) >= e - 1 && (t.kind === 'gfx' || isGfxTake(activeTake(tl, o.slot)))));
}

// ---- where the words end ----

function readCache(root) {
  let c = null;
  try {
    c = JSON.parse(fs.readFileSync(path.join(root, CACHE), 'utf8'));
  } catch {
    /* never measured, or damaged: measured again */
  }
  return { rule: isPlain(c?.rule) ? c.rule : null, files: isPlain(c?.files) ? c.files : {} };
}

function writeCache(root, cache) {
  const file = path.join(root, CACHE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(cache, null, 1) + '\n');
}

/** Seconds to the end of the last sound in a file, from ffmpeg's silencedetect output. Null: no length, or all silence. */
export function speechEndFrom(stderr) {
  const d = stderr.match(/Duration: (\d+):(\d+):([\d.]+)/);
  if (!d) return null;
  const dur = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
  const nums = (re) => [...stderr.matchAll(re)].map((m) => Number(m[1]));
  const starts = nums(/silence_start: (-?[\d.]+)/g);
  const ends = nums(/silence_end: ([\d.]+)/g);
  // the last silence counts only when it runs to the end of the file
  if (!starts.length || (ends.length === starts.length && ends.at(-1) < dur - 0.06)) return dur;
  return starts.at(-1) > 0.01 ? Math.min(dur, starts.at(-1)) : null;
}

function measureFile(abs) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-nostdin', '-i', abs, '-af', 'silencedetect=n=-40dB:d=0.12', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.error?.code === 'ENOENT') throw fail('E_NO_FFMPEG', 'ffmpeg was not found on PATH: tail-rule needs it to measure where the words end');
  return r.status === 0 ? speechEndFrom(r.stderr ?? '') : null;
}

/**
 * Seconds to the last word of every narration file in the cut: {ends: {file: seconds}, unmeasured: [file]}. Reads the
 * cache; with measure=true, files that are new or changed since are measured and the cache is updated.
 */
export function speechEnds(tl, root, { measure = false } = {}) {
  const cache = readCache(root);
  const ends = {};
  const unmeasured = [];
  let dirty = false;
  const files = new Set((tl.tracks ?? []).filter(isDialogue).flatMap((t) => (t.items ?? []).map((i) => voFile(tl, i))).filter(Boolean));
  for (const f of files) {
    const abs = path.resolve(root, f);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      unmeasured.push(f);
      continue;
    }
    const key = `${st.size}:${Math.round(st.mtimeMs)}`;
    const hit = Object.hasOwn(cache.files, f) && cache.files[f]?.key === key ? cache.files[f] : null;
    let end = hit?.end_s ?? null;
    if (!hit && measure) {
      const s = measureFile(abs);
      end = s == null ? null : Math.round(s * 1000) / 1000;
      cache.files[f] = { key, end_s: end };
      dirty = true;
    }
    if (Number.isFinite(end)) ends[f] = end;
    else unmeasured.push(f);
  }
  if (dirty) writeCache(root, cache);
  return { ends, unmeasured };
}

// ---- the plan ----

/** Checked settings: {gfx, video, skip}. */
export function tailOptions({ gfx, video, skip } = {}) {
  const out = { gfx: gfx ?? TAIL_DEFAULT.gfx, video: video ?? TAIL_DEFAULT.video, skip: skip ?? [] };
  for (const k of ['gfx', 'video']) {
    if (!(Number.isFinite(out[k]) && out[k] >= 0 && out[k] <= TAIL_MAX_S)) throw fail('E_INVALID', `${k} must be 0 to ${TAIL_MAX_S} seconds`, { field: k });
  }
  if (!Array.isArray(out.skip) || !out.skip.every((s) => typeof s === 'string')) throw fail('E_INVALID', 'skip must be a list of slot or item ids', { field: 'skip' });
  return out;
}

/**
 * The trims the rule asks for: [{id, slot, kind: 'gfx'|'video', at_f, cur_f, new_f, out_f, hold_f, tail_s, new_tail_s}].
 * out_f is in source frames, like `trim`'s. Shots are left alone when no line ends on them, when a line runs on over
 * their cut, when they are locked or in `skip`, or when they are within one frame of the rule. Footage never gets a
 * frozen frame: it ends where its take ends. A graphic may hold its last frame. Nothing is cut to under 2 s.
 */
export function tailPlan(tl, ends, options = {}) {
  const { gfx, video, skip } = tailOptions(options);
  const fps = tl.fps;
  const spoken = [];
  for (const it of (tl.tracks ?? []).filter(isDialogue).flatMap((t) => t.items ?? [])) {
    const f = voFile(tl, it);
    if (it.enabled === false || !f || ends[f] == null) continue;
    const e = Math.min(endOf(it), it.start_f + ends[f] * fps - (it.in_f ?? 0));
    if (e > it.start_f) spoken.push({ s: it.start_f, e });
  }
  const locked = (it) => Boolean(tl.slots?.[it.slot]?.locked || tl.vo_lines?.[it.vo_line ?? it.line]?.locked);
  const v1 = [...((tl.tracks ?? []).find((t) => t.id === 'V1')?.items ?? [])].sort((a, b) => a.start_f - b.start_f);
  const plan = [];
  for (const it of v1) {
    if (!Number.isInteger(it.src_in_f) || locked(it) || skip.includes(it.slot) || skip.includes(it.id)) continue;
    const s = it.start_f;
    const e = endOf(it);
    const last = spoken.filter((v) => v.e > s && v.e <= e + 1);
    if (!last.length || spoken.some((v) => v.s < e - 2 && v.e > e + 1)) continue;
    const wordEnd = Math.max(...last.map((v) => v.e));
    const kind = isGfxItem(tl, it) ? 'gfx' : 'video';
    const speed = it.speed || 1;
    const take = activeTake(tl, it.slot);
    // source frames left in the take; when its length is not known, only what the shot already plays is safe
    const srcMax = Number.isInteger(take?.dur_f) ? take.dur_f - it.src_in_f : it.src_out_f - it.src_in_f;
    const want = Math.max(Math.round(wordEnd + (kind === 'gfx' ? gfx : video) * fps) - s, Math.round(MIN_PIECE_S * fps));
    const src = Math.min(srcMax, Math.max(1, Math.round(want * speed)));
    if (src < 1) continue;
    const moving = Math.round(src / speed);
    const hold = kind === 'gfx' && src === srcMax ? Math.max(0, want - moving) : 0;
    const len = moving + hold;
    if (Math.abs(len - it.dur_f) <= 1) continue;
    plan.push({
      id: it.id, slot: it.slot, kind, at_f: s, cur_f: it.dur_f, new_f: len, out_f: it.src_in_f + src, hold_f: hold,
      tail_s: round2((e - wordEnd) / fps), new_tail_s: round2((s + len - wordEnd) / fps),
    });
  }
  return plan;
}

const trimsOf = (plan) => plan.map(({ id, out_f, hold_f }) => ({ id, out_f, hold_f }));

/** Try the plan on a copy. A shot the cut has no room for moves to `refused` with the reason; the rest still goes. */
function fitPlan(tl, plan) {
  const attempt = (list) => apply(tl, { op: 'trim_many', args: { trims: trimsOf(list) } });
  if (!plan.length) return { plan, refused: [], vo_moved: [] };
  try {
    return { plan, refused: [], vo_moved: attempt(plan).vo_moved ?? [] };
  } catch (e) {
    if (!e.code) throw e;
  }
  let ok = [];
  let moved = [];
  const refused = [];
  for (const p of plan) {
    try {
      moved = attempt([...ok, p]).vo_moved ?? [];
      ok = [...ok, p];
    } catch (e) {
      if (!e.code) throw e;
      refused.push({ id: p.id, slot: p.slot, code: e.code, why: e.message });
    }
  }
  return { plan: ok, refused, vo_moved: moved };
}

/**
 * Measure, plan and (apply=true) write the trims as ONE op, so one undo takes all of them back. `write(op, {baseRev})`
 * is the caller's writeOp. Returns {ok, applied, rev, gfx, video, delta_f, plan, refused, unmeasured, vo_moved}.
 */
export async function tailRule(root, tl, { apply: doApply = false, write, baseRev, ...options } = {}) {
  const rule = tailOptions(options);
  if (baseRev != null && baseRev !== tl.rev) throw fail('E_CONFLICT', `base rev ${baseRev} is stale, timeline is at rev ${tl.rev}`, { rev: tl.rev });
  const { ends, unmeasured } = speechEnds(tl, root, { measure: true });
  const { plan, refused, vo_moved } = fitPlan(tl, tailPlan(tl, ends, rule));
  const out = { ok: true, applied: false, rev: tl.rev, gfx: rule.gfx, video: rule.video, delta_f: plan.reduce((n, p) => n + p.new_f - p.cur_f, 0), plan, refused, unmeasured, vo_moved };
  if (!doApply) return out;
  if (plan.length) {
    const done = await write({ op: 'trim_many', args: { trims: trimsOf(plan) } }, { baseRev: tl.rev });
    Object.assign(out, { applied: true, rev: done.rev });
  }
  writeCache(root, { ...readCache(root), rule });
  return out;
}

/** lint `vo-tail`: shots 0.25 s or more off the rule, on episodes where it was applied (with the settings used then). */
export function tailLint(tl, { root }) {
  if (!root) return [];
  let plan;
  let rule;
  try {
    rule = readCache(root).rule;
    if (!rule) return [];
    plan = tailPlan(tl, speechEnds(tl, root).ends, rule);
  } catch {
    return []; // a damaged cache is not a finding about the cut
  }
  return plan.filter((p) => Math.abs(p.new_f - p.cur_f) >= Math.round(0.25 * tl.fps)).map((p) => ({
    rule: 'vo-tail', severity: 'info', ids: [p.id, p.slot], at_f: p.at_f,
    message: `${p.slot}: cuts ${p.tail_s.toFixed(1)} s after the last word; this episode's rule is ${(p.kind === 'gfx' ? rule.gfx : rule.video).toFixed(1)} s ${p.kind === 'gfx' ? 'on a graphic' : 'on footage'} (ai-cut tail-rule)`,
  }));
}
