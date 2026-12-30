#!/usr/bin/env node
// ai-cut: agent-first timeline editor CLI. See README.md and docs/.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileCommand, planCommand, restoreBackup, restoreVersion, runPreview, stepOp, writeOp } from './lib/client.mjs';
import { diffRevs } from './lib/diff.mjs';
import { findingLine, lint } from './lib/lint.mjs';
import { changedIds, getEntity, listItems, logLine, selectLog, show } from './lib/query.mjs';
import { trimRangeOf } from './lib/ops.mjs';
import { tailRule } from './lib/tailrule.mjs';
import { queueText, redoQueue } from './lib/queue.mjs';
import { fail, isViewId, parseTime, timecode, validate, VERDICTS, VIEW_ID_RULE, VIEW_VERDICTS } from './lib/schema.mjs';
import { writeOtio } from './lib/otio.mjs';
import { dubPlacement, narratedLines, nextViewId, parsePiece, parseTextLines, shortLengthF, shortPieces, suggestionRows, viewName, viewOf, wavSeconds } from './lib/views.mjs';
import { deleteVersion, listVersions, saveVersion, versionDiff } from './lib/versions.mjs';
import { load, readLog } from './lib/store.mjs';
import { bringIn, importArgs, newTimeline, probe } from './lib/media.mjs';
import { doctor, doctorText } from './lib/doctor.mjs';
import { listBackups } from './lib/backups.mjs';
import * as gfx from './lib/gfx.mjs';
import { installSignalCleanup, oneShot } from './gfx/chrome.mjs';

const BOOLEAN_FLAGS = new Set(['mine', 'to-bin', 'json', 'vo', 'no-ripple', 'local', 'no-overlays', 'write', 'final', 'to-end', 'force', 'clear', 'add', 'tiktok', 'key-only', 'repair', 'apply']);
const REPEAT_FLAGS = new Set(['set', 'from', 'piece']); // may be given more than once: collected into arrays

const HELP = `ai-cut <cmd> --root <episode dir> [--actor <name>] [--json] [--base-rev N]
ai-cut serve [--root <folder>]... [--port 7878]   local daemon: web editor, Director page, Cut.app, single writer
Times: integer frames or seconds with an s suffix (3.5s).

setup:  new                              timeline from a folder of media (videos on V1 in name order; sound and stills in the bin)
        import [--force]                 run your own importer (AI_CUT_IMPORT_CMD, JSON argv) that writes edit/timeline.json
                                         (--force: replace a timeline; the old op log is moved aside).
read:   show | ls [--track V1] | get <id> | log [--since-rev N] [--since-actor A]
        changed --since-rev N | validate
        trim-range <item>                how short / long a V1 shot may get (2 s floor, narration room, end of the take) and its slip room
edit:   insert --track V1 --item '<json>' [--no-ripple]
        remove <item> [--no-ripple]        move <item> --start T
        reorder <item> (--before <item> | --to-end)   (shot order on V1; captions, VO, overlays travel with it)
        trim <item> [--in T] [--out T] [--hold T] [--no-ripple]   (--hold: frozen last frame, 0 removes it; on a VO item
                                         --in/--out are points in the line's WAV, the words stay put)
        trim <item off V1> [--start T] [--end T | --dur T] | [--in T] [--out T]   captions, music, sound, overlays, gfx: no ripple;
                                         --start/--end/--dur on the timeline, --in/--out = points in its file (music: lengthen a bed)
        add-vo-line <id> --file <wav> --text "script" --at T [--speaker VO] [--voice Narrator] [--slot <V1 item|slot>]
                    [--captions '[{"off_f":0,"dur_f":62,"zh":"..","en":".."}]' | @caps.json] [--dur T] [--track A_VO] [--cap-track CAP]
                                         a brand-new narration line: vo_lines entry + VO item + captions (off_f from the line start,
                                         or at_f on the timeline) + links the V1 clip; one undo step; refuses an existing id
        speed <item> <factor> [--no-ripple]
        add-candidate <id> --file F [--kind K] [--id cN] [--dur T] [--has-audio true|false] [--vo]
        pick <id> <candidate> [--vo]       verdict <id> <v> [--note S] [--vo]
        mark <id> --marks '<json array>' [--at-f T] [--hit '<json>'] [--vo]
        comment <id> "text" [--at-f T] [--hit '<json>'] [--vo]   (hit: {id, label, keys, cand} from gfx hits)
        lock <id> [--vo]                   unlock <id> [--vo]
        approve <id> [--vo]                (verdict approve + lock, one undo step)
        marker add --at-f T --label S [--color C]     marker remove <id>
        gain <item> [--gain X] [--gain-db X] [--enabled true|false]
        seen [--rev N]                     undo [--mine]   redo   (--mine: only your own last edit; E_CONFLICT if others changed what it touched)
        blade <item> --at T                cut one item in two at T (narration too)       blade-all --at T   every unlocked picture clip crossing T
        lift <item>                        remove, leave a gap on V1 (nothing moves)
        insert --slot S [--cand C] | --media F  --at T [--in T --out T] [--no-ripple]   a take at T, splitting the clip under it
        append | overwrite --at T | connect --at T [--track V2]   same sources: end of V1, replace what V1 covers, overlay on the lowest free track
        roll <left> <right> --by T         move the cut between two clips (T may be negative)     slide <item> --by T   move a clip between its neighbours
        move <item> [--start T] [--track V2]   (another track: overlays, graphics, captions)
        enable <item> | disable <item>     show / hide a picture item     track <id> [--mute|--solo|--lock|--hidden true|false]
        add-text "text" --at T --dur T [--track V2] [--style S]   title on an overlay track   caption <item> "text" [--lang en|zh]
        fade <item> [--in T] [--out T]     audio fades (0 removes)
        (compile + preview honour all of the above: a disabled item is black and silent, hidden tracks show no picture, muted / non-soloed tracks no sound, fades on VO, music and clip sound;
         text cards: one look, white sans on a soft dark box, 5% margins; --style title = centred (default), lower = lower third; drawn once per text/style/size into edit/cut/text/)
media:  import-media <file|dir>            register media as bin slots (files outside the episode are APFS-cloned to edit/media/)
        slip <item> <frames>               show another part of the take (source frames, -5 = earlier); length stays
        gain-points <item> --points "0:-17,48:-6" | --clear   volume shape (frame:dB from the item's start; music, VO, clip sound)
        (VO lines are addressed with --vo, e.g. pick a1-1 c2 --vo; without it <id> is a slot)
        Writes go through the ai-cut daemon (ai-cut serve) when it is up (single writer), else the lockfile; --local forces the lockfile.
review: queue [--write]                  redo queue + the commands to run (never runs them; paid ones say so)
        tail-rule [--apply] [--gfx 1.5] [--video 1.0] [--skip id,id]
                                         cut each narrated shot soon after its last word: 1.5 s on a graphic, 1.0 s on
                                         footage. Shows the plan; --apply writes it as one undo step
        lint [--final] [--view ID]       rule checks; exit 2 when there are errors (--view: that Short or dub, missing dub takes are errors)
        diff [--from-rev N] [--to-rev M] what changed between two revs, one sentence each (default from = seen.editor)
(-- ends the flags: everything after it is positional, e.g. trim --in 3 --root R -- -intro)
preview: preview [build|status] [--jobs N]   snippet <slot> <cand> [--vo]   hd <item>   still <frame> [--no-overlays]
        strip (--item ID | --slot S --cand C [--vo] | --from-f T --to-f T) [--n N] [--cols N]
        markstill <id> [--vo]
        (thin calls to py/preview.py; print its JSON)
gfx:    gfx scan | gfx register <slot> --page P [--source S] [--fps N] [--render EXPR] [--ready EXPR] [--duration-expr EXPR]
                                            (JS run in the comp page: set here only, never over HTTP / MCP)
        gfx allow <folder> | gfx disallow <folder>   let graphics pages read a sibling episode's kit (read-only; scan
                                            prints the exact command; command line only, never over HTTP / MCP)
        gfx info <slot> [--cand C]          settings (text, colours, params) with current values, variants, takes
        gfx variant <slot> --set 'key=value' [--set ...] [--from cN ...] [--name vN] [--base-rev N]   640x360 draft take
        gfx hits <slot> --at-f T [--cand C] what is under each part of that frame (boxes 0..10000, keys)
        gfx finalize [<slot> [--cand C]] [--base-rev N]   full-size bake (comp fps) of the active draft take(s), same take id
        gfx rebake <slot> [--base-rev N]    new takes for gfx takes whose page changed
        gfx bake <slot> [--params F] [--final]   bake only, no timeline change
        (offline headless Chrome, own profile; never edits the episode's graphics sources)
views:  view ls | view show <id> | view rm <id>
        view add-short <id> --from <item> --to <item> [--piece a:b ...] [--hook "A|B"] [--end "A|B"] [--title T] [--eyebrow E] [--lang zh] [--caption-srt post/x.zh.srt]
        view add-dub <id> --lang zh --takes-dir <dir> [--map idmap.json] [--mute b1-2,b1-3] [--max-speed 1.2] [--title T] [--lines-file F]
        view set <id> [--title T] [--hook "A|B"] [--end "A|B"] [--eyebrow E] [--from I --to I] [--piece a:b] [--captions true|false] [--lang zh] [--caption-srt F.srt]
                      [--verdict ''|approve|redo] [--note S] [--takes-dir D] [--mute ...] [--max-speed X]
        view suggest [--add]             3 Short windows from the cut (py/compile.py --suggest-shorts); --add makes them views
        (hook / end lines: "TEXT|TEXT:YELLOW", colours WHITE YELLOW CYAN RED, at most 3 lines of 60 characters)
        compile --view <id> [--tiktok] [--key-only]   render a Short or dub (py/compile.py; free, local)
versions: version save <name> [--note S] [--force] | version ls | version diff <name> | version restore <name> | version rm <name>
        (restore is one Undo step; rm moves the file to edit/versions/.trash)
plan:   plan [--out F]                   playback plan JSON for Cut.app's live viewer (py/plan.py; same resolution as compile)
export: export-otio [--out F]            OpenTimelineIO file of the cut (default edit/cut/<episode>.otio)
health: doctor [--repair]                check the timeline, ops log, lock, temp files, media and caches; exit 2 on problems
                                         (--repair: only safe, reversible fixes, and it prints each one)
        backups ls | backups restore <rev>   copies kept in edit/cut/backups (every 25 revs, before restores and repairs);
                                         restore is one Undo step
verdicts: ${VERDICTS.map((v) => v || "''").join(' ')}`;

