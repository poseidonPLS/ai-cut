// reorder op + the P2 review fixes (queue quoting, history speed, diff wording, lint rules, changed ids).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { changedSince, diff, diffRevs } from '../lib/diff.mjs';
import { defaultFrom, timelineAt, timelinePair } from '../lib/history.mjs';
import { flaggedTargets, lint } from '../lib/lint.mjs';
import { apply } from '../lib/ops.mjs';
import { counts, endOf } from '../lib/query.mjs';
import { redoQueue } from '../lib/queue.mjs';
import { createCutRoutes } from '../lib/routes.mjs';
import { commit, load, paths, readLog, redo, undo } from '../lib/store.mjs';
import { FIXTURE, applyAndInvert, codeOf, fixture, item, removeDir, tempEpisode } from './_helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'cli.mjs');
const FAKE = path.join(HERE, 'fixtures', 'fake-preview.mjs');
const track = (tl, id) => tl.tracks.find((t) => t.id === id);
const order = (tl) => track(tl, 'V1').items.map((i) => `${i.id}@${i.start_f}`);
const withRoot = (fn) => () => {
  const root = tempEpisode();
  try {
    return fn(root);
  } finally {
    removeDir(root);
  }
};

// ---- reorder ----

test('reorder forward: span laid end to end, captions/VO keep their offset, the rest and music stay', () => {
  const tl = applyAndInvert(fixture(), { op: 'reorder', args: { id: 'v1_001', before: 'v1_003' } });
  assert.deepEqual(order(tl), ['v1_002@0', 'v1_001@72', 'v1_003@120', 'v1_004@216', 'v1_005@297']);
  assert.deepEqual(['cap_002', 'cap_003', 'cap_001', 'vo_001', 'vo_002'].map((id) => item(tl, id).start_f), [0, 32, 72, 72, 0]);
  assert.equal(item(tl, 'cap_004').start_f, 120);
  assert.equal(item(tl, 'mus_a').start_f, 0);
  assert.deepEqual(track(tl, 'CAP').items.map((i) => i.id), ['cap_002', 'cap_003', 'cap_001', 'cap_004', 'cap_005', 'cap_006'], 'kept sorted');
  assert.equal(endOf(tl), endOf(fixture()));
  assert.ok(item(tl, 'v1_001').legacy === fixture().tracks[0].items[0].legacy, 'legacy untouched');
});

test('reorder backward and to the end; locked shots only shift; overlays travel with their shot', () => {
  const back = applyAndInvert(fixture(), { op: 'reorder', args: { id: 'v1_003', before: 'v1_001' } });
  assert.deepEqual(order(back), ['v1_003@0', 'v1_001@96', 'v1_002@144', 'v1_004@216', 'v1_005@297']);
  assert.deepEqual([item(back, 'cap_004').start_f, item(back, 'cap_003').start_f, item(back, 'vo_003').start_f], [0, 176, 0]);
  const end = applyAndInvert(fixture(), { op: 'reorder', args: { id: 'v1_002', before: null } });
  assert.deepEqual(order(end), ['v1_001@0', 'v1_003@48', 'v1_004@144', 'v1_005@225', 'v1_002@285']);
  assert.equal(item(end, 'g1_001').start_f, 144, 'overlay moved with locked b5-3');
  assert.equal(item(end, 'cap_003').start_f, 317);
  assert.equal(item(end, 'mus_a').start_f, 0);
  assert.equal(endOf(end), endOf(fixture()));
});

test('reorder refuses: locked shot, no-op, itself, unknown ids', () => {
  const tl = fixture();
  assert.throws(() => apply(tl, { op: 'reorder', args: { id: 'v1_004', before: 'v1_001' } }), codeOf('E_LOCKED'));
  assert.throws(() => apply(tl, { op: 'reorder', args: { id: 'v1_001', before: 'v1_002' } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'reorder', args: { id: 'v1_005', before: null } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'reorder', args: { id: 'v1_001', before: 'v1_001' } }), codeOf('E_INVALID'));
  assert.throws(() => apply(tl, { op: 'reorder', args: { id: 'nope', before: null } }), codeOf('E_NOT_FOUND'));
  assert.throws(() => apply(tl, { op: 'reorder', args: { id: 'v1_001', before: 'cap_001' } }), codeOf('E_NOT_FOUND'));
});

