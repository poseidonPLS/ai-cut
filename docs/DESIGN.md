# ai-cut design

This is the design document for `ai-cut`, an agent-first video timeline editor. It records the decisions, the
`timeline.json` schema, the edit operations, the daemon API, and the contracts for each part of the system. Code
comments in this repository point to sections of this file by name. Agents edit through the CLI or MCP. A human
reviewer watches, switches takes, marks, comments and approves, and can still edit by hand.

## Decisions

- Own editor, not a wrapper around a desktop NLE. A one-way `.otio` export is the escape hatch.
- Source of truth: `<episode>/edit/timeline.json` plus an append-only `edit/timeline.ops.jsonl`. It is opt-in by
  file presence. An episode with no timeline is not touched.
- Integer frames at an explicit project `fps`. There are no float seconds in the timeline.
- Slots (identity, candidates, provenance, review, lock) are separate from track placements.
- One ops library (Node stdlib only) is used by the CLI, the MCP server and the daemon. Python (compiler, preview,
  lint helpers, plan) only reads `timeline.json`.
- Single writer: when `ai-cut serve` is running it is the only writer, with `baseRev` checks. When it is not
  running, writes use a lockfile (`edit/.timeline.lock`) and an atomic rename.
- The daemon listens on loopback only (default port 7878, env `AI_CUT_PORT`). There is no token or cookie. Writes
  are accepted from loopback with an Origin check. Do not expose it to a network.
- Preview is server-rendered: video-only 640x360 segments (one per V1 placement) and one global preview audio
  track, joined by stream copy into one MP4. The browser does no live compositing for the Director page.
- Candidates (video takes, narration takes, graphic variants, music) get a small in-context snippet. Auditioning a
  candidate never changes the timeline. Picking one does.
- HD: double-click a clip to see that clip in HD in place (the original file, or a quick 1080p render if layers
  sit on it). HD pieces are a temporary cache.
- Graphics: a composition plus settings, 640x360 at 12 fps drafts from a warm headless Chrome, variants as
  candidates, click-to-point through a rectangle map in 0..10000 units. No sub-layer alpha passes.
- Review state is simple: a verdict, tags, a note, drawn marks (0..10000 vector format) and comments. There is one
  review system, stored on the slot.
- The human actor key is `editor`. Agents use their own names (`--actor` or `AI_CUT_ACTOR`).
- Nothing in ai-cut runs a paid or remote render service. The redo queue only prints commands that the project
  supplies itself.
- Verdicts are `''`, `approve`, `snip`, `fix`, `reroll`, `reject`, `superseded`.

### Phases

| Phase | Scope |
|---|---|
| P0 | `timeline.json` schema, ops, store, `ai-cut` CLI, compiler |
| P1 | Segment preview, candidate snippets and switch, HD on demand, Director page, daemon as single writer, stdio MCP |
| P2 | Redo queue, lint, diff, strips, "changed since I last watched" |
| P3 | Graphics settings, draft bakes, variants, click-to-point, one headless seek contract |
| P4 | `.otio` export, Shorts and dub views, volume lanes, slip, versions |
| Robustness | Damage-safe store, backups, doctor, fuzz tests |
| Cut.app | Native Mac shell with a live viewer and a full editing UI |

New episodes start with `ai-cut new --root <episode>`, which builds a timeline from a folder of media. A project
that already has a finished cut can supply its own importer through `AI_CUT_IMPORT_CMD` (see `ai-cut import`).
There is no built-in importer for any other editor's project format.

### Layout

```
cli.mjs          ai-cut command
mcp.mjs          stdio MCP server (same ops as the CLI)
server.mjs       ai-cut serve: the loopback daemon
lib/schema.mjs   schema version, frame math, validate()
lib/ops.mjs      pure reducer: apply(timeline, op) -> {timeline, inverse}
lib/store.mjs    load, atomic save, ops log append, lockfile, rev
lib/routes.mjs   daemon routes (/api/cut/*, /cut-ui/*)
lib/client.mjs   CLI front door: daemon when it answers, lockfile path otherwise
lib/queue.mjs    redo queue; lib/lint.mjs, lib/diff.mjs, lib/history.mjs
lib/vo.mjs       narration re-timing
lib/views.mjs, lib/versions.mjs, lib/otio.mjs, lib/gfx.mjs, lib/doctor.mjs, lib/backups.mjs
py/              compile.py, preview.py, plan.py, views.py, mixdown.py, segments.py, shorts.py, textcard.py
gfx/             bake.mjs (baker), chrome.mjs, shim.js (settings shim injected into graphic pages)
ui/              Director page and the NLE page (ui/nle/)
app/             Cut.app (Swift)
```

Python needs Pillow for Shorts and text cards. ffmpeg is required for everything that renders.

## timeline.json

Schema version 1. All times are integer frames at `fps`. `seconds = frames / fps`.

```json
{
  "schema_version": 1,
  "rev": 12,
  "episode_id": "demo",
  "title": "Demo episode",
  "lang": "en",
  "fps": 24,
  "size": [1920, 1080],
  "audio_master": {"lufs": -14.0, "tp_db": -1.5, "sample_rate": 48000},

  "vo_lines": {
    "b5-3": {"speaker": "Narrator", "voice": "narrator", "text": "Thanks for watching.", "wav": "vo/lines/b5-3.wav",
              "dur_f": 81, "candidates": {}, "active": null, "review": {"verdict": ""}, "locked": false}
  },

  "slots": {
    "b5-3": {
      "kind": "video",
      "chapter": "5. Ending",
      "medium": "render",
      "active": "c1",
      "locked": false,
      "review": {"verdict": "", "tags": [], "note": "", "marks": [], "marks_at_f": null},
      "comments": [],
      "candidates": {
        "c1": {"file": "clips/5.3.mp4", "kind": "render", "dur_f": null, "has_audio": true,
               "provenance": {"engine": "my-renderer", "prompt_file": "prompts/5.3.txt", "refs": [],
                              "job_id": null, "licence": "own-generated", "credit": null}}
      }
    }
  },

  "tracks": [
    {"id": "V1", "kind": "video", "items": [
      {"id": "v1_047", "slot": "b5-3", "start_f": 10051, "dur_f": 81,
       "src_in_f": 77, "src_out_f": 174, "speed": 1.2, "hold_f": 0,
       "transition": "cut", "vo_line": "b5-3", "audio": {"enabled": true, "gain": 1.0}}
    ]},
    {"id": "G1", "kind": "gfx", "items": [
      {"id": "g1_001", "slot": "5.3-title", "start_f": 10051, "dur_f": 81,
       "file": "overlays/b5-3-title.mov", "transparent": true, "anchor": null}
    ]},
    {"id": "CAP", "kind": "captions", "items": [
      {"id": "cap_002", "line": "b0-2", "start_f": 76, "dur_f": 72, "en": "This week...",
       "pos": "bottom", "box": {"h": 84, "x0": 660, "x1": 1259}}
    ]},
    {"id": "A_VO", "kind": "audio", "role": "dialogue", "items": [
      {"id": "vo_047", "line": "b5-3", "start_f": 10051, "dur_f": 81, "gain": 1.0}
    ]},
    {"id": "A_MUS", "kind": "audio", "role": "music", "duck": {"under": ["A_VO", "V1"]}, "items": [
      {"id": "mus_a", "file": "audio/bed-a.wav", "start_f": 0, "dur_f": 4000, "in_f": 0,
       "gain_db": -17.0, "fade_in_f": 36, "fade_out_f": 96}
    ]}
  ],

  "markers": [{"id": "mk_1", "at_f": 10060, "actor": "editor", "label": "check this", "color": "yellow"}],
  "seen": {"editor": 10}
}
```

Rules:

- `rev` goes up by one on every applied op. `seen.<actor>` is the rev that actor last looked at.
- Item ids are stable and never reused. Slot ids are the shot ids used by the pipeline that made the clips.
- V1 items do not overlap and are sorted by `start_f`. Other tracks may overlap.
- A source time that does not land on a frame may be kept in an item's `legacy` object so a compiler can reproduce
  an imported cut exactly. New edits use frames only.
- `review.verdict` is one of the verdicts listed under Decisions. Marks use a 0..10000 vector format (the x and y
  of every point are fractions of the frame times 10000).
- A locked slot or VO line accepts `add-candidate`, `comment` and `mark`. It refuses anything that changes its
  picture, sound or timing until `unlock`.
- Optional data (views, `gain_pts`, `late_f`, `in_f`/`out_f` on narration, `legacy`) is absent unless used. A
  timeline without it behaves exactly as a plain one.

## Ops

Each op is `{op, args, actor, base_rev?}` and one line in `timeline.ops.jsonl` as
`{seq, rev, ts, actor, op, args, inverse}`. The inverse is stored with the line, so undo is exact.

Core set: `insert`, `remove`, `move`, `trim` (in and out, frames), `set-speed`, `add-candidate`, `pick-candidate`,
`set-verdict`, `mark`, `comment`, `lock`, `unlock`, `add-marker`, `remove-marker`, `set-gain`, `set-seen`, `undo`,
`redo`. Later phases add `approve` (verdict approve plus lock in one op), `reorder`, `slip`, `set-gain-points`,
`view-add`, `view-set`, `view-remove`, `restore`, `finalize-candidate`, and the editing set in "U3 editing".