function parseArgv(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      pos.push(...argv.slice(i + 1)); // everything after -- is positional (ids that start with a dash)
      break;
    }
    if (!arg.startsWith('--')) pos.push(arg);
    else if (arg.includes('=') && !BOOLEAN_FLAGS.has(arg.slice(2, arg.indexOf('=')))) {
      const [name, value] = [arg.slice(2, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]; // --view=s1
      if (REPEAT_FLAGS.has(name)) (flags[name] ??= []).push(value);
      else flags[name] = value;
    } else if (BOOLEAN_FLAGS.has(arg.slice(2))) flags[arg.slice(2)] = true;
    else if (i + 1 < argv.length && REPEAT_FLAGS.has(arg.slice(2))) (flags[arg.slice(2)] ??= []).push(argv[++i]);
    else if (i + 1 < argv.length) flags[arg.slice(2)] = argv[++i];
    else throw fail('E_INVALID', `${arg} needs a value`);
  }
  return { pos, flags };
}

const need = (value, name) => {
  if (value === undefined) throw fail('E_INVALID', `missing ${name}`);
  return value;
};

// ---- write commands: each returns {op, args} ----------------------------------------

const WRITE = {
  insert: (c) => (c.flags.item === undefined && (c.flags.slot !== undefined || c.flags.media !== undefined)
    ? { op: 'insert', args: { ...sourceArgs(c), at_f: c.time(need(c.flags.at, '--at')) } }
    : { op: 'insert', args: { track: need(c.flags.track, '--track'), item: JSON.parse(need(c.flags.item, '--item')), ...ripple(c.flags) } }),
  remove: ({ pos, flags }) => ({ op: 'remove', args: { id: need(pos[0], '<item>'), ...ripple(flags) } }),
  move: ({ pos, flags, time }) => ({ op: 'move', args: { id: need(pos[0], '<item>'), ...(flags.start !== undefined ? { start_f: time(flags.start) } : {}), ...(flags.track !== undefined ? { track: flags.track } : {}) } }),
  blade: ({ pos, flags, time }) => ({ op: 'blade', args: { item: need(pos[0], '<item>'), at_f: time(need(flags.at, '--at')) } }),
  'blade-all': ({ flags, time }) => ({ op: 'blade_all', args: { at_f: time(need(flags.at, '--at')) } }),
  lift: ({ pos }) => ({ op: 'lift', args: { item: need(pos[0], '<item>') } }),
  append: (c) => ({ op: 'append', args: sourceArgs(c) }),
  overwrite: (c) => ({ op: 'overwrite', args: { ...sourceArgs(c), at_f: c.time(need(c.flags.at, '--at')) } }),
  connect: (c) => ({ op: 'connect', args: { ...sourceArgs(c), at_f: c.time(need(c.flags.at, '--at')), ...(c.flags.track !== undefined ? { track: c.flags.track } : {}) } }),
  roll: ({ pos, flags, timeline }) => ({ op: 'roll', args: { left: need(pos[0], '<left>'), right: need(pos[1], '<right>'), delta_f: signedTime(need(flags.by, '--by'), timeline.fps) } }),
  slide: ({ pos, flags, timeline }) => ({ op: 'slide', args: { item: need(pos[0], '<item>'), delta_f: signedTime(need(flags.by, '--by'), timeline.fps) } }),
  enable: ({ pos }) => ({ op: 'enable', args: { item: need(pos[0], '<item>'), on: true } }),
  disable: ({ pos }) => ({ op: 'enable', args: { item: need(pos[0], '<item>'), on: false } }),
  track: ({ pos, flags }) => ({
    op: 'track_set',
    args: { track: need(pos[0], '<track>'), ...Object.fromEntries(['mute', 'solo', 'lock', 'hidden'].filter((f) => flags[f] !== undefined).map((f) => [f, boolFlag(flags[f])])) },
  }),
  'add-text': ({ pos, flags, time }) => ({ op: 'add_text', args: { text: need(pos[0], '"text"'), at_f: time(need(flags.at, '--at')), dur_f: time(need(flags.dur, '--dur')), ...(flags.track !== undefined ? { track: flags.track } : {}), ...(flags.style !== undefined ? { style: flags.style } : {}) } }),
  caption: ({ pos, flags }) => ({ op: 'caption_set', args: { item: need(pos[0], '<item>'), text: need(pos[1], '"text"'), ...(flags.lang !== undefined ? { lang: flags.lang } : {}) } }),
  fade: ({ pos, flags, time }) => ({ op: 'fade', args: { item: need(pos[0], '<item>'), in_f: maybe(time, flags.in), out_f: maybe(time, flags.out) } }),
  reorder: ({ pos, flags }) => {
    if ((flags.before === undefined) === !flags['to-end']) throw fail('E_INVALID', 'reorder needs exactly one of --before <item> or --to-end');
    return { op: 'reorder', args: { id: need(pos[0], '<item>'), before: flags['to-end'] ? null : flags.before } };
  },
  trim: (c) => {
    const { pos, flags, time } = c;
    const args = {
      id: need(pos[0], '<item>'), in_f: maybe(time, flags.in), out_f: maybe(time, flags.out), hold_f: maybe(time, flags.hold),
      start_f: maybe(time, flags.start), end_f: maybe(time, flags.end), dur_f: maybe(time, flags.dur), ...ripple(flags),
    };
    checkSoundLength(c, args);
    return { op: 'trim', args };
  },
  'add-vo-line': (c) => addVoLineArgs(c),
  speed: ({ pos, flags }) => ({ op: 'set-speed', args: { id: need(pos[0], '<item>'), speed: numFlag(need(pos[1], '<factor>'), 'speed'), ...ripple(flags) } }),
  'add-candidate': (c) => ({
    op: 'add-candidate',
    args: { ...target(c), id: c.flags.id, file: need(c.flags.file, '--file'), kind: c.flags.kind, dur_f: maybe(c.time, c.flags.dur), has_audio: maybe(boolFlag, c.flags['has-audio']) },
  }),
  pick: (c) => ({ op: 'pick-candidate', args: { ...target(c), candidate: need(c.pos[1], '<candidate>') } }),
  verdict: (c) => ({ op: 'set-verdict', args: { ...target(c), verdict: need(c.pos[1], '<verdict>'), note: c.flags.note } }),
  mark: (c) => ({ op: 'mark', args: { ...target(c), marks: JSON.parse(need(c.flags.marks, '--marks')), at_f: maybe(c.time, c.flags['at-f']), hit: maybe(jsonFlag, c.flags.hit) } }),
  comment: (c) => ({ op: 'comment', args: { ...target(c), text: need(c.pos[1], '"text"'), at_f: maybe(c.time, c.flags['at-f']), hit: maybe(jsonFlag, c.flags.hit) } }),
  lock: (c) => ({ op: 'lock', args: target(c) }),
  unlock: (c) => ({ op: 'unlock', args: target(c) }),
  approve: (c) => ({ op: 'approve', args: target(c) }),
  marker: ({ pos, flags, time }) => {
    if (pos[0] === 'add') return { op: 'add-marker', args: { at_f: time(need(flags['at-f'], '--at-f')), label: flags.label, color: flags.color } };
    if (pos[0] === 'remove') return { op: 'remove-marker', args: { id: need(pos[1], '<marker id>') } };
    throw fail('E_INVALID', 'marker needs add or remove');
  },
  gain: ({ pos, flags }) => ({
    op: 'set-gain',
    args: {
      id: need(pos[0], '<item>'),
      gain: maybe((v) => numFlag(v, '--gain'), flags.gain),
      gain_db: maybe((v) => numFlag(v, '--gain-db'), flags['gain-db']),
      enabled: maybe(boolFlag, flags.enabled),
    },
  }),
  seen: ({ flags, timeline }) => ({ op: 'set-seen', args: { rev: flags.rev === undefined ? timeline.rev : intFlag(flags.rev, '--rev') } }),
  slip: ({ pos, timeline }) => ({ op: 'slip', args: { id: need(pos[0], '<item>'), by_f: signedTime(need(pos[1], '<frames>'), timeline.fps) } }),
  'gain-points': ({ pos, flags, timeline }) => {
    if (flags.clear) return { op: 'set-gain-points', args: { id: need(pos[0], '<item>'), points: [] } };
    return { op: 'set-gain-points', args: { id: need(pos[0], '<item>'), points: parsePoints(need(flags.points, '--points (or --clear)'), timeline.fps) } };
  },
};