test('reorder through the store: one log line, undo is byte-identical, diff is one sentence', withRoot((root) => {
  const bytes = fs.readFileSync(paths(root).timeline, 'utf8');
  commit(root, { op: 'reorder', args: { id: 'v1_003', before: 'v1_001' }, actor: 'editor' });
  assert.equal(readLog(root).length, 1);
  const tl = load(root);
  const d = diff(timelineAt(tl, readLog(root), 3), tl, { log: readLog(root) });
  assert.deepEqual(d.changes.map((c) => [c.kind, c.text]), [['item-moved', 'a2-1: moved to the start'], ['ripple', '2 clips moved 4.0 s later to make room']]);
  assert.deepEqual(d.changes[0].actors, ['editor']);
  undo(root);
  assert.equal(fs.readFileSync(paths(root).timeline, 'utf8').replace(/"rev": \d+/, ''), bytes.replace(/"rev": \d+/, ''));
  redo(root);
  commit(root, { op: 'reorder', args: { id: 'v1_003', before: null }, actor: 'claude' });
  const tl2 = load(root);
  const d2 = diff(timelineAt(tl2, readLog(root), 6), tl2, { log: readLog(root) });
  assert.equal(d2.changes.find((c) => c.kind === 'item-moved').text, 'a2-1: moved to after b5-4');
}));

test('CLI reorder --before / --to-end, and -- ends the flags', withRoot((root) => {
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: { ...process.env, AI_CUT_PORT: '1' } });
  assert.equal(run('reorder', 'v1_003', '--before', 'v1_001', '--root', root, '--local').status, 0);
  assert.equal(track(load(root), 'V1').items[0].id, 'v1_003');
  assert.equal(run('reorder', '--to-end', '--root', root, '--local', '--', 'v1_001').status, 0);
  assert.equal(track(load(root), 'V1').items.at(-1).id, 'v1_001');
  assert.equal(run('reorder', 'v1_002', '--root', root, '--local').status, 1, 'needs --before or --to-end');
}));

// ---- history ----

test('timelineAt over a 500-line log is fast and exact; duplicate revs are E_INVALID', () => {
  const start = fixture();
  start.rev = 0;
  let tl = start;
  const log = [];
  for (let r = 1; r <= 500; r++) {
    const op = r % 2 ? { op: 'comment', args: { slot: 'a1-1', text: `n${r}` } } : { op: 'set-gain', args: { id: 'vo_001', gain: r / 1000 } };
    const { timeline, inverse } = apply(tl, op);
    timeline.rev = r;
    log.push({ seq: r, rev: r, actor: 'agent', ...op, inverse });
    tl = timeline;
  }
  const t0 = performance.now();
  const back = timelineAt(tl, log, 0);
  const ms = performance.now() - t0;
  assert.deepEqual(back, start);
  assert.ok(ms < 1000, `${ms.toFixed(0)} ms`);
  const [a, b] = timelinePair(tl, log, 10, 400);
  assert.deepEqual([a.rev, b.rev, a.slots['a1-1'].comments.length, b.slots['a1-1'].comments.length], [10, 400, 5, 200]);
  assert.throws(() => timelineAt(tl, [...log, log[300]], 0), codeOf('E_INVALID'));
});

test('default diff from: seen.editor clamped to what the log reaches; explicit out-of-reach still errors', withRoot((root) => {
  // fixture: rev 3, seen.editor 1, no log
  const tl0 = load(root);
  assert.equal(defaultFrom(tl0, []), 3);
  assert.deepEqual(diffRevs(tl0, []), { from_rev: 3, to_rev: 3, changes: [] });
  commit(root, { op: 'comment', args: { slot: 'a1-1', text: 'x' } });
  const tl = load(root);
  const log = readLog(root);
  assert.equal(diffRevs(tl, log).from_rev, 3);
  assert.equal(defaultFrom({ ...tl, seen: {} }, log), 3);
  assert.equal(defaultFrom({ ...tl, seen: { editor: -5 } }, log), 3);
  assert.equal(defaultFrom({ ...tl, seen: { editor: 4 } }, log), 4);
  assert.throws(() => diffRevs(tl, log, { from: 1 }), codeOf('E_NOT_FOUND'));
}));

// ---- diff wording and kinds ----