`reorder {id, before}`: V1 item `id` goes directly before V1 item `before` (`null` means to the end). Already
being there is refused (`E_INVALID`). A locked shot is refused (`E_LOCKED`). The V1 items from the old to the new
position are laid end to end from that span's first `start_f`. Everything outside the span stays put, so the cut
keeps its length. Every item on every non-music track travels with the V1 item whose span held its `start_f`, at
the same offset. Items with no owner and music beds never move. Other shots only shift in time, which locks allow
(as ripple does). CLI: `ai-cut reorder <item> --before <item> | --to-end`.

Timing behaviour: `trim`, `set-speed`, `remove` and `insert` on V1 take `--ripple` (on by default). Later V1 items
and every item on other tracks that starts at or after the edit point shift by the same number of frames.

Trim details:

- A start trim by k timeline frames (k below 0 means earlier) shifts caption items that start inside the shot, and
  whose line has no item on a `role: dialogue` track (clip-sound captions), by -k so they stay on their picture. A
  caption pushed before the shot is clamped to its start and shortened, and dropped if nothing is left (undo
  restores it). Captions with a narration item, VO and G1 items stay on their frames.
- `trim` refuses (`E_INVALID`, "past the end of the take") a new `src_out_f` above the active candidate's
  `dur_f`, or a new `src_in_f` below 0. Only the edges the op changes are checked.
- `trim` takes an optional `hold_f` (integer, 0 or more; CLI `--hold`). Duration is
  `round((out - in) / speed) + hold_f`. The Director's end-edge drag takes frozen frames first, then picture.
  Extending never adds hold.

CLI: `ai-cut <cmd> --root <episode> [--actor <name>] [--json]`. Read commands: `show`, `ls`, `get <id>`,
`log [--since-rev N | --since-actor A]`, `changed --since-rev N`, `validate`. When `--root` is omitted the CLI
reads `AI_CUT_ROOT`.

### Compiler behaviour to keep

- Every looped still input is bounded with `-t <duration + 0.5>`. Each segment encode has a timeout and a retry.
  There is one joined clip-sound track, not per-segment lossy audio, which would drift.
- Speed uses `setpts` and `atempo`. Short sources are held with `tpad=stop_mode=clone`.
- Mix: music beds with crossfades, a sidechain duck keyed on clip sound and narration, two-pass loudness
  normalisation to the timeline's `audio_master`, AAC 48 kHz, `+faststart`, explicit BT.709 tags.
- Preview segment encode: `libx264 -preset ultrafast -crf 24 -profile:v main -level 3.1 -g 24 -bf 0
  -x264-params repeat-headers=1`, `-an`, BT.709 tags. Segments are joined with `-f concat -c copy` plus the
  audio track.

## P1 contract

Preview, candidates, HD, daemon, Director page. Everything P1 writes in an episode goes under `edit/cut/preview/`.
All paths in JSON are relative to the episode root. `py/preview.py` prints progress lines to stderr and exactly
one JSON object on stdout.

### py/preview.py