/** Length of a sound file in timeline frames: WAV header first, else ffprobe; null when neither can tell. */
function soundFrames(abs, fps) {
  const secs = wavSeconds(abs);
  if (secs != null) return Math.round(secs * fps);
  try {
    return probe(abs, fps).dur_f;
  } catch {
    return null;
  }
}

/** trim on a music / sound file item: refuse an end past the end of its file (ops cannot read files). */
function checkSoundLength({ timeline, root }, args) {
  const hit = timeline.tracks.map((t) => ({ t, i: t.items.find((x) => x.id === args.id) })).find((h) => h.i);
  if (!hit || hit.t.kind !== 'audio' || hit.t.role === 'dialogue' || hit.i.file == null) return;
  const len = soundFrames(path.join(root, hit.i.file), timeline.fps);
  if (len == null) return;
  const inF = args.in_f ?? (hit.i.in_f ?? 0) + ((args.start_f ?? hit.i.start_f) - hit.i.start_f);
  const start = args.start_f ?? hit.i.start_f;
  const outF = args.out_f ?? (args.end_f != null ? inF + args.end_f - start : args.dur_f != null ? inF + args.dur_f : inF + hit.i.dur_f + hit.i.start_f - start);
  if (outF > len) throw fail('E_INVALID', `${args.id}: ${hit.i.file} is only ${len} frames (${(len / timeline.fps).toFixed(2)} s); that end needs ${outF}. Place a second bed after it instead.`);
}

/**
 * add-vo-line <id> --file <wav> --text "..." --at T [--speaker VO] [--voice Narrator] [--slot <V1 item|slot>] [--captions '<json>' | @file.json]
 * [--dur T] [--track A_VO] [--cap-track CAP] [--item-id X] [--gain X]. Captions: [{off_f | at_f, dur_f, zh?, en?}],
 * off_f = from the line's start, at_f = timeline frame; frames, or seconds as "1.2s".
 */
function addVoLineArgs({ pos, flags, time, timeline, root }) {
  const id = need(pos[0], '<line id>');
  const rel = bringIn(root, path.resolve(root, need(flags.file, '--file')));
  const dur = flags.dur !== undefined ? time(flags.dur) : soundFrames(path.join(root, rel), timeline.fps);
  if (dur == null) throw fail('E_INVALID', `cannot read the length of ${rel}: give --dur`);
  let captions;
  if (flags.captions !== undefined) {
    const raw = String(flags.captions).startsWith('@') ? fs.readFileSync(path.resolve(String(flags.captions).slice(1)), 'utf8') : flags.captions;
    try {
      captions = JSON.parse(raw);
    } catch {
      throw fail('E_INVALID', '--captions wants a JSON list [{off_f | at_f, dur_f, zh, en}] (or @file.json)');
    }
    if (!Array.isArray(captions)) throw fail('E_INVALID', '--captions must be a JSON list');
    captions = captions.map((c) => (c && typeof c === 'object' ? Object.fromEntries(Object.entries(c).map(([k, v]) => [k, /_f$/.test(k) && typeof v === 'string' ? time(v) : v])) : c));
  }
  return {
    op: 'add-vo-line',
    args: {
      id, file: rel, text: need(flags.text, '--text'), at_f: time(need(flags.at, '--at')), dur_f: dur,
      speaker: flags.speaker, voice: flags.voice, slot: flags.slot, captions, track: flags.track, cap_track: flags['cap-track'], item_id: flags['item-id'],
      gain: maybe((v) => numFlag(v, '--gain'), flags.gain),
    },
  };
}

/** "-5", "12", "-0.5s" -> frames (may be negative). */
function signedTime(text, fps) {
  const s = String(text).trim();
  const neg = s.startsWith('-');
  const f = parseTime(neg || s.startsWith('+') ? s.slice(1) : s, fps);
  return neg ? -f : f;
}

/** "0:-17,48:-6" or "0:-17, 2s:-6" -> [[0, -17], [48, -6]]. */
function parsePoints(text, fps) {
  return String(text).split(',').map((p) => p.trim()).filter(Boolean).map((p) => {
    const m = /^([^:]+):(-?\d+(\.\d+)?)$/.exec(p);
    if (!m) throw fail('E_INVALID', `a point is frame:dB like 48:-6, got "${p}"`);
    return [parseTime(m[1], fps), Number(m[2])];
  });
}

const boolFlag = (v) => {
  if (v !== 'true' && v !== 'false') throw fail('E_INVALID', `expected true or false, got "${v}"`);
  return v === 'true';
};
const jsonFlag = (v) => {
  try {
    return JSON.parse(v);
  } catch {
    throw fail('E_INVALID', `--hit wants JSON, got ${JSON.stringify(v)}`);
  }
};
/** Source of insert / append / overwrite / connect: --slot S [--cand C] or --media REL; --in/--out cut the take (media: ffprobe fills the length). */
function sourceArgs({ flags, time, timeline, root }) {
  if ((flags.slot === undefined) === (flags.media === undefined)) throw fail('E_INVALID', 'give one source: --slot S [--cand C] or --media <file>');
  const args = { ...(flags.cand !== undefined ? { cand: flags.cand } : {}), ...maybeKey('src_in_f', maybe(time, flags.in)), ...maybeKey('src_out_f', maybe(time, flags.out)), ...ripple(flags) };
  if (flags.slot !== undefined) return { ...args, slot: flags.slot };
  const rel = bringIn(root, path.resolve(root, flags.media));
  const known = Object.values(timeline.slots).some((sl) => sl.active != null && sl.candidates?.[sl.active]?.file === rel);
  const out = { ...args, media: rel };
  if (!known) {
    const p = probe(path.join(root, rel), timeline.fps);
    Object.assign(out, { kind: p.kind, has_audio: p.has_audio, ...(p.dur_f != null ? { dur_f: p.dur_f } : {}), ...(out.src_out_f === undefined && p.dur_f != null ? { src_out_f: p.dur_f } : {}) });
  }
  return out;
}
const maybeKey = (k, v) => (v === undefined ? {} : { [k]: v });
const ripple = (flags) => (flags['no-ripple'] ? { ripple: false } : {});
const maybe = (convert, value) => (value === undefined ? undefined : convert(value));
const target = ({ pos, flags }) => (flags.vo ? { vo_line: need(pos[0], '<id>') } : { slot: need(pos[0], '<id>') });

// ---- main ---------------------------------------------------------------------------

const baseRevOf = (flags) => (flags['base-rev'] === undefined ? undefined : intFlag(flags['base-rev'], '--base-rev'));

