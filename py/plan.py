#!/usr/bin/env python3
"""The playback plan: edit/timeline.json resolved into a flat JSON that Cut.app's live viewer (AVFoundation) plays.
Contract: docs/DESIGN.md "Cut.app contract" -> "U2 live playback" -> "Playback plan".

Usage: plan.py --root <episode> [--timeline edit/timeline.json] [--out FILE]
       prints the plan as one line of JSON (stdout), or with --out writes it atomically and prints a one-line summary.
Nothing is written into the episode except edit/cut/plan-probe.json (a cache of each media file's frame rate).

It resolves the timeline with the compiler's own functions (compile.active_candidate, source_range, overlay_items,
total_frames; cutlib.vo_file, episode_path, secs, item_seconds), so what plays is what compile renders. A missing or
unusable file never stops the plan: it becomes a `warnings` entry and that piece is left out (black / silent) or, for a
V1 source that is only missing on disk, kept with `missing: true`.

Plan shape (all times for the timeline; seconds are floats, frames ints):
  {rev, fps, size:[w,h], title, duration_f,
   video:[layer], audio:[seg], captions:[cap], texts:[text], warnings:[{kind, item, message, ...}]}
  layer = {id, item, track, z, slot?, cand?, file (absolute), missing?, src_in_f, src_in_s, src_out_s, dur_f,
           tl_start_f, speed, hold_f, src_fps, still?, alpha?, fit:'fit'|'fill', enabled}
    z 0 = V1; overlays (insert tracks, then G1, in compile's stacking order) 1.. rising, later = on top.
    src_in_f counts frames at the file's own fps (src_fps; null for a still); src_in_s / src_out_s are the same range
    in seconds. dur_f and hold_f are timeline frames: the source plays (src_out_s - src_in_s) / speed seconds, then
    the last frame is held; compile fills exactly dur_f either way. fit 'fill' = scale to cover the frame and crop
    (clips, stills, insert clips), 'fit' = scale to exactly the frame size (code graphics, MOGRAPH scenes: made at
    frame size). No `crop` field: compile has no crop beyond fill.
  seg = {id, item, kind:'clip'|'vo'|'music', file, src_in_s, tl_start_s, dur_s, speed, gain_db, env:[[t_s, db]],
         muted, fade_in_s?, fade_out_s?, line?, track}
    gain_db is the item's static gain; env is an extra dB offset curve added to it: t_s is ABSOLUTE timeline seconds,
    linear in dB between points, flat outside the first/last point. clip/vo env = the item's gain_pts; music env =
    gain_pts + the preview ducking curve (below). fade_*_s = linear (amplitude) ramps at the segment's ends (music).
  cap = {id, start_f, end_f, text, en, zh, pos, box?}   (dur_f 0 = hidden: left out)
  text = {id, start_f, end_f, text, style}               (text items on V2+; `file` = the card PNG, also a still layer with card:true in `video`)

Fades: music keeps fade_in_s / fade_out_s on the segment (plus envelope points when a cut end clips the fade-out).
VO items and V1 clip sound (fade_in_f / fade_out_f) put theirs in env: linear amplitude like afade, sampled as 7 dB
points (floor -60 dB), summed with the gain_pts curve, so env stays "dB offsets at absolute seconds, linear in dB".
Solo and mute: a segment is `muted` when its track is muted or another track is soloed (cutlib.sound_on, as mixdown),
and a muted segment does not duck. A disabled V1 item, or a hidden V1, has no clip sound (compile renders it black).
V2+ connected clips mix their own sound (compile.overlay_sound; item `audio` gain / enabled / fades / gain_pts, track mute / solo):
one `clip` segment per clip with the track id, `muted` as for V1; they duck the music like V1 clip sound. Text items have none.
Text items (kind text on V2+): compile draws each as a PNG card (textcard.py, edit/cut/text/); the plan lists it in
`texts` (with `file`) and as a still layer {still:true, card:true, fit:'fit', alpha:true} with the layer's z, so the
native viewer shows the exact card the master has.

Ducking (preview only; compile keeps its sidechain). mixdown.DUCK is sidechaincompress threshold=0.02 (-34 dBFS),
ratio 8, attack 60 ms, release 500 ms. House narration measures about -19 dB RMS, i.e. ~15 dB over the threshold, so
the compressor takes ~15 * (1 - 1/8) = 13 dB off the music; the plan uses DUCK_DB = -12 (slightly under, as the
knee is soft). The music is ducked while anything the A_MUS track's duck.under names plays: VO items (A_VO) and the
clip sound of V1 items that have audio (V1). Dialogue spans closer than DUCK_MERGE_S (the compressor's release is
0.5 s, so it never lets go in a short pause) are merged; each span ramps down over DUCK_RAMP_S before it starts and
back up over DUCK_RAMP_S after it ends. Muted / disabled / silent (gain 0) sources do not duck.
"""
import argparse
import contextlib
import io
import json
import math
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import compile as cc  # noqa: E402
import cutlib  # noqa: E402
from cutlib import CutError, digest, episode_path, file_sig, read_json, secs, track, vo_cut, vo_file, write_json  # noqa: E402
from segments import STILL_EXT  # noqa: E402

