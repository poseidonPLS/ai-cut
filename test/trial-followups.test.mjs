// Fixes from a two-project trial: legacy shift on ripple, captions anchored to their VO,
// view add-dub --map, ai-cut import, lint noise, import gaps. See docs/DESIGN.md "Trial follow-up fixes".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkSharedRoot, pageHash, serveEpisode, sharedRoots } from '../gfx/bake.mjs';
import * as gfx from '../lib/gfx.mjs';
import { lint } from '../lib/lint.mjs';
import { load } from '../lib/store.mjs';
import { gfxEpisode } from './_gfx.mjs';
import { applyAndInvert, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'cli.mjs');

function cli(root, args, env = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args, '--root', root], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1', ...env } });
  return { code: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
}
const ok = (r) => {
  assert.equal(r.code, 0, r.err || r.out);
  return r;
};

/** A 16-bit mono 48 kHz WAV of `seconds`. */
function writeWav(file, seconds) {
  const n = Math.round(seconds * 48000);
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(48000, 24);
  b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, b);
}

// ---- item 6: view add-dub --map -------------------------------------------------------------------------------

test('add-dub --map reads take names through a map in either direction (id map shape)', () => {
  const root = tempEpisode();
  try {
    writeWav(path.join(root, 'dub', 'zh', 'a1-1.wav'), 1.5);
    writeWav(path.join(root, 'dub', 'zh', 'a2-1x.wav'), 2); // renamed take for line a2-1
    writeWav(path.join(root, 'dub', 'zh', 'a2-1.wav'), 1); // the old take under the line's own name: the map wins
    writeWav(path.join(root, 'dub', 'zh', 'b5-3z.wav'), 1);
    // id map shape {"<line id>": "<take stem>"} plus one reversed entry and one bad entry
    fs.writeFileSync(path.join(root, 'dub', 'idmap.json'), JSON.stringify({ 'a2-1': 'a2-1x', 'b5-3z': 'b5-3', 'zz-1': 'zz-2' }));
    const r = ok(cli(root, ['view', 'add-dub', 'zh', '--lang', 'zh', '--takes-dir', 'dub/zh', '--map', 'dub/idmap.json']));
    assert.match(r.out, /3 takes/);
    assert.match(r.out, /neither is a line/);
    assert.match(r.out, /a2-1\.wav: line a2-1 takes its audio from the map/);
    const v = load(root).views.zh;
    assert.deepEqual(v.takes['a2-1'], { file: 'dub/zh/a2-1x.wav', dur_f: 48 });
    assert.deepEqual(v.takes['b5-3'], { file: 'dub/zh/b5-3z.wav', dur_f: 24 });
    assert.deepEqual(v.takes['a1-1'], { file: 'dub/zh/a1-1.wav', dur_f: 36 }, 'unmapped takes still match by name');
    // the map file must be inside the episode and be one JSON object
    fs.writeFileSync(path.join(path.dirname(root), 'outside-map.json'), '{}');
    assert.match(cli(root, ['view', 'add-dub', 'z2', '--lang', 'zh', '--takes-dir', 'dub/zh', '--map', '../outside-map.json']).err, /outside the episode/);
    fs.writeFileSync(path.join(root, 'dub', 'bad.json'), '[1]');
    assert.equal(cli(root, ['view', 'add-dub', 'z3', '--lang', 'zh', '--takes-dir', 'dub/zh', '--map', 'dub/bad.json']).code, 1);
    // view set --takes-dir honours --map too
    ok(cli(root, ['view', 'set', 'zh', '--takes-dir', 'dub/zh']));
    assert.equal(load(root).views.zh.takes['a2-1'].file, 'dub/zh/a2-1.wav', 'without the map the own-name take is used');
    ok(cli(root, ['view', 'set', 'zh', '--takes-dir', 'dub/zh', '--map', 'dub/idmap.json']));
    assert.equal(load(root).views.zh.takes['a2-1'].file, 'dub/zh/a2-1x.wav');
    fs.rmSync(path.join(path.dirname(root), 'outside-map.json'));
  } finally {
    removeDir(root);
  }
});