/** A number flag: finite, else E_INVALID naming it. */
function numFlag(v, name) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw fail('E_INVALID', `${name} must be a number, got ${JSON.stringify(v)}`);
  return n;
}

/** backups ls | restore <rev>: copies of timeline.json the store keeps in edit/cut/backups. */
async function backupsCmd({ pos, flags }, rootIn, actor, local) {
  const root = path.resolve(rootIn);
  const sub = need(pos[0], 'backups subcommand (ls, restore)');
  if (sub === 'ls') {
    const list = listBackups(root).map(({ rev, name, mtimeMs, size }) => ({ rev, file: `edit/cut/backups/${name}`, saved_at: new Date(mtimeMs).toISOString(), bytes: size }));
    const text = list.length ? list.map((b) => `rev ${String(b.rev).padEnd(6)} ${b.saved_at}  ${(b.bytes / 1024).toFixed(0)} KB  ${b.file}`).join('\n') : 'no backups yet (the store keeps one every 25 revs, before restores and repairs)';
    return { text, data: list };
  }
  if (sub === 'restore') {
    const rev = intFlag(need(pos[1], '<rev>'), '<rev>');
    const done = await restoreBackup(root, rev, actor, { baseRev: baseRevOf(flags), local });
    return { text: `rev ${done.rev} seq ${done.seq}: went back to the backup of rev ${rev} (one undo step)`, data: { ok: true, ...done } };
  }
  throw fail('E_INVALID', `unknown backups subcommand "${sub}" (ls, restore)`);
}

/** preview.py commands: argv for it, from the CLI words. */
function previewArgs(cmd, { pos, flags }, root) {
  switch (cmd) {
    case 'preview': {
      const sub = pos[0] ?? 'build';
      if (sub !== 'build' && sub !== 'status') throw fail('E_INVALID', 'preview takes build or status');
      return [sub, '--root', root, ...(sub === 'build' && flags.jobs ? ['--jobs', String(flags.jobs)] : [])];
    }
    case 'snippet':
      return ['snippet', '--root', root, `--slot=${need(pos[0], '<slot>')}`, `--cand=${need(pos[1], '<cand>')}`, ...(flags.vo ? ['--vo'] : [])];
    case 'hd':
      return ['hd', '--root', root, `--item=${need(pos[0], '<item>')}`];
    case 'still':
      return ['still', '--root', root, '--frame', String(parseTime(need(pos[0], '<frame>'), load(root).fps)), ...(flags['no-overlays'] ? ['--no-overlays'] : [])];
    case 'strip': {
      const fps = load(root).fps;
      let sel;
      if (flags.item !== undefined) sel = [`--item=${flags.item}`];
      else if (flags.slot !== undefined) sel = [`--slot=${flags.slot}`, `--cand=${need(flags.cand, '--cand')}`, ...(flags.vo ? ['--vo'] : [])];
      else if (flags['from-f'] !== undefined) sel = ['--from-f', String(parseTime(flags['from-f'], fps)), '--to-f', String(parseTime(need(flags['to-f'], '--to-f'), fps))];
      else throw fail('E_INVALID', 'strip needs --item ID, --slot S --cand C, or --from-f A --to-f B');
      return ['strip', '--root', root, ...sel, ...(flags.n ? ['--n', String(flags.n)] : []), ...(flags.cols ? ['--cols', String(flags.cols)] : [])];
    }
    case 'markstill':
      return ['markstill', '--root', root, `--id=${need(pos[0], '<id>')}`, ...(flags.vo ? ['--vo'] : [])];
    default:
      return null;
  }
}

async function run(cmd, { pos, flags }, root, actor) {
  const time = (text) => parseTime(text, load(root).fps);
  const local = Boolean(flags.local);
  if (cmd === 'undo' || cmd === 'redo') {
    const done = await stepOp(cmd, root, actor, { baseRev: baseRevOf(flags), local, mine: Boolean(flags.mine) });
    return { text: `rev ${done.rev} seq ${done.seq}: ${cmd}`, data: { ok: true, rev: done.rev, seq: done.seq, op: cmd } };
  }
  if (cmd === 'new') {
    const r = newTimeline(root);
    return { text: `new timeline: ${r.video} clips on V1, ${r.bin} more files in the bin, ${r.tl.fps} fps -> ${path.join(path.resolve(root), 'edit', 'timeline.json')}`, data: { ok: true, clips: r.video, bin: r.bin, fps: r.tl.fps } };
  }
  if (cmd === 'import-media') {
    const target = need(pos[0], '<file|dir>');
    const op = { op: 'add_media', args: importArgs(path.resolve(root), target, load(root).fps), actor };
    const done = await writeOp(root, op, { baseRev: baseRevOf(flags), local });
    const slots = Object.keys(load(root).slots).filter((id) => op.args.files.some((f) => load(root).slots[id].candidates?.[load(root).slots[id].active]?.file === f.file));
    return { text: `rev ${done.rev} seq ${done.seq}: ${op.args.files.length} file(s) in the bin\n${op.args.files.map((f) => `  ${f.file}`).join('\n')}`, data: { ok: true, rev: done.rev, seq: done.seq, files: op.args.files.map((f) => f.file), slots } };
  }
  if (cmd === 'gfx') return gfxCmd({ pos, flags }, root, actor, local);
  if (cmd === 'view') return viewCmd({ pos, flags }, root, actor, local);
  if (cmd === 'version') return versionCmd({ pos, flags }, root, actor, local);
  if (cmd === 'backups') return backupsCmd({ pos, flags }, root, actor, local);
  if (cmd === 'doctor') {
    const data = doctor(root, { repair: Boolean(flags.repair) });
    return { text: doctorText(data), data, exitCode: data.ok ? 0 : 2 };
  }
  if (cmd === 'compile') return compileCmd(flags, root);
  if (cmd === 'plan') return planCmd(flags, root);
  if (cmd === 'import') return importCmd(flags, root);
  if (cmd === 'export-otio') {
    const file = writeOtio(root, load(root), flags.out ?? null);
    return { text: `wrote ${file}`, data: { ok: true, file } };
  }
  if (cmd === 'tail-rule') {
    const tl = load(root);
    const seconds = (name) => (flags[name] === undefined ? undefined : numFlag(flags[name], `--${name}`));
    const data = await tailRule(path.resolve(root), tl, {
      gfx: seconds('gfx'), video: seconds('video'), apply: Boolean(flags.apply), baseRev: baseRevOf(flags) ?? null,
      skip: flags.skip === undefined ? [] : String(flags.skip).split(',').map((s) => s.trim()).filter(Boolean),
      write: (op, opts) => writeOp(root, { ...op, actor }, { ...opts, local }),
    });
    return { text: tailRuleText(data, tl.fps), data };
  }
  if (Object.hasOwn(WRITE, cmd)) {
    const timeline = load(root);
    const op = { ...WRITE[cmd]({ pos, flags, time, timeline, root }), actor };
    op.args = JSON.parse(JSON.stringify(op.args));
    const done = await writeOp(root, op, { baseRev: baseRevOf(flags), local });
    const fps = load(root).fps;
    const text = [`rev ${done.rev} seq ${done.seq}: ${op.op} ${pos.join(' ')}`.trim(), ...(done.vo_moved ?? []).map((m) => voMovedLine(m, fps))].join('\n');
    return { text, data: { ok: true, rev: done.rev, seq: done.seq, op: op.op, ...(done.vo_moved ? { vo_moved: done.vo_moved } : {}) } };
  }
  const pargs = previewArgs(cmd, { pos, flags }, path.resolve(root));
  if (pargs) {
    const data = await runPreview(pargs, { inheritStderr: true });
    return { text: JSON.stringify(data, null, 1), data };
  }
  const tl = load(root);
  switch (cmd) {
    case 'queue': return queueCmd(tl, root, flags);
    case 'lint': {
      const data = lint(tl, { root: path.resolve(root), final: Boolean(flags.final), view: flags.view ?? null });
      const head = `${data.ok ? 'ok' : 'errors'}: ${data.counts.error} errors, ${data.counts.warn} warnings, ${data.counts.info} info`;
      return { text: [...data.findings.map((f) => findingLine(f, tl.fps)), head].join('\n'), data, exitCode: data.ok ? 0 : 2 };
    }
    case 'diff': {
      const from = flags['from-rev'] === undefined ? undefined : intFlag(flags['from-rev'], '--from-rev');
      const to = flags['to-rev'] === undefined ? undefined : intFlag(flags['to-rev'], '--to-rev');
      const data = diffRevs(tl, readLog(root), { from, to });
      const lines = data.changes.map((c) => `${c.at_f != null ? timecode(c.at_f, tl.fps) : '--:--:--:--'}  ${c.text}${c.actors.length ? `  (${c.actors.join(', ')})` : ''}`);
      return { text: [`rev ${data.from_rev} -> ${data.to_rev}: ${data.changes.length} changes`, ...lines].join('\n'), data };
    }
    case 'show': return show(tl);
    case 'trim-range': {
      const data = trimRangeOf(tl, need(pos[0], '<item>'));
      const s = (f) => `${f} f (${(f / tl.fps).toFixed(2)} s)`;
      const text = [
        `${data.slot ?? data.id}: now ${s(data.dur_f)}, shortest ${s(data.min_dur_f)}${data.max_dur_f != null ? `, longest ${s(data.max_dur_f)}` : ''}`,
        `why: ${data.why}`,
        ...data.vo_push.map((m) => `at the shortest: narration ${m.line} waits ${s(m.late_f)}`),
        `slip room: ${data.slip.earlier_f} f earlier, ${data.slip.later_f == null ? 'no known limit' : `${data.slip.later_f} f`} later (source frames)`,
        ...(data.locked ? ['locked: approved shot, unlock it before trimming'] : []),
      ].join('\n');
      return { text, data };
    }
    case 'ls': return listItems(tl, flags.track ?? 'V1');
    case 'get': {
      const data = getEntity(tl, need(pos[0], '<id>'));
      return { text: JSON.stringify(data, null, 1), data };
    }
    case 'log': {
      const lines = selectLog(readLog(root), flags);
      return { text: lines.map(logLine).join('\n'), data: lines };
    }
    case 'changed': {
      const ids = changedIds(readLog(root), Number(need(flags['since-rev'], '--since-rev')));
      return { text: ids.join('\n'), data: ids };
    }
    case 'validate': {
      const result = validate(tl);
      if (!result.ok) throw fail('E_INVALID', result.errors.join('\n'), { errors: result.errors });
      return { text: 'ok', data: result };
    }
    default: throw fail('E_INVALID', `unknown command "${cmd}" (try: ai-cut help)`);
  }
}

