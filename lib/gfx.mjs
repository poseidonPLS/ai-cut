// ai-cut gfx: registry, settings schema, variants, finalize, rebake, hits (docs/DESIGN.md "P3 contract" + revisions).
// Shared by the CLI, the MCP server and the daemon routes. Never edits an episode's source files: it writes only
// edit/gfx.json (registry), edit/gfx/<slot>/<variant>.json (params) and edit/cut/gfx/ (bakes, cache).

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bake, checkSharedRoot, codeHash, hitsAt, keysFrom, outsideLinks, pageHash, regOf, schemaFor, staleSettings, writeAtomic } from '../gfx/bake.mjs';
import { assertId, fail, isId, isRelPath } from './schema.mjs';

export { writeAtomic };

export const REGISTRY = 'edit/gfx.json';
const GFX_KINDS = new Set(['MOGRAPH', 'GFX']);
const own = (o, k) => o != null && typeof o === 'object' && Object.hasOwn(o, k);
const activeTake = (obj) => (obj?.active != null && own(obj.candidates, obj.active) ? obj.candidates[obj.active] : null);

/** The slot object (own property only: "toString", "__proto__" are not slots). */
export function slotOf(tl, slot, what = 'slot') {
  assertId(slot, what);
  if (!own(tl.slots, slot)) throw fail('E_NOT_FOUND', `slot ${slot} not found`);
  return tl.slots[slot];
}
/** A candidate of a slot object (own property only). */
export function candOf(obj, cid, what = 'candidate') {
  assertId(cid, what);
  if (!own(obj?.candidates, cid)) throw fail('E_NOT_FOUND', `candidate ${cid} not found`);
  return obj.candidates[cid];
}

/** E_CONFLICT unless the timeline is still at baseRev (when given): checked before any bake. */
export function checkBaseRev(tl, baseRev) {
  if (baseRev == null) return;
  if (!Number.isInteger(baseRev) || baseRev < 0) throw fail('E_INVALID', `base_rev must be a whole number, got ${JSON.stringify(baseRev)}`);
  if (tl.rev !== baseRev) throw fail('E_CONFLICT', `base rev ${baseRev} is stale, timeline is at rev ${tl.rev}`, { rev: tl.rev });
}
const MAX_TEXT = 500;
const COLOR_RE = /^(#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(rgb|rgba|hsl|hsla)\([^()]{1,60}\)|[a-z]{3,20})$/i;

const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const inside = (root, rel) => {
  if (!isRelPath(rel)) return false;
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(path.join(realRoot, rel));
    return (real === realRoot || real.startsWith(realRoot + path.sep)) && fs.statSync(real).isFile();
  } catch {
    return false;
  }
};

// ---- registry ----

export const loadRegistry = (root) => readJson(path.join(root, REGISTRY), null);
export function saveRegistry(root, reg) {
  writeAtomic(path.join(root, REGISTRY), JSON.stringify(reg, null, 1) + '\n');
}

/** The registry entry of a slot (E_NOT_FOUND with the reason scan gave when it is unmapped). */
export function compOf(root, slot) {
  const reg = loadRegistry(root);
  if (!reg) throw fail('E_NOT_FOUND', `no ${REGISTRY}: run ai-cut gfx scan first`);
  const comp = own(reg.comps, slot) ? reg.comps[slot] : null;
  if (!comp) {
    const why = reg.unmapped?.find((u) => u.slot === slot)?.why;
    throw fail('E_NOT_FOUND', `${slot} has no graphics page${why ? `: ${why}` : ' in edit/gfx.json (ai-cut gfx scan, or gfx register)'}`);
  }
  if (!isRelPath(comp.page)) throw fail('E_INVALID', `${slot}: registry page is not a safe relative path`);
  return comp;
}

function probeFps(abs) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=r_frame_rate', '-of', 'csv=p=0', abs], { encoding: 'utf8', timeout: 15_000 });
  const m = /^(\d+)\/(\d+)/.exec((r.stdout ?? '').trim());
  return m && Number(m[2]) ? Math.round((Number(m[1]) / Number(m[2])) * 1000) / 1000 : null;
}

function pageFacts(root, pageRel) {
  const html = fs.readFileSync(path.join(root, pageRel), 'utf8');
  const fps = /data-fps="([\d.]+)"/.exec(html)?.[1];
  const dur = /data-duration="([\d.]+)"/.exec(html)?.[1] ?? /(?:SCENE_DUR|DUR)\s*=\s*([\d.]+)/.exec(html)?.[1];
  return { fps: fps ? Number(fps) : null, duration_s: dur ? Number(dur) : null };
}

/**
 * Kit folders that hold built pages: mograph/<kit>/build/<id>/index.html. A kit kept straight in mograph/
 * (mograph/build/<id>/index.html) is the kit '' and comes first.
 */