// ---- item 4: shared kits (gfx allow / disallow) ---------------------------------------------------------------

/** base/{ep (a gfx episode), kitsib/kit/kit.js}; ep's gx-a page links assets/kit -> base/kitsib/kit. */
function sharedLayout() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-shared-')));
  const root = gfxEpisode(path.join(base, 'ep'));
  const kit = path.join(base, 'kitsib', 'mograph', 'kit');
  fs.mkdirSync(kit, { recursive: true });
  fs.writeFileSync(path.join(kit, 'kit.js'), 'var SHARED = 1;\n');
  fs.symlinkSync(kit, path.join(root, 'mograph', 'a', 'build', 'gx-a', 'assets', 'kit'));
  return { base, root, kit };
}

test('gfx allow: a link to a sibling kit is refused with the exact command, scan lists it, allow lets it in read-only', async () => {
  const { base, root, kit } = sharedLayout();
  try {
    const page = 'mograph/a/build/gx-a/index.html';
    assert.throws(() => pageHash(root, page), (e) => e.code === 'E_FORBIDDEN' && e.message.includes(`ai-cut gfx allow "${kit}"`));
    const scan = gfx.scanRegistry(root, load(root));
    assert.equal(scan.needs_allow.length, 1);
    assert.equal(scan.needs_allow[0].dir, kit);
    assert.deepEqual(scan.needs_allow[0].slots, ['gx-a']);
    assert.equal(scan.needs_allow[0].command, `ai-cut gfx allow "${kit}" --root "${root}"`);
    assert.match(ok(cli(root, ['gfx', 'scan'])).out, /ai-cut gfx allow/);

    const r = ok(cli(root, ['gfx', 'allow', kit]));
    assert.match(r.out, /kit/);
    assert.deepEqual(gfx.loadRegistry(root).shared_roots, [kit]);
    assert.equal(gfx.scanRegistry(root, load(root)).needs_allow.length, 0, 'scan keeps shared_roots and needs nothing more');
    assert.deepEqual(gfx.loadRegistry(root).shared_roots, [kit]);
    const h1 = pageHash(root, page);
    fs.writeFileSync(path.join(kit, 'kit.js'), 'var SHARED = 2;\n');
    assert.notEqual(pageHash(root, page), h1, 'a shared file is part of the page hash');

    const server = await serveEpisode(root, { page });
    try {
      const get = await fetch(`${server.origin}/mograph/a/build/gx-a/assets/kit/kit.js`);
      assert.equal(get.status, 200);
      assert.equal(await get.text(), 'var SHARED = 2;\n');
      const put = await fetch(`${server.origin}/mograph/a/build/gx-a/assets/kit/kit.js`, { method: 'PUT', body: 'x' });
      assert.equal(put.status, 405, 'read-only');
      assert.equal(fs.readFileSync(path.join(kit, 'kit.js'), 'utf8'), 'var SHARED = 2;\n');
      const direct = await fetch(`${server.origin}/..%2Fkitsib%2Fmograph%2Fkit%2Fkit.js`);
      assert.equal(direct.status, 403, 'a shared root is only reachable through a link inside the episode');
    } finally {
      await server.close();
    }

    ok(cli(root, ['gfx', 'disallow', kit]));
    assert.equal(Object.hasOwn(gfx.loadRegistry(root), 'shared_roots'), false);
    assert.throws(() => pageHash(root, page), (e) => e.code === 'E_FORBIDDEN');
    assert.equal(cli(root, ['gfx', 'disallow', kit]).code, 1, 'not shared any more');
  } finally {
    removeDir(base);
  }
});