function tailRuleText(data, fps) {
  const s = (f) => `${(f / fps).toFixed(2)} s`;
  const n = data.plan.length;
  const total = `${n} shot${n === 1 ? '' : 's'}, ${data.delta_f > 0 ? '+' : ''}${s(data.delta_f)} in all`;
  return [
    ...data.plan.map((p) => `${p.id} ${p.slot} (${p.kind === 'gfx' ? 'graphic' : 'footage'}): ${s(p.cur_f)} -> ${s(p.new_f)}, tail ${p.tail_s} -> ${p.new_tail_s} s${p.hold_f ? `, holds its last frame for ${p.hold_f} f` : ''}`),
    ...data.refused.map((r) => `${r.id} ${r.slot}: left alone, ${r.why}`),
    ...data.vo_moved.map((m) => voMovedLine(m, fps)),
    ...data.unmeasured.map((f) => `not measured (missing, unreadable or silent): ${f}`),
    !n ? 'nothing to trim' : data.applied ? `rev ${data.rev}: trimmed ${total} (one undo step)` : `plan: ${total}; add --apply to write it`,
  ].join('\n');
}

/** "narration b0-6 now starts 0.3 s later (waits 28 f)" / "... back on its mark". */
const voMovedLine = (m, fps) =>
  m.late_f > 0 ? `narration ${m.line} now starts ${(m.late_f / fps).toFixed(1)} s later than its mark (waits ${m.late_f} f)` : `narration ${m.line} is back on its mark`;

const intFlag = (v, name) => {
  if (!/^\d+$/.test(String(v))) throw fail('E_INVALID', `${name} must be a whole number, got "${v}"`);
  return Number(v);
};

/** gfx <sub>: one offline Chrome for this command (closed at the end, also on Ctrl-C); writes like any other op. */
async function gfxCmd({ pos, flags }, rootIn, actor, local) {
  const root = path.resolve(rootIn);
  const sub = need(pos[0], 'gfx subcommand (scan, register, allow, disallow, info, variant, hits, finalize, rebake, bake)');
  const slot = pos[1];
  const log = (m) => console.error(m);
  const loadTl = () => load(root);
  const write = (op) => writeOp(root, { ...op, actor }, { local });
  const baseRev = flags['base-rev'] === undefined ? null : intFlag(flags['base-rev'], '--base-rev');
  const out = (data, text) => ({ data, text: text ?? JSON.stringify(data, null, 1) });
  if (sub === 'scan') {
    const r = gfx.scanRegistry(root, loadTl());
    const lines = [`mapped ${r.mapped_n}, unmapped ${r.unmapped_n} -> ${path.join(root, gfx.REGISTRY)}`, ...r.unmapped.map((u) => `  ${u.slot}: ${u.why}`)];
    for (const n of r.needs_allow) lines.push(`${n.links} link(s) of ${n.slots.length} graphic(s) (${n.slots.slice(0, 6).join(', ')}${n.slots.length > 6 ? ', ...' : ''}) load files from another episode's kit, refused until you share it:`, `  ${n.command}`);
    if (r.cannot_allow.length) lines.push(`${r.cannot_allow.length} link(s) point outside the episode's folder and cannot be shared, e.g. ${r.cannot_allow[0].link} -> ${r.cannot_allow[0].target}`);
    if (r.shared_roots) lines.push(`shared (read-only): ${r.shared_roots.join(', ')}`);
    return out(r, lines.join('\n'));
  }
  if (sub === 'allow' || sub === 'disallow') {
    // CLI only on purpose: no daemon route or MCP tool can widen what a graphics page may read
    const dir = need(pos[1], `${sub} <folder>`);
    const r = sub === 'allow' ? gfx.allowShared(root, path.resolve(dir)) : gfx.disallowShared(root, path.isAbsolute(dir) ? dir : path.resolve(dir));
    const text = sub === 'allow'
      ? `${r.added ? 'shared' : 'already shared'} (read-only): ${r.dir}\nshared roots: ${r.shared_roots.join(', ')}`
      : `no longer shared: ${r.removed}\nshared roots: ${r.shared_roots.length ? r.shared_roots.join(', ') : 'none'}`;
    return out(r, text);
  }
  if (sub === 'register') {
    const c = gfx.registerComp(root, loadTl(), need(slot, '<slot>'), {
      page: need(flags.page, '--page'), source: flags.source ?? null, fps: maybe(Number, flags.fps), kit: flags.kit ?? null,
      render: flags.render ?? null, ready: flags.ready ?? null, duration_expr: flags['duration-expr'] ?? null,
    });
    return out(c);
  }
  installSignalCleanup();
  const pool = oneShot({ log });
  try {
    switch (sub) {
      case 'info': {
        const r = await gfx.info(pool, root, loadTl(), need(slot, '<slot>'), { cand: flags.cand ?? null });
        if (!r.mapped) return out(r, `${r.slot}: no graphics settings: ${r.why}`);
        const lines = [
          `${r.slot} (${r.comp.kit ?? 'kit ?'}, ${r.comp.page})  active ${r.active}${r.active_draft ? ' (draft)' : ''}${r.locked ? ' locked' : ''}  values of ${r.cand}`,
          ...r.schema.map((e) => `  ${e.key.padEnd(34)} ${e.type.padEnd(6)} ${JSON.stringify(e.value)}${e.changed ? `  (default ${JSON.stringify(e.default)})` : ''}`),
          ...(r.variants.length ? ['variants:', ...r.variants.map((v) => `  ${v.name}: ${v.settings.map((s) => `${s.key}=${JSON.stringify(s.value)}`).join(' ')}`)] : []),
        ];
        return out(r, lines.join('\n'));
      }
      case 'variant': {
        const r = await gfx.variant(pool, root, { slot: need(slot, '<slot>'), set: flags.set ?? [], from: flags.from ?? [], name: flags.name ?? null, write, load: loadTl, log, actor, baseRev });
        return out(r, `rev ${r.rev}: ${r.slot} take ${r.candidate} (${r.variant}, draft) ${r.file}${r.cached ? ' (cached bake)' : ''}`);
      }
      case 'hits': {
        const fps = loadTl().fps;
        const r = await gfx.hits(pool, root, loadTl(), { slot: need(slot, '<slot>'), atF: parseTime(need(flags['at-f'], '--at-f'), fps), cand: flags.cand ?? null });
        const lines = [`${r.slot} ${r.cand} frame ${r.at_f} (comp ${r.t} s): ${r.hits.length} parts`, ...r.hits.map((h) => `  ${h.id.padEnd(34)} [${h.x0}, ${h.y0}, ${h.x1}, ${h.y1}] ${JSON.stringify(h.label ?? '')} keys ${h.keys.join(' ')}`)];
        return out(r, lines.join('\n'));
      }
      case 'finalize': {
        const r = await gfx.finalize(pool, root, { slot: slot ?? null, cand: flags.cand ?? null, write, load: loadTl, log, baseRev });
        const lines = [
          ...r.finalized.map((f) => `rev ${f.rev}: ${f.slot} ${f.candidate} final ${f.size.join('x')} @ ${f.fps} ${f.file}${f.active_changed ? ` (note: ${f.slot} now plays ${f.active})` : ''}`),
          ...(r.skipped ?? []).map((k) => `skipped ${k.slot} ${k.candidate}: ${k.why}`),
        ];
        return out(r, lines.length ? lines.join('\n') : 'no draft takes in the cut');
      }
      case 'rebake': {
        const r = await gfx.rebake(pool, root, { slot: need(slot, '<slot>'), write, load: loadTl, log, baseRev });
        return out(r, r.rebaked.length ? r.rebaked.map((b) => `rev ${b.rev}: ${slot} ${b.from} -> ${b.candidate} (${b.mode}) ${b.file}`).join('\n') : r.note);
      }
      case 'bake': {
        const r = await gfx.bakeOnly(pool, root, loadTl(), { slot: need(slot, '<slot>'), paramsFile: flags.params ?? null, final: Boolean(flags.final), log });
        return out(r, `${r.file} (${r.frames} frames ${r.size.join('x')} @ ${r.fps}${r.cached ? ', cached' : ''}, ${r.ms} ms)`);
      }
      default:
        throw fail('E_INVALID', `unknown gfx subcommand "${sub}"`);
    }
  } finally {
    await pool.close();
  }
}