function kitDirs(root) {
  try {
    const sub = fs.readdirSync(path.join(root, 'mograph'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'build' && fs.existsSync(path.join(root, 'mograph', e.name, 'build')))
      .map((e) => e.name).sort();
    return fs.existsSync(path.join(root, 'mograph', 'build')) ? ['', ...sub] : sub;
  } catch {
    return [];
  }
}

/** The kit's folder: mograph/<kit>, or mograph itself for the kit ''. */
const kitBase = (kit) => (kit ? `mograph/${kit}` : 'mograph');

/** Ids a take file may be built under: its stem, the stem without -vN / -draft / -final, the slot id. */
function idsFor(slotId, file) {
  const stem = path.posix.basename(file).replace(/\.[^.]+$/, '');
  return [...new Set([stem, stem.replace(/-(v\d+|draft|final|raw)$/i, ''), slotId])].filter(isId);
}

/**
 * The scene source of a built page: <kit>/scenes/<id>.js or s<id>.js, <kit>/s<id>.js next to the
 * build folder (mograph/scenes/sb0-3.js), with dots as dashes (0.1e -> s0-1e.js);
 * else scene.js inside the build folder.
 */
function sourceFor(root, kit, id, page) {
  const names = [...new Set([id, `s${id}`, `s${id.replace(/\./g, '-')}`])];
  for (const dir of [`${kitBase(kit)}/scenes`, kitBase(kit)]) for (const name of names) for (const ext of ['js', 'mjs']) {
    const rel = `${dir}/${name}.${ext}`;
    if (inside(root, rel)) return rel;
  }
  const local = path.posix.join(path.posix.dirname(page), 'scene.js');
  return inside(root, local) ? local : null;
}

/**
 * Map every slot whose takes are graphics (kind MOGRAPH or GFX) to a built page; write edit/gfx.json atomically.
 * Entries added with `gfx register` are kept. Returns {comps, unmapped, mapped_n, unmapped_n}.
 */
export function scanRegistry(root, tl) {
  const old = loadRegistry(root);
  const kits = kitDirs(root);
  const comps = {};
  const unmapped = [];
  for (const [slotId, slot] of Object.entries(tl.slots)) {
    const takes = Object.entries(slot.candidates ?? {}).filter(([, c]) => GFX_KINDS.has(c.kind) && c.provenance?.engine !== 'gfx');
    if (!takes.length) continue;
    if (own(old?.comps, slotId) && old.comps[slotId]?.from === 'register') {
      comps[slotId] = old.comps[slotId];
      continue;
    }
    const active = takes.find(([cid]) => cid === slot.active) ?? takes[0];
    const file = active[1].file;
    const found = [];
    for (const id of idsFor(slotId, file)) {
      for (const kit of kits) {
        const page = `${kitBase(kit)}/build/${id}/index.html`;
        if (inside(root, page) && !found.some((f) => f.page === page)) found.push({ kit, id, page });
      }
      if (found.length) break;
    }
    if (found.length !== 1) {
      const looked = kits.length ? `${kits.map(kitBase).join(' | ')} -> build/{${idsFor(slotId, file).join(',')}}/index.html` : 'no mograph/<kit>/build or mograph/build folders';
      let why = found.length ? `${found.length} pages match (${found.map((f) => f.page).join(', ')}): register one` : `no built page (looked for ${looked})`;
      if (!found.length && slot.medium === '3D') why += '; 3D scenes (gfx3d) are not in P3';
      unmapped.push({ slot: slotId, file, medium: slot.medium ?? null, why });
      continue;
    }
    const { kit, id, page } = found[0];
    const facts = pageFacts(root, page);
    comps[slotId] = {
      page, source: sourceFor(root, kit, id, page), kit,
      fps: facts.fps ?? (inside(root, file) ? probeFps(path.join(root, file)) : null),
      duration_s: facts.duration_s, take: file, from: 'scan',
    };
  }
  for (const [slotId, c] of Object.entries(old?.comps ?? {})) if (c?.from === 'register' && !own(comps, slotId) && own(tl.slots, slotId)) comps[slotId] = c;
  const reg = { version: 1, scanned_at: new Date().toISOString(), comps, unmapped };
  if (Array.isArray(old?.shared_roots) && old.shared_roots.length) reg.shared_roots = old.shared_roots; // set only by gfx allow
  saveRegistry(root, reg);
  return { ...reg, mapped_n: Object.keys(comps).length, unmapped_n: unmapped.length, ...sharedNeeds(root, comps) };
}

/**
 * Links of mapped pages that point outside the episode and outside its shared roots, grouped by the folder that would
 * have to be shared: {needs_allow: [{dir, slots, links, command}], cannot_allow: [{slot, link, target}]}.
 */
export function sharedNeeds(root, comps) {
  const byDir = new Map();
  const cannot = [];
  for (const [slot, comp] of Object.entries(comps)) {
    let links;
    try {
      links = outsideLinks(root, comp.page);
    } catch {
      continue; // page gone: reported elsewhere
    }
    for (const l of links) {
      if (!l.allow) {
        if (cannot.length < 50) cannot.push({ slot, link: l.link, target: l.target });
        continue;
      }
      const e = byDir.get(l.allow) ?? { dir: l.allow, slots: [], links: 0, command: `ai-cut gfx allow "${l.allow}" --root "${root}"` };
      if (!e.slots.includes(slot)) e.slots.push(slot);
      e.links++;
      byDir.set(l.allow, e);
    }
  }
  return { needs_allow: [...byDir.values()], cannot_allow: cannot };
}

/**
 * Trial follow-up (7 Dec 2026): share a sibling episode's kit folder with this episode's graphics pages, read-only.
 * CLI only (ai-cut gfx allow / disallow), never a daemon route or an MCP tool. Stores the folder's real path.
 */
export function allowShared(root, dir) {
  const real = checkSharedRoot(root, dir);
  const reg = loadRegistry(root) ?? { version: 1, comps: {}, unmapped: [] };
  const list = Array.isArray(reg.shared_roots) ? reg.shared_roots.filter((d) => typeof d === 'string') : [];
  const added = !list.includes(real);
  if (added) list.push(real);
  reg.shared_roots = list.sort();
  saveRegistry(root, reg);
  return { shared_roots: reg.shared_roots, added, dir: real };
}

/** Stop sharing a folder (given as stored, or any path that resolves to it). */
export function disallowShared(root, dir) {
  const reg = loadRegistry(root);
  const list = Array.isArray(reg?.shared_roots) ? reg.shared_roots : [];
  let real = null;
  try {
    real = fs.realpathSync(dir);
  } catch {
    /* gone: match the stored string */
  }
  const keep = list.filter((d) => d !== dir && d !== real);
  if (keep.length === list.length) throw fail('E_NOT_FOUND', `${dir} is not a shared root of this episode (shared: ${list.length ? list.join(', ') : 'none'})`);
  if (keep.length) reg.shared_roots = keep;
  else delete reg.shared_roots;
  saveRegistry(root, reg);
  return { shared_roots: keep, removed: real ?? dir };
}

/**
 * Add or replace one registry entry by hand (kept by later scans). render / ready / duration_expr are JS run inside
 * the comp page: CLI only (`ai-cut gfx register`), never settable through a daemon route or an MCP tool.
 */
export function registerComp(root, tl, slot, { page, source = null, kit = null, fps = null, duration_s = null, render = null, ready = null, duration_expr = null }) {
  slotOf(tl, slot);
  if (fps != null && !(Number.isFinite(fps) && fps > 0 && fps <= 120)) throw fail('E_INVALID', `--fps must be a number from 1 to 120, got ${fps}`);
  if (!inside(root, page)) throw fail('E_INVALID', `page ${JSON.stringify(page)} is not a file inside the episode`);
  if (source != null && !inside(root, source)) throw fail('E_INVALID', `source ${JSON.stringify(source)} is not a file inside the episode`);
  for (const [k, v] of Object.entries({ render, ready, duration_expr })) if (v != null && (typeof v !== 'string' || v.length > 500)) throw fail('E_INVALID', `${k} must be a short JS expression`);
  const reg = loadRegistry(root) ?? { version: 1, comps: {}, unmapped: [] };
  const facts = pageFacts(root, page);
  reg.comps[slot] = { page, source, kit, fps: fps ?? facts.fps, duration_s: duration_s ?? facts.duration_s, render, ready, duration_expr, from: 'register' };
  reg.unmapped = (reg.unmapped ?? []).filter((u) => u.slot !== slot);
  saveRegistry(root, reg);
  return reg.comps[slot];
}

// ---- schema (cached per page hash + shim/harness hash, on disk and in memory) ----

const schemaMem = new Map();
/** Cache key of a comp's schema: page files, shim + harness, and the registry's own expressions. */
export function schemaKey(root, comp, ph = pageHash(root, comp.page)) {
  const reg = regOf(comp);
  return reg ? `${ph}-${codeHash()}-${crypto.createHash('sha256').update(JSON.stringify(reg)).digest('hex').slice(0, 12)}` : `${ph}-${codeHash()}`;
}
export async function getSchema(pool, root, comp, { signal = null } = {}) {
  const ph = pageHash(root, comp.page);
  const key = schemaKey(root, comp, ph);
  if (schemaMem.has(key)) return { schema: schemaMem.get(key), page_hash: ph, cached: true };
  const file = path.join(root, 'edit', 'cut', 'gfx', 'schema', `${key}.json`);
  const disk = readJson(file);
  if (Array.isArray(disk?.schema)) {
    schemaMem.set(key, disk.schema);
    return { schema: disk.schema, page_hash: ph, cached: true };
  }
  const { schema } = await schemaFor(pool, root, comp, { signal });
  writeAtomic(file, JSON.stringify({ page: comp.page, page_hash: ph, code: codeHash(), schema }, null, 1) + '\n');
  schemaMem.set(key, schema);
  return { schema, page_hash: ph, cached: false };
}

// ---- settings ----

const MAX_SETTINGS = 500;

/** Read a params file (relative to root): its settings, shape-checked (E_INVALID naming the file and the key). */
export function readParamsFile(root, rel, what = 'params file') {
  if (!isRelPath(rel)) throw fail('E_INVALID', `${what} must be a relative path inside the episode, got ${JSON.stringify(rel)}`);
  if (!inside(root, rel)) throw fail('E_NOT_FOUND', `${what} ${rel} is missing (or not a file inside the episode)`);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  } catch (e) {
    throw fail('E_INVALID', `${rel}: not readable JSON (${e.message})`);
  }
  if (!Array.isArray(data?.settings)) throw fail('E_INVALID', `${rel}: has no settings list`);
  if (data.settings.length > MAX_SETTINGS) throw fail('E_INVALID', `${rel}: more than ${MAX_SETTINGS} settings`);
  data.settings.forEach((s, i) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw fail('E_INVALID', `${rel}: settings[${i}] must be an object {key, default, value}`);
    if (typeof s.key !== 'string' || !/^[A-Za-z0-9_.@:-]{1,120}$/.test(s.key)) throw fail('E_INVALID', `${rel}: settings[${i}].key is not a setting key: ${JSON.stringify(s.key)}`);
    if (s.key.startsWith('text.') && (typeof s.default !== 'string' || s.default.length > 2000)) throw fail('E_INVALID', `${rel}: ${s.key}: default must be the original text`);
    if (!('value' in s)) throw fail('E_INVALID', `${rel}: ${s.key}: no value`);
  });
  return data.settings;
}