test('diff: trim + speed on one clip gives both rows; per-change actors', withRoot((root) => {
  commit(root, { op: 'trim', args: { id: 'v1_002', out_f: 70 }, actor: 'claude' });
  commit(root, { op: 'set-speed', args: { id: 'v1_002', speed: 2 }, actor: 'gemini' });
  commit(root, { op: 'set-gain', args: { id: 'v1_002', gain: 0.5 }, actor: 'editor' });
  const tl = load(root);
  const d = diff(timelineAt(tl, readLog(root), 3), tl, { log: readLog(root) });
  const by = Object.fromEntries(d.changes.filter((c) => c.id === 'v1_002').map((c) => [c.kind, c]));
  assert.deepEqual(Object.keys(by).sort(), ['item-gain', 'item-speed', 'item-trimmed']);
  assert.deepEqual(by['item-trimmed'].actors.sort(), ['claude', 'gemini']);
  assert.deepEqual(by['item-speed'].actors, ['gemini']);
  assert.deepEqual(by['item-gain'].actors, ['editor']);
  for (const c of d.changes) assert.doesNotMatch(c.text, /\d\d:\d\d:\d\d:\d\d|verdict|items?\b|\brev\b/, c.text);
}));

test('diff: a single mover is item-moved (no one-item ripple); a redone move is item-moved', withRoot((root) => {
  const a = fixture();
  const b = structuredClone(a);
  item(b, 'cap_006').start_f += 5;
  assert.deepEqual(diff(a, b).changes.map((c) => c.kind), ['item-moved']);
  // a redo in range resolves (via the undo it redoes) to the move: cap_005 stays item-moved, never part of a ripple
  const c = structuredClone(a);
  for (const id of ['cap_005', 'cap_006']) item(c, id).start_f += 5;
  [a.rev, c.rev] = [2, 3];
  const log = [
    { seq: 1, rev: 1, actor: 'claude', op: 'move', args: { id: 'cap_005', start_f: 221 }, inverse: { op: 'restore', args: { tracks: { CAP: { items: { cap_005: {} } } } } } },
    { seq: 2, rev: 2, actor: 'claude', op: 'undo', args: { undoes: 1 }, inverse: { op: 'restore', args: { tracks: { CAP: { items: { cap_005: {} } } } } } },
    { seq: 3, rev: 3, actor: 'claude', op: 'redo', args: { redoes: 2 }, inverse: { op: 'restore', args: { tracks: { CAP: { items: { cap_005: {} } } } } } },
  ];
  const d = diff(a, c, { log });
  assert.deepEqual(d.changes.map((x) => [x.kind, x.id]), [['item-moved', 'cap_005'], ['item-moved', 'cap_006']]);
  assert.deepEqual(d.changes[0].actors, ['claude']);
}));

test('diff: plain sentences for verdicts, tags-only change says tags changed', () => {
  const a = fixture();
  const b = structuredClone(a);
  b.slots['a1-2'].review.tags = ['hands'];
  b.slots['a1-1'].review.verdict = 'fix';
  b.slots['a1-1'].review.note = 'cup red';
  b.slots['a2-1'].review.verdict = 'approve';
  const texts = diff(a, b).changes.map((c) => c.text);
  assert.deepEqual(texts, ['a1-1: asked for a fix: "cup red"', 'a1-2: tags changed (hands)', 'a2-1: approved']);
  const c = structuredClone(b);
  c.slots['a1-1'].review.verdict = '';
  assert.deepEqual(diff(b, c).changes.map((x) => x.text), ['a1-1: request cleared']);
});

test('slots placed on G1: diff at_f, lint flagged, queue item and length; counts match the queue', () => {
  const tl = fixture();
  tl.slots['5.3-subscribe'] = { kind: 'gfx', medium: 'MOGRAPH', active: 'c1', locked: false, review: { verdict: 'reroll', tags: [], note: '', marks: [] }, comments: [], candidates: { c1: { file: 'mograph/out/x.mov', kind: 'MOGRAPH', provenance: { engine: 'code' } } } };
  tl.vo_lines['a1-1'].review.verdict = 'reroll';
  const f = flaggedTargets(tl).find((t) => t.id === '5.3-subscribe');
  assert.deepEqual([f.item.id, f.at_f], ['g1_001', 216]);
  assert.ok(lint(tl).findings.some((x) => x.rule === 'flagged' && x.ids[0] === '5.3-subscribe' && x.at_f === 216));
  const q = redoQueue(tl, []);
  const e = q.entries.find((x) => x.id === '5.3-subscribe');
  assert.deepEqual([e.item, e.at_f, e.dur_f, e.route], ['g1_001', 216, 81, 'gfx-edit']);
  assert.equal(counts(tl).flagged, q.entries.length);
  const before = structuredClone(tl);
  before.slots['5.3-subscribe'].review.verdict = '';
  assert.equal(diff(before, tl).changes[0].at_f, 216);
});