test('gfx allow refuses escapes: /, the folder holding the episode, the episode, a link to elsewhere, relative, missing, a file', () => {
  const { base, root, kit } = sharedLayout();
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-elsewhere-')));
  try {
    fs.symlinkSync(elsewhere, path.join(base, 'sneaky'));
    fs.writeFileSync(path.join(base, 'afile'), 'x');
    const cases = [
      ['/', 'E_FORBIDDEN'],
      [base, 'E_FORBIDDEN'],
      [path.dirname(base), 'E_FORBIDDEN'],
      [root, 'E_FORBIDDEN'],
      [path.join(root, 'mograph'), 'E_FORBIDDEN'],
      [path.join(base, 'sneaky'), 'E_FORBIDDEN'],
      [elsewhere, 'E_FORBIDDEN'],
      ['kitsib/mograph/kit', 'E_INVALID'],
      [path.join(base, 'nope'), 'E_NOT_FOUND'],
      [path.join(base, 'afile'), 'E_INVALID'],
    ];
    for (const [dir, code] of cases) assert.throws(() => checkSharedRoot(root, dir), (e) => e.code === code, `${dir} -> ${code}`);
    assert.equal(checkSharedRoot(root, kit), kit);
    // CLI: a refused folder writes nothing
    assert.equal(cli(root, ['gfx', 'allow', '/']).code, 1);
    assert.equal(cli(root, ['gfx', 'allow', path.join(base, 'sneaky')]).code, 1);
    assert.equal(gfx.loadRegistry(root)?.shared_roots, undefined);
    // a hand-edited registry entry that fails the check is ignored, never served
    const reg = gfx.loadRegistry(root) ?? { version: 1, comps: {}, unmapped: [] };
    reg.shared_roots = ['/', path.join(base, 'sneaky'), base];
    fs.writeFileSync(path.join(root, 'edit', 'gfx.json'), JSON.stringify(reg));
    assert.deepEqual(sharedRoots(root), []);
    assert.throws(() => pageHash(root, 'mograph/a/build/gx-a/index.html'), (e) => e.code === 'E_FORBIDDEN');
    // a link inside an allowed kit that leads elsewhere is still refused
    reg.shared_roots = [kit];
    fs.writeFileSync(path.join(root, 'edit', 'gfx.json'), JSON.stringify(reg));
    fs.symlinkSync(elsewhere, path.join(kit, 'out'));
    fs.writeFileSync(path.join(elsewhere, 'x.js'), '1');
    assert.throws(() => pageHash(root, 'mograph/a/build/gx-a/index.html'), (e) => e.code === 'E_FORBIDDEN' && /cannot be shared/.test(e.message));
  } finally {
    removeDir(base);
    removeDir(elsewhere);
  }
});

test('shared roots cannot be set over HTTP or MCP', async () => {
  const src = fs.readFileSync(path.join(HERE, '..', 'mcp.mjs'), 'utf8');
  assert.doesNotMatch(src, /allowShared|shared_roots/);
  const routes = fs.readFileSync(path.join(HERE, '..', 'lib', 'routes.mjs'), 'utf8');
  assert.doesNotMatch(routes, /allowShared/);
  assert.match(routes, /REGISTRY_EXPR_FIELDS = \[[^\]]*'shared_roots'/);
});

// ---- item 1: ripple keeps legacy floats, shifted ---------------------------------------------------------------

/** The fixture with legacy floats (as an import leaves them) on everything after v1_002. */
function withLegacy() {
  const tl = fixture();
  const s = (f) => f / tl.fps + 0.0001; // a legacy float that rounds to the frame, not exactly on it
  item(tl, 'v1_004').legacy = { start: s(216), dur: 81 / 24, src_in: 77 / 24, src_out: 174 / 24 };
  item(tl, 'v1_005').legacy = { start: s(297), dur: 2.5 };
  item(tl, 'g1_001').legacy = { start: s(216), dur: 81 / 24 };
  item(tl, 'cap_005').legacy = { a: s(216), z: s(297) };
  item(tl, 'vo_004').legacy = { start: s(216), dur: 2.5 };
  return tl;
}