/** Settings of a candidate (its params file), [] for a take that is not a gfx variant. */
export function settingsOf(root, cand) {
  const pf = cand?.provenance?.params_file;
  if (!pf) return [];
  return readParamsFile(root, pf);
}

/**
 * Settings loaded from a file, checked like --set (type, length, colour format) against the schema: [{key, default,
 * value}] with the schema's current key for every text. Stale defaults fail with E_STALE, bad values with E_INVALID;
 * both name the file and the key.
 */
export function checkSettings(settings, schema, file) {
  const stale = staleSettings(settings, schema);
  if (stale.length) throw fail('E_STALE', `${file}: stale setting ${stale.map((s) => `${s.key} (${s.why})`).join('; ')}`);
  const byKey = new Map(schema.map((e) => [e.key, e]));
  return settings.map((s) => {
    const entry = s.key.startsWith('text.') ? schema.find((e) => e.type === 'text' && e.default === s.default) : byKey.get(s.key);
    try {
      return { key: entry.key, default: entry.default, value: checkValue(entry, s.value) };
    } catch (e) {
      throw fail('E_INVALID', `${file}: ${s.key}: ${e.message.replace(`${entry.key}: `, '').replace(`${entry.key} `, '')}`);
    }
  });
}

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
/** Up to 5 schema keys close to `key` (edit distance, or one contains the other's last part). */
export function nearKeys(key, schema) {
  const k = key.toLowerCase();
  const tail = k.split('.').filter(Boolean).at(-1) ?? k;
  return schema
    .map((e) => ({ key: e.key, d: lev(k, e.key.toLowerCase()) - (e.key.toLowerCase().includes(tail) || (e.default != null && String(e.default).toLowerCase().includes(tail)) ? 10 : 0) }))
    .filter((x) => x.d <= Math.max(3, Math.floor(k.length / 2)))
    .sort((a, b) => a.d - b.d)
    .slice(0, 5)
    .map((x) => x.key);
}