// ---- lint ----

test('lint: clip-reuse normalises paths and treats stills as overlapping; rejected/music/orphan wording', () => {
  const tl = fixture();
  tl.slots['a1-2'].candidates.c2.file = './' + tl.slots['a1-1'].candidates.c1.file;
  tl.slots['a1-2'].active = 'c2';
  item(tl, 'v1_002').src_in_f = 100; // ranges do not overlap: info
  item(tl, 'v1_002').src_out_f = 172;
  assert.equal(lint(tl).findings.find((f) => f.rule === 'clip-reuse').severity, 'info');
  delete item(tl, 'v1_002').src_in_f;
  delete item(tl, 'v1_002').src_out_f;
  assert.equal(lint(tl).findings.find((f) => f.rule === 'clip-reuse').severity, 'error', 'a still counts as overlapping');

  const r = fixture();
  r.slots['a1-2'].review.verdict = 'superseded';
  r.slots['a1-2'].candidates.c1.review = { verdict: 'reject' };
  assert.match(lint(r).findings.find((f) => f.rule === 'rejected-in-cut').message, /rejected take/);

  const m = fixture();
  const mus = track(m, 'A_MUS').items;
  mus[0].dur_f = 300;
  mus.push({ id: 'mus_b', file: 'audio/b.wav', start_f: 100, dur_f: 100, in_f: 0, gain_db: -17 });
  assert.deepEqual(lint(m).findings.find((f) => f.rule === 'music-short').ids, ['mus_a']);

  const o = fixture();
  track(o, 'CAP').items[5].dur_f = 61; // one frame past the picture
  assert.ok(lint(o).findings.some((f) => f.rule === 'caption-orphan'));
});

// ---- queue ----

/** Run a printed command with its program swapped for printf: returns the argv the shell would pass. */
function argvOf(cmd, program, cwd) {
  const swapped = cmd.replace(new RegExp(`^${program}\\b`), "printf '%s\\n'");
  const r = spawnSync('/bin/sh', ['-c', swapped], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').slice(0, -1);
}

const HOOKS = {
  fix: { command: 'fixer --file {abs_file} --prompt {note}', paid: true, follow_up: 'ai-cut add-candidate --file fixed.mp4 --kind {kind} -- {id}' },
  reroll: 'renderer --shot {id} --from {file}',
  replace: 'finder search -- {note}',
};

test('queue: every value quoted, nothing injectable, -- before positional text, newlines collapsed', withRoot((root) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-inject-'));
  try {
    fs.writeFileSync(path.join(root, 'edit', 'redo.json'), JSON.stringify(HOOKS));
    const tl = load(root);
    const boom = path.join(dir, 'boom');
    tl.slots['a1-1'].candidates.c1.kind = `H3; touch ${boom}`;
    Object.assign(tl.slots['a1-1'].review, { verdict: 'fix' });
    Object.assign(tl.slots['a1-2'].review, { verdict: 'fix', note: `--evil $(touch ${boom})\n'; touch ${boom}; '` });
    Object.assign(tl.slots['a2-1'].review, { verdict: 'reject', note: '-rf\nlines' });
    Object.assign(tl.slots['b5-4'].review, { verdict: 'snip' });
    const q = redoQueue(tl, [], { root });
    const by = Object.fromEntries(q.entries.map((e) => [e.id, e]));
    const follow = argvOf(by['a1-1'].follow_up, 'ai-cut', dir);
    assert.deepEqual(follow.slice(-2), ['--', 'a1-1']);
    assert.ok(follow.includes(`H3; touch ${boom}`));
    assert.deepEqual(argvOf(by['a1-1'].command, 'fixer', dir), ['--file', path.join(root, 'h3/clips/a1-1.mp4'), '--prompt', '']);
    const fix = argvOf(by['a1-2'].command, 'fixer', dir);
    const prompt = fix[fix.indexOf('--prompt') + 1];
    assert.ok(!prompt.startsWith('-') && !prompt.includes('\n'), prompt);
    assert.deepEqual(argvOf(by['a2-1'].command, 'finder', dir), ['search', '--', 'rf lines']);
    assert.deepEqual(argvOf(by['b5-4'].command, 'ai-cut', dir), ['trim', '--in', '5', '--out', '59', '--root', root, '--', 'v1_005']);
    assert.ok(!fs.existsSync(boom), 'nothing ran');
  } finally {
    removeDir(dir);
  }
}));