test('ripple keeps legacy floats and shifts their times by the same frames; undo restores them byte for byte', () => {
  const tl = withLegacy();
  const out = applyAndInvert(tl, { op: 'trim', args: { id: 'v1_002', out_f: 70 } }); // 12 frames shorter
  for (const id of ['v1_004', 'v1_005', 'g1_001', 'vo_004']) {
    const it = item(out, id);
    assert.ok(it.legacy, `${id} keeps legacy`);
    assert.equal(Math.round(it.legacy.start * 24), it.start_f, `${id}: legacy start still names its frame`);
    assert.ok(Math.abs(it.legacy.start - (item(tl, id).legacy.start - 12 / 24)) < 1e-9, id);
  }
  const cap = item(out, 'cap_005');
  assert.ok(Math.abs(cap.legacy.a - (item(tl, 'cap_005').legacy.a - 0.5)) < 1e-9);
  assert.ok(Math.abs(cap.legacy.z - (item(tl, 'cap_005').legacy.z - 0.5)) < 1e-9);
  assert.equal(item(out, 'v1_004').legacy.src_in, 77 / 24, 'source times are not timeline times: untouched');
  assert.equal(item(out, 'v1_004').legacy.dur, 81 / 24);
  // undo through the store-style inverse is exact (applyAndInvert checked deepEqual); and JSON bytes match too
  const back = applyAndInvert(out, { op: 'trim', args: { id: 'v1_002', out_f: 82 } });
  for (const id of ['v1_004', 'v1_005', 'g1_001', 'cap_005', 'vo_004']) {
    for (const [k, v] of Object.entries(item(tl, id).legacy)) assert.ok(Math.abs(item(back, id).legacy[k] - v) < 1e-9, `${id}.${k} after trim back`);
  }
});

test('ripple by remove also shifts legacy; an item that does not move keeps its legacy untouched', () => {
  const tl = withLegacy();
  item(tl, 'v1_001').legacy = { start: 0, dur: 2 };
  const out = applyAndInvert(tl, { op: 'remove', args: { id: 'v1_002' } });
  assert.deepEqual(item(out, 'v1_001').legacy, { start: 0, dur: 2 });
  assert.equal(Math.round(item(out, 'v1_004').legacy.start * 24), item(out, 'v1_004').start_f);
  assert.equal(Math.round(item(out, 'g1_001').legacy.start * 24), item(out, 'g1_001').start_f);
});

// ---- item 2: captions of a narrated line stay on their VO ------------------------------------------------------

const capsOf = (tl) => tl.tracks.find((t) => t.id === 'CAP').items;
const voOf = (tl) => tl.tracks.find((t) => t.id === 'A_VO').items;
/** start_f of each caption minus the start of its line's VO item (the first one of the line). */
const offsets = (tl) => Object.fromEntries(capsOf(tl).map((c) => [c.id, c.start_f - voOf(tl).find((v) => v.line === c.line).start_f]));
function overlapsAtPos(tl) {
  const out = [];
  const caps = [...capsOf(tl)].sort((a, b) => a.start_f - b.start_f);
  for (let i = 0; i < caps.length; i++) {
    for (let j = i + 1; j < caps.length; j++) {
      if (caps[j].pos === caps[i].pos && caps[j].start_f < caps[i].start_f + caps[i].dur_f) out.push(`${caps[i].id}/${caps[j].id}`);
    }
  }
  return out;
}

test('captions keep their offset from their VO after ops that move the VO differently from the picture', () => {
  const ops = [
    { op: 'trim', args: { id: 'v1_001', out_f: 38 } },
    { op: 'trim', args: { id: 'v1_002', out_f: 40 } }, // picture 42 f shorter than a 50 f line: the next VO waits
    { op: 'set-speed', args: { id: 'v1_003', speed: 4 } },
    { op: 'reorder', args: { id: 'v1_002', before: 'v1_001' } },
    { op: 'remove', args: { id: 'v1_003' } },
    { op: 'slip', args: { id: 'v1_002', by_f: 5 } },
  ];
  let applied = 0;
  for (const op of ops) {
    const tl = fixture();
    const before = offsets(tl);
    let out;
    try {
      out = applyAndInvert(tl, op);
    } catch (e) {
      if (e.code) continue; // an op this fixture refuses is not what this test is about
      throw e;
    }
    const after = offsets(out);
    for (const c of capsOf(out)) if (voOf(out).some((v) => v.line === c.line)) assert.equal(after[c.id], before[c.id], `${op.op} ${JSON.stringify(op.args)}: ${c.id}`);
    assert.deepEqual(overlapsAtPos(out), [], `${op.op}: no caption overlaps at one position`);
    applied++;
  }
  assert.equal(applied, ops.length, 'every op applied');
});