/** Check one value against its schema entry; returns the value to store. */
export function checkValue(entry, value) {
  if (entry.type === 'text') {
    if (typeof value !== 'string') throw fail('E_INVALID', `${entry.key} needs text`);
    if (value.length > MAX_TEXT) throw fail('E_INVALID', `${entry.key}: text over ${MAX_TEXT} characters`);
    return value;
  }
  if (entry.type === 'color') {
    const v = String(value).trim();
    if (!COLOR_RE.test(v)) throw fail('E_INVALID', `${entry.key}: ${JSON.stringify(value)} is not a colour (#rrggbb, rgb(), hsl() or a name)`);
    return v;
  }
  if (entry.type === 'number') {
    const v = Number(value);
    if (!Number.isFinite(v)) throw fail('E_INVALID', `${entry.key} needs a number`);
    if (entry.min != null && v < entry.min) throw fail('E_INVALID', `${entry.key}: ${v} is below ${entry.min}`);
    if (entry.max != null && v > entry.max) throw fail('E_INVALID', `${entry.key}: ${v} is above ${entry.max}`);
    return v;
  }
  return value;
}

/** "key=value" strings (CLI) or {key: value} / [[k, v]] / [{key, value}] -> [[key, value]]. */
export function parseSets(set) {
  if (set == null) return [];
  if (typeof set === 'string') set = [set];
  if (Array.isArray(set)) {
    return set.map((s) => {
      if (Array.isArray(s)) return [String(s[0]), s[1]];
      if (s && typeof s === 'object') return [String(s.key), s.value];
      const str = String(s);
      const i = str.indexOf('=');
      if (i <= 0) throw fail('E_INVALID', `--set wants key=value, got ${JSON.stringify(str)}`);
      return [str.slice(0, i), str.slice(i + 1)];
    });
  }
  if (typeof set === 'object') return Object.entries(set);
  throw fail('E_INVALID', 'set must be key=value pairs');
}

