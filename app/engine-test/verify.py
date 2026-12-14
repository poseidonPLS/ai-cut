#!/usr/bin/env python3
"""Check engine-test frames and mixed audio against a compiled master.

    python3 verify.py --plan plan.json --master edit/cut/master.mp4 [--cuts 10] [--random 10] [--seed 7] [--audio]

Frames: both sides of N cuts (last frame of one V1 layer, first of the next) plus random frames. Each engine frame
is compared (PSNR, 8-bit RGB) with the master's frames f-1, f, f+1 (ffmpeg decode); passing = PSNR >= 32 dB at f and
f is the best of the three (or the neighbours are identical to f, e.g. in a hold). Audio: the engine's mix (wav)
against the master's sound, cross-correlated in windows; reports the offset in ms per window (the master is
loudness-normalised and its music is sidechain-ducked, so only the offset is compared, not the levels).
Needs numpy + Pillow; engine-test built in app/build/.
"""
import argparse
import json
import random
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
ENGINE = HERE.parent / "build" / "engine-test"


def say(s):
    print(s, file=sys.stderr, flush=True)


def master_frame(master, f, fps, out):
    t = (f - 0.25) / fps  # first frame with pts >= t is f
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-ss", f"{max(t, 0):.6f}", "-i", master,
                    "-frames:v", "1", "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24",
                    out], check=True)
    return np.asarray(Image.open(out).convert("RGB"), dtype=np.float64)


def psnr(a, b):
    mse = np.mean((a - b) ** 2)
    return 99.0 if mse == 0 else 10 * np.log10(255 ** 2 / mse)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan", required=True)
    ap.add_argument("--master", required=True)
    ap.add_argument("--cuts", type=int, default=10)
    ap.add_argument("--random", type=int, default=10)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--frames", default="", help="extra frames, comma separated")
    ap.add_argument("--audio", action="store_true")
    a = ap.parse_args()
    plan = json.loads(Path(a.plan).read_text())
    fps, total = plan["fps"], plan["duration_f"]
    rng = random.Random(a.seed)
    v1 = sorted((l for l in plan["video"] if l["track"] == "V1"), key=lambda l: l["tl_start_f"])
    cuts = [l["tl_start_f"] for l in v1[1:]]
    picks = sorted(rng.sample(cuts, min(a.cuts, len(cuts))))
    frames = sorted({f for c in picks for f in (c - 1, c)} | {rng.randrange(1, total - 1) for _ in range(a.random)}
                    | {int(x) for x in a.frames.split(",") if x})
    tmp = Path(tempfile.mkdtemp(prefix="cut-verify-"))
    cmd = [str(ENGINE), "--plan", a.plan, "--frames", ",".join(map(str, frames)), "--out", str(tmp / "eng")]
    if a.audio:
        cmd += ["--audio", str(tmp / "mix.wav")]
    say(f"engine-test: {len(frames)} frames" + (" + audio" if a.audio else ""))
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        say(r.stderr)
        sys.exit(1)
    steps = [json.loads(x) for x in r.stdout.splitlines() if x.startswith("{")]
    build = next(s for s in steps if s["step"] == "build")
    rows, bad = [], 0
    for n, f in enumerate(frames, 1):
        eng = np.asarray(Image.open(tmp / "eng" / f"f{f:06d}.png").convert("RGB"), dtype=np.float64)
        vals = {}
        for d in (-1, 0, 1):
            g = f + d
            if 0 <= g < total:
                vals[d] = psnr(eng, master_frame(a.master, g, fps, str(tmp / f"m{g}.png")))
        ok = bool(vals[0] >= 32 and vals[0] >= max(vals.values()) - 0.05)
        bad += not ok
        side = "cut-1" if f + 1 in picks else "cut" if f in picks else "random"
        rows.append({"f": f, "where": side, "psnr": round(vals[0], 2), "prev": round(vals.get(-1, 0), 2),
                     "next": round(vals.get(1, 0), 2), "ok": ok})
        say(f"  {n}/{len(frames)} f{f} {side}: {vals[0]:.2f} dB (f-1 {vals.get(-1, 0):.2f}, f+1 {vals.get(1, 0):.2f})"
            f"{'' if ok else '  FAIL'}")
    out = {"build_cold_ms": build["cold_ms"], "frames": rows, "failed": bad,
           "min_psnr": min(r["psnr"] for r in rows)}
    if a.audio:
        out["audio"] = audio_offsets(tmp / "mix.wav", a.master, tmp)
    print(json.dumps(out, indent=1))
    sys.exit(1 if bad else 0)


def load_pcm(path, tmp, name):
    raw = tmp / f"{name}.f32"
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(path), "-ac", "1", "-ar", "48000",
                    "-f", "f32le", str(raw)], check=True)
    return np.fromfile(raw, dtype=np.float32)


def audio_offsets(mix, master, tmp, win_s=4.0, n=12):
    """Offset (ms, + = engine late) of the engine mix against the master per window, by FFT cross-correlation."""
    e, m = load_pcm(mix, tmp, "eng"), load_pcm(master, tmp, "mas")
    sr, w = 48000, int(win_s * 48000)
    L = min(len(e), len(m))
    res = []
    for k in range(n):
        s = int((k + 0.5) * (L - w) / n)
        a, b = e[s:s + w].astype(np.float64), m[s:s + w].astype(np.float64)
        if np.std(a) < 1e-4 or np.std(b) < 1e-4:
            continue
        N = 1 << (2 * w - 1).bit_length()
        c = np.fft.irfft(np.fft.rfft(a, N) * np.conj(np.fft.rfft(b, N)), N)
        lag = int(np.argmax(np.concatenate([c[-(w - 1):], c[:w]]))) - (w - 1)
        peak = float(np.max(c) / (np.linalg.norm(a) * np.linalg.norm(b)))
        res.append({"t_s": round(s / sr, 2), "offset_ms": round(lag / sr * 1000, 3), "corr": round(peak, 3)})
    return {"engine_s": round(len(e) / sr, 3), "master_s": round(len(m) / sr, 3), "windows": res}


if __name__ == "__main__":
    main()