// ---- P4: views, versions, compile ------------------------------------------------------

const DEFAULT_END = [['FULL EPISODE', 'WHITE'], ['ON THE CHANNEL', 'YELLOW']];
const AUDIO_EXT = new Set(['.wav', '.m4a', '.mp3', '.flac', '.aac']);

/** Seconds of an audio file: WAV header, else ffprobe (local); null when neither can tell. */
function audioSeconds(file) {
  const wav = wavSeconds(file);
  if (wav != null) return wav;
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  const sec = Number(r.stdout?.trim());
  return r.status === 0 && Number.isFinite(sec) && sec > 0 ? sec : null;
}

/**
 * A dub's take-name map (--map <json>, a file inside the episode): {"<take stem>": "<line id>"} or the reverse
 * ({"<line id>": "<take stem>"}, a dub id map). Each entry's direction is read from which
 * side names a line of this cut. Returns {stemToLine, skipped}.
 */
function readTakeMap(root, tl, file) {
  const realRoot = fs.realpathSync(root);
  let real;
  try {
    real = fs.realpathSync(path.resolve(realRoot, file));
  } catch {
    throw fail('E_NOT_FOUND', `no map file ${file}`);
  }
  if (!real.startsWith(realRoot + path.sep)) throw fail('E_FORBIDDEN', `${file} is outside the episode`);
  let map;
  try {
    map = JSON.parse(fs.readFileSync(real, 'utf8'));
  } catch (e) {
    throw fail('E_INVALID', `${file} is not JSON: ${e.message}`);
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw fail('E_INVALID', `${file} must be one JSON object {"<take stem>": "<line id>"}`);
  const stemToLine = new Map();
  const skipped = [];
  for (const [k, v] of Object.entries(map)) {
    if (typeof v !== 'string' || !v) { skipped.push(`map ${k}: value is not a name`); continue; }
    const kLine = Object.hasOwn(tl.vo_lines, k), vLine = Object.hasOwn(tl.vo_lines, v);
    if (vLine && !kLine) stemToLine.set(k, v);
    else if (kLine && !vLine) stemToLine.set(v, k);
    else if (kLine && vLine) skipped.push(`map ${k} -> ${v}: both are lines of the cut, direction unclear`);
    else skipped.push(`map ${k} -> ${v}: neither is a line of the cut`);
  }
  return { stemToLine, skipped };
}

/**
 * Dub takes from a folder inside the episode: <line id>.<wav|m4a|mp3|flac|aac> for lines of this cut; with `map`
 * (readTakeMap) a take whose stem is in the map counts for the mapped line (and is no longer read as its own name).
 */
function scanTakes(root, tl, dir, mapFile = null) {
  const realRoot = fs.realpathSync(root);
  const abs = path.resolve(realRoot, dir);
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw fail('E_NOT_FOUND', `no folder ${dir}`);
  }
  if (!(real === realRoot || real.startsWith(realRoot + path.sep))) throw fail('E_FORBIDDEN', `${dir} is outside the episode`);
  const takes = {};
  const { stemToLine, skipped } = mapFile ? readTakeMap(root, tl, mapFile) : { stemToLine: new Map(), skipped: [] };
  const mappedLines = new Set(stemToLine.values());
  for (const name of fs.readdirSync(real).sort()) {
    const ext = path.extname(name).toLowerCase();
    if (!AUDIO_EXT.has(ext)) continue;
    const stem = name.slice(0, -ext.length);
    if (!stemToLine.has(stem) && mappedLines.has(stem)) {
      skipped.push(`${name}: line ${stem} takes its audio from the map`);
      continue;
    }
    const line = stemToLine.get(stem) ?? stem;
    if (!Object.hasOwn(tl.vo_lines, line)) {
      skipped.push(`${name}: no line ${line} in the cut`);
      continue;
    }
    const fileReal = fs.realpathSync(path.join(real, name));
    if (!fileReal.startsWith(realRoot + path.sep)) {
      skipped.push(`${name}: points outside the episode`);
      continue;
    }
    const sec = audioSeconds(fileReal);
    if (sec == null) {
      skipped.push(`${name}: length unknown (not a WAV and no ffprobe answer)`);
      continue;
    }
    if (Object.hasOwn(takes, line)) {
      skipped.push(`${name}: line ${line} already has ${takes[line].file}`);
      continue;
    }
    takes[line] = { file: path.relative(realRoot, path.join(real, name)).split(path.sep).join('/'), dur_f: Math.max(1, Math.round(sec * tl.fps)) };
  }
  return { takes, skipped };
}

const listFlag = (v) => String(v).split(',').map((x) => x.trim()).filter(Boolean);
const oneFlag = (v) => (Array.isArray(v) ? (v.length > 1 ? (() => { throw fail('E_INVALID', 'give --from once; add more pieces with --piece a:b'); })() : v[0]) : v);

/** Pieces from --from/--to and --piece; undefined when none was given. */
function piecesFrom(flags) {
  const from = oneFlag(flags.from);
  const pieces = [];
  if (from !== undefined || flags.to !== undefined) pieces.push([need(from, '--from'), need(flags.to, '--to')]);
  for (const p of flags.piece ?? []) pieces.push(parsePiece(p));
  return pieces.length ? pieces : undefined;
}

function viewLine(tl, id, view, findings) {
  const errs = findings.filter((f) => f.severity === 'error').length;
  const warns = findings.filter((f) => f.severity === 'warn').length;
  const what = view.kind === 'short'
    ? `${(shortLengthF(tl, view) / tl.fps).toFixed(1)} s, ${view.pieces.length} piece${view.pieces.length === 1 ? '' : 's'} ${view.pieces.map(([a, b]) => `${a}..${b}`).join(' ')}`
    : `${view.lang}, ${Object.keys(view.takes ?? {}).length} of ${narratedLines(tl).length} lines`;
  return `${viewName(id, view).padEnd(12)} ${what}  "${view.title ?? ''}"${view.review?.verdict ? `  ${view.review.verdict}` : ''}${errs ? `  ${errs} errors` : ''}${warns ? `  ${warns} warnings` : ''}`;
}

