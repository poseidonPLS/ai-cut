#!/usr/bin/env bash
# The README quick start as one script: generate a sample episode, edit it the way an agent would, compile it.
#   examples/quickstart.sh [episode dir]     (default: a new folder under $TMPDIR)
# Needs node 22+, python3 and ffmpeg. Pillow (python3 -m pip install Pillow) adds the title card; without it the
# compile skips the card with a warning.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CUT="$HERE/../bin/ai-cut"
EP="${1:-$(mktemp -d "${TMPDIR:-/tmp}/ai-cut-sample.XXXXXX")}"
export AI_CUT_ACTOR="${AI_CUT_ACTOR:-agent}"

echo "== 1. sample media"
"$HERE/make-sample.sh" "$EP"

echo "== 2. timeline from the media folder"
"$CUT" new --root "$EP" --local
"$CUT" ls --root "$EP"

echo "== 3. edits (each one is an undoable op in edit/timeline.ops.jsonl)"
"$CUT" trim v1_002 --out 60 --root "$EP" --local
"$CUT" add-vo-line line-01 --file audio/line-01.wav --text "This is a generated test tone." --at 12 --slot v1_001 \
  --captions '[{"off_f":0,"dur_f":48,"en":"This is a generated test tone."}]' --root "$EP" --local
"$CUT" insert --track A_MUS --item '{"id":"mus_a","file":"audio/bed.wav","start_f":0,"dur_f":228,"in_f":0,"gain_db":-18,"fade_in_f":12,"fade_out_f":24}' \
  --root "$EP" --local
"$CUT" add-text "ai-cut sample" --at 0 --dur 2s --style title --root "$EP" --local
"$CUT" log --root "$EP"

echo "== 4. checks"
"$CUT" lint --root "$EP"

echo "== 5. compile"
(cd "$EP" && "$CUT" compile)   # with no --root, the episode is the current folder
echo "done: $EP/edit/cut/master.mp4"