test('a line that waits for the previous one: its captions wait with it, the previous caption is cut to make room', () => {
  const out = applyAndInvert(fixture(), { op: 'trim', args: { id: 'v1_002', out_f: 40 } });
  const vo3 = voOf(out).find((v) => v.line === 'a2-1');
  const cap4 = capsOf(out).find((c) => c.id === 'cap_004');
  assert.ok(vo3.late_f > 0, 'the VO of a2-1 waits for a1-2');
  assert.equal(cap4.start_f, vo3.start_f, 'its caption waits too (it used to follow the picture)');
  const cap3 = capsOf(out).find((c) => c.id === 'cap_003');
  assert.ok(cap3.start_f + cap3.dur_f <= cap4.start_f, 'the previous line\'s last caption ends where the waiting one starts');
  assert.ok(cap3.dur_f >= 12, 'never cut under the 12-frame floor');
});

// ---- item 10: lint noise ---------------------------------------------------------------------------------------

const KEYS = ['rule', 'severity', 'ids', 'at_f', 'message'];
const findingsOf = (tl, opts = {}) => lint(tl, opts).findings ?? lint(tl, opts);

test('lint: a VO overlap of 1-2 frames is a warning, 3 frames an error', () => {
  for (const [by, sev] of [[1, 'warn'], [2, 'warn'], [3, 'error']]) {
    const tl = fixture();
    voOf(tl).find((v) => v.id === 'vo_002').start_f = 40 - by; // vo_001 ends at 40
    const f = findingsOf(tl).filter((x) => x.rule === 'vo-overlap');
    assert.equal(f.length, 1, `${by} f`);
    assert.equal(f[0].severity, sev, `${by} f`);
    for (const k of KEYS) assert.ok(Object.hasOwn(f[0], k), k);
    assert.equal(Object.hasOwn(f[0], 'by_f'), false);
  }
});

test('lint: more than 10 waiting VO lines fold into the 10 that wait longest + one summary row', () => {
  const tl = fixture();
  const vo = tl.tracks.find((t) => t.id === 'A_VO');
  vo.items = Array.from({ length: 14 }, (_, n) => ({ id: `vo_${100 + n}`, line: `l${n}`, start_f: n * 30, dur_f: 20, gain: 1, late_f: n + 1 }));
  const f = findingsOf(tl).filter((x) => x.rule === 'vo-late');
  assert.equal(f.length, 11);
  const sum = f.find((x) => /more VO lines/.test(x.message));
  assert.deepEqual(f.filter((x) => x !== sum).map((x) => x.ids[0]).sort(), Array.from({ length: 10 }, (_, n) => `vo_${104 + n}`), 'the 10 longest waits keep a row each');
  for (const k of KEYS) assert.ok(Object.hasOwn(sum, k), k);
  assert.deepEqual(sum.ids, ['vo_103', 'l3', 'vo_102', 'l2', 'vo_101', 'l1', 'vo_100', 'l0']);
  assert.match(sum.message, /^4 more VO lines wait/);
  // 10 or fewer: one row each, as before
  vo.items = vo.items.slice(0, 10);
  assert.equal(findingsOf(tl).filter((x) => x.rule === 'vo-late').length, 10);
});