DUCK_DB = -12.0
DUCK_RAMP_S = 0.15
DUCK_MERGE_S = 0.5
MAX_FPS = 240.0  # a larger "frame rate" is a VFR time base, not a rate
SILENT_DB = -30.0  # a clip sound turned down below this does not count as dialogue


@contextlib.contextmanager
def _quiet():
    """cutlib.die prints 'error: ...' to stderr before raising; the plan reports problems as warnings instead."""
    with contextlib.redirect_stderr(io.StringIO()):
        yield


def attempt(fn, *a, **kw):
    """(value, None), or (None, message) when the compiler's helper refuses (CutError)."""
    try:
        with _quiet():
            return fn(*a, **kw), None
    except CutError as e:
        return None, getattr(e, "msg", str(e))


class Media:
    """Duration, audio flag and frame rate of a file, cached on disk by file identity (path, size, mtime).
    A probe that fails is never stored (the file is listed in .failed and the plan warns); a damaged cache is ignored."""

    def __init__(self, cache_path):
        self.path = Path(cache_path)
        self.data = {}
        self.failed = {}
        if self.path.exists():
            try:
                data = read_json(self.path)
            except (ValueError, OSError):
                data = {}
            if isinstance(data, dict):
                self.data = {k: v for k, v in data.items() if self._valid(v)}
        self.dirty = False

    @staticmethod
    def _valid(d):
        return (isinstance(d, dict) and isinstance(d.get("dur"), (int, float)) and isinstance(d.get("audio"), bool)
                and (d.get("fps") is None or (isinstance(d["fps"], (int, float)) and 0 < d["fps"] <= MAX_FPS)))

    def get(self, path):
        k = digest(file_sig(path))
        if k not in self.data:
            d = self._probe(path)
            if d is None:
                self.failed[str(path)] = "ffprobe could not read the file"
                return 0.0, False, None
            self.data[k] = d
            self.dirty = True
        d = self.data[k]
        return d["dur"], d["audio"], d["fps"]

    @staticmethod
    def _probe(path):
        """One ffprobe call: duration, has an audio stream, frame rate of the first video stream. None = failed."""
        try:
            with _quiet():
                r = cutlib.run(["ffprobe", "-v", "error", "-show_entries",
                                "format=duration:stream=codec_type,avg_frame_rate,r_frame_rate", "-of", "json", path],
                               timeout=60)
            j = json.loads(r.stdout)
        except (CutError, ValueError):
            return None
        try:
            dur = float((j.get("format") or {}).get("duration"))  # "N/A" for some containers: 0 = unknown
            dur = dur if math.isfinite(dur) and dur > 0 else 0.0
        except (TypeError, ValueError):
            dur = 0.0
        streams = j.get("streams") or []
        st = next((s for s in streams if s.get("codec_type") == "video"), {})
        fps = None
        for key in ("avg_frame_rate", "r_frame_rate"):
            try:
                n, d = (st.get(key) or "0/0").split("/")
                v = float(n) / float(d)
            except (ValueError, ZeroDivisionError):
                continue
            if 0 < v <= MAX_FPS:  # VFR files report 1000/1 or 90000/1 as the "rate": not a frame rate
                fps = round(v, 6)
                break
        return {"dur": dur, "audio": any(s.get("codec_type") == "audio" for s in streams), "fps": fps}

    def save(self):
        if self.dirty:
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                write_json(self.path, self.data)
            except OSError:
                pass  # a read-only episode still plays; the next plan probes again
            self.dirty = False


