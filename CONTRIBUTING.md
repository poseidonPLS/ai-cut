# Contributing to ai-cut

Thanks for helping. A few things keep this project easy to work on.

## Setup

- Node.js 22 or newer, Python 3.10 or newer, FFmpeg on PATH.
- Optional: Pillow (`python3 -m pip install Pillow`) for text cards and Shorts; Chrome or
  `npx @puppeteer/browsers install chrome-headless-shell` for the graphics tests.
- No `npm install`: the code uses only the Node and Python standard libraries. Please keep it that way. A new
  dependency needs a strong reason in the pull request.

## Run the tests

```bash
node --test test/*.test.mjs
bash examples/quickstart.sh
```

Tests that need ffmpeg or Chrome skip themselves when those are missing. Each test works in its own temp folder.

## Rules the code keeps

- Times are integer frames. Seconds only at the edges (CLI flags with an `s` suffix, ffmpeg arguments).
- Every change to a timeline is an op in `lib/ops.mjs` with an inverse, applied through `lib/store.mjs`. Never write
  `timeline.json` directly. A new op needs a test that applies it and checks its inverse restores the original
  (`applyAndInvert` in `test/_helpers.mjs`).
- Every op argument is checked before it reaches the timeline (`lib/schema.mjs` limits, `lib/ops.mjs` argument
  checks). Errors carry a code (`E_INVALID`, `E_CONFLICT`, `E_NO_ROOM`, ...) and say what to do next.
- Commands that touch a shell go through `sq()` quoting. User text never becomes a flag.
- Long jobs print progress lines.
- Design notes and contracts live in `docs/DESIGN.md`. Update it when you change a contract.

## Pull requests

- One change per pull request, with tests.
- Describe what an agent or an editor can now do that they could not before.
- Run the full suite and the quick start before you open it.