/** Settings from --from candidates (in order) then --set, each checked against the schema. */
/** The --from candidates of a slot, checked before any Chrome work: [[cid, cand]]. */
export function fromCands(slotObj, from = []) {
  if (!Array.isArray(from)) from = [from];
  return from.map((cid) => {
    const cand = candOf(slotObj, cid, '--from');
    if (cand.provenance?.engine !== 'gfx') throw fail('E_INVALID', `candidate ${cid} is not a graphics variant (no settings to start from)`);
    return [cid, cand];
  });
}

export function mergeSettings(root, slotObj, schema, { from = [], set = [] } = {}) {
  const byKey = new Map(schema.map((e) => [e.key, e]));
  const merged = new Map();
  for (const [cid, cand] of fromCands(slotObj, from)) {
    const file = `--from ${cid} (${cand.provenance.params_file})`;
    for (const s of checkSettings(settingsOf(root, cand), schema, file)) merged.set(s.key, s);
  }
  for (const [key, value] of parseSets(set)) {
    const entry = byKey.get(key);
    if (!entry) {
      const near = nearKeys(key, schema);
      throw fail('E_INVALID', `unknown setting ${key}${near.length ? `; did you mean: ${near.join(', ')}` : ''} (ai-cut gfx info lists them)`, { near });
    }
    merged.set(key, { key, default: entry.default, value: checkValue(entry, value) });
  }
  return [...merged.values()];
}

// ---- takes ----

export const isGfxTake = (cand) => cand?.provenance?.engine === 'gfx';

/** The V1 item that places `slot` (the one holding atF when given). */
function itemFor(tl, slot, atF = null) {
  const items = (tl.tracks.find((t) => t.id === 'V1')?.items ?? []).filter((i) => i.slot === slot);
  if (!items.length) throw fail('E_NOT_FOUND', `${slot} is not on V1`);
  if (atF == null) return items[0];
  const hit = items.find((i) => atF >= i.start_f && atF < i.start_f + i.dur_f);
  if (!hit) throw fail('E_INVALID', `frame ${atF} is not inside ${slot} (${items.map((i) => `${i.start_f}..${i.start_f + i.dur_f - 1}`).join(', ')})`);
  return hit;
}

/** Comp time (s) of timeline frame atF on V1 item `it` (src_in, speed; frozen frames hold the out point). */
export function compTime(tl, it, atF) {
  const srcF = Math.min(it.src_in_f + (atF - it.start_f) * (it.speed ?? 1), it.src_out_f);
  return Math.max(0, srcF / tl.fps);
}

const currentHashes = new Map(); // page -> {t, hash}: lint asks often; 2 s is plenty
function currentPageHash(root, page) {
  const k = `${root}\0${page}`;
  const hit = currentHashes.get(k);
  if (hit && Date.now() - hit.t < 2000) return hit.hash;
  let hash = null;
  try {
    hash = pageHash(root, page);
  } catch {
    hash = null;
  }
  currentHashes.set(k, { t: Date.now(), hash });
  return hash;
}

/** gfx takes whose page changed since they were baked: [{slot, cand, page_hash, now}]. */
export function staleTakes(root, tl) {
  const reg = loadRegistry(root);
  const out = [];
  for (const [slot, obj] of Object.entries(tl.slots)) {
    for (const [cid, cand] of Object.entries(obj.candidates ?? {})) {
      if (!isGfxTake(cand) || !cand.provenance.page_hash) continue;
      const page = own(reg?.comps, slot) ? reg.comps[slot]?.page : null;
      if (!page) continue;
      const now = currentPageHash(root, page);
      if (now && now !== cand.provenance.page_hash) out.push({ slot, cand: cid, page_hash: cand.provenance.page_hash, now });
    }
  }
  return out;
}