def warn(warnings, kind, message, item=None, **extra):
    warnings.append({"kind": kind, "item": item, "message": message, **extra})


def db_of(linear):
    return round(20 * math.log10(linear), 3) if linear and linear > 0 else -120.0


def num(v, default):
    """A real number from a timeline field, else the default (an explicit null or a string never crashes the plan)."""
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else default


def on(obj):
    """Absent or null means on; only an explicit false turns an item off."""
    return obj.get("enabled") is not False


def rnd(x, n=4):
    return round(float(x), n)


# ---------- piecewise-linear dB envelopes (absolute timeline seconds) ----------

def env_at(pts, t):
    """Value of a [[t, db]] curve (sorted by t) at t: linear between points, flat outside."""
    if not pts:
        return 0.0
    if t <= pts[0][0]:
        return pts[0][1]
    for (t0, d0), (t1, d1) in zip(pts, pts[1:]):
        if t <= t1:
            return d0 + (d1 - d0) * (t - t0) / (t1 - t0) if t1 > t0 else d1
    return pts[-1][1]


def env_sum(curves, lo, hi):
    """Sum of curves restricted to [lo, hi]: the union of their breakpoints inside plus both ends."""
    curves = [c for c in curves if c]
    if not curves:
        return []
    ts = {rnd(lo, 3): lo, rnd(hi, 3): hi}  # keyed by the rounded time: two breakpoints that round alike are one point
    for c in curves:
        for t, _ in c:
            if lo < t < hi:
                ts.setdefault(rnd(t, 3), t)
    return [[k, rnd(sum(env_at(c, ts[k]) for c in curves), 2)] for k in sorted(ts)]


def item_env(item, fps, start_s, what):
    """gain_pts ([[frame from the item's start, dB]]) as an absolute-seconds curve."""
    pts, err = attempt(cutlib.check_gain_pts, item.get("gain_pts"), what)
    if err or not pts:
        return []
    return [[start_s + f / fps, db] for f, db in pts]


def duck_curve(spans):
    """Ducking curve for dialogue spans [(a, b)] in seconds (merged when closer than DUCK_MERGE_S)."""
    merged = []
    for a, b in sorted(spans):
        if merged and a - merged[-1][1] < DUCK_MERGE_S:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    pts = []
    for a, b in merged:
        pts += [[a - DUCK_RAMP_S, 0.0], [a, DUCK_DB], [b, DUCK_DB], [b + DUCK_RAMP_S, 0.0]]
    # two ramps that touch (a gap of exactly the merge limit never happens, but clamp anyway): keep times rising
    out = []
    for t, d in pts:
        if out and t <= out[-1][0]:
            t = out[-1][0] + 1e-3
        out.append([t, d])
    return out


# ---------- the plan ----------