test('lint --final: unapproved shots are ONE finding listing every id', () => {
  const tl = fixture();
  const f = findingsOf(tl, { final: true }).filter((x) => x.rule === 'unapproved');
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
  assert.deepEqual([...f[0].ids].sort(), Object.keys(tl.slots).filter((s) => tl.tracks[0].items.some((i) => i.slot === s)).sort());
  for (const k of KEYS) assert.ok(Object.hasOwn(f[0], k), k);
  assert.match(f[0].message, /not approved/);
});

// ---- items 5 + 9: ai-cut import, import notes in show and lint -------------------------------------------------

test('ai-cut import runs the importer (--force passed on), prints what it could not carry; show and lint repeat it', () => {
  const root = tempEpisode();
  try {
    const fake = path.join(root, 'fake-import.mjs');
    fs.writeFileSync(fake, `import fs from 'node:fs';
const a = process.argv.slice(2); const root = a[a.indexOf('--root') + 1];
const f = root + '/edit/timeline.json'; const tl = JSON.parse(fs.readFileSync(f, 'utf8'));
tl.legacy = { ...(tl.legacy ?? {}), import_notes: [{ kind: 'music', message: 'music is mixed in edit/build_rough.py, not carried over' }], force: a.includes('--force') };
fs.writeFileSync(f, JSON.stringify(tl)); console.log('fake importer ran');`);
    const env = { AI_CUT_IMPORT_CMD: JSON.stringify([process.execPath, fake]) };
    const r = ok(cli(root, ['import', '--force'], env));
    assert.match(r.out, /fake importer ran/);
    assert.match(r.out, /not carried over \(1/);
    assert.match(r.out, /music: music is mixed in edit\/build_rough\.py/);
    assert.equal(load(root).legacy.force, true);
    const show = ok(cli(root, ['show']));
    assert.match(show.out, /build_rough\.py/);
    const gap = findingsOf(load(root)).filter((x) => x.rule === 'import-gap');
    assert.equal(gap.length, 1);
    assert.equal(gap[0].severity, 'warn');
    assert.deepEqual(gap[0].ids, []);
    assert.equal(gap[0].at_f, null);
    // an importer that fails: exit 1, nothing claimed
    fs.writeFileSync(fake, 'process.exit(3);');
    assert.equal(cli(root, ['import'], env).code, 1);
    assert.match(ok(cli(root, ['help'])).out, /import \[--force\]/);
  } finally {
    removeDir(root);
  }
});

test('a trim that cuts away an on-camera line hides its caption instead of stacking it on the next shot\'s caption', () => {
  const tl = fixture();
  // a2-1 becomes an on-camera line (no VO item): its caption follows the picture
  const vo = tl.tracks.find((t) => t.id === 'A_VO');
  vo.items = vo.items.filter((v) => v.line !== 'a2-1');
  capsOf(tl).find((c) => c.id === 'cap_004').dur_f = 90; // 120..210 inside v1_003 (120..216)
  capsOf(tl).push({ id: 'cap_009', line: 'a2-1', start_f: 168, dur_f: 40, zh: '', en: 'Later words.', en_dub: 'Later words.', pos: 'bottom', box: { h: 84, x0: 660, x1: 1259 } });
  capsOf(tl).find((c) => c.id === 'cap_004').dur_f = 48;
  capsOf(tl).sort((a, b) => a.start_f - b.start_f);
  const out = applyAndInvert(tl, { op: 'trim', args: { id: 'v1_003', out_f: 96 } }); // 96 f -> 48 f: cap_009's words are gone
  const c9 = capsOf(out).find((c) => c.id === 'cap_009');
  assert.equal(c9.dur_f, 0, 'hidden');
  assert.equal(c9.cut_f, 40, 'its frames are kept');
  assert.deepEqual(overlapsAtPos(out).filter((x) => !x.includes('cap_009')), []);
  assert.deepEqual(overlapsAtPos({ tracks: [{ id: 'CAP', items: capsOf(out).filter((c) => c.dur_f > 0) }] }), [], 'nothing shown overlaps');
});
