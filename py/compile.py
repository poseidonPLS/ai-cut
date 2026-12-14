#!/usr/bin/env python3
"""Compile edit/timeline.json into a legacy-format EDL, per-item video segments, per-item clip-sound pieces,
picture, VO, music mix and a loudness-normalised master (edit/cut/master.mp4). Reads only the timeline (plus
the media it names).

Usage: compile.py --root <episode> [--timeline edit/timeline.json] [--edl-only] [--out-dir edit/cut]
                  [--only <item ids>] [--pick SLOT=CAND ...] [--size WxH] [--video-only] [--jobs N] [--crf 12]

--size WxH      encode size of the video segments (own cache folder seg-WxH); implies --video-only when it is
                not the timeline's size
--video-only    render the video segments only (no sound, no mix, no master); writes <seg dir>/order.json
--pick          plan with another candidate for a slot without editing the timeline (preview switch)
--allow-links   let symlinks inside the episode point outside it (default: refused)
--view ID [--tiktok] [--key-only]   render a Short or dub view (edit/cut/views/<kind>/<id>/; see py/views.py)
--suggest-shorts                    JSON Short windows from the compiled edl (py/shorts.py suggest_windows)

Files named by the timeline are opened only through cutlib.episode_path (relative, no '..', inside the root).
V1 may have gaps (items not contiguous or not starting at 0): they render black (G1 overlays on top) with
silent clip sound, so the picture and sound are always total_frames long.
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cutlib  # noqa: E402
import mixdown  # noqa: E402
import textcard  # noqa: E402
from cutlib import Prober, die, episode_path, item_seconds, read_json, say, secs, sound_on, track, write_json  # noqa: E402
from segments import STILL_EXT, render_all, render_sound  # noqa: E402

DEFAULTS = {"size": [1920, 1080], "lang": "en",
            "audio_master": {"lufs": -14.0, "tp_db": -1.5, "sample_rate": 48000}}


def load_timeline(root, path=None):
    p = Path(path) if path else Path("edit/timeline.json")
    p = p if p.is_absolute() else Path(root) / p
    if not p.exists():
        die(f"{p} not found (run import_legacy.py first)")
    tl = read_json(p)
    for k, v in DEFAULTS.items():
        tl.setdefault(k, v)
    # JSON.stringify (the Node ops library) writes -14.0 as -14; normalise so cache keys do not change with the writer
    am = tl["audio_master"]
    am.update({k: float(am[k]) for k in ("lufs", "tp_db") if k in am})
    if "sample_rate" in am:
        am["sample_rate"] = int(am["sample_rate"])
    return tl


def source_range(item, fps):
    """Source in/out and hold in seconds; legacy floats only while the frame fields still match them."""
    lg = item.get("legacy") or {}
    a_in = secs(item["src_in_f"], fps, lg.get("src_in"))
    a_out = secs(item["src_out_f"], fps, lg.get("src_out"))
    hold = secs(item.get("hold_f") or 0, fps, lg.get("hold_last_frame"))  # null = no hold
    return a_in, a_out, hold


_warned_pillow = []


def overlay_items(tl):
    """Everything composited over V1, bottom first: insert tracks (kind gfx, role inserts:
    cutaways over talking shots) under the G1 graphics."""
    inserts = [i for t in tl["tracks"] if t.get("kind") == "gfx" and t.get("role") == "inserts" for i in t["items"]]
    return inserts + track(tl, "G1")["items"]


def layer_items(tl, root):
    """What the compiler composites over V1, bottom first: overlay_items (insert tracks, then G1) and, above them,
    the U3 layers of the overlay video tracks V2 and up in track order: text items (a PNG from textcard) and
    connected clips (the slot's active candidate, scaled to cover). Disabled items and hidden tracks are left out.
    A timeline with none of that gets exactly overlay_items back."""
    def on(items):
        return [g for g in items if g.get("enabled") is not False]
    ins = [g for t in tl["tracks"] if t.get("kind") == "gfx" and t.get("role") == "inserts" and not t.get("hidden")
           for g in on(t["items"])]
    g1 = track(tl, "G1")
    out = ins + ([] if g1.get("hidden") else on(g1["items"]))
    vt = [t for t in tl["tracks"] if t.get("kind") == "video" and t["id"] != "V1" and not t.get("hidden")]
    for t in sorted(vt, key=lambda t: int("".join(c for c in t["id"] if c.isdigit()) or 0)):
        for it in on(t["items"]):
            base = {"id": it["id"], "start_f": it["start_f"], "dur_f": it["dur_f"]}
            if it.get("kind") == "text":
                if str(it.get("text", "")).strip() and not textcard.have_pillow():
                    if not _warned_pillow:
                        print("warning: text items skipped: they need Pillow (python3 -m pip install Pillow)",
                              file=sys.stderr, flush=True)
                        _warned_pillow.append(1)
                elif str(it.get("text", "")).strip():
                    out.append(dict(base, file=textcard.ensure_card(root, it["text"], it.get("style"), tl["size"]),
                                    still=True))
            elif it.get("slot"):
                cid, cand = active_candidate(tl, it, None)
                out.append(dict(base, slot=it["slot"], file=cand["file"], in_f=it.get("src_in_f", 0), fill=True,
                                still=Path(cand["file"]).suffix.lower() in STILL_EXT))
    return out


def overlay_sound(tl, root, prober=None, probe=None, strict=True):
    """The sound of connected clips on the overlay video tracks V2 and up (Final Cut mixes it), in track order:
    [{id, track, file, start_f, dur_f, in_s, speed, gain, gain_pts, fade_in_f, fade_out_f, muted}]. Only clips that
    carry sound (item `audio`; the candidate has audio) and are not disabled. muted = the track is silent (mute /
    solo), the clip's own sound is off or its gain is 0: the mix leaves those out, the plan shows them muted.
    probe(path) -> has_audio replaces the ffprobe lookup; strict=False skips a missing file instead of failing."""
    fps, out = tl["fps"], []
    prober = prober or Prober()
    for t in sorted((t for t in tl["tracks"] if t.get("kind") == "video" and t["id"] != "V1"),
                    key=lambda t: int("".join(c for c in t["id"] if c.isdigit()) or 0)):
        for it in t["items"]:
            aud = it.get("audio")
            if it.get("kind") == "text" or not it.get("slot") or it.get("enabled") is False or not isinstance(aud, dict):
                continue
            cid, cand = active_candidate(tl, it, None)
            src = episode_path(root, cand["file"], f"overlay item {it['id']} candidate {cid} file")
            if src.suffix.lower() in STILL_EXT:
                continue
            if not src.exists():
                if strict:
                    die(f"overlay item {it['id']}: file not found: {src}")
                continue
            has = cand.get("has_audio")
            if has is None:
                has = probe(src) if probe else prober.get(src)[1]
            if not has:
                continue
            gain = float(aud.get("gain", 1.0))
            out.append({"id": it["id"], "track": t["id"], "file": str(src), "start_f": it["start_f"],
                        "dur_f": it["dur_f"], "in_s": it.get("src_in_f", 0) / fps, "speed": float(it.get("speed", 1.0)),
                        "gain": gain, "gain_pts": aud.get("gain_pts") or [], "fade_in_f": aud.get("fade_in_f", 0),
                        "fade_out_f": aud.get("fade_out_f", 0),
                        "muted": not sound_on(tl, t) or aud.get("enabled", True) is False or gain <= 0})
    return out


def overlays_for(item_span, gfx, root, fps):
    """Overlay items overlapping a V1 span, as offsets inside that segment (legacy: from the overlay's own 0, plus
    its in point in_f when it has one). nf = the overlay's frames inside this segment; it ends there exactly.
    fill = scale to cover the frame and crop (an insert clip), else scale to the frame (a graphic)."""
    s0, _, s1 = item_span
    out = []
    for g in gfx:
        at, _, end = item_seconds(g, fps)
        o0, o1 = max(at, s0), min(end, s1)
        if o1 - o0 >= 1 / fps:
            f = episode_path(root, g.get("file"), f"overlay item {g['id']} file")
            if not f.exists():
                die(f"overlay item {g['id']}: file not found: {f}")
            ov = {"id": g["id"], "slot": g.get("slot"), "file": str(f),
                  "src_in": o0 - at, "len": o1 - o0, "at": o0 - s0, "nf": round((o1 - o0) * fps)}
            if g.get("in_f"):
                ov["src_in"] += secs(g["in_f"], fps, (g.get("legacy") or {}).get("in"))
            if g.get("fill"):
                ov["fill"] = True
            if g.get("still"):
                ov["still"] = True  # a picture held for the overlay's length (text card, still clip)
            out.append(ov)
    return out


def active_candidate(tl, it, override):
    """(candidate id, candidate) for a V1 item, with a clear error for every way it can be missing."""
    sid = it.get("slot")
    slot = tl["slots"].get(sid)
    if slot is None:
        die(f"V1 item {it['id']}: slot {sid!r} is not in slots")
    cid = (override or {}).get(sid, slot.get("active"))
    if not cid:
        die(f"V1 item {it['id']} (slot {sid}): no active candidate (slot.active is null)")
    cand = (slot.get("candidates") or {}).get(cid)
    if cand is None:
        die(f"V1 item {it['id']} (slot {sid}): candidate {cid!r} is not in the slot's candidates")
    if not cand.get("file"):
        die(f"V1 item {it['id']} (slot {sid}, candidate {cid}): candidate has no file")
    return cid, cand


def plan_segments(tl, root, override=None, prober=None, warnings=None):
    """One render job per V1 item, everything resolved from the timeline. Lengths come from dur_f only.
    override = {slot_id: candidate_id} picks another candidate without touching the timeline."""
    root = Path(root)
    fps, segs = tl["fps"], []
    prober = prober or Prober()
    warnings = [] if warnings is None else warnings
    v1 = track(tl, "V1")["items"]
    if not v1:
        die("timeline has no V1 items: nothing to compile")
    gfx = layer_items(tl, root)
    v1t = track(tl, "V1")
    quiet = not sound_on(tl, v1t)
    for n, it in enumerate(v1, start=1):
        if v1t.get("hidden") or it.get("enabled") is False:  # U3: no picture (black) and no sound; no source needed
            b = gap_seg(tl, root, it["start_f"], it["dur_f"], gfx)
            s0, d, _ = item_seconds(it, fps)
            segs.append(dict(b, id=it["id"], slot=it["slot"], n=n, s0=s0, d=d, vo_line=it.get("vo_line"),
                             transition=it.get("transition", "cut"),
                             chapter=tl["slots"].get(it["slot"], {}).get("chapter", "")))
            continue
        cid, cand = active_candidate(tl, it, override)
        src = episode_path(root, cand["file"], f"V1 item {it['id']} candidate {cid} file")
        if not src.exists():
            die(f"V1 item {it['id']} (slot {it['slot']}, candidate {cid}): source file not found: {src}")
        slot = tl["slots"][it["slot"]]
        span = item_seconds(it, fps)
        a_in, a_out, hold = source_range(it, fps)
        speed = float(it.get("speed", 1.0))  # Node writes 1.0 as 1: keep cache keys stable across writers
        has_audio = cand.get("has_audio")
        still = src.suffix.lower() in STILL_EXT
        if not still:
            dur, probed_audio = prober.get(src)
            if has_audio is None:
                has_audio = probed_audio
            short = a_out - dur
            if short > 0.5 / fps:
                w = {"item": it["id"], "slot": it["slot"], "file": cand["file"], "src_out": round(a_out, 3),
                     "source_seconds": round(dur, 3), "short_source_frames": round(short * fps),
                     "short_timeline_frames": round(short * fps / speed)}
                warnings.append(w)
                say(f"WARNING: {it['id']} ({it['slot']}) source {cand['file']} is {short:.3f} s "
                    f"({w['short_source_frames']} f) shorter than src_out {a_out:.3f} s; "
                    f"the last frame is held for ~{w['short_timeline_frames']} f to fill the item")
        aud = it.get("audio") or {"enabled": True, "gain": 1.0}
        segs.append({"id": it["id"], "slot": it["slot"], "n": n, "start_f": it["start_f"], "s0": span[0],
                     "d": span[1], "nf": it["dur_f"],
                     "cand": cid, "src": str(src), "file": cand["file"], "kind": cand.get("kind", "CLIP"),
                     "a_in": a_in, "a_out": a_out, "speed": speed, "hold": hold,
                     "has_audio": bool(has_audio) and not still and not quiet, "enabled": aud.get("enabled", True),
                     "fade_in_f": aud.get("fade_in_f", 0), "fade_out_f": aud.get("fade_out_f", 0),
                     "gain": aud.get("gain", 1.0), "gain_pts": aud.get("gain_pts") or [],
                     "overlays": overlays_for(span, gfx, root, fps),
                     "chapter": slot.get("chapter", ""), "medium": slot.get("medium", ""),
                     "vo_line": it.get("vo_line"), "transition": it.get("transition", "cut"),
                     "mograph": (it.get("legacy") or {}).get("mograph", "")})
    prober.save()
    return segs


def timecode(t):
    return f"{int(t // 60):02d}:{t % 60:05.2f}"


def edl_shot(seg):
    s0, d = seg["s0"], seg["d"]
    rec = {"n": seg["n"], "id": seg["slot"], "item": seg["id"], "chapter": seg["chapter"], "medium": seg["medium"],
           "timeline_in": round(s0, 3), "timeline_out": round(s0 + d, 3), "duration": round(d, 3),
           "transition": seg["transition"], "vo_line": seg["vo_line"], "source": seg["file"],
           "source_kind": "MOGRAPH scene" if seg["kind"] == "MOGRAPH" else seg["kind"],
           "src_in": round(seg["a_in"], 3), "src_out": round(seg["a_out"], 3), "speed": seg["speed"],
           "hold_last_frame": round(seg["hold"], 2), "mograph": seg["mograph"]}
    graphics = [o for o in seg["overlays"] if not o.get("fill")]
    inserts = [o for o in seg["overlays"] if o.get("fill")]
    if graphics:
        rec["mograph_overlays"] = [o["slot"] or o["id"] for o in graphics]
    if inserts:  # the legacy EDL's inserts (cutaways over a talking shot), seconds into the shot
        rec["inserts"] = [{"item": o["id"], "at": round(o["at"], 2), "duration": round(o["len"], 2),
                           "clip_in": round(o["src_in"], 2)} for o in inserts]
    rec["timecode_in"] = timecode(s0)
    return rec


def edl_captions(tl):
    fps, out = tl["fps"], []
    for c in track(tl, "CAP")["items"]:
        lg, box = c.get("legacy") or {}, c.get("box") or {}
        a = secs(c["start_f"], fps, lg.get("a"))
        z = secs(c["start_f"] + c["dur_f"], fps, lg.get("z"))
        out.append({"zh": c.get("zh", ""), "en": c.get("en", ""), "a": round(a, 3), "z": round(z, 3),
                    "pos": c.get("pos", "bottom"), "en_dub": c.get("en_dub", c.get("en", "")),
                    "h": box.get("h"), "x0": box.get("x0"), "x1": box.get("x1"), "line": c.get("line")})
    return out


def edl_placed(tl):
    out = []
    for g in track(tl, "G1")["items"]:
        at, ln, _ = item_seconds(g, tl["fps"])
        f = g["file"][len("mograph/"):] if g["file"].startswith("mograph/") else g["file"]
        out.append({"id": g.get("slot") or g["id"], "file": f, "at": round(at, 3), "length": round(ln, 3)})
    return out


def total_frames(tl):
    """The cut's length: the end of the last V1 item, in frames."""
    v1 = track(tl, "V1")["items"]
    return max(i["start_f"] + i["dur_f"] for i in v1) if v1 else 0


def gap_seg(tl, root, start, n, gfx=None):
    """A render job for a hole in V1 [start, start + n): black picture with the G1 overlays that touch it,
    silent clip sound. Its id gap_<start>_<n> is a valid file-name id."""
    fps = tl["fps"]
    s0, d = start / fps, n / fps
    return {"id": f"gap_{start}_{n}", "slot": "", "n": 0, "start_f": start, "s0": s0, "d": d, "nf": n,
            "cand": "", "src": "", "file": "", "kind": "GAP", "a_in": 0.0, "a_out": d, "speed": 1.0, "hold": 0.0,
            "has_audio": False, "enabled": True, "gain": 1.0,
            "overlays": overlays_for((s0, d, s0 + d), layer_items(tl, root) if gfx is None else gfx, root, fps),
            "chapter": "", "medium": "", "vo_line": None, "transition": "cut", "mograph": ""}


def with_gaps(tl, root, segs):
    """The V1 render jobs in time order with a gap job in every hole (also before the first item), so the
    pieces are contiguous from frame 0 to total_frames. Overlapping V1 items are an error."""
    out, f = [], 0
    for s in sorted(segs, key=lambda x: x["start_f"]):
        if s["start_f"] < f:
            die(f"V1 item {s['id']} starts at frame {s['start_f']}, before the previous item ends ({f}): "
                "V1 items must not overlap")
        if s["start_f"] > f:
            out.append(gap_seg(tl, root, f, s["start_f"] - f))
        out.append(s)
        f = s["start_f"] + s["nf"]
    return out


def build_edl(tl, segs):
    total = segs[-1]["s0"] + segs[-1]["d"] if segs else 0.0
    w, h = tl["size"]
    return {"film": f"{tl['title']} (ai-cut rev {tl['rev']})", "fps": tl["fps"], "size": f"{w}x{h}",
            "total_seconds": round(total, 2), "mograph_placed": edl_placed(tl), "captions": edl_captions(tl),
            "notes": [], "shots": [edl_shot(s) for s in segs]}


def encoder(tl, crf, size=None):
    w, h = size or tl["size"]
    return {"w": w, "h": h, "fps": tl["fps"], "crf": crf, "preset": "veryfast"}


def seg_dir_for(out_dir, tl, enc):
    """Full-size segments in seg/, any other size in its own namespace seg-WxH/."""
    return out_dir / ("seg" if [enc["w"], enc["h"]] == list(tl["size"]) else f"seg-{enc['w']}x{enc['h']}")


def parse_size(s):
    try:
        w, h = (int(x) for x in s.lower().split("x"))
    except ValueError:
        die(f"--size wants WxH, got {s!r}")
    if w % 2 or h % 2 or w <= 0 or h <= 0:
        die(f"--size {s}: width and height must be positive and even (yuv420p)")
    return [w, h]


def parse_picks(picks):
    out = {}
    for p in picks or []:
        if "=" not in p:
            die(f"--pick wants SLOT=CAND, got {p!r}")
        k, v = p.split("=", 1)
        out[k] = v
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", required=True)
    ap.add_argument("--timeline", default="edit/timeline.json", help="timeline file (relative to --root or absolute)")
    ap.add_argument("--out-dir", default="edit/cut")
    ap.add_argument("--edl-only", action="store_true", help="write edl.json and stop")
    ap.add_argument("--only", nargs="+", metavar="ITEM", help="render only these V1 item ids, then stop")
    ap.add_argument("--pick", action="append", metavar="SLOT=CAND", help="use another candidate for a slot")
    ap.add_argument("--size", help="segment encode size WxH (default: the timeline's size)")
    ap.add_argument("--video-only", action="store_true", help="render video segments only, no sound or master")
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--crf", type=int, default=12, help="segment quality (legacy: 12 final, 18 rough)")
    ap.add_argument("--allow-links", action="store_true", help="allow symlinks inside the episode to point outside")
    ap.add_argument("--view", metavar="ID", help="render one view (Short or dub) of the timeline (py/views.py)")
    ap.add_argument("--tiktok", action="store_true", help="with --view on a Short: also the HEVC <id>-tiktok.mp4")
    ap.add_argument("--key-only", action="store_true", help="with --view: print {key} and render nothing")
    ap.add_argument("--suggest-shorts", action="store_true", help="JSON Short windows (suggest_windows) from the edl")
    args = ap.parse_args()
    cutlib.ALLOW_LINKS[0] = args.allow_links
    if args.view or args.suggest_shorts:
        import views
        sys.exit(views.main(args))
    root = Path(args.root).resolve()
    out_dir = root / args.out_dir
    tl = load_timeline(root, args.timeline)
    picks = parse_picks(args.pick)
    size = parse_size(args.size) if args.size else None
    video_only = args.video_only or (size is not None and size != list(tl["size"]))
    warnings = []
    segs = plan_segments(tl, root, picks, Prober(root / "edit/cut/probe-cache.json"), warnings)
    cutlib.refuse_drafts(tl, [s for s in segs if not args.only or s["id"] in args.only], size or list(tl["size"]))
    out_dir.mkdir(parents=True, exist_ok=True)
    edl = build_edl(tl, segs)
    if not video_only and not args.only:
        write_json(out_dir / "edl.json", edl)
    say(f"plan: {len(segs)} shots, {len(edl['captions'])} captions, {edl['total_seconds']} s (rev {tl['rev']})"
        + (f", picks {picks}" if picks else "") + (f", {len(warnings)} warning(s)" if warnings else ""))
    if args.edl_only:
        return
    enc = encoder(tl, args.crf, size)
    seg_dir = seg_dir_for(out_dir, tl, enc)
    if args.only:
        missing = set(args.only) - {s["id"] for s in segs}
        if missing:
            die(f"no V1 items {sorted(missing)}")
        render_all([s for s in segs if s["id"] in args.only], enc, seg_dir, args.jobs)
        return
    if not video_only:
        build_master(tl, root, out_dir, segs, enc, seg_dir, args.jobs, args.timeline, picks, warnings)
        return
    rsegs = with_gaps(tl, root, segs)  # == segs when V1 has no holes
    if len(rsegs) != len(segs):
        say(f"V1 has {len(rsegs) - len(segs)} gap(s): filled with black and silence")
    paths, rebuilt = render_all(rsegs, enc, seg_dir, args.jobs)
    say(f"segments rebuilt: {rebuilt}/{len(rsegs)}")
    write_json(seg_dir / "order.json", {"size": [enc["w"], enc["h"]], "fps": tl["fps"], "rev": tl["rev"],
                                        "picks": picks, "warnings": warnings,
                                        "segments": [{"item": s["id"], "slot": s["slot"], "cand": s["cand"],
                                                      "frames": s["nf"], "file": p.name}
                                                     for s, p in zip(rsegs, paths)]})
    say(f"video-only: {seg_dir / 'order.json'}")


def build_master(tl, root, out_dir, segs, enc, seg_dir, jobs, timeline_arg, picks, warnings):
    """Segments, clip sound, VO, music + duck, loudnorm and the master mux (every stage cached); writes
    compile-report.json and returns it. Views (py/views.py) call this to make sure the master is current.
    Holds <out_dir>/.master.lock (flock) throughout, so a CLI compile and a daemon view render of the same episode
    never write the same cache files at once (the second one waits)."""
    with cutlib.render_lock(Path(out_dir) / ".master.lock", "main master"):
        return _build_master(tl, root, out_dir, segs, enc, seg_dir, jobs, timeline_arg, picks, warnings)


def _build_master(tl, root, out_dir, segs, enc, seg_dir, jobs, timeline_arg, picks, warnings):
    rsegs = with_gaps(tl, root, segs)  # == segs when V1 has no holes
    if len(rsegs) != len(segs):
        say(f"V1 has {len(rsegs) - len(segs)} gap(s): filled with black and silence")
    paths, rebuilt = render_all(rsegs, enc, seg_dir, jobs)
    say(f"segments rebuilt: {rebuilt}/{len(rsegs)}")
    pieces, snd_rebuilt = render_sound(rsegs, tl["fps"], out_dir / "snd", jobs)
    ov_sound = [o for o in overlay_sound(tl, root) if not o["muted"]]
    report = mixdown.master(tl, root, out_dir, paths, pieces, total_frames(tl) / tl["fps"], ov_sound)
    report = dict(report, segments=len(segs), segments_rebuilt=rebuilt, sound_pieces_rebuilt=snd_rebuilt,
                  rev=tl["rev"], timeline=timeline_arg, picks=picks, warnings=warnings)
    write_json(out_dir / "compile-report.json", report)
    say(f"master: {out_dir / 'master.mp4'}")
    return report


if __name__ == "__main__":
    main()