def overlay_track_of(tl):
    """item id -> (track id, index of the track in compile's stacking order), as compile.layer_items stacks them:
    insert tracks, G1, then the overlay video tracks V2 and up in numeric order (hidden tracks are not composited)."""
    ins = [t for t in tl["tracks"] if t.get("kind") == "gfx" and t.get("role") == "inserts"]
    vt = sorted((t for t in tl["tracks"] if t.get("kind") == "video" and t["id"] != "V1"),
                key=lambda t: int("".join(c for c in t["id"] if c.isdigit()) or 0))
    order = [t for t in ins + [cc.track(tl, "G1")] + vt if not t.get("hidden")]
    return {it["id"]: (t["id"], n) for n, t in enumerate(order) for it in t["items"]}


def fade_curve(kind, t0, length, n=6):
    """A linear-amplitude fade (as ffmpeg's afade) as a dB curve of n+1 points: kind 'in' rises from silence at t0 to
    full level at t0 + length (flat 0 dB after); 'out' falls from full level at t0 to silence at t0 + length (flat 0
    dB before). Silence is floored at -60 dB, the curve's lowest value."""
    pts = []
    for k in range(n + 1):
        a = k / n if kind == "in" else 1 - k / n
        pts.append([t0 + length * k / n, 20 * math.log10(max(a, 1e-3))])
    return pts


def fade_curves(fi, fo, start_s, fade_out_at, limit_s=None):
    """Curves for an item's fade-in (from its start) and fade-out (from fade_out_at, ends at fade_out_at + fo)."""
    out = []
    if fi > 0:
        out.append(fade_curve("in", start_s, fi))
    if fo > 0:
        out.append(fade_curve("out", fade_out_at, fo))
    return out


def assign_z(layers):
    """Overlay z: items of one track that overlap in time stack in list order (later on top, as compile composites
    them), tracks stack in compile's order; then renumbered 1.. so each z is one composition track."""
    lanes = {}
    for ly in layers:
        key = (ly["_ti"], 0)
        top = -1
        for other in layers:
            if other is ly:
                break
            if other["_ti"] == ly["_ti"] and other["tl_start_f"] < ly["tl_start_f"] + ly["dur_f"] \
                    and ly["tl_start_f"] < other["tl_start_f"] + other["dur_f"]:
                top = max(top, lanes[id(other)][1])
        lanes[id(ly)] = (ly["_ti"], top + 1)
    ranks = {k: n for n, k in enumerate(sorted(set(lanes.values())), start=1)}
    for ly in layers:
        ly["z"] = ranks[lanes[id(ly)]]
        del ly["_ti"]


