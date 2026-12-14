#!/usr/bin/env bash
# Makes a tiny sample episode from generated media (ffmpeg test patterns and tones: nothing downloaded, nothing
# copyrighted): three 4 s clips with sound, a narration line, a music bed.
#   examples/make-sample.sh <episode dir>
set -euo pipefail
DIR="${1:?usage: make-sample.sh <episode dir>}"
mkdir -p "$DIR/media" "$DIR/audio"
FF=(ffmpeg -v error -y)
V=(-c:v libx264 -pix_fmt yuv420p -preset veryfast -crf 23 -colorspace bt709 -color_primaries bt709 -color_trc bt709 -c:a aac -b:a 128k -ar 48000)
echo "[1/4] clip 01 (test pattern, 440 Hz)"
"${FF[@]}" -f lavfi -i "testsrc2=size=1280x720:rate=24:duration=4" -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=4" "${V[@]}" -shortest "$DIR/media/01-pattern.mp4"
echo "[2/4] clip 02 (colour bars, 660 Hz)"
"${FF[@]}" -f lavfi -i "smptehdbars=size=1280x720:rate=24:duration=4" -f lavfi -i "sine=frequency=660:sample_rate=48000:duration=4" "${V[@]}" -shortest "$DIR/media/02-bars.mp4"
echo "[3/4] clip 03 (fractal zoom, 330 Hz)"
"${FF[@]}" -f lavfi -i "mandelbrot=size=1280x720:rate=24,trim=duration=4" -f lavfi -i "sine=frequency=330:sample_rate=48000:duration=4" "${V[@]}" -shortest "$DIR/media/03-fractal.mp4"
echo "[4/4] narration + music bed (WAV)"
"${FF[@]}" -f lavfi -i "sine=frequency=220:sample_rate=48000:duration=2.5,volume=0.5,apulsator=hz=4" -c:a pcm_s16le "$DIR/audio/line-01.wav"
"${FF[@]}" -f lavfi -i "aevalsrc=0.08*sin(2*PI*110*t)+0.05*sin(2*PI*165*t)|0.08*sin(2*PI*110*t)+0.05*sin(2*PI*165*t):s=48000:d=12" -c:a pcm_s16le "$DIR/audio/bed.wav"
echo "sample media in $DIR"