test('queue: take paths outside the episode build no command; relative paths without a root get ./', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-hooks-'));
  const cfg = path.join(dir, 'redo.json');
  fs.writeFileSync(cfg, JSON.stringify(HOOKS));
  const saved = process.env.AI_CUT_REDO_CONFIG;
  process.env.AI_CUT_REDO_CONFIG = cfg;
  try {
    const tl = fixture();
    tl.slots['a1-1'].candidates.c1.file = '/etc/passwd';
    tl.slots['a1-1'].review.verdict = 'fix';
    tl.slots['a1-2'].candidates.c1.file = '../x.mp4';
    tl.slots['a1-2'].review.verdict = 'fix';
    tl.slots['a2-1'].candidates.c1.file = '../y.mp4';
    tl.slots['a2-1'].review.verdict = 'reroll';
    tl.slots['b5-4'].review.verdict = 'fix';
    const by = Object.fromEntries(redoQueue(tl, []).entries.map((e) => [e.id, e]));
    for (const id of ['a1-1', 'a1-2', 'a2-1']) {
      assert.equal(by[id].command, null, id);
      assert.match(by[id].hint, /outside the episode/, id);
      assert.ok(!by[id].follow_up, id);
    }
    assert.equal(by['b5-4'].command, "fixer --file './h3/clips/b5-4.mp4' --prompt ''");
  } finally {
    if (saved === undefined) delete process.env.AI_CUT_REDO_CONFIG;
    else process.env.AI_CUT_REDO_CONFIG = saved;
    removeDir(dir);
  }
});

// ---- routes: changed ids from the diff, per-rev cache ----

test('GET /api/cut/timeline: a trim by another actor marks only the trimmed shot as changed; reads are cached per rev', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ai-cut-fx-')));
  const root = path.join(base, 'w', 'ep');
  fs.mkdirSync(path.join(root, 'edit'), { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(root, 'edit', 'timeline.json'));
  const routes = createCutRoutes({ roots: () => [path.join(base, 'w')], previewCmd: [process.execPath, FAKE], buildDebounceMs: 60_000 });
  const server = http.createServer(async (req, res) => {
    if (!(await routes.handle(req, res, new URL(req.url, 'http://127.0.0.1')))) res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = async (p) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`)).json();
  const q = `root=${encodeURIComponent(root)}`;
  try {
    commit(root, { op: 'set-seen', actor: 'editor', args: { rev: 3 } });
    commit(root, { op: 'trim', actor: 'claude', args: { id: 'v1_002', out_f: 70 } });
    commit(root, { op: 'comment', actor: 'editor', args: { slot: 'a2-1', text: 'mine' } });
    const t = await get(`/api/cut/timeline?${q}`);
    assert.deepEqual(t.changed, { since_rev: 3, ids: ['v1_002', 'a1-2'] });
    assert.equal((await get(`/api/cut/queue?${q}`)).entries.length, 0);
    commit(root, { op: 'set-verdict', actor: 'editor', args: { slot: 'a1-1', verdict: 'fix' } });
    assert.equal((await get(`/api/cut/queue?${q}`)).entries.length, 1, 'a new rev drops the cached queue');
    const d = await get(`/api/cut/diff?${q}`);
    assert.equal(d.from_rev, 3);
    assert.ok(d.changes.some((c) => c.kind === 'ripple'));
  } finally {
    routes.close();
    await new Promise((r) => server.close(r));
    removeDir(base);
  }
});

test('changedSince leaves out changes made only by the excepted actor', () => {
  const a = fixture();
  a.rev = 0;
  const { timeline, inverse } = apply(a, { op: 'comment', args: { slot: 'a1-1', text: 'x' }, actor: 'editor' });
  timeline.rev = 1;
  const log = [{ seq: 1, rev: 1, actor: 'editor', op: 'comment', args: {}, inverse }];
  assert.deepEqual(changedSince(timeline, log, 0, { exceptActor: 'editor' }).ids, []);
  assert.deepEqual(changedSince(timeline, log, 0).ids, ['a1-1']);
});