def build_plan(root, timeline_path=None):
    root = Path(root)
    tl = cc.load_timeline(root, timeline_path)
    fps = tl["fps"]
    total_f = cc.total_frames(tl)
    media = Media(root / "edit/cut/plan-probe.json")
    warnings, video, audio = [], [], []
    tracks = {t["id"]: t for t in tl["tracks"]}

    def flag(tid, name):
        return bool((tracks.get(tid) or {}).get(name))

    total_s = total_f / fps

    # --- V1 picture (and its clip sound, collected for the audio list)
    v1 = sorted((i for i in track(tl, "V1")["items"] if i["dur_f"] > 0), key=lambda x: x["start_f"])
    v1_hidden, v1_muted = flag("V1", "hidden"), not cutlib.sound_on(tl, track(tl, "V1"))
    clip_audio, last_end = [], 0
    for it in v1:
        if it["start_f"] < last_end:
            warn(warnings, "overlap", f"V1 item {it['id']} starts at frame {it['start_f']}, before the previous item "
                 f"ends ({last_end}): compile refuses overlapping V1 items", it["id"])
        last_end = max(last_end, it["start_f"] + it["dur_f"])
        got, err = attempt(cc.active_candidate, tl, it, None)
        if err:
            warn(warnings, "no_candidate", err, it["id"], slot=it.get("slot"))
            continue
        cid, cand = got
        src, err = attempt(episode_path, root, cand["file"], f"V1 item {it['id']} candidate {cid} file")
        if err:
            warn(warnings, "bad_path", err, it["id"], slot=it.get("slot"))
            continue
        a_in, a_out, _ = cc.source_range(it, fps)
        speed = num(it.get("speed"), 1.0)
        if speed <= 0:
            warn(warnings, "bad_speed", f"V1 item {it['id']}: speed {it.get('speed')!r} is not above 0", it["id"])
            continue
        still = src.suffix.lower() in STILL_EXT
        exists = src.exists()
        src_fps, has_audio, src_dur = None, False, 0.0
        hold_f = it.get("hold_f") or 0
        if not exists:
            warn(warnings, "missing_file", f"V1 item {it['id']} (slot {it.get('slot')}, candidate {cid}): "
                 f"source file not found: {src}", it["id"], slot=it.get("slot"), file=str(src))
        elif not still:
            src_dur, probed_audio, src_fps = media.get(src)
            has_audio = cand.get("has_audio") if cand.get("has_audio") is not None else probed_audio
            short = a_out - src_dur
            if src_dur and short > 0.5 / fps:
                warn(warnings, "short_source", f"{it['id']} ({it.get('slot')}) source {cand['file']} is {short:.3f} s "
                     f"shorter than src_out; the last frame is held to fill the item", it["id"], slot=it.get("slot"),
                     file=cand["file"], short_source_frames=round(short * fps))
                # segments.py: the picture ends with the source, then the last frame is cloned out to the item's
                # length: say so as a hold, and stop src_out at the real end
                a_out = max(src_dur, a_in)
                hold_f = max(hold_f, it["dur_f"] - round((a_out - a_in) / speed * fps))
        if still:  # segments.py loops the still from its start: no seek, no speed, no hold
            a_in, a_out, speed, hold_f = 0.0, it["dur_f"] / fps, 1.0, 0
        layer = {"id": it["id"], "item": it["id"], "track": "V1", "z": 0, "slot": it.get("slot"), "cand": cid,
                 "file": str(src), "src_in_f": round(a_in * src_fps) if src_fps else round(a_in * fps),
                 "src_in_s": rnd(a_in), "src_out_s": rnd(a_out), "dur_f": it["dur_f"], "tl_start_f": it["start_f"],
                 "speed": speed, "hold_f": hold_f, "src_fps": src_fps,
                 "fit": "fit" if cand.get("kind") == "MOGRAPH" else "fill",
                 "enabled": on(it) and not v1_hidden}
        if still:
            layer["still"] = True
        if not exists:
            layer["missing"] = True
        video.append(layer)
        aud = it.get("audio")
        aud = aud if isinstance(aud, dict) else {"enabled": True, "gain": 1.0}
        if exists and has_audio and not still and on(it) and not v1_hidden:  # compile: a disabled item / hidden V1 has no sound
            # sound ends with the source range (segments.py pads the hold with silence): never longer than that
            real_s = min(a_out - a_in, max(src_dur - a_in, 0.0) if src_dur else a_out - a_in) / speed
            clip_audio.append((it, aud, src, a_in, speed, min(real_s, it["dur_f"] / fps)))

    # --- overlays: insert tracks under the G1 graphics, clipped to the cut's length like compile's per-shot overlays
    ov_track = overlay_track_of(tl)
    overlays = []
    layers_in, err = attempt(cc.layer_items, tl, root)  # draws text cards into edit/cut/text/ like compile
    if err:
        warn(warnings, "layers", f"overlay layers could not be resolved ({err}); showing the insert and G1 layers only")
        layers_in = [g for g in cc.overlay_items(tl) if g.get("enabled") is not False]
    for g in layers_in:
        tid, ti = ov_track.get(g["id"], ("G1", 99))
        start_f, dur_f = g["start_f"], g["dur_f"]
        cut_f = max(-start_f, 0)  # compile starts an overlay that begins before 0 at 0, from further into the clip
        start_f, dur_f = start_f + cut_f, dur_f - cut_f
        dur_f = min(dur_f, total_f - start_f)
        if dur_f <= 0:
            continue
        f, err = attempt(episode_path, root, g.get("file"), f"overlay item {g['id']} file")
        if err:
            warn(warnings, "bad_path", err, g["id"])
            continue
        fill = bool(g.get("fill"))
        still = bool(g.get("still")) or f.suffix.lower() in STILL_EXT
        src_fps = None
        if f.exists():
            if not still:
                _, _, src_fps = media.get(f)
        else:
            warn(warnings, "missing_file", f"overlay item {g['id']}: file not found: {f}", g["id"], file=str(f))
        in_s = (secs(g["in_f"], fps, (g.get("legacy") or {}).get("in")) if g.get("in_f") else 0.0) + cut_f / fps
        if still:
            in_s = 0.0
        ly = {"id": g["id"], "item": g["id"], "track": tid, "z": 0, "slot": g.get("slot"), "file": str(f),
              "src_in_f": round(in_s * (src_fps or fps)), "src_in_s": rnd(in_s),
              "src_out_s": rnd(in_s + dur_f / fps), "dur_f": dur_f, "tl_start_f": start_f, "speed": 1.0,
              "hold_f": 0, "src_fps": src_fps, "alpha": bool(g.get("transparent", not fill)),
              "fit": "fill" if fill else "fit",
              "enabled": on(g) and not flag(tid, "hidden"), "_ti": ti}
        if still:
            ly["still"] = True
        if (g.get("file") or "").startswith("edit/cut/text/"):
            ly["card"] = True  # a text item drawn by textcard.py: the native viewer shows this PNG, the page draws nothing
        if not f.exists():
            ly["missing"] = True
        overlays.append(ly)
    assign_z(overlays)
    video += overlays

    # --- audio: dialogue first (it decides the ducking), then music
    under = (track(tl, "A_MUS").get("duck") or {}).get("under", [])
    spans = []

    for it, aud, src, a_in, speed, real_s in clip_audio:
        start_s, dur_s = it["start_f"] / fps, real_s
        if dur_s <= 0:
            continue
        gain = num(aud.get("gain"), 1.0)
        muted = not (on(aud) and on(it) and gain > 0) or v1_muted
        nf_s = it["dur_f"] / fps
        fi = (num(aud.get("fade_in_f"), 0.0)) / fps
        fo = min(num(aud.get("fade_out_f"), 0.0), it["dur_f"]) / fps  # segments.py: on the item's own clock, st = item length - fo
        env = env_sum([item_env(aud, fps, start_s, f"V1 item {it['id']} audio"),
                       *fade_curves(fi, fo, start_s, start_s + nf_s - fo)], start_s, start_s + dur_s)
        audio.append({"id": f"{it['id']}.a", "item": it["id"], "track": "V1", "kind": "clip", "file": str(src),
                      "src_in_s": rnd(a_in), "tl_start_s": rnd(start_s), "dur_s": rnd(dur_s), "speed": speed,
                      "gain_db": db_of(gain), "env": env, "muted": muted})
        if not muted and "V1" in under and db_of(gain) > SILENT_DB:
            spans.append((start_s, start_s + dur_s))

    # connected clips on V2+ bring their own sound (compile.overlay_sound; mixed into the clip sound, so they duck too)
    ovs, err = attempt(cc.overlay_sound, tl, root, None, lambda p: media.get(p)[1], False)
    if err:
        warn(warnings, "overlay_sound", f"connected clip sound could not be resolved ({err})")
    for o in ovs or []:
        start_s = o["start_f"] / fps
        dur_s = min(o["dur_f"] / fps, total_s - start_s)
        if dur_s <= 0:
            continue
        fi = num(o["fade_in_f"], 0.0) / fps
        fo = min(num(o["fade_out_f"], 0.0), o["dur_f"]) / fps
        aud = {"gain_pts": o["gain_pts"]}
        env = env_sum([item_env(aud, fps, start_s, f"{o['track']} item {o['id']} audio"),
                       *fade_curves(fi, fo, start_s, start_s + o["dur_f"] / fps - fo)], start_s, start_s + dur_s)
        audio.append({"id": f"{o['id']}.a", "item": o["id"], "track": o["track"], "kind": "clip", "file": o["file"],
                      "src_in_s": rnd(o["in_s"]), "tl_start_s": rnd(start_s), "dur_s": rnd(dur_s),
                      "speed": o["speed"], "gain_db": db_of(o["gain"]), "env": env, "muted": o["muted"]})
        if not o["muted"] and "V1" in under and db_of(o["gain"]) > SILENT_DB:
            spans.append((start_s, start_s + dur_s))

    a_vo = track(tl, "A_VO")
    for it in a_vo["items"]:
        lg = it.get("legacy") or {}
        at, d = secs(it["start_f"], fps, lg.get("start")), secs(it["dur_f"], fps, lg.get("dur"))
        d = min(d, total_s - at)  # mixdown trims the whole mix at the cut's length
        if it["dur_f"] <= 0 or d <= 0:
            continue
        f, err = attempt(vo_file, tl, root, it["line"])
        if err:
            warn(warnings, "missing_file", err, it["id"], line=it["line"])
            continue
        gain = num(it.get("gain"), 1.0)
        muted = not (on(it) and gain > 0) or not cutlib.sound_on(tl, a_vo)
        d_full = secs(it["dur_f"], fps, lg.get("dur"))
        src0, ein, eout = vo_cut(it, fps)  # a trimmed or bladed line plays [in_f, in_f + dur_f) of its WAV
        fi = max(num(it.get("fade_in_f"), 0.0) / fps, ein)
        fo = min(max(num(it.get("fade_out_f"), 0.0) / fps, eout), d_full)
        fi = min(fi, d_full) if at >= 0 else 0.0  # mixdown.vo_command: afade in only for a line that starts at or after 0
        audio.append({"id": it["id"], "item": it["id"], "track": "A_VO", "kind": "vo", "line": it["line"],
                      "file": str(f), "src_in_s": rnd(src0), "tl_start_s": rnd(at), "dur_s": rnd(d), "speed": 1.0,
                      "gain_db": db_of(gain), "env": env_sum([item_env(it, fps, at, f"A_VO item {it['id']}"),
                                      *fade_curves(fi, fo, at, at + d_full - fo)], at, at + d),
                      "muted": muted})
        if not muted and "A_VO" in under:
            spans.append((at, at + d))

    duck = duck_curve(spans)
    a_mus = track(tl, "A_MUS")
    for m in a_mus["items"]:
        lg = m.get("legacy") or {}
        at, ln = secs(m["start_f"], fps, lg.get("start")), secs(m["dur_f"], fps, lg.get("dur"))
        ln_c = min(ln, total_s - at)  # clamped to the cut: mixdown trims the mix at its length
        if m["dur_f"] <= 0 or ln_c <= 0:
            continue
        f, err = attempt(episode_path, root, m.get("file"), f"A_MUS item {m['id']} file")
        if err:
            warn(warnings, "bad_path", err, m["id"])
            continue
        if not f.exists():
            warn(warnings, "missing_file", f"A_MUS item {m['id']}: music file not found: {f}", m["id"], file=str(f))
            continue
        fi = secs(m.get("fade_in_f") or 0, fps, lg.get("fade_in"))
        fo = secs(m.get("fade_out_f") or 0, fps, lg.get("fade_out"))
        curves = [duck, item_env(m, fps, at, f"A_MUS item {m['id']}")]
        clipped_fade = None
        if ln_c < ln - 1e-6 and fo > 0:
            # the fade-out belongs to the item's real end, past the cut: only the part of it inside the cut is heard.
            # A partial fade cannot be one fade_out_s, so it goes into the envelope (linear amplitude, as afade)
            if ln_c > ln - fo:
                n = 8
                clipped_fade = [[at + (ln - fo) + (ln_c - (ln - fo)) * k / n,
                                 20 * math.log10(max((ln - ((ln - fo) + (ln_c - (ln - fo)) * k / n)) / fo, 1e-3))]
                                for k in range(n + 1)]
                curves.append(clipped_fade)
            fo = 0.0
        seg = {"id": m["id"], "item": m["id"], "track": "A_MUS", "kind": "music", "file": str(f),
               "src_in_s": rnd((m.get("in_f") or 0) / fps), "tl_start_s": rnd(at), "dur_s": rnd(ln_c), "speed": 1.0,
               "gain_db": rnd(num(m.get("gain_db"), 0.0), 3),
               "env": env_sum(curves, at, at + ln_c),
               "muted": not cutlib.sound_on(tl, a_mus) or not on(m)}
        if fi:
            seg["fade_in_s"] = rnd(fi)
        if fo:
            seg["fade_out_s"] = rnd(fo)
        audio.append(seg)

    # --- captions and text cards
    lang = str(tl.get("lang") or "en")
    captions, texts = [], []
    for c in ([] if flag("CAP", "hidden") else track(tl, "CAP")["items"]):
        if c["dur_f"] <= 0 or not on(c):
            continue
        en, zh = c.get("en") or "", c.get("zh") or ""
        text = (zh or en) if lang.startswith("zh") else (en or zh)
        if not text:
            continue
        cap = {"id": c["id"], "start_f": c["start_f"], "end_f": c["start_f"] + c["dur_f"], "text": text, "en": en,
               "zh": zh, "pos": c.get("pos", "bottom")}
        if c.get("box"):
            cap["box"] = c["box"]
        captions.append(cap)
    cards = {ly["id"]: ly["file"] for ly in overlays if ly.get("card")}
    for t in tl["tracks"]:  # compile composites text items on the overlay video tracks V2+ only (cc.layer_items)
        if t.get("kind") != "video" or t["id"] == "V1" or t.get("hidden"):
            continue
        for it in t["items"]:
            if it.get("kind") == "text" and (it.get("dur_f") or 0) > 0 and on(it) and str(it.get("text") or "").strip():
                tx = {"id": it["id"], "start_f": it["start_f"], "end_f": it["start_f"] + it["dur_f"],
                      "text": it.get("text", ""), "style": it.get("style")}
                if it["id"] in cards:
                    tx["file"] = cards[it["id"]]  # the same card as a still layer in `video`
                texts.append(tx)
    for path_, why in media.failed.items():
        warn(warnings, "probe_failed", f"{path_}: {why} (frame rate and duration unknown; not cached)", None, file=path_)
    media.save()
    w, h = tl["size"]
    return {"rev": tl["rev"], "fps": fps, "size": [w, h], "title": tl.get("title", ""), "duration_f": total_f,
            "video": video, "audio": audio, "captions": captions, "texts": texts, "warnings": warnings}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", required=True)
    ap.add_argument("--timeline", default=None, help="timeline file (relative to --root or absolute)")
    ap.add_argument("--out", help="write the plan here instead of printing it")
    args = ap.parse_args()
    try:
        plan = build_plan(Path(args.root).resolve(), args.timeline)
    except CutError as e:
        print(json.dumps({"ok": False, "error": getattr(e, "ecode", "E_FAILED"), "message": getattr(e, "msg", str(e))}))
        sys.exit(1)
    text = json.dumps(plan, ensure_ascii=False, separators=(",", ":"))
    if args.out:
        out = Path(args.out)
        tmp = cutlib.tmp_name(out)
        try:
            out.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(text + "\n", encoding="utf-8")
            os.replace(tmp, out)
        finally:
            tmp.unlink(missing_ok=True)
        print(json.dumps({"ok": True, "file": str(out), "rev": plan["rev"], "duration_f": plan["duration_f"],
                          "layers": len(plan["video"]), "segments": len(plan["audio"]),
                          "warnings": len(plan["warnings"])}))
    else:
        print(text)


if __name__ == "__main__":
    main()