| Command | Does | stdout JSON |
|---|---|---|
| `build --root R [--jobs N]` | 640x360 video-only segment per V1 item (overlays composited, captions not burned), one preview audio track (clip sound, narration, music with ducking, one-pass loudness, AAC 128k), stream-copy join to `preview/preview.mp4` (replaced atomically), `preview/captions.vtt`, one 320x180 thumb per item, `preview/manifest.json` | the manifest |
| `status --root R` | no rendering | `{built, stale, stale_items: [ids], manifest}` |
| `snippet --root R --slot S --cand C [--vo]` | in-context audition of one candidate: up to 1.5 s of the neighbours before and after, the candidate in the middle, with sound. Video candidate: fitted to the slot (same `dur_f`, same speed, source in-point = the current item's `src_in_f`, clamped to the candidate's length). Narration candidate (`--vo`, S = VO line id): picture unchanged, that line replaced in the mix at its natural length. The timeline is not changed | `{file, lead_f, dur_f, tail_f, delta_f}` (`delta_f` = candidate length minus slot length) |
| `hd --root R --item ID` | that V1 item at full size with the mix sound for its range (reuses the compiler's segment cache) | `{file, dur_f}` |
| `still --root R --frame F [--no-overlays]` | one full-size composited frame as JPEG | `{file, frame}` |
| `prune --root R` | deletes `hd/` and `still/` files older than 24 h and snippets whose candidate no longer exists | `{removed: n}` |

`manifest.json`: `{rev, fps, total_f, file, audio_key, built_at, items: [{id, slot, start_f, dur_f, key, thumb}],
warnings: []}`. `stale` means any V1 item key or the audio key differs from what the current timeline would
produce. Cache keys follow the compiler's rules. Every output is written to a temp name and renamed.

### Daemon API

`ai-cut serve [--root DIR]... [--port 7878]` serves `/api/cut/*`, `/cut-ui/*`, `/api/health` and `/api/events`
on 127.0.0.1 only. Every episode it touches must sit inside one of the `--root` folders (default: the current
directory). `/` redirects to the NLE page `/cut-ui/nle/`. `/director` redirects to `/cut-ui/director.html`.

| Route | Body or query | Returns |
|---|---|---|
| `GET /api/cut/episodes` | | `[{root, episode_id, title, rev, fps, total_f, flagged, locked}]` for episodes under the served roots that have `edit/timeline.json` |
| `GET /api/cut/timeline?root=` | | `{timeline, preview: {built, stale, stale_items, manifest}, changed: {since_rev, ids}, jobs}`. `changed` is what other actors touched since `seen.editor` |
| `POST /api/cut/op` | `{root, baseRev?, actor, op, args}` | `{ok, rev, ids}`, or `409 {error: "E_CONFLICT", rev}`. Other op errors are `400 {error: code, message}` |
| `POST /api/cut/undo`, `/redo` | `{root, baseRev?, actor}` | `{ok, rev, ids}` |
| `POST /api/cut/preview` | `{root}` | `{ok, state}`. One build per root at a time, repeated requests coalesce |
| `POST /api/cut/snippet` | `{root, slot, cand, vo?}` | `{url, lead_f, dur_f, tail_f, delta_f}` |
| `POST /api/cut/hd` | `{root, item}` | `{url, dur_f}` |
| `POST /api/cut/still` | `{root, frame, overlays?}` | `{url}` |
| `GET /api/cut/media?root=&p=` | `p` relative to the root | the file, with HTTP Range. Refuses any path that resolves outside the root |

Server-sent events on `/api/events`: `cut:updated {root, rev, actor, op, ids}` after every write (also when the
file changes on disk from outside), `cut:preview {root, state: "building"|"ready"|"error", done, total, message?}`,
and later `cut`, `cut:view`, `cut:export` and `cut-ask`. After every successful op the daemon starts a preview
build for that root, debounced by 1 s.

Single writer: the daemon serialises writes per root in an in-process queue and also uses the store's lockfile.
`ai-cut` write commands POST to the daemon when `GET /api/health` answers (checked at most every 5 s), and fall
back to the lockfile path when it does not. `--local` forces the lockfile path.

### Director page

Served at `/director`. One player on `preview.mp4`. A thin timeline strip (thumbs on V1, rows for graphics,
captions, narration, music). Candidate pills per slot and VO line: click to play the snippet, "Pick" to run
`pick-candidate`. Double-click a clip for HD of that clip, returning to the preview when it ends or on Esc. A
paused frame offers "Zoom": a full-size still with pan. The reviewer can set a verdict, tags, a note, draw marks
and comment. Approve is verdict approve plus lock. A status board lists flagged shots, shots awaiting a pick, a
stale preview, and what changed since the reviewer last watched, with a play-through of only the changed shots that
ends by sending `set-seen`. Minimal edits: trim in/out at the playhead, nudge, undo, redo. The layout works at
phone width: watch, switch, approve, redo, note.

## P2 contract

Redo queue, lint, diff, strips, changes feed. Nothing in P2 runs a tool that costs money or calls a network: the
queue only prints commands. All new reads are pure functions of `timeline.json` and the ops log (Node, no
dependencies), so the CLI, the MCP server and the daemon share them.

### Node libs

- `lib/history.mjs`: `timelineAt(current, log, rev)` returns the timeline as it was at `rev` by applying the
  `inverse` of every log line with `rev` above the target, newest first, without touching the file. `E_NOT_FOUND`
  if `rev` is outside `0..current.rev` or the log does not reach it, `E_INVALID` on duplicate revs. One clone, one
  validation at the end. Diffs build the newer rev first and walk on to the older one (`timelinePair`).
- `lib/diff.mjs`: `diff(a, b, {log?})` returns `{from_rev, to_rev, changes: [{kind, id, slot, track, at_f, text,
  actors}]}`. One plain sentence per change in `text` ("b0-8: take c2 picked (was c1), 5.1 s longer"). Kinds:
  `item-added`, `item-removed`, `item-moved`, `item-trimmed`, `item-speed`, `item-gain`, `take-added`,
  `take-picked`, `verdict`, `comment`, `marks`, `locked`, `unlocked`, `marker`, `ripple`. Items whose only change
  is `start_f` moving by the same amount after an edit point collapse into one `ripple` entry ("41 later clips
  moved 0.5 s earlier"). A lone mover is `item-moved`. `text` is for a person: plain words, no verdict codes, item
  ids, revs or timecodes (the row carries `at_f`). `actors` is the set of actors of the log lines in the range that
  touched the change's ids with an op that makes that kind of change (undo and redo count as the op they reverse).
  Changes are sorted by `at_f`. The default `from` is `seen.editor`, clamped into what the log can rebuild. An
  explicit out-of-reach `from` is `E_NOT_FOUND`. `changed.ids` in `GET /api/cut/timeline` comes from this diff minus
  `ripple` rows and minus changes made only by the human editor, so a shot that only slid in time is not "changed".
- `lib/lint.mjs`: `lint(tl, {root?, final?})` returns `{ok, counts: {error, warn, info}, findings: [{rule,
  severity, ids, at_f, message}]}`. `ok` means no errors. Rules:

  | rule | severity | fires when |
  |---|---|---|
  | `clip-reuse` | error | two V1 items play the same file with overlapping source ranges (info if the ranges do not overlap) |
  | `short-piece` | error | a V1 item runs under 2 s |
  | `hold` | warn | `hold_f > 0` (last frame frozen to fill) |
  | `speed` | warn | speed under 0.8 or over 1.5 |
  | `v1-gap` | error | a hole between V1 items (plays black) |
  | `missing-file` | error | a file the cut plays is not on disk (only with `root`) |
  | `rejected-in-cut` | error | a V1 slot whose verdict is `reject` or whose active take is `superseded` |
  | `flagged` | info | a slot or VO line with a redo verdict |
  | `vo-overlap` | error | two A_VO items overlap (1 to 2 frames is a warning) |
  | `caption-overlap` | warn | two CAP items at the same `pos` overlap by more than 1 frame |
  | `caption-orphan` | warn | a caption past the end of V1 |
  | `music-short` | warn | music ends more than 1 s before the cut, or a hole between beds |
  | `src-overrun` | warn | `src_out_f` past the take's known `dur_f` with no hold |
  | `no-credit` | warn | active take with a licence other than `own-generated` and no `credit` |
  | `unapproved` | error, `final` only | V1 slots not approved and locked (one finding listing every id) |
  | `flagged-final` | error, `final` only | any redo verdict left |

  Later phases add `vo-late`, `view-broken`, `short-length`, `dub-missing`, `dub-overrun`, `draft-in-cut`,
  `gfx-stale`, `import-gap` and `vo-tail` (info: a shot 0.25 s or more off the tail rule, only once it was applied).

- `lib/tailrule.mjs`: `ai-cut tail-rule` and MCP `cut_tail_rule`. `tailPlan(tl, ends, {gfx, video, skip})` is pure and
  returns the trims; `ends` is seconds to the last word per narration file (the file minus its trailing silence, by
  ffmpeg silencedetect at -40 dB). `edit/cut/speech-ends.json` caches `{rule, files: {<file>: {key, end_s}}}`. `rule`
  holds the settings of the last `--apply`, and lint reads those. The plan is tried on a copy first: a shot with no
  room is listed under `refused` and the rest still goes. It is written as one `trim_many {trims: [{id, out_f, hold_f}]}`
  op against the rev it was planned on, so one undo takes the whole pass back.

- `lib/queue.mjs`: `redoQueue(tl, log, {root})` returns `{entries, commands}`. One entry per slot or VO line whose
  verdict is `snip`, `fix`, `reroll` or `reject`, and per view the reviewer asked to redo:
  `{id, target: 'slot'|'vo_line'|'view', item, at_f, tc, dur_f, need_s, verdict, note, tags, marks, marks_at_f,
  comments, medium, active, file, prompt_file, engine, flagged_rev, flagged_by, status, new_candidates, route,
  paid, command}`.
  - `flagged_rev` and `flagged_by` come from the last log line that set this verdict (null if it was imported that
    way).
  - `status` is `todo`, or `take_ready` when a candidate was added after `flagged_rev`. The reviewer decides: an
    approve or a cleared verdict takes it off the queue.
  - `need_s` is the time the shot covers in the cut plus 2 seconds, so a replacement has room to trim.
  - Built-in routes: `snip` is `trim` (free, `ai-cut trim <item> --in <f> --out <f>`); `reroll` of a code-made
    graphic is `gfx-edit` (free, `ai-cut gfx variant ...`, with the settings the reviewer pointed at); a view is
    `view-render` (free, `ai-cut compile --view=<id>`).
  - Everything else comes from hooks. The queue has no built-in knowledge of any render service. Hooks live in
    `<root>/edit/redo.json` (or the file named by `AI_CUT_REDO_CONFIG`) with the keys `fix` (verdict `fix`),
    `reroll`, `replace` (verdict `reject`) and `vo_retake` (a flagged VO line). Each value is a command template
    string, or `{command, paid, follow_up, hint}`. With no hook the entry carries a `hint` and no command. A
    broken file is reported on every entry instead of being ignored.
  - Placeholders: `{id} {file} {abs_file} {note} {need_s} {kind} {rev} {root} {text}`. Every value is shell-quoted
    before it is interpolated. Newlines in free text become spaces and leading dashes are removed. A take path that
    is absolute or contains `..` builds no command (`command: null` plus a `hint`).
  - `commands` groups entries that have the same route and the same command text, so one command can cover many
    ids. Paid hooks print "paid: ask before running". Nothing is ever executed by ai-cut.
  - A new take comes back through `ai-cut add-candidate`.
- New op `approve` (verdict `approve` plus lock, one undo step) for a slot or VO line.

### py/preview.py additions

The ffmpeg build used here has `tile` and `drawbox` but may lack `drawtext`, so strips carry no burned-in text.

| Command | Does | stdout JSON |
|---|---|---|
| `strip --root R (--item ID \| --slot S --cand C [--vo] \| --from-f A --to-f B) [--n 6] [--cols 3]` | one JPG contact sheet (each tile 640x360): an item shows its source range as cut, slot plus cand shows the whole take, a range shows frames of the cut with overlays | `{file, cols, rows, tiles: [{i, frame_f, tc, src_s?}]}` |
| `markstill --root R --id S [--vo]` | 1280x720 still at `review.marks_at_f` (else the shot's middle) with a red box round each mark | `{file, frame_f, boxes: [{i, type, color, text, x0, y0, x1, y1}]}` (0..10000) |

Outputs are content-addressed in `edit/cut/preview/strips/`.

### Daemon, CLI, MCP

- `GET /api/cut/queue?root=`, `GET /api/cut/lint?root=[&final=1]`,
  `GET /api/cut/diff?root=&from=<rev>[&to=<rev>]` (default `from` is `seen.editor`, `to` is current).
- `ai-cut queue [--write]` (`--write` also saves `edit/cut/queue.json` and a `markstill` per marked entry),
  `ai-cut lint [--final]` (exit 2 on errors), `ai-cut diff --from-rev N [--to-rev M]`, `ai-cut approve <id> [--vo]`,
  `ai-cut strip ...`, `ai-cut markstill <id> [--vo]`.
- MCP: `cut_queue`, `cut_lint`, `cut_diff`.

### Director lists

Three short lists under the player, one line per row, a click seeks to the shot: To redo (status "With agents" or
"New take ready"), Checks (errors and warnings), What changed (the diff since the reviewer last watched, with the
reviewer's own edits left out).

## P3 contract

Graphics: settings, drafts, variants, click-to-point. The goal is that a graphic is fixed by changing a setting,
not by rewriting scene code, and that the reviewer can point at the thing they mean. It is free and local
(headless Chrome and ffmpeg). No episode source file is edited by ai-cut.

### How graphics look to ai-cut

A graphic is a local HTML page inside the episode that can draw any time `t` deterministically. Two common kinds
are supported: canvas kits (a scene is a pure function of `t` on a small kit with one text primitive `txt()`, one
palette object, word beats `at("word")`, and a runner `window.__render(t)`), and pages that expose their own seek
hook. Values (words, colours, positions) are normally literals in the scene code.

### 1. One headless contract

The baker finds how to draw frame `t` in this order: `window.__cut` (`{ready, duration, render(t)}`), else
`window.__render(t)` plus `window.SCENE_DUR`, else a paused timeline (`window.__timelines.main.seek(t)`), else the
registry's own `render`, `ready` and `duration` expressions. The registry is
`<episode>/edit/gfx.json` `{comps: {<slot>: {page, source, kit, fps, duration_s?, render?, ready?}}}`, written by
`ai-cut gfx scan` (which matches graphic takes to built pages) or `ai-cut gfx register`. ai-cut never runs an
episode's build command. It only loads pages that already exist.

### 2. Settings without touching scene code (the shim)

`gfx/shim.js` is injected by the baker after the page's own scripts. It wraps what the kit already has:

- Text: every drawn string is a setting `text.<n>`, with its on-screen box. An override replaces the string.
- Palette: every entry of the kit's palette object is a setting `color.<name>`.
- Beats: every `at("word", nth)` is a setting `beat.<word>.<nth>` (an offset in seconds added to the spoken time).
- Explicit: scenes may call `param(key, default, {type, label, min, max})` and `hit(id, x, y, w, h, label,
  [keys])` for anything else (positions, numbers). Both are no-ops without the shim.

Overrides arrive as `window.__CUT_PARAMS = {<key>: value}` set before the page's scripts run. The shim exposes
`window.__cut_schema()` returning `[{key, type: text|color|number, label, default, value}]` and
`window.__cut_hits(t)` returning `[{id, label, keys, x0, y0, x1, y1}]` in 0..10000.

### 3. Baker

`gfx/bake.mjs` is Node with no dependencies and talks to a headless Chrome shell over the DevTools protocol. It
runs offline with its own temp profile and never shows a window. It serves the episode folder on an ephemeral
127.0.0.1 port. Chrome is found from `AI_CUT_CHROME` or common install locations.

| Command | Does |
|---|---|
| `ai-cut gfx scan` | write or refresh `edit/gfx.json` |
| `ai-cut gfx info <slot> [--cand C]` | schema with current values, variants, and whether the take in the cut is a draft |
| `ai-cut gfx bake <slot> [--params F] [--final]` | draft = 640x360 at 12 fps H.264. `--final` = project size at the comp's own fps (`comp.fps` in the registry; the project fps only when the comp has none), `ceil(D x fps)` frames so it is never shorter than the comp, CRF 15, BT.709. The take's `dur_f` stays in project frames, from the file's real duration |
| `ai-cut gfx variant <slot> --set key=value ... [--from C] [--name N]` | write a params file `edit/gfx/<slot>/<variant>.json`, draft-bake it, and `add-candidate` (kind `GFX`, provenance `{engine:'gfx', params_file, draft:true, from}`) |
| `ai-cut gfx finalize [<slot> [--cand C]]` | full-quality bake for every active draft take. The take's `file` moves to the final, `draft:false`, and `dur_f` and `page_hash` are updated, one op per slot. Each take is re-checked as a draft before its bake. If the slot's active take changed during the bake, the baked take is still finalized and reported `active_changed` |
| `ai-cut gfx hits <slot> --at-f N` | what is under each part of that frame (for agents reading a click) |

Outputs: params files in `edit/gfx/<slot>/` (the source of the variant), bakes in `edit/cut/gfx/<slot>/` (a cache,
content-addressed by page files, shim and params). A draft take in the cut is fine for preview and is a lint
error in `--final` mode (`draft-in-cut`). The compiler refuses a draft at full size. The daemon keeps one warm
Chrome, closed after 5 idle minutes and on shutdown. The CLI starts and stops its own.

### 4. Click-to-point

`comment` and `mark` accept an optional `hit: {id, label, keys, cand}`. In the Director page, on a paused
graphic, a click finds the hit under the pointer, outlines it, and offers "Comment on this" (the comment carries
the hit) and, for text and colour settings, an inline edit with "Try it". Try it makes a variant with that one
change, bakes it as a draft, and shows it as a new take to audition. Nothing in the cut changes until the take is
picked. Redo queue entries for graphics list the hits that were pointed at and print the matching
`ai-cut gfx variant` command.

### 5. Daemon and Director page

- `GET /api/cut/gfx?root=&slot=[&cand=]` (schema, values, variants, draft flag),
  `GET /api/cut/gfx/hits?root=&slot=&cand=&at_f=`, `POST /api/cut/gfx/variant {root, slot, set, from, base_rev}`
  (bake plus add-candidate; one bake at a time per daemon, queue of 4, timeout 3 min), and
  `POST /api/cut/gfx/finalize`.
- A "Graphic" group in the shot panel for graphic shots: the settings most likely to be touched (texts first, then
  colours; beats and numbers under "More"), "Try it", and "Make final" when a draft is picked.
- MCP: `cut_gfx_info`, `cut_gfx_variant`, `cut_gfx_hits`.

### Out of scope for P3

Three.js element hits (3D scenes can get drafts and variants through explicit `param()` only), editing scene code,
alpha overlays on G1 (drafts are full-frame scenes), and re-timing a graphic to a new narration (a page's baked
word stamps are used as they are).

### P3 revisions to the design

These revisions came out of design review and override the text above.

1. **Seek contract** also covers pages driven by a seek event: `hf-seek` plus `window.DUR` or
   `#root[data-duration]`. Order: `__cut`, `__render` plus `SCENE_DUR`, `hf-seek` plus `DUR`/`data-duration`,
   registry expressions. Ready means `window.__hf.buildReady.*` (when present) and `document.fonts.ready`. A bake
   fails if the kit reports problems (`window.__problems`, `MISSING`).
2. **Injection**: the baker serves the episode itself and rewrites `index.html` on the way out: `window.__CUT_PARAMS`
   in `<head>`, and the shim right after the kit script (before the scene and runner). No DevTools interception, no
   property traps.
3. **Text settings** work at the canvas level so they cover every kit and raw scene calls. The shim patches
   `CanvasRenderingContext2D.prototype.fillText`, `strokeText` and `measureText` to swap an original string for its
   override (so widths, fitting and layout follow the new words), with a re-entrancy guard. Kit profiles wrap the
   few primitives that slice or rasterise text first, so the swap happens before slicing and the box comes from the
   stage.
4. **Keys**: `text.<slug>[.<n>]` from the default string (a slug of its first words; `.n` is the nth distinct string
   with that slug), found by a fixed scan of the scene every 0.5 s from 0 to the end. A variant stores
   `{key, default, value}`. If the default no longer exists in the page the bake fails with "stale setting" instead
   of changing the wrong text.
5. **Boxes**: for draws on the stage canvas, the four corners of the measured text box through `getTransform()`,
   skipped when nearly transparent. Offscreen stamps get their box from the profile wrapper. Text with no box is
   still a setting, just not clickable.
6. **Colours**: every palette object the kit has sits behind a `Proxy`. Only keys actually read during the scan
   become settings `color.<palette>.<name>`. Hex literals in a scene need an explicit `param()`.
7. **Frames** come from the stage canvas (blit to a reused 640x360 canvas, JPEG data URL). A clipped screenshot is
   the fallback for pages with no single canvas.
8. One warm Chrome, **a fresh page per bake** (kits cache drawings).
9. **No stored hit map**: hits are computed live for the exact paused frame through the warm Chrome (render plus
   `__cut_hits(t)`, no screenshot). `ai-cut gfx hits` does the same one-shot.
10. Each variant's provenance records a **hash of the page files**. `gfx info` and lint (`gfx-stale`, warn) flag
    takes whose page has changed since, and `ai-cut gfx rebake <slot>` re-runs them.
11. `finalize` is a dedicated op (`finalize-candidate`: file plus `draft:false` for the same params) and is allowed
    on a locked slot. Nothing else about the take may change.
12. `--from` is repeatable. Settings are merged in order, then `--set`.
13. **Cut from P3**: DOM text comps, `beat.*` settings and three.js scenes (they need time-warp and hold logic of
    their own, so they are deferred). P3 covers canvas kits: text, used colours, explicit `param()` and `hit()`,
    live click-to-point, draft and final bakes, variants.

### P3 review fixes

- Containment: the bake server sends its CSP as a header on every response (the meta tag is kept). Each tab fails
  every request that is not the bake server's origin, `data:`, `blob:` or `about:blank` (DevTools `Fetch`, all
  resource types except fetch and XHR, which the CSP's `connect-src` covers: intercepting those would copy every
  8 MB frame upload through the DevTools socket, about 40 times slower). Pages and every file walked or served
  must resolve (realpath) inside the episode.
- Durations are finite, above 0 and at most 600 s. The settings scan steps `max(0.5, D/240)`.
- Daemon: one gate for everything that uses the warm Chrome (hits and info calls wait in front of queued bakes and
  run when nothing is running; a hits call waits at most its own timeout, then 503). Time limits are AbortSignals
  passed down: a job stops its own ffmpeg and tab, and the gate frees only after that. A tab Chrome will not close
  takes Chrome down.
- `base_rev` (POST variant and finalize, CLI `--base-rev`): a stale value gives 409 `E_CONFLICT` before any bake.
- Registry expressions (`render`, `ready`, `duration_expr`) are part of the bake and schema keys and are set only
  by `ai-cut gfx register` on the command line. The daemon routes refuse them and no MCP tool takes them.
- Settings from `--from` and `--params` files are checked like `--set` (`E_INVALID` naming the file and key).
- `GET /api/cut/gfx` (and `cut_gfx_info`, `ai-cut gfx info`) on a slot with no graphics page answers
  `200 {mapped: false, why}`. The normal answer carries `mapped: true`.
- Compile refuses a draft whenever the output is larger than 640x360 in either dimension.

## VO re-timing contract

Problem: a trim (or speed change, reorder, pick) that makes a narrated shot shorter than its narration left the
line running into the next one. Narration audio is never sped up. It can be trimmed and bladed (see "Narration
trimming" below). The rule is: **lines never collide, a line that has no room waits, and an edit that leaves no
room at all is refused.**

Model (no new anchor objects):

- A VO item may carry `late_f` (whole frames above 0; absent means 0): how far it sits after its home position.
  Home is `start_f - late_f`. Ripple, reorder and every existing op keep moving `start_f` as before, so home moves
  with the picture and `late_f` survives.
- `settleVo(tl, before)` runs at the end of every op in `apply()` (after the op's own work, before the inverse is
  computed). Per dialogue track, taking lines in home order: `start = max(home, prevEnd + gap)`,
  `late_f = start - home` (the key is deleted at 0). `gap` for a pair is `min(MIN_GAP_F, the pair's gap before this
  op)`, where `MIN_GAP_F = round(0.15 s)`. The earlier gap may be negative: an imported overlap is tolerated and
  never made worse. A pair that were not neighbours before the op uses `MIN_GAP_F`.
- It is a strict no-op on a timeline where nothing conflicts and no `late_f` exists. Lines pull back by themselves
  when room returns. Undo is the exact restore as always.
- Captions whose `line` is a moved VO line move by the same number of frames. G1 overlays do not move.
- Barriers. After settling, the whole op is refused with `E_NO_ROOM` when a VO line, compared with before the op,
  newly overlaps (or overlaps more) (a) a talking clip, meaning a V1 item with sound on whose line has captions but
  no VO item, or (b) the end of V1. The message is in plain words naming the shot and the line, for example "b0-5
  cannot be that short: the narration after it has no room (line b0-8 would run into b1-1, which has its own
  sound)". The timeline is untouched on refusal.
- A locked VO line or locked slot may still be moved by settle. Timing follows the cut. Approval is about the
  take.

Query and limits:

- `voFloor(tl, itemId)` does a binary search on a clone with the real trim op (end edge). It returns the shortest
  `dur_f` this V1 item can take before `E_NO_ROOM`, and `vo_push` (which lines would wait and by how much at that
  floor). It is exposed as `ai-cut trim-range <item>` and `GET /api/cut/trim-range?root&id`, answering
  `{min_dur_f, max_dur_f?, why}`. The 2 s floor and take-end limits are folded in.
- Director strip: on drag start it fetches the range and stops the handle at the floor. On drop, if lines were made
  to wait, a calm toast says "Narration b0-6 now starts 0.3 s later". A refusal shows the server message and snaps
  back.
- Lint: info `vo-late` (a line starts N s after its home; warn above 1.0 s). `vo-overlap` stays.
- Diff: a line moved by settle reads "Narration b0-6 starts 0.3 s later (waits for b0-5)", not a ripple row, and
  counts in `changed.ids`.
- Op results carry `vo_moved: [{line, by_f, late_f}]` when settle moved anything.

Implementation notes: `lib/vo.mjs` holds `settleVo`, `checkVoRoom` and `anchorOf`. `voFloor` and `trimRangeOf` are in
`lib/ops.mjs`. MCP tool `cut_trim_range`. Choices where the contract was silent: the "before" gap of a pair is
measured start to end as the lines sat (equal to the home gap when nothing waits; the home gap alone would let a
pushed line slide back into the one before it). `restore` (undo) does not settle. Ops find a waiting line and its
captions by home (`start_f - late_f`). `move` of a VO item clears its `late_f`.

### Narration trimming

An A_VO item can be trimmed, bladed and deleted like any clip. A trimmed piece carries `in_f` (absent means 0) and
`out_f` (absent means the file's natural end; when present `out_f = in_f + dur_f`), keeps its `line`, and the words
stay where they are in time (an in-point trim moves the item's start by the same frames). Both halves of a blade
play their part of the same WAV back to back, with no settle gap between pieces of one line. Captions of the line
are clipped at the edge that moved (a caption's tail after the last word, up to 0.5 s, is kept). Deleting a piece
clips them to the pieces left. Settle treats the line by its trimmed length. Mixing plays only
`[in_f, in_f + dur_f)` with a 2-frame fade at every cut edge so cuts do not click. Speed changes on narration are
not supported.

### New narration lines

`ai-cut add-vo-line <id> --file <wav> --text "..." --at T [--slot <V1 item>] [--captions '<json>']` adds a new
narration line in one undo step. `ai-cut trim` also works on captions and music beds (`--start`, `--end`, `--dur`,
or `--in` and `--out` in the file). Do not hand-build a version file for this.

## P4 contract

Shorts and dub views, volume lanes, slip, versions, `.otio`. Everything here is optional data on schema version 1:
a timeline without it behaves exactly as before.

### 1. Timeline additions

- Top-level `views: { <id>: view }`. A view id matches `[A-Za-z0-9_][A-Za-z0-9._-]{0,39}`.
  - Short: `{kind:"short", title, pieces:[[fromItemId, toItemId], ...], eyebrow?, hook:[[text, colour], ...],
    end:[[text, colour], ...], captions:true, review:{verdict:"", note:""}}`. Pieces name V1 item ids, inclusive,
    each in timeline order, so trims and reorders follow by themselves. Colours: WHITE, YELLOW, CYAN, RED. At most
    4 pieces, 3 hook lines, 3 end lines, 60 characters a line. An optional `cta` string sets the end-card
    call-to-action pill (empty string removes it).
  - Dub: `{kind:"dub", lang, title, lines_file?, takes:{ <line id>: {file, dur_f} }, max_speed:1.2,
    mute_clip_lines:[line ids], review:{...}}`. `file` is episode-relative and must stay inside the episode.
  - View verdicts are `''`, `approve` and `redo`.
- Ops: `view-add {id, view}`, `view-set {id, patch}` (shallow merge; `kind` cannot change), `view-remove {id}`.
  They are not blocked by shot locks. Nothing auto-repairs a view when its endpoint item is removed: lint says so.
- `gain_pts` on A_VO and A_MUS items and on a V1 item's `audio`: `[[f, db], ...]`, where f is frames from the
  item's start (0 to `dur_f`, strictly rising) and db is in -60..12, at most 64 points. Linear in dB between
  points, flat outside, applied on top of `gain` or `gain_db`. Op `set-gain-points {id, points}` (`[]` removes the
  key). When an item gets shorter, points past the end are dropped. A V1 start trim or slip shifts them like
  clip-sound captions.
- `slip {id, by_f}`: V1 clip only. `src_in_f` and `src_out_f` both move by `by_f` (source frames). Duration and
  everything after stay put. It is refused past either end of the take and on a locked shot. `legacy` is dropped.
  Clip-sound captions follow the picture (same helper as start trim).
- Versions ("branch", kept simple): `<episode>/edit/versions/<name>.json` is `{name, note, rev, saved_at, actor,
  timeline}`. Saving does not change the timeline or the ops log. `restore` goes through the normal commit path as
  one `restore` op carrying `label: "version <name>"` (one undo step). It is allowed even where shots are locked,
  because it is an explicit act and undo brings it back. `delete` moves the file into `edit/versions/.trash/` and
  never unlinks. Save refuses an existing name without `force`.
- Caption fix (from VO re-timing): when settle moves a line's captions and the last one would overlap the next
  caption at the same `pos` that belongs to another line, shorten it to end where that one starts and record the
  frames removed in `cut_f` on the caption. Settle restores `dur_f + cut_f` first on every pass, so it heals when
  the line goes home. Never shorten below 12 frames (lint then reports the overlap).

### 2. Renders (Python, free and local)

- Mix: `gain_pts` is honoured for narration, music and clip sound in `mixdown.py` (an ffmpeg `volume` with a
  per-frame expression, time relative to the item), in every cache key, and in the preview audio.
- `python3 py/compile.py --root R --view ID [--tiktok] [--key-only]`:
  - Prints one final JSON line `{ok, view, kind, key, files:{...}, dur_s, cached, took_s, rev}` and writes
    `edit/cut/views/<kind>/<id>/render.json` `{key, rev, files, built_at}`. `key` is a digest of the view and of
    everything in the timeline the render reads. `--key-only` prints `{key}` and renders nothing (the daemon uses
    it to say "stale"). Errors are `{ok:false, view, error, message}` with exit 1.
  - Short: makes sure the main master is current (cached compile), then renders with the bundled `py/shorts.py`
    from a spec built from the view, with captions from CAP (`en`, else `zh`), source `edit/cut/master.mp4`, output
    under `edit/cut/views/short/<id>/` (`<id>.mp4` 1080x1920, plus `<id>-preview.mp4` 360x640 for the Director,
    plus `<id>-tiktok.mp4` with `--tiktok`). Nothing is written to `<episode>/shorts/`. The end card shows the end
    lines and a call-to-action pill configured by `spec.cta`.
  - Dub: `edit/cut/views/dub/<id>/<id>.m4a` (plus `.wav`), exactly as long as the master. Mix is clip sound (items
    whose line is in `mute_clip_lines` silent), plus the dub takes, plus music with the same ducking and loudness
    target. Each take starts where its line starts in the cut (its A_VO item; else the V1 item whose `vo_line` is
    that line). The window runs up to 2 frames before the next placed take (or the end). Speed is
    `clamp(take length / window, 1, max_speed)` with `atempo`. The report per line is `{line, start_f, speed,
    over_f}` in `render.json`. A `<id>.srt` is written from the CAP items' text in that language when they have it.
- Built notes: no gain points means byte-identical ffmpeg commands, so no cache key moves. A dub take that does not
  fit at `max_speed` runs on past its window (reported as `over_f`, never cut). Takes are level-matched to the
  line they replace (`level_db`). When loudness normalisation cannot reach the target linearly (a dub with few
  takes is mostly music) a make-up gain and a peak limiter bring it to the target (`makeup_db` in `render.json`).
  A Short's key covers its pieces' content measured from each piece start, so an edit after the Short leaves it
  fresh, but an edit before it that moves a music bed under it makes it stale. Suggested Short windows also carry
  `items: [first, last V1 item id]`.

### 3. Lint, diff, queue (Node)

- Lint: `view-broken` (error: a piece endpoint is gone or out of order), `short-length` (warn under 15 s or over
  60 s before the end card), `dub-missing` (a narrated line with no dub take: info, error with `lint --view <id>`),
  `dub-overrun` (warn: the take does not fit its window at max speed, with the frames over). A stale view is not
  lint. The daemon reports it.
- Diff sentences: view added, changed or removed ("Short s1: now ends at b1-4"), slip ("b0-7: slipped 0.5 s later
  in its take"), volume shape ("Music bed 1: volume shape changed"), restore with a label ("Went back to version
  before-trim").
- Queue: a view with verdict `redo`, or with a note and no approval, appears in the queue like a shot (route
  `view-render`, command `ai-cut compile --view=<id>`).

### 4. CLI, daemon, MCP (Node)

- CLI: `view ls | show <id> | add-short <id> --from <item> --to <item> [--piece a:b ...] [--hook "A|B"]
  [--end "A|B"] [--title T] | add-dub <id> --lang zh --takes-dir <dir> [--mute b1-2,b1-3] | set <id> ... | rm <id>
  | suggest [--add]` (suggest reads candidate windows through `py/compile.py --suggest-shorts`, JSON out);
  `compile --view <id> [--tiktok]`; `slip <item> <frames>`; `gain-points <item> --points "0:-17,48:-6"` or
  `--clear`; `version save <name> [--note] [--force] | ls | diff <name> | restore <name> | rm <name>`;
  `export-otio [--out F]`; `lint --view <id>`.
- Routes: `GET /api/cut/views` (each view plus its lint plus `render:{state: none|running|done|failed, stale,
  files, error}`), `POST /api/cut/view/render {root, id, tiktok?}` (a background job, one view render at a time
  per root, shares the Python child limit, 409 if that view is already rendering), view files served through the
  existing `edit/cut` media serving, `GET /api/cut/versions`, `POST /api/cut/version/save | restore | delete`,
  `GET /api/cut/version/diff?name`, `POST /api/cut/otio` returning `{file}`. Ops go through the existing op route.
- MCP: `cut_views`, `cut_view_render`, `cut_versions`, `cut_version_save`, `cut_version_restore`,
  `cut_export_otio`.

### 5. .otio export

One-way, in `lib/otio.mjs` (a pure function plus a writer). OpenTimelineIO JSON is written by hand with no library:
`Timeline.1` > `Stack.1` > tracks. The project fps is used for every RationalTime. V1 gets one `Clip.2` per item
(`ExternalReference.1` with a `file://` URL of the active take, `source_range` from `src_in_f` and `src_out_f`,
`LinearTimeWarp.1` when speed is not 1, a held last frame as a following `Gap.1` with `metadata.ai_cut.hold_f`),
and `Gap.1` for holes. Audio tracks: narration (a second narration track if lines overlap) and music. Captions and
timeline markers are `Marker.2` on the stack (name is the text, with `marked_range`). `metadata.ai_cut` carries
ids, slot and rev. The default file is `edit/cut/<episode_id>.otio`. Tests check structure only (schema names,
every track as long as the cut, URLs resolve to real files). The files have not been opened in a third-party
editor in tests, so treat compatibility as untested.

### 6. Director page (UI)

- A view switch beside the episode picker: Full cut, Shorts, Dub.
- Shorts: a list (title, length, state: not rendered, rendering, ready, out of date). Selecting one bands its
  pieces on the strip and Play plays only those pieces from the main preview. "Start at this shot" and "End at
  this shot" act on the selected shot. Hook and end lines are plain inputs. "New Short", "Suggest 3", Render (then
  the 9:16 preview plays in place), Approve or Redo with a note on the Short. Its lint rows show under it.
- Dub: a lines table (line, take ok, missing, speed x1.18, too long), "Render dub audio", then audition: the main
  preview plays muted with the dub audio locked to it.
- Volume: selecting a music bed, a VO line or a clip with sound shows its lane on the strip. A click adds a point,
  a drag moves it (0.5 dB steps, -30..+6), a double-click removes it, Reset clears. One op per finished gesture.
- Slip: "Slip -5f -1f +1f +5f" for the selected clip, with the room left on each side.
- Versions menu: Save version, list, Compare (sentences), Go back (one undo step).
- More menu: Export .otio (shows the path).
- No ambient motion, plain words, every write is one undo step, and it works at phone width.

### P4 review fixes

- Dispatch tables (ops `apply`, CLI write commands, route status codes, diff noun, verdict and kind tables) look
  keys up with `Object.hasOwn`, so `{"op":"toString"}` is an unknown op (no log line, no rev).
- View ids are `[A-Za-z0-9_][A-Za-z0-9._-]{0,39}` (no leading `-` or `.`) in both Node (`isViewId`) and
  `py/views.py` (`VIEW_RE`, full match). Version names already start with a letter or digit. Every caller passes
  `--view=<id>` (CLI, routes, MCP, queue command). The CLI also reads `--flag=value`.
- Dub `lang` is exactly `^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$` on both sides (`schema.mjs` `LANG_RE`, `views.py`
  `LANG_RE`).
- `voFloor` and `trimRangeOf` answer on a locked shot (computed on an unlocked copy, `locked: true`). Any coded
  refusal, not only `E_NO_ROOM`, is a floor, and its message is the why. A floor of 1 frame still lists the lines
  that wait there.
- Dub mix (`DUB_FORMAT` 2, so dubs go stale once): VO items from every dialogue track (`line` or `vo_line`, first by
  `start_f`; an A_VO without a role counts), `gain: 0` mutes the take, and `asetpts=N/SR/TB` follows each take's
  `adelay`. Found in testing: with `atempo` on one take, ffmpeg's `amix` placed the other takes early by that
  take's delay. A silent or near-silent premix (not finite, or -65 LUFS or lower) skips loudness normalisation and
  make-up gain. `render.json` never holds inf. The `.srt` is written to a temp name, then replaced.
- `suggestionsToViews` prefers `items` (V1 item ids) over `shots` (slot ids; first and last).
- Renders: `edit/cut/.master.lock` (an flock, re-entrant) wraps `build_master`, `ensure_master` and a Short's read
  of the master. `views/<kind>/<id>/.render.lock` wraps each view render. A second process waits with a progress
  line. A Short's cut runs in a child (`py/short_job.py`, its own process group, kills itself if its parent dies)
  under a timeout (600 s plus 30 s per second of Short, doubled with `--tiktok`; `AI_CUT_SHORT_TIMEOUT_S`).
  `views.py` turns SIGTERM into a clean exit that stops its children. CLI `compile --view` has a 60 minute limit
  (`AI_CUT_VIEW_TIMEOUT_MS`). Stale `.work-<pid>` folders of dead pids under `edit/cut/views/` are removed at the
  start of a render.
- Daemon view keys expire after 5 s, like the lint cache.
- Versions: the nearest existing parent of `edit/versions` must resolve inside the episode before any mkdir, and
  `.trash` must resolve inside `edit/versions`.
- `check_gain_pts` wants whole frames (1.0 is fine, 0.5 is refused) and strictly rising. `clampGainPoints` deletes
  an emptied `gain_pts` instead of leaving `[]`.
- `POST /api/cut/view/suggest {root, add?: false, actor?}` runs `compile.py --suggest-shorts` through the shared
  child limit and compile command (10 minute limit). The answer is `{ok, suggestions: [{id, title, pieces, hook,
  length_f}], skipped: [{suggestion, why}]}`. With `add: true` it also returns `added: [{id, rev}]` and `rev`, one
  `view-add` per free id, with a taken id skipped (`taken: true`). The CLI `--add` keeps a suggestion's own id when
  free and gives a taken one the next `sN`.

## Robustness

Goal: crashes, damaged files and junk input never cost an edit, and every problem says in plain words what is
wrong and what to run. Healthy episodes keep their behaviour and bytes.

- **Never write over damage.** `lib/store.mjs` reads `timeline.json` through `readTimelineFile`: missing is
  `E_NOT_FOUND` (with a hint about backups), and empty, cut off, not JSON or not an object is `E_DAMAGED`. Another
  `schema_version` is `E_SCHEMA`. Writes also refuse a timeline that fails validation. Every message names the
  file, says nothing was changed and gives `ai-cut doctor --root <root>`. A write is refused while the log ends in
  a half-written line or holds lines for revs the timeline never reached. A damaged line in the middle of the log:
  edits go on, `show`, `ls` and `lint` work, `log` names the line, and undo reaches back to it and stops there.
- **Writer safety.** The log line is appended and fsynced first, then `timeline.json` goes through a temp file,
  fsync, rename, and an fsync of the folder. The lock holder re-checks its token before writing. A busy lock is
  `E_LOCK` with `retryable`, naming the process and how long it has held the lock (503 from the daemon). It is
  safe to retry. A stale base rev is `E_CONFLICT` and lists who changed what since (`since` in JSON), pointing at
  `ai-cut log --since-rev`. Test hooks: `AI_CUT_TEST_CRASH_AT=<point>` kills the process at `before-log`,
  `mid-log`, `after-log`, `mid-tmp`, `after-tmp` or `after-rename`. `AI_CUT_TEST_NO_FSYNC=1` (tests only) skips
  fsync for long fuzz runs.
- **Backups** (`lib/backups.mjs`): `edit/cut/backups/timeline.rev-<N>.json`, made before the first commit on an
  episode, before committing on a rev divisible by 25 (`AI_CUT_BACKUP_EVERY`), before every restore op and before
  doctor repairs. They are atomic, the newest 40 are kept (`AI_CUT_BACKUP_KEEP`), a write is skipped when the
  bytes match the newest, and one is never overwritten. `ai-cut backups ls | restore <rev>` (and MCP
  `cut_backups`): restore is one `restore` op through the normal commit path (one undo step).
- **Doctor** (`lib/doctor.mjs`): `ai-cut doctor [--repair] [--json]` (exit 2 when a problem is left),
  `GET /api/cut/doctor` and MCP `cut_doctor` (both read-only). Checks: the timeline, the log (torn tail, damaged
  middle lines, repeated revs or seqs, rev gaps, log ahead of or behind the timeline), replay of the inverses back
  to the oldest rev, the lock (dead holder, live holder, held too long), temp files, missing media of active takes,
  cache sizes, backups. `--repair` only: removes the lock of a dead process, moves a torn last line (and lines for
  revs the timeline never reached) to `edit/timeline.ops.bad.jsonl` with a header saying why (or just adds the
  line end when the torn line is complete), and rebuilds an unreadable timeline from the newest valid backup plus
  the log after copying the broken file to `timeline.json.broken-<stamp>`. It never deletes anything else and
  prints each thing it did. Run it first when anything looks wrong.
- **Input hardening** (`lib/schema.mjs` asserts, `checkArgs` in `lib/ops.mjs`): frames are whole numbers from 0 to
  24 hours at 120 fps, speed 0.01 to 100, gain 0 to 100, `gain_db` -60 to 24, booleans are booleans, text limits
  (comment 4000, note 2000, label 200, actor 64) with no control characters, id rules, JSON size caps on marks,
  provenance and views, and restore args checked in full. Errors are `E_INVALID` with `field`. Anything
  unexpected inside an op becomes `E_INVALID` marked `internal` (the fuzz test fails on it). CLI number flags are
  parsed strictly.
- **Daemon** (`lib/routes.mjs`): Python children are limited per episode (2) and overall (4), so a stuck episode
  never blocks another. Preview builds and view renders are recorded in `edit/cut/jobs.json` (pid, daemon pid).
  The first time a daemon opens an episode, jobs another daemon left "running" are marked failed with the reason,
  and a leftover child still running our script is stopped. `GET /api/cut/timeline` returns `jobs`, and shows the
  cut with `log_problem` when only the log is damaged. `E_DAMAGED` and `E_SCHEMA` answer 409, `E_LOCK` answers
  503. `field`, `since` and `retryable` pass through the daemon, the client and MCP.
- **Tests**: a fuzz suite (fixed seeds times starting cuts times many steps, every op, undo and redo byte checks,
  invariants after every step, lint, diff, queue and otio must not throw), a damage suite (each damage case,
  backups, doctor, a crash at every point, random kills, two processes committing in parallel, a junk-input
  table), and a route suite (junk to every route, damage through the daemon, a stuck episode, job recovery).

### Trial on real projects

The full flow (import, lint, compile, preview, edits, views, graphics, otio, versions) was run on clones of three
finished projects of different size (58 to 184 shots, 11 to 28 minutes). Findings that shaped the code: captions
and overlays must follow ripples, short sources and gaps need explicit handling, a 1-frame narration overlap in
imported material should be a warning, loudness and true-peak targets need a retry pass on the final encode, and
unapproved shots in `--final` lint should be reported once as a list. The fixes are described next.

### Trial follow-up fixes

- **Ripple keeps `legacy`.** Every ripple (shift, reorder, pull-back, picture-following captions, settled VO) moves
  an item through `moveBy` (in `lib/vo.mjs`), which shifts the timeline times in `legacy` (`start`, captions
  `a`/`z`) by the same frames. Source times are untouched. A trim on one clip no longer makes many unrelated
  picture segments stale. Retime and slip still drop `legacy` on the edited item.
- **Captions stay on their narration.** After every op except restore, each caption of a narrated line keeps its
  offset from the VO item that held it (`anchorCaptions`). A moved VO item carries its captions. Captions of
  on-camera lines follow the picture. Then, per `pos`, any caption running into the next shown one ends where that
  one starts (`cut_f` keeps the frames, healed every pass), never under 12 frames. The exception is a caption whose
  on-camera words were trimmed away (its clip no longer reaches it): that one is hidden (`dur_f` 0 plus `cut_f`;
  undo restores it).
- **Bake readiness** (`gfx/bake.mjs`): `__cut_ready(waitMs)` polls every 50 ms for the page's promises, a seek
  contract and a canvas. The baker calls it in 1 s rounds up to 55 s, but fails after 3 s when the page has thrown
  or logged an error or shows no sign of still building. `window.__err` fails at once. The message carries
  `window.__err`, uncaught exceptions and `console.error` lines.
- **Shared kits.** `edit/gfx.json shared_roots`, set only by `ai-cut gfx allow|disallow <dir>` (refused over HTTP
  like the registry expressions, and no MCP tool). A shared root must exist, be a folder, and its real path must sit
  under the episode's parent but not be the episode, inside it or above it. It is served read-only (GET and HEAD;
  reachable only through a link inside the episode). Links inside a shared root that lead elsewhere are still
  refused. Shared files are part of the page hash. `gfx scan` lists links that need it with the exact command.
- **`ai-cut import [--force]`** runs the command named by `AI_CUT_IMPORT_CMD` and prints what was not carried over.
  `--force` moves the old op log aside.
- **`view add-dub|set --map <json>`**: a take-name map inside the episode, `{"<take stem>": "<line id>"}` or
  `{"<line id>": "<take stem>"}`. The direction is read per entry.
- **Shorts true peak** (`py/views.py` `short_peak_fix`): a Short, its social copy and its preview over -1.5 dBTP
  (or the timeline's lower limit) get their audio re-encoded lower by the excess plus 0.2 dB, with the picture
  copied. `render.json` records `lufs`, `true_peak`, `tp_limit` and `peak_trim_db`. A cached Short without
  `true_peak` renders again.
- **Importer gaps**: what an importer cannot carry goes to `legacy.import_notes`, printed at import and repeated
  by `ai-cut show` and by lint (`import-gap`, warn). Cutaway inserts become an overlay track (`role: inserts`,
  `fill: true`: scale-crop to frame, `in_f` into the clip) rendered by compile and preview.
- **Lint noise**: `--final` unapproved is one finding listing every id. A `vo-overlap` of 1 to 2 frames is a
  warning. With more than 10 waiting VO lines, the 10 longest waits and one summary row are shown.

## Cut.app contract

Cut.app is a native Mac editor shell. It gives a person the same tools an agent has: live playback with no render
wait, full editing tools on every track, a media bin, agents' edits shown live, and an export window. The feel and
shortcuts follow Final Cut Pro. This replaces the P0 decision of "no live browser compositing" for the app only:
playback in Cut.app is live (native AVFoundation). The rendered 640x360 preview stays for the Director page,
phones and browsers.

### Shape

- `Cut.app` (bundle id `dev.aicut.Cut`) is Swift with AppKit, AVFoundation and a WKWebView. It is built with
  `swiftc` by `app/build.sh`, with no Xcode project. Sources are in `app/Sources/`.
- Cut.app does not start the daemon. Run `ai-cut serve` first. If the daemon does not answer, the app shows a
  panel that says so and offers to retry.
- One native piece does what the web cannot do well: the **viewer** (an AVPlayer on an AVMutableComposition built
  from a playback plan) plus menus, open panels, Finder drops and Reveal in Finder. Everything else (browser,
  inspector, timeline, agents, export) is web UI in `ui/nle/`, served by the daemon at `/cut-ui/nle/`.
- The web view is transparent. The page leaves a transparent hole where the viewer goes and reports its rect. The
  native player view sits behind the web view at that rect. Captions and text cards are drawn by the page over the
  hole, in sync with native time events.
- In a plain browser (no `window.webkit.messageHandlers.cut`) the same page uses the rendered preview MP4 as the
  viewer. Everything else works the same.
- All edits, by a person or an agent, are the same ai-cut ops through the daemon (`POST /api/cut/op`): one
  timeline, one log, one undo history. The person's actor id is `editor`.

### Bridge

- JS to native: `window.webkit.messageHandlers.cut.postMessage({type, ...})`. Types: `plan {url}` (native fetches
  the plan JSON and rebuilds, keeping the current time), `play`, `pause`, `rate {r}` (J/K/L), `seek {f, exact}`,
  `step {n}`, `viewer {x,y,w,h}` (CSS px in the web view), `open-panel {kind: 'episode'|'media'}`, `reveal
  {path}`, `recent-add {root, title}`, `title {text}`.
- Native to JS: `window.cutNative.on({type, ...})`. Types: `ready {version}`, `time {f, playing, rate}` (a periodic
  observer at fps, plus on every seek), `plan-loaded {rev, ms, warnings}`, `ended`, `error {message}`, `menu
  {command}` (every menu item; JS owns the behaviour), `drop {paths}` (Finder drag), `opened {root}`.
- The web view loads only the daemon's own origin (`http://127.0.0.1:<port>/`). Any other navigation opens in the
  default browser. Plan URLs are fetched only from that host or a `file://` URL.
- `ready` also carries `engine` (engine version) and `root`. `window.cutApp = {version}` is set before page scripts
  run so the page can tell it is in the app. `plan-loaded` also has `total_ms` and `duration_f`, and its
  `warnings` are the plan's own followed by `{kind:'engine', message}` entries from the engine.
- Cut, Copy, Paste, Select All and Delete menu items also send the standard action to the web view so text fields
  work. The page ignores those `menu` commands while an editable element has focus. In app mode the page does not
  handle Cmd+key itself: the menu does and sends `menu`.

### U1 app shell

- The window title is the episode title and the window restores its size. File menu: Open Episode (Cmd+O, folder
  picker), Open Recent, New Episode from Folder (runs `ai-cut new`), Import Media (Cmd+I), Export (Cmd+E), Reveal
  in Finder, Close. Recent episodes are kept in UserDefaults. Dropping an episode folder on the Dock icon opens it.
- Menus follow Final Cut's names where they exist (File, Edit, Mark, Clip, Modify, View, Window, Help). Cmd
  shortcuts are menu key equivalents. Single-key shortcuts (A, B, T, P, R, E, W, D, Q, J, K, L, I, O, N, S, V,
  arrows, comma and period, Delete, Shift+Delete) are handled by the page so they also work in a browser. Every
  menu item sends `menu {command}`.
- Menu keys that act on a shot work on the selected shot or narration line, else the shot under the playhead, so
  they work from the keyboard or a macro pad without clicking first: Approve, Add Comment (Cmd+K), Previous and Next
  Take, Play What Changed, Ask an Agent, Add Marker (M).

### U2 live playback

#### Playback plan

`py/plan.py`, route `GET /api/cut/plan?root=R` (cached by rev) and CLI `ai-cut plan` produce the plan. It is
resolved by the same code the compiler uses, so what plays is what renders. JSON:
`{rev, fps, size:[w,h], title, duration_f, video:[layer], audio:[seg], captions:[cap], texts:[text],
warnings:[]}`.

- layer: `{id, item, track, z, slot?, cand?, file (absolute), missing?, src_in_f, src_in_s, src_out_s, dur_f,
  tl_start_f, speed, hold_f, src_fps, still?, alpha?, fit:'fit'|'fill', enabled}`. `z` 0 is V1. Overlays rise
  from 1, later means on top. `src_in_f` counts frames at the file's own fps (`src_fps`; null for a still).
  `dur_f` and `hold_f` are timeline frames: the source plays `(src_out_s - src_in_s) / speed` seconds, then the
  last frame is held, and compile fills exactly `dur_f` either way. `fit: 'fill'` scales to cover the frame and
  crops (clips, stills, insert clips). `fit: 'fit'` scales to exactly the frame size (code graphics, made at frame
  size).
- seg: `{id, item, kind:'clip'|'vo'|'music', file, src_in_s, tl_start_s, dur_s, speed, gain_db, env:[[t_s, db]],
  muted, fade_in_s?, fade_out_s?, line?, track}`. `gain_db` is the item's static gain. `env` is an extra dB offset
  curve: `t_s` is absolute timeline seconds, linear in dB between points, flat outside the first and last point.
  For clip and narration `env` is the item's `gain_pts`. For music it is `gain_pts` plus a documented ducking
  curve under dialogue with short ramps. Compile keeps its sidechain, so the live mix is close to the render, not
  identical.
- cap: `{id, start_f, end_f, text, en, zh, pos, box?}`. text: `{id, start_f, end_f, text, style}` (text cards).
- A missing or unusable file never stops the plan: it becomes a `warnings` entry and the piece is left out (black
  or silent), or, for a V1 source that is only missing on disk, kept with `missing: true`.

#### Engine

`app/Sources/Engine.swift` turns a plan into an AVMutableComposition and AVMutableVideoComposition (one
composition track per z level, layer instructions with fit and fill transforms to the render size, speed by
`scaleTimeRange`, holds by a one-frame range scaled to `hold_f`, gaps black) and an AVAudioMix (volume ramps from
`env`, `gain_db`, muted). It rebuilds on every new rev, swaps the player item and keeps the time. A missing file
gives black plus a warning.

Controls (Final Cut): Space plays and pauses, J/K/L shuttle (L again is faster, J reverses, K with J or L is slow),
Left and Right step one frame, Shift with them ten frames, Up and Down go to the previous or next edit, Home and
End, I and O set a range. Skimming (S) seeks under the pointer over the timeline. Audio skimming is off by default.

Tests: `app/engine-test` is a CLI built from the same `Engine.swift`. It reads a plan, writes frames at given
timeline frames with AVAssetImageGenerator (same video composition) and the mixed audio with
AVAssetExportSession. `engine-test/verify.py` compares them with a compiled master: frames on both sides of cuts
and at random frames at PSNR 32 dB or better at the same frame (not the neighbour), and a clip-sound offset under
2 ms by cross-correlation.

### U3 editing

- New ops in `lib/ops.mjs` (each with an inverse, lock handling, `checkArgs` and fuzz coverage): `blade {item,
  at_f}` (any track, narration included), `blade_all {at_f}`, `lift {item}` (leave a gap), ripple delete (the
  existing `remove`), `insert`, `append`, `overwrite` and `connect` from a source `{slot, cand}` or `{media}` with
  an optional source range, `roll {left, right, delta_f}`, `slide {item, delta_f}`, `move` to another track for
  connected clips, `enable {item, on}`, `track_set {track, mute, solo, lock, hidden}`, `add_text {at_f, dur_f,
  text, style, track}` (a new item kind `text`), `caption_set {item, text}`, and `fade {item, in_f, out_f}` on
  audio. Connected clips (V2 and up, graphics, captions of on-camera lines) keep their offset to the V1 clip they
  start in when that clip moves.
- Per-actor undo: `undo --mine` undoes the caller's own last op when nothing it touched has been changed since by
  someone else. Otherwise it answers `E_CONFLICT` naming who changed what. Plain `undo` stays global.
- Media: `ai-cut import-media <file|dir> [--to-bin]` registers files as new slots and candidates. Files outside the
  episode are cloned (APFS clone when possible) into `<episode>/edit/media/`. `ai-cut new --root R` makes a
  timeline from a folder of media (clips in name order on V1, audio files in the bin).
- Compile and preview render text items (one look), skip disabled clips and honour track mute and hidden.
- `GET /api/cut/bin` lists slots and their takes, VO lines, music, imported media and loose media found in the
  episode folders, each with duration, kind and a thumbnail URL. `GET /api/cut/peaks` returns waveform peaks
  (cached in `edit/cut/peaks/`).
- UI in `ui/nle/`: Browser (bin, search, skim on hover, double-click to load as source with I and O), Viewer,
  Inspector (editable fields, take pills, approve), and Timeline (every track, magnetic V1, connected clips,
  filmstrips, waveforms, zoom, snapping, skimmer, selection, drag move and trim with a live preview of the ripple).
  Tools: A select, B blade, T trim (ripple, roll, slip and slide by where you grab), P position, R range. Keys: E
  append, W insert, D overwrite, Q connect, Cmd+B blade at playhead, V enable or disable, Delete ripple delete,
  Shift+Delete lift, comma and period nudge. Clips an agent changed get a tint until the person has played them.
  Approved clips show a lock.

### U4 agents in the app

- The daemon sends an SSE `cut` event on every commit (`root, rev, actor, op, ids, sentence` from the diff). The
  app shows a short toast for other actors' edits, tints the clips, and keeps a History panel (who, what, when;
  a click jumps there; "Undo this" when it is still undoable).
- Ask box: `POST /api/cut/agent/ask {root, text, selection}` runs one agent command in the episode folder (an
  agent CLI, found on PATH or named by `AI_CUT_ASK_CMD`, model from `AI_CUT_ASK_MODEL`). The run gets this
  repository's `mcp.mjs` through `--mcp-config` for that run only, so no app config is changed. Its built-in tools
  are off: only the ai-cut tools are allowed. The actor is `claude-ask`, status lines stream as SSE `cut-ask`, a
  Stop button kills the process group (`POST /api/cut/agent/stop`, status at `/api/cut/agent/status`), only one
  ask runs per episode at a time, and a run stops after 10 minutes. The MCP server runs with `AI_CUT_ROOT` set, so
  it cannot reach another episode. The box says that it uses the person's own agent subscription or credits.

### U5 export window

A sheet with Master (full-size compile to `edit/cut/master.mp4`), each Short and dub view, `.otio`, and SRT.
Progress comes from jobs (`cut:export` events), with Reveal in Finder and Open. It uses the existing compile and
view routes (`/api/cut/export`, `/api/cut/export/master`, `/api/cut/export/srt`).

### Build order

The shell and engine (Swift) are independent of the plan and ops work (Python and Node) because they touch
different files. The editing UI comes after the plan and the ops. The agent panel and the export sheet come last.
Every diff is read and the full suite run before anything ships.