async function viewCmd({ pos, flags }, rootIn, actor, local) {
  const root = path.resolve(rootIn);
  const sub = need(pos[0], 'view subcommand (ls, show, add-short, add-dub, set, rm, suggest)');
  const id = pos[1];
  const tl = load(root);
  const write = async (op, args) => {
    const done = await writeOp(root, { op, args, actor }, { baseRev: baseRevOf(flags), local });
    return { text: `rev ${done.rev} seq ${done.seq}: ${op} ${args.id}`, data: { ok: true, rev: done.rev, seq: done.seq, op, id: args.id } };
  };
  switch (sub) {
    case 'ls': {
      const rows = Object.entries(tl.views ?? {}).map(([vid, view]) => {
        const findings = lint(tl, { root, view: vid }).findings.filter((f) => f.view === vid);
        const render = readRenderJson(root, view.kind, vid);
        return { id: vid, kind: view.kind, title: view.title ?? '', verdict: view.review?.verdict ?? '', ...(view.kind === 'short' ? { length_f: shortLengthF(tl, view) } : { lang: view.lang, takes: Object.keys(view.takes ?? {}).length }), errors: findings.filter((f) => f.severity === 'error').length, warnings: findings.filter((f) => f.severity === 'warn').length, rendered: Boolean(render), built_at: render?.built_at ?? null, line: viewLine(tl, vid, view, findings) + (render ? `  rendered ${render.built_at ?? ''}` : '  not rendered') };
      });
      return { text: rows.length ? rows.map((r) => r.line).join('\n') : 'no views (ai-cut view add-short / add-dub)', data: rows.map(({ line: _l, ...r }) => r) };
    }
    case 'show': {
      const view = viewOf(tl, need(id, '<id>'));
      const findings = lint(tl, { root, view: id }).findings.filter((f) => f.view === id);
      const data = { id, view, ...(view.kind === 'short' ? { length_f: shortLengthF(tl, view), pieces_f: shortPieces(tl, view) } : { lines: dubPlacement(tl, view), missing: narratedLines(tl).filter((l) => !Object.hasOwn(view.takes ?? {}, l)) }), lint: findings, render: readRenderJson(root, view.kind, id) };
      return { text: [viewLine(tl, id, view, findings), ...findings.map((f) => findingLine(f, tl.fps)), JSON.stringify(data, null, 1)].join('\n'), data };
    }
    case 'add-short': {
      if (!isViewId(id)) throw fail('E_INVALID', `view add-short needs an id (${VIEW_ID_RULE})`);
      const pieces = piecesFrom(flags);
      if (!pieces) throw fail('E_INVALID', 'view add-short needs --from <item> --to <item> (and maybe --piece a:b)');
      const view = { kind: 'short', title: flags.title ?? tl.title, pieces, ...(flags.eyebrow !== undefined ? { eyebrow: flags.eyebrow } : {}), hook: parseTextLines(flags.hook, 'hook') ?? [], end: parseTextLines(flags.end, 'end') ?? DEFAULT_END, captions: true, ...(flags.lang ? { lang: flags.lang } : {}), ...(flags['caption-srt'] ? { caption_srt: flags['caption-srt'] } : {}), review: { verdict: '', note: '' } };
      return write('view-add', { id, view });
    }
    case 'add-dub': {
      if (!isViewId(id)) throw fail('E_INVALID', `view add-dub needs an id (${VIEW_ID_RULE})`);
      const lang = need(flags.lang, '--lang');
      const { takes, skipped } = scanTakes(root, tl, need(flags['takes-dir'], '--takes-dir'), flags.map ?? null);
      const view = { kind: 'dub', lang, title: flags.title ?? `${tl.title} (${lang})`, ...(flags['lines-file'] ? { lines_file: flags['lines-file'] } : {}), takes, max_speed: flags['max-speed'] === undefined ? 1.2 : Number(flags['max-speed']), mute_clip_lines: flags.mute ? listFlag(flags.mute) : [], review: { verdict: '', note: '' } };
      const out = await write('view-add', { id, view });
      out.text = [out.text, `${Object.keys(takes).length} takes`, ...skipped.map((x) => `skipped ${x}`)].join('\n');
      out.data.takes = Object.keys(takes).length;
      out.data.skipped = skipped;
      return out;
    }
    case 'set': {
      const view = viewOf(tl, need(id, '<id>'));
      const patch = {};
      if (flags.title !== undefined) patch.title = flags.title;
      if (flags.eyebrow !== undefined) patch.eyebrow = flags.eyebrow === '' ? null : flags.eyebrow;
      if (flags.hook !== undefined) patch.hook = parseTextLines(flags.hook, 'hook');
      if (flags.end !== undefined) patch.end = parseTextLines(flags.end, 'end');
      const pieces = piecesFrom(flags);
      if (pieces) patch.pieces = pieces;
      if (flags.captions !== undefined) patch.captions = boolFlag(flags.captions);
      if (flags.lang !== undefined) patch.lang = flags.lang;
      if (flags['caption-srt'] !== undefined) patch.caption_srt = flags['caption-srt'] || null;
      if (flags['max-speed'] !== undefined) patch.max_speed = Number(flags['max-speed']);
      if (flags.mute !== undefined) patch.mute_clip_lines = listFlag(flags.mute);
      if (flags['lines-file'] !== undefined) patch.lines_file = flags['lines-file'] || null;
      if (flags['takes-dir'] !== undefined) patch.takes = scanTakes(root, tl, flags['takes-dir'], flags.map ?? null).takes;
      if (flags.verdict !== undefined || flags.note !== undefined) {
        const verdict = flags.verdict === "''" ? '' : flags.verdict;
        if (verdict !== undefined && !VIEW_VERDICTS.includes(verdict)) throw fail('E_INVALID', `a view verdict is '', approve or redo, got "${verdict}"`);
        patch.review = { ...(view.review ?? {}), ...(verdict !== undefined ? { verdict } : {}), ...(flags.note !== undefined ? { note: flags.note } : {}) };
      }
      if (!Object.keys(patch).length) throw fail('E_INVALID', 'view set: nothing to change (see ai-cut help)');
      return write('view-set', { id, patch });
    }
    case 'rm':
      viewOf(tl, need(id, '<id>'));
      return write('view-remove', { id });
    case 'suggest': {
      const out = await runPreview(['--root', root, '--suggest-shorts'], { cmd: compileCommand(), inheritStderr: true, what: 'suggest shorts', timeoutMs: 10 * 60_000 });
      if (out?.ok === false) throw fail(out.error ?? 'E_RENDER', out.message ?? 'suggest failed');
      const { rows, skipped } = suggestionRows(tl, out); // shared with POST /api/cut/view/suggest
      const views = rows.map((r) => ({ suggested_id: r.id, view: r.view }));
      const added = [];
      if (flags.add) {
        // unlike the route (which skips a taken id), the CLI gives a taken id the next free one
        for (const r of rows) {
          const cur = load(root);
          const vid = cur.views && Object.hasOwn(cur.views, r.id) ? nextViewId(cur) : r.id;
          const w = await write('view-add', { id: vid, view: r.view });
          added.push({ id: vid, rev: w.data.rev });
        }
      }
      const lines = rows.map((r, k) => `${added[k]?.id ?? r.id}: ${r.pieces.map(([a, b]) => `${a}..${b}`).join(' ')}  ${(r.length_f / tl.fps).toFixed(1)} s  ${r.hook.map((h) => h[0]).join(' | ')}`);
      return { text: [...lines, ...skipped.map((x) => `skipped ${x.suggestion ?? ''}: ${x.why}`), flags.add ? `added ${added.length}` : '(not added: run with --add)'].join('\n'), data: { suggestions: views, skipped, added, raw: out } };
    }
    default:
      throw fail('E_INVALID', `unknown view subcommand "${sub}"`);
  }
}

/** edit/cut/views/<kind>/<id>/render.json, or null. */
function readRenderJson(root, kind, id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'edit', 'cut', 'views', kind, id, 'render.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function versionCmd({ pos, flags }, rootIn, actor, local) {
  const root = path.resolve(rootIn);
  const sub = need(pos[0], 'version subcommand (save, ls, diff, restore, rm)');
  const name = pos[1];
  switch (sub) {
    case 'save': {
      const r = saveVersion(root, { name: need(name, '<name>'), note: flags.note ?? '', force: Boolean(flags.force), actor });
      return { text: `saved version ${r.name} (rev ${r.rev}) -> ${r.file}`, data: { ok: true, ...r } };
    }
    case 'ls': {
      const list = listVersions(root);
      const fps = load(root).fps;
      return { text: list.length ? list.map((v) => (v.error ? `${v.name}  unreadable: ${v.error}` : `${v.name.padEnd(20)} rev ${v.rev}  ${v.saved_at}  ${v.actor ?? ''}  ${(v.dur_f / fps).toFixed(1)} s${v.note ? `  "${v.note}"` : ''}`)).join('\n') : 'no versions (ai-cut version save <name>)', data: list };
    }
    case 'diff': {
      const tl = load(root);
      const data = versionDiff(root, need(name, '<name>'), tl);
      const lines = data.changes.map((c) => `${c.at_f != null ? timecode(c.at_f, tl.fps) : '--:--:--:--'}  ${c.text}`);
      return { text: [`version ${name} (rev ${data.from_rev}) -> now (rev ${data.to_rev}): ${data.changes.length} changes`, ...lines].join('\n'), data };
    }
    case 'restore': {
      const done = await restoreVersion(root, need(name, '<name>'), actor, { baseRev: baseRevOf(flags), local });
      return { text: `rev ${done.rev} seq ${done.seq}: went back to version ${name} (one undo step)`, data: { ok: true, ...done } };
    }
    case 'rm': {
      const r = deleteVersion(root, need(name, '<name>'));
      return { text: `moved version ${r.name} to ${r.trashed}`, data: { ok: true, ...r } };
    }
    default:
      throw fail('E_INVALID', `unknown version subcommand "${sub}"`);
  }
}

