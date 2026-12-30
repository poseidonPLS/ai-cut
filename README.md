# ai-cut

An agent-first video editor. AI agents edit the cut through a CLI or MCP. A person watches, picks takes, approves
or flags shots, and can grab the timeline at any time. FFmpeg renders the result.

![The ai-cut web editor: a shot an agent changed, with two takes to pick from](docs/images/editor.png)

- **One JSON timeline per project** (`edit/timeline.json`), in integer frames. It is easy for a model to read and
  hard to corrupt.
- **Every edit is an op** (trim, blade, roll, slide, slip, reorder, insert, narration lines, music beds, text cards,
  ...). Ops are checked, logged with who made them, and undoable. `--mine` undoes only your own last edit.
- **Takes are candidates.** A shot can hold several takes. Agents add new ones, the editor switches between them in
  context, and verdicts (`approve`, `snip`, `fix`, `reroll`, `reject`) become a redo queue for the agents.
- **A single writer.** CLI, MCP, the web editor and the Mac app all write through the same op log, with revision
  checks, so a person and several agents can work on one cut without overwriting each other.
- **Plain dependencies.** Node.js and Python standard libraries, plus FFmpeg. No `npm install`.

## Why agent-first

Video editors are built for hands on a mouse, and an agent driving one through screenshots is slow and fragile. ai-cut
gives agents the same operations an editor uses, as commands with exact frame numbers and readable errors
(`E_CONFLICT`, `E_NO_ROOM`, ...). It also gives them cheap ways to look at the cut: contact strips, stills, a
"what changed" diff and a rule checker. The person stays the director. They review in a browser or a native app,
make their own edits, and ai-cut tells the agents what changed since they last looked (`ai-cut log --since-actor`).

## Requirements

- Node.js 22 or newer
- Python 3.10 or newer
- FFmpeg and ffprobe on PATH
- Optional: Pillow (`python3 -m pip install Pillow`) for text cards and vertical Shorts. Without it, compile skips
  text cards with a warning.
- Optional: Chrome or chrome-headless-shell for HTML graphics (`ai-cut gfx`)
- Optional, macOS 14+: Swift Command Line Tools to build Cut.app

Developed on macOS. The CLI, compiler and web UI should also run on Linux, and CI is set up to run the tests on both.

## Quick start

```bash
git clone https://github.com/poseidonPLS/ai-cut.git && cd ai-cut
ln -s "$PWD/bin/ai-cut" /usr/local/bin/ai-cut      # or call bin/ai-cut directly
bash examples/quickstart.sh ./sample                # generates media, edits, compiles
```

The script runs these steps. You can also type them yourself:

```bash
examples/make-sample.sh ./sample                    # 3 test-pattern clips, a narration tone, a music bed (all generated)
ai-cut new --root ./sample                          # timeline from the media folder: clips on V1 in name order
ai-cut ls --root ./sample
ai-cut trim v1_002 --out 60 --root ./sample         # frames; "2.5s" also works
ai-cut add-vo-line line-01 --file audio/line-01.wav --text "This is a generated test tone." \
  --at 12 --slot v1_001 --captions '[{"off_f":0,"dur_f":48,"en":"This is a generated test tone."}]' --root ./sample
ai-cut insert --track A_MUS --item '{"id":"mus_a","file":"audio/bed.wav","start_f":0,"dur_f":228,"gain_db":-18}' --root ./sample
ai-cut add-text "ai-cut sample" --at 0 --dur 2s --root ./sample
ai-cut log --root ./sample                          # every op, who made it, its revision
ai-cut lint --root ./sample                         # rule checks
ai-cut compile --root ./sample                      # -> sample/edit/cut/master.mp4 (10.5 s, 1280x720, -14 LUFS)
```

Then open the editor:

```bash
ai-cut serve --root .                               # http://127.0.0.1:7878
```

`/` is the timeline editor and `/director` is the review page. Pick the `sample` folder. While the daemon runs,
CLI and MCP writes go through it, so edits show up live on the page.

## Agents

**CLI.** Every command prints plain text, or JSON with `--json`. Pass `--actor <name>` (or set `AI_CUT_ACTOR`) so
the log says who did what. Pass `--base-rev N` to refuse the edit if someone else changed the cut since rev N.

**MCP.** `mcp.mjs` is a stdio MCP server with 26 tools (`cut_show`, `cut_ls`, `cut_op`, `cut_undo`, `cut_log`,
`cut_lint`, `cut_tail_rule`, `cut_queue`, `cut_diff`, `cut_views`, `cut_view_render`, `cut_doctor`, ...). Register it in your agent's
MCP config:

```json
{ "mcpServers": { "ai-cut": { "command": "node", "args": ["/path/to/ai-cut/mcp.mjs"] } } }
```

A typical agent loop:

```bash
ai-cut log --since-actor me --root R    # what the editor or other agents changed since my last edit
ai-cut queue --root R                   # what the editor flagged, with a command to redo each item
ai-cut add-candidate b5-3 --file renders/b5-3-v2.mp4 --root R    # bring back a new take; the editor picks it
ai-cut lint --root R && ai-cut strip --item v1_004 --root R      # check, then look at the result cheaply
```

`ai-cut queue` never runs anything. Tell it how your own pipeline re-renders or fixes a shot in `edit/redo.json`
(see [docs/REDO.md](docs/REDO.md)). Entries you mark `paid` are labelled so agents ask a person first.