/**
 * Why a slot that exists has no graphics page, in a few plain words (null when it has one). gfx info answers with
 * {mapped: false, why} for these instead of an error; an unknown slot id is still E_NOT_FOUND.
 */
export function unmappedWhy(root, tl, slot) {
  const obj = slotOf(tl, slot);
  const reg = loadRegistry(root);
  if (reg && own(reg.comps, slot)) return null;
  const takes = Object.values(obj.candidates ?? {});
  if (obj.medium === '3D' || takes.some((c) => c?.kind === '3D')) return '3D scene: graphics settings do not cover three.js yet';
  if (!takes.some((c) => GFX_KINDS.has(c?.kind))) return 'not a code-made graphic (no MOGRAPH or GFX take)';
  if (!reg) return 'graphics pages not scanned yet: run ai-cut gfx scan';
  const u = (reg.unmapped ?? []).find((x) => x.slot === slot);
  if (u) return /pages match/.test(u.why) ? 'more than one graphics page matches: register one with ai-cut gfx register' : 'no built graphics page found for this shot';
  return 'not in the graphics registry: run ai-cut gfx scan again';
}

/** gfx info: the comp, its settings (values of `cand`, else the active take), variants and takes. */
export async function info(pool, root, tl, slot, { cand = null, signal = null } = {}) {
  const obj = slotOf(tl, slot);
  if (cand != null) candOf(obj, cand);
  const unmapped = unmappedWhy(root, tl, slot);
  if (unmapped) return { ok: true, slot, mapped: false, why: unmapped, active: obj.active ?? null, locked: Boolean(obj.locked) };
  const comp = compOf(root, slot);
  const cid = cand ?? obj.active;
  const take = cid != null && own(obj.candidates, cid) ? obj.candidates[cid] : null;
  const { schema, page_hash: ph, cached } = await getSchema(pool, root, comp, { signal });
  const settings = isGfxTake(take) ? settingsOf(root, take) : [];
  const valued = schema.map((e) => {
    const s = e.type === 'text' ? settings.find((x) => x.key.startsWith('text.') && x.default === e.default) : settings.find((x) => x.key === e.key);
    return { ...e, value: s ? s.value : e.default, changed: Boolean(s) && s.value !== e.default };
  });
  const dir = path.join(root, 'edit', 'gfx', slot);
  const variants = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => {
      const v = readJson(path.join(dir, f), {});
      return { name: f.replace(/\.json$/, ''), params_file: `edit/gfx/${slot}/${f}`, from: v.from ?? null, settings: v.settings ?? [], page_hash: v.page_hash ?? null };
    })
    : [];
  const takes = Object.entries(obj.candidates ?? {}).map(([id, c]) => ({
    cand: id, kind: c.kind, file: c.file, active: id === obj.active, gfx: isGfxTake(c),
    draft: c.provenance?.draft === true, params_file: c.provenance?.params_file ?? null,
    page_hash: c.provenance?.page_hash ?? null, stale: isGfxTake(c) && c.provenance.page_hash != null && c.provenance.page_hash !== ph,
  }));
  const act = activeTake(obj);
  return {
    slot, mapped: true, cand: cid, comp, page_hash: ph, schema_cached: cached, schema: valued, variants, takes,
    active: obj.active, active_draft: act?.provenance?.draft === true, locked: Boolean(obj.locked),
  };
}

function nextVariantNumber(root, slot) {
  const dir = path.join(root, 'edit', 'gfx', slot);
  const used = fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => /^v(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number) : [];
  return Math.max(0, ...used) + 1;
}
const nextCandId = (obj) => `c${Math.max(0, ...Object.keys(obj.candidates ?? {}).map((c) => Number(/^c(\d+)$/.exec(c)?.[1] ?? 0))) + 1}`;

/**
 * Reserve a variant's params file with an exclusive create, so two variants never share one: an explicit name that
 * exists fails; an automatic vN moves on to v(N+1) while the name is taken. Returns {name, rel, abs}.
 */
export function reserveVariant(root, slot, name, body, { startAt = null } = {}) {
  const dir = path.join(root, 'edit', 'gfx', slot);
  fs.mkdirSync(dir, { recursive: true });
  let n = startAt ?? nextVariantNumber(root, slot);
  for (let tries = 0; tries < 1000; tries++, n++) {
    const vname = name ?? `v${n}`;
    const rel = `edit/gfx/${slot}/${vname}.json`;
    const abs = path.join(root, rel);
    try {
      fs.writeFileSync(abs, body(vname), { flag: 'wx' });
      return { name: vname, rel, abs };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (name != null) throw fail('E_INVALID', `variant ${vname} already exists for ${slot} (${rel})`);
    }
  }
  throw fail('E_BUSY', `no free variant name for ${slot}`);
}