/** plan [--out F]: py/plan.py (AI_CUT_PLAN_CMD in tests). Prints the plan JSON; with --out writes it and prints a summary. */
async function planCmd(flags, rootIn) {
  const root = path.resolve(rootIn);
  load(root); // a clear error for a folder with no timeline
  const out = flags.out === undefined ? null : path.resolve(String(flags.out));
  const data = await runPreview(['--root', root, ...(out ? ['--out', out] : [])], { cmd: planCommand(), what: 'plan', timeoutMs: 120_000 });
  if (data?.ok === false) throw fail(typeof data.error === 'string' && data.error.startsWith('E_') ? data.error : 'E_RENDER', data.message ?? 'plan failed');
  return { text: out ? `wrote ${data.file}: rev ${data.rev}, ${data.layers} layers, ${data.segments} audio segments, ${data.warnings} warning(s)` : JSON.stringify(data), data };
}

/** compile --view <id> [--tiktok] [--key-only]: py/compile.py (AI_CUT_COMPILE_CMD in tests), its final JSON line. */
async function compileCmd(flags, rootIn) {
  const root = path.resolve(rootIn);
  if (flags.view === undefined && !flags['key-only'] && !process.env.AI_CUT_COMPILE_CMD) {
    // the main compile prints its own progress and takes its own flags (--only, --pick, --size, --jobs, --edl-only):
    // hand the command line straight to py/compile.py, as the ai-cut wrapper does
    const raw = process.argv.slice(3).filter((a, i, all) => a !== '--local' && a !== '--actor' && !a.startsWith('--actor=') && all[i - 1] !== '--actor');
    // with no --root, the episode is the current folder, as for every other command
    if (!raw.some((a) => a === '--root' || a.startsWith('--root='))) raw.push('--root', root);
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync('python3', [path.join(path.dirname(fileURLToPath(import.meta.url)), 'py', 'compile.py'), ...raw], { stdio: 'inherit' });
    if (r.status !== 0) throw fail('E_RENDER', `compile stopped with exit code ${r.status ?? r.signal}`);
    return { text: '', data: { ok: true } };
  }
  if (flags.view !== undefined) viewOf(load(root), flags.view);
  const args = ['--root', root, ...(flags.view !== undefined ? [`--view=${flags.view}`] : []), ...(flags.tiktok ? ['--tiktok'] : []), ...(flags['key-only'] ? ['--key-only'] : [])];
  // a view render gets a time limit (py/views.py stops its own children on SIGTERM); the main compile has none
  const timeoutMs = flags.view !== undefined ? Number(process.env.AI_CUT_VIEW_TIMEOUT_MS ?? 60 * 60_000) : 0;
  const data = await runPreview(args, { cmd: compileCommand(), inheritStderr: true, what: 'compile', timeoutMs });
  if (data?.ok === false) throw fail(typeof data.error === 'string' && data.error.startsWith('E_') ? data.error : 'E_RENDER', data.message ?? data.error ?? 'compile failed');
  return { text: JSON.stringify(data, null, 1), data };
}

/**
 * import [--force]: runs YOUR importer (AI_CUT_IMPORT_CMD, a JSON argv array) with `--root <episode> [--force]`; it must
 * write edit/timeline.json (see docs/DESIGN.md). ai-cut ships no importer: start from media with `ai-cut new`.
 * The importer's progress goes to stderr; the result lists what it could not carry over (legacy.import_notes).
 */
function importCmd(flags, rootIn) {
  const root = path.resolve(rootIn);
  const env = process.env.AI_CUT_IMPORT_CMD;
  if (!env) throw fail('E_INVALID', 'no importer configured: set AI_CUT_IMPORT_CMD to a JSON argv array (your converter), or start from a media folder with `ai-cut new`');
  let cmd;
  try {
    cmd = JSON.parse(env);
  } catch {
    throw fail('E_INVALID', 'AI_CUT_IMPORT_CMD must be a JSON argv array, e.g. ["python3","my_importer.py"]');
  }
  const r = spawnSync(cmd[0], [...cmd.slice(1), '--root', root, ...(flags.force ? ['--force'] : [])], { stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.error) throw fail('E_RENDER', `could not run the importer: ${r.error.message}`);
  if (r.status !== 0) throw fail(r.status === 2 ? 'E_INVALID' : 'E_RENDER', `the importer stopped (exit ${r.status ?? r.signal}); nothing was written unless it said so`);
  const tl = load(root);
  const notes = tl.legacy?.import_notes ?? [];
  const text = [`imported: ${Object.keys(tl.slots).length} slots, rev ${tl.rev} -> ${path.join(root, 'edit', 'timeline.json')}`,
    ...(notes.length ? [`not carried over (${notes.length}, kept in the timeline; ai-cut show and lint repeat them):`, ...notes.map((n) => `  ${n.kind}: ${n.message}`)] : ['nothing left behind'])];
  return { text: text.join('\n'), data: { ok: true, rev: tl.rev, slots: Object.keys(tl.slots).length, import_notes: notes } };
}

/** Atomic write: temp file then rename. */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** queue [--write]: --write saves edit/cut/queue.json and a markstill per marked entry (skipped if preview.py cannot). */
async function queueCmd(tl, root, flags) {
  const abs = path.resolve(root);
  const data = redoQueue(tl, readLog(root), { root: abs });
  if (flags.write) {
    for (const e of data.entries) {
      if (!e.marks?.length) continue;
      try {
        const out = await runPreview(['markstill', '--root', abs, `--id=${e.id}`, ...(e.target === 'vo_line' ? ['--vo'] : [])], { timeoutMs: 120_000 });
        // relative to the episode root (the preview contract); an absolute answer from an older preview.py is made relative
        e.markstill = typeof out.file === 'string' ? (path.isAbsolute(out.file) ? path.relative(abs, out.file) : out.file) : null;
      } catch (err) {
        e.markstill = null;
        console.error(`ai-cut: markstill ${e.id} skipped: ${err.message}`);
      }
    }
    const file = path.join(abs, 'edit', 'cut', 'queue.json');
    writeAtomic(file, JSON.stringify({ rev: tl.rev, written_at: new Date().toISOString(), ...data }, null, 1) + '\n');
    data.written = file;
  }
  return { text: queueText(data) + (data.written ? `\nwritten: ${data.written}` : ''), data };
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help') return console.log(HELP);
  if (cmd === '--version' || (cmd === 'version' && rest.length === 0)) return console.log(JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version);
  if (cmd === 'serve') {
    const { serveMain } = await import('./server.mjs');
    try {
      const code = await serveMain(rest);
      if (code != null) process.exitCode = code;
    } catch (e) {
      console.error(`ai-cut serve: ${e.message}`);
      process.exitCode = 1;
    }
    return;
  }
  let asJson = rest.includes('--json');
  try {
    const parsed = parseArgv(rest);
    asJson = Boolean(parsed.flags.json);
    const actor = parsed.flags.actor ?? process.env.AI_CUT_ACTOR ?? 'agent';
    const result = await run(cmd, parsed, parsed.flags.root ?? process.cwd(), actor);
    console.log(asJson ? JSON.stringify(result.data, null, 1) : result.text);
    if (result.exitCode) process.exitCode = result.exitCode;
  } catch (e) {
    if (asJson) console.log(JSON.stringify({ ok: false, code: e.code ?? 'ERROR', error: e.message }));
    console.error(`ai-cut: ${e.code ?? 'error'}: ${e.message}`);
    process.exitCode = 1;
  }
}

main(process.argv.slice(2));