## Tighten the pauses

Narrated shots often hang on after the voice stops. `ai-cut tail-rule` finds the last word of every
narration line and plans a trim for the shot it ends on: 1.0 s after the last word on footage, 1.5 s on a graphic,
where people are still reading.

```bash
ai-cut tail-rule --root R                              # shows the plan, changes nothing
ai-cut tail-rule --apply --root R                      # writes it: one undo step for the whole pass
ai-cut tail-rule --video 0.6 --skip b0-4 --root R      # your own timing, and shots to leave alone
```

It also lengthens a shot that cuts off too soon, when its take has more picture. Locked shots are never touched,
footage never gets a frozen frame, and nothing goes under 2 seconds. After `--apply`, `ai-cut lint` lists shots that
drift off the rule. It listens to narration files only, so trim shots where someone speaks in the clip itself by hand.

## The editor's side

- **Web editor** (`/cut-ui/nle/`): a timeline with Final Cut-style keys (A/B/T/P/R tools, E/W/D/Q, Cmd+B, ripple
  Delete). It has a source browser, the agents' edits tinted as they arrive, and an Export sheet (master, Shorts,
  dubs, SRT, OTIO).
- **Director page** (`/director`): one player over the whole cut, take pills to audition a candidate in context,
  verdict keys 1 to 5, marks drawn on a paused frame, notes, and "Play what changed".
- **Cut.app** (macOS): a native window around the web editor with an AVFoundation viewer for smooth full-quality
  playback. Build it with `app/build.sh`; details in [app/README.md](app/README.md).
- **Ask box**: if the `claude` CLI is installed, the editor can type a request ("tighten the second half") and an
  agent edits the cut through the MCP tools, logged as actor `claude-ask`.

![The Director page: take pills, verdict keys, notes and the redo list](docs/images/review.png)

## Command reference

`ai-cut --help` lists everything. In short:

| Area | Commands |
|---|---|
| setup | `new`, `import` (your own importer via `AI_CUT_IMPORT_CMD`), `serve`, `doctor [--repair]` |
| read | `show`, `ls`, `get`, `log`, `changed`, `validate`, `trim-range` |
| edit | `trim`, `speed`, `move`, `reorder`, `insert`, `remove`, `lift`, `blade`, `blade-all`, `roll`, `slide`, `slip`, `append`, `overwrite`, `connect`, `enable`/`disable`, `track` |
| takes and review | `add-candidate`, `pick`, `verdict`, `approve`, `mark`, `comment`, `lock`/`unlock`, `marker`, `seen` |
| sound and text | `add-vo-line`, `gain`, `gain-points`, `fade`, `add-text`, `caption`, `import-media` |
| undo | `undo [--mine]`, `redo`, `version save/ls/diff/restore/rm`, `backups ls/restore` |
| pacing | `tail-rule [--apply]` |
| checks | `lint [--final]`, `diff`, `queue` |
| look | `preview`, `snippet`, `hd`, `still`, `strip`, `markstill` |
| output | `compile`, `view add-short/add-dub/suggest/...`, `compile --view <id>`, `export-otio`, `plan` |
| graphics | `gfx scan/register/info/variant/hits/finalize/rebake/bake/allow` |

## How it works

| Part | What |
|---|---|
| `cli.mjs`, `lib/` | Node: schema, ops and their inverses, store (atomic writes, lockfile, op log, backups), lint, diff, queue, views, OTIO |
| `server.mjs`, `lib/routes.mjs` | `ai-cut serve`: loopback HTTP API (`/api/cut/*`), server-sent events, the web pages |
| `mcp.mjs` | stdio MCP server over the same library |
| `py/` | Python + FFmpeg: compile (segment cache, narration timing, ducking, loudness), preview, stills, strips, Shorts and dubs, Cut.app playback plan |
| `gfx/` | headless Chrome baker for HTML graphics, with a settings shim and click-to-point |
| `ui/` | web editor (`ui/nle/`) and Director page |
| `app/` | Cut.app (Swift, AppKit + AVFoundation + WebKit) |

Design notes and contracts: [docs/DESIGN.md](docs/DESIGN.md).

Output lands in the project's `edit/cut/` folder: `master.mp4`, previews, Shorts and dubs under `views/`. Backups are
kept in `edit/cut/backups/`. Never edit `timeline.json` by hand. Use an op, or `ai-cut doctor --repair` when something
looks wrong.

## Tests

```bash
node --test test/*.test.mjs       # about 470 tests; ffmpeg and Chrome tests skip when those are missing
bash examples/quickstart.sh       # end to end
```

## Environment

| Variable | Default | What |
|---|---|---|
| `AI_CUT_PORT` | 7878 | daemon port (CLI, MCP, Cut.app) |
| `AI_CUT_ACTOR` | `agent` | actor name in the log |
| `AI_CUT_REDO_CONFIG` | `<root>/edit/redo.json` | redo hooks for `ai-cut queue` |
| `AI_CUT_IMPORT_CMD` | none | JSON argv of your importer for `ai-cut import` |
| `AI_CUT_CHROME` | auto | Chrome for graphics baking |
| `AI_CUT_FONT`, `AI_CUT_FONT_CJK` | system fonts | text-card fonts |
| `AI_CUT_FONT_BLACK`, `AI_CUT_FONT_BOLD` | system fonts | Shorts fonts |
| `AI_CUT_ASK_MODEL` | `sonnet` | model for the Ask box |

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