/** Add a take, retrying the candidate id once when another writer took it meanwhile. */
async function addTake(write, load, slot, args) {
  let id = nextCandId(load().slots[slot]);
  try {
    return { id, done: await write({ op: 'add-candidate', args: args(id) }) };
  } catch (e) {
    if (e.code !== 'E_INVALID' || !/already exists/.test(e.message)) throw e;
    id = nextCandId(load().slots[slot]); // someone added a take meanwhile
    return { id, done: await write({ op: 'add-candidate', args: args(id) }) };
  }
}

/**
 * gfx variant: settings (--from merged in order, then --set) -> params file -> draft bake -> add-candidate.
 * write(op) applies one op (daemon / lockfile / commitAsync) and returns {rev, ...}. baseRev (optional): E_CONFLICT
 * before any bake when the timeline moved on. Returns {slot, candidate, file, ...}.
 */
export async function variant(pool, root, { slot, set = [], from = [], name = null, write, load, log, actor, baseRev = null, signal = null }) {
  const tl0 = load();
  checkBaseRev(tl0, baseRev);
  const obj = slotOf(tl0, slot);
  if (name != null) assertId(name, '--name');
  fromCands(obj, from);
  const comp = compOf(root, slot);
  const { schema } = await getSchema(pool, root, comp, { signal });
  const settings = mergeSettings(root, obj, schema, { from, set });
  if (!settings.length) throw fail('E_INVALID', 'a variant needs at least one --set (or a --from take with settings)');
  const fromList = Array.isArray(from) ? from : [from];
  const ph = pageHash(root, comp.page);
  const reserved = reserveVariant(root, slot, name, (vname) => JSON.stringify({ slot, name: vname, from: fromList.length ? fromList : null, settings, page_hash: ph, page: comp.page, created_at: new Date().toISOString(), actor: actor ?? null }, null, 1) + '\n');
  try {
    const baked = await bake({ pool, root, slot, comp, settings, mode: 'draft', tlFps: tl0.fps, schema, log, signal });
    const { id, done } = await addTake(write, load, slot, (cid) => ({
      slot, id: cid, file: baked.file, kind: 'GFX', dur_f: baked.dur_f, has_audio: false,
      provenance: { engine: 'gfx', params_file: reserved.rel, draft: true, from: fromList.length ? fromList : null, page_hash: baked.page_hash, variant: reserved.name, licence: 'own-generated', credit: null },
    }));
    return { ok: true, slot, candidate: id, variant: reserved.name, params_file: reserved.rel, file: baked.file, dur_f: baked.dur_f, cached: baked.cached, bake_ms: baked.ms, settings, rev: done.rev };
  } catch (e) {
    fs.rmSync(reserved.abs, { force: true }); // no take points at it
    throw e;
  }
}

/**
 * gfx finalize: full-quality bake of the active draft take of each V1 slot (or of `slot`; `cand` names one take).
 * Before each bake the take must still be a draft. After it, the bake is written to the take that was baked even if
 * the slot's active take changed meanwhile (reported as active_changed); without an explicit cand the now-active draft
 * is finalized too. baseRev (optional): E_CONFLICT before any bake.
 */
export async function finalize(pool, root, { slot = null, cand = null, write, load, log, baseRev = null, signal = null }) {
  const tl = load();
  checkBaseRev(tl, baseRev);
  const v1Slots = [...new Set((tl.tracks.find((t) => t.id === 'V1')?.items ?? []).map((i) => i.slot))];
  if (cand != null && slot == null) throw fail('E_INVALID', 'finalize --cand needs a slot');
  let targets;
  if (slot != null) {
    const obj = slotOf(tl, slot);
    const cid = cand ?? obj.active;
    const take = cand != null ? candOf(obj, cand) : activeTake(obj);
    if (take?.provenance?.draft !== true) throw fail('E_INVALID', `${slot}: ${cand != null ? 'take' : 'the active take'} ${cid} is not a draft: nothing to finalize`);
    targets = [slot];
  } else {
    targets = v1Slots.filter((s) => own(tl.slots, s) && activeTake(tl.slots[s])?.provenance?.draft === true);
  }
  const out = [];
  const skipped = [];
  for (const s of targets) {
    const done = new Set();
    let explicit = cand;
    for (let round = 0; round < 8; round++) {
      const obj = slotOf(load(), s);
      const cid = explicit ?? obj.active;
      if (cid == null || done.has(cid)) break;
      const take = own(obj.candidates, cid) ? obj.candidates[cid] : null;
      if (take?.provenance?.draft !== true) {
        if (round === 0) skipped.push({ slot: s, candidate: cid, why: take ? 'no longer a draft' : 'take gone' });
        break;
      }
      done.add(cid);
      const comp = compOf(root, s);
      const { schema } = await getSchema(pool, root, comp, { signal });
      const settings = checkSettings(settingsOf(root, take), schema, take.provenance.params_file ?? cid);
      const baked = await bake({ pool, root, slot: s, comp, settings, mode: 'final', size: tl.size, tlFps: tl.fps, schema, log, signal });
      const now = slotOf(load(), s);
      const still = own(now.candidates, cid) ? now.candidates[cid] : null;
      if (still?.provenance?.draft !== true) {
        skipped.push({ slot: s, candidate: cid, why: still ? 'finalized or changed during the bake' : 'take removed during the bake' });
        break;
      }
      const w = await write({ op: 'finalize-candidate', args: { slot: s, candidate: cid, file: baked.file, ...(baked.dur_f ? { dur_f: baked.dur_f } : {}), page_hash: baked.page_hash } });
      const activeChanged = now.active !== cid;
      out.push({ slot: s, candidate: cid, file: baked.file, frames: baked.frames, fps: baked.fps, size: baked.size, dur_f: baked.dur_f, cached: baked.cached, bake_ms: baked.ms, rev: w.rev, active_changed: activeChanged, ...(activeChanged ? { active: now.active } : {}) });
      if (explicit != null || !activeChanged) break;
      explicit = null; // the slot now plays another take: finalize it too when it is a draft
    }
  }
  return { ok: true, finalized: out, ...(skipped.length ? { skipped } : {}) };
}

