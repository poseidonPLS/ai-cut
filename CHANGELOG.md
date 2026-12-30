# Changelog

## 0.2.0 (2026-12-30)

- New `ai-cut tail-rule`: cuts each narrated shot soon after its last word, 1.0 s on footage and 1.5 s on a graphic by
  default (`--video`, `--gfx`, `--skip`). It shows a plan first; `--apply` writes every trim as one undo step.
- New MCP tool `cut_tail_rule`, so agents can plan and apply the same pass (26 tools now).
- New op `trim_many`: several shot trims in one op, all or nothing.
- `lint` has a `vo-tail` note for shots that drift off the rule. It only appears after the rule has been applied.
- Fixed: undoing a restore could bring slots and narration lines back in a different order. Nothing was lost, but undo
  is now exact again.
- The MCP server reports the version from `package.json`.

## 0.1.0 (2026-12-15)

First public release.

- `ai-cut` CLI: one JSON timeline per episode (`edit/timeline.json`), integer frames, about 50 ops (trim, blade,
  ripple, roll, slide, slip, speed, reorder, insert / append / overwrite / connect, narration lines with captions,
  music beds, text cards, markers, fades, volume shapes), every op undoable and logged with its actor.
- Takes as candidates: several takes per shot, pick one, verdicts (`approve`, `snip`, `fix`, `reroll`, `reject`),
  marks and comments, locks.
- Single writer: `ai-cut serve` daemon when it runs, a lockfile when it does not; `base_rev` conflict checks.
- Compiler (Python + ffmpeg): segment cache, narration re-timing, music ducking, loudness to -14 LUFS, BT.709 output.
- Preview, snippets, HD clips, stills, contact strips.
- Review tools for agents: `queue` (with your own redo hooks, `docs/REDO.md`), `lint`, `diff`, `log --since-actor`.
- Views: vertical Shorts and dubbed audio cut from the same timeline.
- Graphics made in HTML: settings, draft variants and click-to-point, baked with headless Chrome.
- Versions, OpenTimelineIO export, `doctor` and automatic backups.
- MCP server (`mcp.mjs`) for agents.
- Web editor (`/cut-ui/nle/`) and Director review page (`/director`), served by `ai-cut serve`.
- Cut.app: native macOS shell with an AVFoundation viewer (source in `app/`, build with `app/build.sh`).
- Runs on macOS and Linux; CI tests Ubuntu (Node 22, 24) and macOS (Node 24).