/** gfx rebake: every gfx take of `slot` whose page changed is baked again (same settings, same mode) as a new take. */
export async function rebake(pool, root, { slot, write, load, log, baseRev = null, signal = null }) {
  const tl = load();
  checkBaseRev(tl, baseRev);
  const obj = slotOf(tl, slot);
  const comp = compOf(root, slot);
  const ph = pageHash(root, comp.page);
  const stale = Object.entries(obj.candidates ?? {}).filter(([, c]) => isGfxTake(c) && c.provenance.page_hash && c.provenance.page_hash !== ph);
  if (!stale.length) return { ok: true, slot, rebaked: [], note: 'no take is stale' };
  const { schema } = await getSchema(pool, root, comp, { signal });
  const out = [];
  for (const [cid, cand] of stale) {
    const settings = checkSettings(settingsOf(root, cand), schema, `${slot} ${cid} (${cand.provenance.params_file}): make a new variant`);
    const mode = cand.provenance.draft === false ? 'final' : 'draft';
    const baked = await bake({ pool, root, slot, comp, settings, mode, tlFps: tl.fps, ...(mode === 'final' ? { size: tl.size } : {}), schema, log, signal });
    const { id, done } = await addTake(write, load, slot, (nid) => ({
      slot, id: nid, file: baked.file, kind: 'GFX', dur_f: baked.dur_f, has_audio: false, provenance: { ...cand.provenance, draft: mode === 'draft', page_hash: baked.page_hash, rebake_of: cid },
    }));
    out.push({ from: cid, candidate: id, file: baked.file, mode, rev: done.rev });
  }
  return { ok: true, slot, rebaked: out };
}

/** gfx bake: one bake of a slot's page with a params file (or none), no timeline change. */
export async function bakeOnly(pool, root, tl, { slot, paramsFile = null, final = false, log, signal = null }) {
  slotOf(tl, slot);
  const comp = compOf(root, slot);
  const raw = paramsFile ? readParamsFile(root, paramsFile, '--params') : [];
  const { schema } = await getSchema(pool, root, comp, { signal });
  const settings = paramsFile ? checkSettings(raw, schema, paramsFile) : [];
  return bake({ pool, root, slot, comp, settings, mode: final ? 'final' : 'draft', tlFps: tl.fps, ...(final ? { size: tl.size } : {}), schema, log, signal });
}

/** gfx hits: what is under each part of timeline frame atF (the take `cand`, else the active one). */
export async function hits(pool, root, tl, { slot, atF, cand = null, signal = null }) {
  const obj = slotOf(tl, slot);
  if (!Number.isInteger(atF) || atF < 0) throw fail('E_INVALID', 'at_f must be a whole frame number');
  const cid = cand ?? obj.active;
  const take = candOf(obj, cid);
  const it = itemFor(tl, slot, atF);
  const comp = compOf(root, slot);
  const { schema } = await getSchema(pool, root, comp, { signal });
  const settings = isGfxTake(take) ? checkSettings(settingsOf(root, take), schema, take.provenance.params_file) : [];
  const t = compTime(tl, it, atF);
  const r = await hitsAt(pool, root, comp, t, { settings, keys: keysFrom(schema), signal });
  return { slot, cand: cid, item: it.id, at_f: atF, t: Math.round(r.t * 1000) / 1000, hits: r.hits };
}
