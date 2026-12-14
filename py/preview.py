#!/usr/bin/env python3
"""ai-cut preview (P1): server-rendered preview of a timeline, candidate snippets, HD pieces and stills.

Commands (all paths in JSON are relative to the episode root; progress on stderr, one JSON object on stdout):
  build   --root R [--jobs N]                 640x360 video-only segment per V1 item (black for V1 gaps) + one
                                              preview audio track (the real mix, one loudness gain, AAC 128k),
                                              stream-copy join to preview/preview-<key>.mp4, captions-<key>.vtt,
                                              thumbs, manifest.json -> manifest
  status  --root R                            {built, stale, stale_items, manifest}; renders nothing
  snippet --root R --slot S --cand C [--vo]   in-context audition of one candidate -> {file, lead_f, dur_f, tail_f, delta_f}
  hd      --root R --item ID                  that V1 item at full size with the mix sound for its range -> {file, dur_f}
  still   --root R --frame F [--no-overlays]  one full-size composited frame, JPEG -> {file, frame}
  strip   --root R (--item ID | --slot S --cand C | --from-f A --to-f B) [--n 6] [--cols 3]
                                              one JPG contact sheet (640x360 tiles, 4 px gutter) -> {file, cols, rows, tiles}
  markstill --root R --id S [--vo]            1280x720 still at review.marks_at_f with a red box round each mark
                                              -> {file, frame_f, boxes} (box coordinates 0..10000)
  prune   --root R                            old previews/captions (2 newest kept, 10 min), hd/still (24 h), snippets
                                              of gone candidates, unreferenced cache files (24 h) -> {removed}

Common options: --timeline <file> (default edit/timeline.json), --preview-dir <dir> (default edit/cut/preview;
tests use a temp folder); both must lie inside the episode. --allow-links lets symlinks inside the episode point
outside it (scratch test episodes); the default refuses them. On failure: exit 1 and {"error": code, "message"}
on stdout (E_PATH, E_INVALID, E_NOT_FOUND, E_TIMEOUT, E_RENDER, E_VERIFY, E_FAILED, E_INTERNAL).

Untrusted input: the daemon passes request values, so every id that reaches a file name (slot, cand, item, line,
and every V1 item id) must match ^[A-Za-z0-9._-]{1,80}$, every file the timeline names is opened through
cutlib.episode_path, and every output is checked to lie inside the preview or edit/cut folder before it is
written or removed.

Concurrency: build, snippet, hd, still and prune may run at once in different processes. Every output is named
by its content key and written to a per-process temp name then renamed, so nothing is ever replaced in place
(a browser may be streaming it) and two processes never disagree about a file. Old files are left for prune.

Reuses the compiler: plan_segments (incl. its candidate override) and with_gaps, segment commands and cache keys
(preview encoder options added through enc["extra"]), the per-item clip-sound pieces (shared edit/cut/snd cache),
and the clip-sound / VO / music + duck stages of mixdown.py (keyed mode). The full-size segments for hd come
from the compiler's own edit/cut/seg cache.
"""
import argparse
import copy
import fcntl
import json
import math
import os
import subprocess
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import compile as cc  # noqa: E402
import cutlib  # noqa: E402
import mixdown  # noqa: E402
from cutlib import CutError, Prober, check_id, digest, episode_path, file_sig, is_inside, limit_for, read_json, \
    run, say, tmp_name, track, write_json  # noqa: E402
from segments import SR, TAGS, STILL_EXT, render_all, render_sound, seg_graph, seg_key, seg_path, \
    sound_command, sound_key, sound_pieces  # noqa: E402

PREVIEW_SIZE = (640, 360)
THUMB_SIZE = (320, 180)


def _aac_encoder():
    """AudioToolbox AAC on macOS (about 2.5x faster than ffmpeg's aac on a 7-minute track), else ffmpeg's."""
    try:
        r = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True, timeout=20)
    except subprocess.TimeoutExpired:
        return "aac"
    return "aac_at" if " aac_at " in r.stdout else "aac"


AAC = ["-c:a", _aac_encoder(), "-b:a", "128k", "-ar", str(SR)]
LIMIT = "alimiter=limit=0.794:level=0:latency=1"  # -2 dBFS (AAC overshoots ~0.5 dB), no auto level, delay compensated
BSF = ["-bsf:v", mixdown.BT709_BSF]  # x264 leaves primaries/transfer unset: write BT.709 into the SPS
NEIGHBOUR_S = 1.5
FF = ["ffmpeg", "-nostdin", "-y", "-loglevel", "error"]
KEEP_OUTPUTS = 2          # newest preview-*.mp4 / captions-*.vtt kept by prune
OUTPUT_GRACE_S = 10 * 60  # an older one is removed only after this (a browser may still be streaming it)
CACHE_AGE_S = 24 * 3600   # hd, still, snip-work and unreferenced cache files


class Fail(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


# ---------- context ----------

def inside_root(root, p, what):
    """--timeline / --preview-dir: absolute or relative to the root, but inside it (resolved)."""
    p = Path(p)
    p = p if p.is_absolute() else root / p
    if not is_inside(p, root) or os.path.realpath(p) == os.path.realpath(root):
        raise Fail("E_PATH", f"{what} {str(p)!r} is outside the episode root")
    return p


class Ctx:
    def __init__(self, args):
        self.root = Path(args.root).resolve()
        if not self.root.is_dir():
            raise Fail("E_NOT_FOUND", f"episode root not found: {args.root}")
        self.tl_path = inside_root(self.root, args.timeline, "--timeline")
        self.tl = cc.load_timeline(self.root, self.tl_path)
        self.fps = self.tl["fps"]
        if not isinstance(self.fps, int) or self.fps <= 0:
            raise Fail("E_INVALID", f"timeline fps {self.fps!r} is not a positive integer")
        self.pdir = inside_root(self.root, args.preview_dir, "--preview-dir")
        self.cut = self.root / "edit/cut"
        self.prober = Prober(self.cut / "probe-cache.json")
        self.warnings = []
        for it in track(self.tl, "V1")["items"]:
            check_id(it.get("id"), "V1 item id")
        self.items = cc.plan_segments(self.tl, self.root, None, self.prober, self.warnings)
        self.plan = cc.with_gaps(self.tl, self.root, self.items)  # V1 items + black gaps, contiguous from 0
        self.total_f = cc.total_frames(self.tl)
        self.total = self.total_f / self.fps
        w, h = PREVIEW_SIZE
        self.enc = {"w": w, "h": h, "fps": self.fps, "crf": 24, "preset": "ultrafast",
                    "extra": ["-profile:v", "main", "-level", "3.1", "-g", str(self.fps), "-bf", "0",
                              "-x264-params", "repeat-headers=1"]}
        self.seg_dir = self.guard(self.pdir / "seg")
        self.adir = self.guard(self.pdir / "audio")
        self.snd_dir = self.guard(self.cut / "snd")

    def rel(self, p):
        return os.path.relpath(p, self.root)

    def guard(self, p):
        """Every output (file or folder) must lie inside the preview folder or edit/cut before it is written or
        removed."""
        if not (is_inside(p, self.pdir) or is_inside(p, self.cut)):
            raise Fail("E_PATH", f"output {p} is outside the preview and edit/cut folders")
        return p

    def item(self, item_id):
        s = next((s for s in self.items if s["id"] == item_id), None)
        if s is None:
            raise Fail("E_NOT_FOUND", f"no V1 item {item_id!r}")
        return s

    def index(self, item_id):
        """Position of a V1 item in the gap-filled plan (= its clip-sound piece)."""
        return next(k for k, s in enumerate(self.plan) if s["id"] == item_id)


# ---------- audio ----------

def connected_sound(ctx):
    """The audible connected (V2+) clips with sound, as the compiler mixes them (compile.overlay_sound)."""
    return [o for o in cc.overlay_sound(ctx.tl, ctx.root, ctx.prober) if not o["muted"]]


def audio_keys(ctx):
    """Keys and keyed paths of every preview audio stage, computed without rendering (status uses this)."""
    pieces = sound_pieces(ctx.plan, ctx.fps, ctx.snd_dir)
    cs_key = mixdown.clip_sound_key(pieces)
    vo_k = mixdown.vo_key(ctx.tl, ctx.root, "OUT", ctx.total)
    cs, vo = ctx.adir / f"clip_sound-{cs_key}.wav", ctx.adir / f"vo_track-{vo_k}.wav"
    ov = connected_sound(ctx)
    mix_cs, mix_key = mixdown.overlay_sound_keyed(ov, cs, cs_key, ctx.adir, ctx.fps, ctx.total, build=False)
    _, pre_key, _ = mixdown.premix_plan(ctx.tl, ctx.root, ctx.adir, mix_cs, vo, ctx.total, mix_key, vo_k, out="OUT")
    audio_key = digest([pre_key, AAC, LIMIT, ctx.tl["audio_master"]["lufs"]])
    return {"pieces": pieces, "cs_key": cs_key, "mix_cs_key": mix_key, "ov": ov, "mix_cs": mix_cs,
            "vo_key": vo_k, "premix": pre_key, "audio": audio_key,
            "premix_path": ctx.adir / f"premix-{pre_key}.wav"}


def gain_db(ctx, pre, pre_key):
    """One loudness step for the whole preview: the static gain that brings the premix to the target LUFS
    (measured once per premix, kept in audio/gain-<premix key>.json). Snippets and HD apply the same gain."""
    gp = ctx.guard(ctx.adir / f"gain-{pre_key}.json")
    if gp.exists():
        try:
            return read_json(gp)["gain_db"]
        except (ValueError, KeyError):
            pass
    lufs, _ = mixdown.ebur128(pre, ctx.total)
    g = round(ctx.tl["audio_master"]["lufs"] - lufs, 2)
    write_json(gp, {"premix_key": pre_key, "premix_lufs": lufs, "gain_db": g})
    say(f"preview loudness: premix {lufs:.1f} LUFS -> gain {g:+.2f} dB")
    return g


def ensure_audio(ctx, jobs=4):
    """Clip sound + VO + music/duck (the compiler's stages, keyed) -> premix -> gain + limiter -> AAC 128k.
    Every stage is named by its key; returns {premix, gain, audio, audio_key, built, pieces, cs}."""
    ctx.adir.mkdir(parents=True, exist_ok=True)
    keys = audio_keys(ctx)
    pieces, _ = render_sound(ctx.plan, ctx.fps, ctx.snd_dir, jobs)
    cs_v1 = mixdown.clip_sound(pieces, ctx.adir, keyed_=True)
    cs, _ = mixdown.overlay_sound_keyed(keys["ov"], cs_v1, keys["cs_key"], ctx.adir, ctx.fps, ctx.total)
    ov_only = mixdown.overlay_sound_keyed(keys["ov"], None, keys["cs_key"], ctx.adir, ctx.fps, ctx.total, only=True)[0] \
        if keys["ov"] else None
    vo = mixdown.vo_track(ctx.tl, ctx.root, ctx.adir, ctx.total, keyed_=True)
    pre = mixdown.premix(ctx.tl, ctx.root, ctx.adir, cs, vo, ctx.total, True, keys["mix_cs_key"], keys["vo_key"])
    if pre != keys["premix_path"]:
        raise Fail("E_INTERNAL", "premix key differs from the computed key (status would misreport)")
    g = gain_db(ctx, pre, keys["premix"])
    out = ctx.guard(ctx.adir / f"audio-{keys['audio']}.m4a")
    built = mixdown.keyed(out, lambda o: run(
        [*FF, "-i", pre, "-af", f"volume={g}dB,{LIMIT}", *AAC, "-vn", o],
        timeout=limit_for(ctx.total, 120, 1.0), label="preview audio encode"), "preview audio (AAC 128k)")
    return {"premix": pre, "gain": g, "audio": out, "audio_key": keys["audio"], "built": built,
            "pieces": pieces, "cs": cs, "cs_v1": cs_v1, "ov_only": ov_only}


def piece_starts(pieces):
    """Sample offset of every piece inside the joined clip-sound track."""
    out, n = [], 0
    for _, k in pieces:
        out.append(n)
        n += k
    return out


def music_track(ctx):
    """Music beds alone (before ducking), full length; snippets window it. Named by its key."""
    m_ins, m_fc, sigs, has = mixdown.music_chain(ctx.tl, ctx.root, 0)
    if not has:
        return None
    fc = m_fc + f"[mus]apad=whole_dur={ctx.total:.6f},atrim=0:{ctx.total:.6f}[m]"
    cmd = [*FF, *m_ins, "-filter_complex", fc, "-map", "[m]", "-c:a", "pcm_s16le", "-ar", str(SR)]
    out = ctx.guard(ctx.adir / f"music-{digest([[str(c) for c in cmd], sigs])}.wav")
    ctx.adir.mkdir(parents=True, exist_ok=True)
    mixdown.keyed(out, lambda o: run([*cmd, o], timeout=limit_for(ctx.total, 120, 1.0), label="music beds"),
                  "music beds (snippets)")
    return out


def f2s(f, fps):
    return round(f * SR / fps)


# ---------- build ----------

def thumbs(ctx, paths_by_id, keys_by_id, jobs):
    d = ctx.guard(ctx.pdir / "thumbs")
    d.mkdir(parents=True, exist_ok=True)
    out, todo = [], []
    for seg in ctx.items:
        t = d / f"{seg['id']}-{keys_by_id[seg['id']]}.jpg"
        out.append(t)
        if not t.exists():
            todo.append((seg, paths_by_id[seg["id"]], t))

    def one(job):  # old thumbs of the item are left for prune
        seg, p, t = job
        tmp = tmp_name(t)
        try:
            mid = seg["nf"] // 2
            run([*FF, "-i", p, "-vf", f"select=eq(n\\,{mid}),scale={THUMB_SIZE[0]}:{THUMB_SIZE[1]},"
                 "scale=out_range=full,format=yuvj420p", "-frames:v", "1", "-q:v", "5", "-f", "mjpeg", tmp],
                timeout=limit_for(seg["nf"] / ctx.fps, 60, 1.0), label=f"thumb {seg['id']}")
            tmp.replace(t)
        finally:
            tmp.unlink(missing_ok=True)
    with ThreadPoolExecutor(max_workers=max(jobs, 4)) as ex:
        list(ex.map(one, todo))
    say(f"thumbs: {len(todo)} made, {len(out) - len(todo)} cached")
    return out


def vtt_time(f, fps):
    ms = round(f * 1000 / fps)
    return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}"


def captions_text(ctx):
    """WebVTT from the CAP track: zh line then en line; cues with no text are left out. -> (text, cues)"""
    lines, n = ["WEBVTT", ""], 0
    for c in track(ctx.tl, "CAP")["items"]:
        text = [t.strip() for t in (c.get("zh", ""), c.get("en", "")) if t and t.strip()]
        if not text or c["dur_f"] <= 0:  # 0-frame captions (hidden) are never shown
            continue
        esc = [t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;") for t in text]
        cid = str(c.get("id", "")).replace("-->", "").replace("\n", " ")
        lines += [cid, f"{vtt_time(c['start_f'], ctx.fps)} --> {vtt_time(c['start_f'] + c['dur_f'], ctx.fps)}",
                  *esc, ""]
        n += 1
    return "\n".join(lines), n


def captions_path(ctx, text):
    return ctx.pdir / f"captions-{digest(text)}.vtt"


def write_captions(ctx):
    text, n = captions_text(ctx)
    out = ctx.guard(captions_path(ctx, text))
    if not out.exists():  # same key = same bytes: never rewritten
        tmp = tmp_name(out)
        try:
            tmp.write_text(text, encoding="utf-8")
            os.replace(tmp, out)
        finally:
            tmp.unlink(missing_ok=True)
    else:
        os.utime(out)  # newest for prune's "keep the 2 newest"
    return out, n


def probe_json(path, *args):
    r = run(["ffprobe", "-v", "error", *args, "-of", "json", path], timeout=120, label="ffprobe")
    return json.loads(r.stdout)


def verify(ctx, path):
    """Frame count, A/V length and packet continuity across every join (5 cut points reported). Cut points come
    from each piece's start_f (V1 items and gaps), never a running sum."""
    j = probe_json(path, "-show_entries", "stream=index,codec_type,time_base,duration,nb_frames",
                   "-show_entries", "packet=stream_index,pts")
    vs = next((s for s in j["streams"] if s["codec_type"] == "video"), None)
    if vs is None:
        raise Fail("E_VERIFY", f"{path.name}: no video stream")
    aus = [s for s in j["streams"] if s["codec_type"] == "audio"]
    num, den = (int(x) for x in vs["time_base"].split("/"))
    pts = sorted(int(p["pts"]) for p in j["packets"] if p["stream_index"] == vs["index"])
    tick = den / (num * ctx.fps)
    deltas = [b - a for a, b in zip(pts, pts[1:])]
    bad = [k for k, d in enumerate(deltas) if abs(d - tick) > 1]
    cuts = [(b["start_f"], a["id"], b["id"]) for a, b in zip(ctx.plan, ctx.plan[1:])]
    pick = sorted({round(k * (len(cuts) - 1) / 4) for k in range(5)}) if cuts else []

    def ok_at(c):
        return 2 <= c <= len(deltas) and all(abs(deltas[j] - tick) <= 1 for j in (c - 2, c - 1))
    at_cuts = [{"frame": c, "between": [a, b], "pts_deltas": deltas[c - 2:c], "ok": ok_at(c)}
               for c, a, b in (cuts[k] for k in pick)]
    sample = [c["frame"] for c in at_cuts]
    vdur = len(pts) / ctx.fps
    adur = float(aus[0].get("duration") or 0) if aus else 0.0
    res = {"frames": len(pts), "total_f": ctx.total_f, "video_s": round(vdur, 4), "audio_s": round(adur, 4),
           "av_diff_f": round(abs(vdur - adur) * ctx.fps, 3), "pts_tick": tick, "discontinuities": len(bad),
           "cut_points": at_cuts}
    errs = []
    if len(pts) != ctx.total_f:
        errs.append(f"{len(pts)} frames, timeline has {ctx.total_f}")
    if not aus:
        errs.append("no audio stream")
    elif abs(vdur - adur) >= 1 / ctx.fps:
        errs.append(f"audio {adur:.4f} s vs video {vdur:.4f} s (>= 1 frame)")
    if bad or not all(c["ok"] for c in at_cuts):
        errs.append(f"{len(bad)} packet pts discontinuities (first at packet {bad[:3]})")
    if errs:
        raise Fail("E_VERIFY", f"{path.name}: " + "; ".join(errs))
    say(f"verify: {len(pts)} frames = total_f, A/V diff {res['av_diff_f']} f, pts continuous across "
        f"{len(cuts)} joins (5 checked at {sample})")
    return res


def preview_key(seg_names, audio_key):
    return digest([list(seg_names), audio_key])


def build(ctx, jobs):
    t0 = time.time()
    ctx.guard(ctx.pdir).mkdir(parents=True, exist_ok=True)
    lock = open(ctx.pdir / ".build.lock", "w")  # flock: released by the kernel if this process dies
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        say("another preview build of this episode is running: waiting for it")
        fcntl.flock(lock, fcntl.LOCK_EX)
    mp = ctx.pdir / "manifest.json"
    try:
        prev = read_json(mp) if mp.exists() else None
    except ValueError:
        prev = None
    keys = {s["id"]: seg_key(s, ctx.enc) for s in ctx.plan}
    missing = [s["id"] for s in ctx.items if not seg_path(s, ctx.enc, ctx.seg_dir).exists()]
    gaps = len(ctx.plan) - len(ctx.items)
    say(f"step 1/5: segments 640x360 ({len(missing)} of {len(ctx.items)} items to render"
        + (f", {gaps} gap(s) filled black" if gaps else "") + ")")
    paths, _ = render_all(ctx.plan, ctx.enc, ctx.seg_dir, jobs)
    say("step 2/5: preview audio (clip sound + VO + music/duck, loudness, AAC 128k)")
    au = ensure_audio(ctx, jobs)
    say("step 3/5: join + verify")
    out = ctx.guard(ctx.pdir / f"preview-{preview_key([p.name for p in paths], au['audio_key'])}.mp4")
    if out.exists():  # same key = same bytes: never rewritten (a browser may be streaming it)
        joined = False
        os.utime(out)
        checked = (prev or {}).get("verify") if (prev or {}).get("file") == ctx.rel(out) else None
        checked = checked or verify(ctx, out)
        say("join: cached")
    else:
        joined = True
        lst = tmp_name(ctx.pdir / "segs.txt")
        tmp = tmp_name(out)
        try:
            lst.write_text(mixdown.concat_list(paths), encoding="utf-8")
            run([*FF, "-f", "concat", "-safe", "0", "-i", lst, "-i", au["audio"], "-map", "0:v", "-map", "1:a",
                 "-c", "copy", *BSF, "-movflags", "+faststart", tmp],
                timeout=limit_for(ctx.total, 120, 0.5), label="preview join")
            checked = verify(ctx, tmp)
            os.replace(tmp, out)
        finally:
            lst.unlink(missing_ok=True)
            tmp.unlink(missing_ok=True)
        say("join: built")
    say("step 4/5: thumbs + captions")
    th = thumbs(ctx, {s["id"]: p for s, p in zip(ctx.plan, paths)}, keys, jobs)
    vtt, ncues = write_captions(ctx)
    say("step 5/5: manifest")
    manifest = {
        "rev": ctx.tl["rev"], "fps": ctx.fps, "total_f": ctx.total_f, "file": ctx.rel(out),
        "audio_key": au["audio_key"], "built_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "items": [{"id": s["id"], "slot": s["slot"], "start_f": s["start_f"], "dur_f": s["nf"], "key": keys[s["id"]],
                   "thumb": ctx.rel(t)} for s, t in zip(ctx.items, th)],
        "warnings": ctx.warnings,
        # beyond the contract's fields: where the captions are, what this build redid, the join check
        "captions": ctx.rel(vtt), "caption_cues": ncues,
        "rebuilt": {"items": missing, "audio": au["built"], "join": joined, "seconds": round(time.time() - t0, 1)},
        "verify": checked,
    }
    write_json(ctx.guard(mp), manifest)
    removed = prune_outputs(ctx, {out.name, vtt.name})
    say(f"built: {len(missing)} item(s) re-rendered {missing[:8]}{'...' if len(missing) > 8 else ''}, "
        f"audio {'rebuilt' if au['built'] else 'cached'}, join {'rebuilt' if joined else 'cached'} "
        f"in {time.time() - t0:.1f} s" + (f", {removed} old preview file(s) pruned" if removed else ""))
    return manifest


def status(ctx):
    mp = ctx.pdir / "manifest.json"
    try:
        man = read_json(mp) if mp.exists() else None
    except ValueError:
        man = None
    built = False
    if man and isinstance(man.get("file"), str):
        f = ctx.root / man["file"]
        built = is_inside(f, ctx.pdir) and f.exists()
    old = {i["id"]: i["key"] for i in (man or {}).get("items", [])}
    stale_items = [s["id"] for s in ctx.items if old.get(s["id"]) != seg_key(s, ctx.enc)]
    gone = set(old) - {s["id"] for s in ctx.items}
    akey = audio_keys(ctx)["audio"]
    pkey = preview_key([seg_path(s, ctx.enc, ctx.seg_dir).name for s in ctx.plan], akey)
    want_file = ctx.rel(ctx.pdir / f"preview-{pkey}.mp4")
    want_caps = ctx.rel(captions_path(ctx, captions_text(ctx)[0]))  # captions changed = stale
    stale = (not built or bool(stale_items) or bool(gone) or man.get("audio_key") != akey
             or man.get("total_f") != ctx.total_f or man.get("file") != want_file
             or man.get("captions") != want_caps)
    return {"built": built, "stale": stale, "stale_items": stale_items, "manifest": man}


# ---------- windows (snippets, hd) ----------

def window_video(ctx, w0, w1, replace):
    """(path, local first frame, local end frame) pieces covering timeline frames [w0, w1), placed by each piece's
    start_f. replace = {item id: segment path} swaps one item's picture (a candidate's segment of the same length)."""
    pieces, need = [], []
    for s in ctx.plan:
        f = s["start_f"]
        a, b = max(w0, f), min(w1, f + s["nf"])
        if a < b:
            pieces.append((s, a - f, b - f))
            if s["id"] not in replace:
                need.append(s)
    if need:
        render_all(need, ctx.enc, ctx.seg_dir, 2)
    return [(replace.get(s["id"]) or seg_path(s, ctx.enc, ctx.seg_dir), a, b) for s, a, b in pieces]


def encode_window(ctx, vpieces, audio_inputs, audio_fc, nframes, out):
    """One snippet: picture pieces trimmed by frame and concatenated, plus a prepared audio graph ending in
    [aout]; preview encoder settings, AAC 128k, +faststart, written to a temp name and renamed."""
    ins, fc = [], ""
    for k, (p, a, b) in enumerate(vpieces):
        ins += ["-i", p]
        fc += f"[{k}:v]trim=start_frame={a}:end_frame={b},setpts=PTS-STARTPTS[p{k}];"
    fc += "".join(f"[p{k}]" for k in range(len(vpieces))) + f"concat=n={len(vpieces)}:v=1:a=0[vout];"
    base = len(vpieces)
    for k in range(len(audio_inputs)):
        audio_fc = audio_fc.replace(f"[A{k}]", f"[{base + k}:a]")
    for a in audio_inputs:
        ins += ["-i", a]
    tmp = tmp_name(ctx.guard(out))
    e = ctx.enc
    try:
        run([*FF, *ins, "-filter_complex", fc + audio_fc, "-map", "[vout]", "-map", "[aout]",
             "-frames:v", str(nframes), "-c:v", "libx264", "-preset", e["preset"], "-crf", str(e["crf"]),
             *e["extra"], "-pix_fmt", "yuv420p", "-r", str(ctx.fps), *TAGS, *BSF, *AAC, "-movflags", "+faststart",
             tmp], timeout=limit_for(nframes / ctx.fps, 90, 6.0), label="snippet encode")
        tmp.replace(out)
    finally:
        tmp.unlink(missing_ok=True)


def window_audio(ctx, au, w0, w1, cs_swap=None, vo_swap=None):
    """Audio inputs + graph (pads [A0].. ; output [aout]) for timeline frames [w0, w1): the mix rebuilt for the
    window with one piece's clip sound (cs_swap = (plan index, piece path)) or one VO line (vo_swap) replaced,
    1 s of pre-roll for the ducking, the preview's gain and limiter. Returns (inputs, graph, key parts)."""
    fps = ctx.fps
    p_f = min(fps, w0)
    a0, a1 = w0 - p_f, w1
    work = ctx.guard(ctx.pdir / "snip-work")
    work.mkdir(parents=True, exist_ok=True)
    starts = piece_starts(au["pieces"])
    s0, s1 = f2s(a0, fps), f2s(a1, fps)
    swapped_ov = bool(cs_swap and au.get("ov_only"))  # the V1 sound is replaced: connected clips are mixed back in
    inputs, fc = [au["cs_v1"] if swapped_ov else au["cs"]], ""
    if cs_swap:  # clip sound before the item, the candidate's piece, clip sound after (empty parts left out)
        idx, piece = cs_swap
        b0, n = starts[idx], au["pieces"][idx][1]
        inputs.append(piece)
        parts = [(s0, b0), None, (b0 + n, s1)]
        parts = [x for x in parts if x is None or x[1] > x[0]]
        outer = [x for x in parts if x]
        fc += f"[A0]asplit={len(outer)}" + "".join(f"[cso{j}]" for j in range(len(outer))) + ";" if outer else ""
        labels, j = [], 0
        for x in parts:
            if x is None:
                fc += f"[A1]aresample={SR},aformat=channel_layouts=stereo,atrim=end_sample={n},asetpts=PTS-STARTPTS[csm];"
                labels.append("[csm]")
            else:
                fc += f"[cso{j}]atrim=start_sample={x[0]}:end_sample={x[1]},asetpts=PTS-STARTPTS[csp{j}];"
                labels.append(f"[csp{j}]")
                j += 1
        fc += "".join(labels) + f"concat=n={len(labels)}:v=0:a=1[csw];"
    else:
        fc += f"[A0]atrim=start_sample={s0}:end_sample={s1},asetpts=PTS-STARTPTS[csw];"
    if swapped_ov:
        inputs.append(au["ov_only"])
        fc = fc.replace("[csw];", "[csv];", 1) if fc.endswith("[csw];") else fc
        fc += (f"[A{len(inputs) - 1}]atrim=start_sample={s0}:end_sample={s1},asetpts=PTS-STARTPTS[cso];"
               "[csv][cso]amix=inputs=2:normalize=0,aformat=channel_layouts=stereo[csw];")
    length = (a1 - a0) / fps
    swap_id = [str(vo_swap[1][0]), vo_swap[1][1], file_sig(vo_swap[1][0])] if vo_swap else None
    vo = ctx.guard(work / f"vo-{digest([a0, a1, swap_id, mixdown.vo_key(ctx.tl, ctx.root, 'OUT', ctx.total)])}.wav")
    if not vo.exists():
        cmd, _ = mixdown.vo_command(ctx.tl, ctx.root, vo, length, t0=a0 / fps,
                                    swap=dict([vo_swap]) if vo_swap else None)
        tmp = tmp_name(vo)
        try:
            run([*cmd[:-1], tmp], timeout=limit_for(length, 60, 3.0), label="VO window")
            tmp.replace(vo)
        finally:
            tmp.unlink(missing_ok=True)
    k = len(inputs)
    inputs.append(vo)
    music = music_track(ctx)
    if music:
        inputs.append(music)
        fc += f"[A{k + 1}]atrim=start_sample={s0}:end_sample={s1},asetpts=PTS-STARTPTS[mus];"
    fc += mixdown.mix_graph(ctx.tl, length, bool(music), "[csw]", f"[A{k}]") + ";"
    fc += (f"[mix]atrim=start_sample={f2s(p_f, fps)},asetpts=PTS-STARTPTS,volume={au['gain']}dB,{LIMIT},"
           f"apad,atrim=end_sample={f2s(w1 - w0, fps)}[aout]")
    return inputs, fc, [str(vo.name), file_sig(music) if music else None]


def find_item(ctx, slot):
    it = next((i for i in track(ctx.tl, "V1")["items"] if i.get("slot") == slot), None)
    if it is None:
        raise Fail("E_NOT_FOUND", f"slot {slot!r} has no item on V1")
    return it


def snippet_video(ctx, slot, cand):
    s = ctx.tl["slots"].get(slot)
    if s is None:
        raise Fail("E_NOT_FOUND", f"no slot {slot!r}")
    c = (s.get("candidates") or {}).get(cand)
    if c is None:
        raise Fail("E_NOT_FOUND", f"slot {slot!r} has no candidate {cand!r}")
    it = find_item(ctx, slot)
    plan = cc.plan_segments(ctx.tl, ctx.root, {slot: cand}, ctx.prober, [])
    seg = copy.deepcopy(next(x for x in plan if x["id"] == it["id"]))
    fps, speed = ctx.fps, seg["speed"] or 1.0
    still = Path(seg["src"]).suffix.lower() in STILL_EXT
    cdur = None if still else ctx.prober.get(seg["src"])[0]
    if cdur is not None:
        # fit to the slot: same length and speed, the item's in-point; a candidate shorter than in + span backs
        # the in-point up (to 0 at most) instead of freezing its last frame
        span = seg["a_out"] - seg["a_in"]
        a_in = seg["a_in"]
        if a_in + span > cdur:
            a_in = max(0.0, cdur - span)
        seg["a_in"], seg["a_out"] = a_in, a_in + span
    natural = round(cdur * fps / speed) if cdur is not None else it["dur_f"]  # the candidate's length at this speed
    seg["id"] = f"snip_{slot}_{cand}"
    work = ctx.guard(ctx.pdir / "snip-work")
    work.mkdir(parents=True, exist_ok=True)
    cseg = seg_path(seg, ctx.enc, work)
    render_all([seg], ctx.enc, work, 1)
    au = ensure_audio(ctx)
    piece = ctx.guard(work / f"{seg['id']}-{sound_key(seg, fps)}.wav")
    if not piece.exists():
        tmp = tmp_name(piece)
        try:
            run(sound_command(seg, fps, tmp), timeout=limit_for(seg["nf"] / fps, 60, 3.0), label="candidate sound")
            tmp.replace(piece)
        finally:
            tmp.unlink(missing_ok=True)
    lead = min(round(NEIGHBOUR_S * fps), it["start_f"])
    end = it["start_f"] + it["dur_f"]
    tail = min(round(NEIGHBOUR_S * fps), ctx.total_f - end)
    w0, w1 = it["start_f"] - lead, end + tail
    vp = window_video(ctx, w0, w1, {it["id"]: cseg})
    ins, afc, kparts = window_audio(ctx, au, w0, w1, cs_swap=(ctx.index(it["id"]), piece))
    key = digest([[(str(p), a, b) for p, a, b in vp], [str(i) for i in ins], afc, kparts, au["audio_key"]])
    out = ctx.guard(ctx.pdir / "snippets" / f"snip__{slot}__{cand}__{key}.mp4")
    out.parent.mkdir(parents=True, exist_ok=True)
    if not out.exists():
        encode_window(ctx, vp, ins, afc, w1 - w0, out)
        say(f"snippet {slot}/{cand}: {w1 - w0} f ({lead} + {it['dur_f']} + {tail})")
    else:
        say(f"snippet {slot}/{cand}: cached")
    return {"file": ctx.rel(out), "lead_f": lead, "dur_f": it["dur_f"], "tail_f": tail,
            "delta_f": natural - it["dur_f"]}


def snippet_vo(ctx, line, cand):
    ln = (ctx.tl.get("vo_lines") or {}).get(line)
    if ln is None:
        raise Fail("E_NOT_FOUND", f"no VO line {line!r}")
    c = (ln.get("candidates") or {}).get(cand)
    if c is None or not c.get("file"):
        raise Fail("E_NOT_FOUND", f"VO line {line!r} has no candidate {cand!r} with a file")
    f = episode_path(ctx.root, c["file"], f"VO line {line!r} candidate {cand!r} file")
    if not f.exists():
        raise Fail("E_NOT_FOUND", f"VO candidate file not found: {ctx.rel(f)}")
    it = next((i for i in track(ctx.tl, "A_VO")["items"] if i.get("line") == line), None)
    if it is None:
        raise Fail("E_NOT_FOUND", f"VO line {line!r} is not placed on A_VO")
    start = it["start_f"]
    if not 0 <= start < ctx.total_f:
        raise Fail("E_INVALID", f"VO line {line!r} starts at frame {start}, outside the cut (0..{ctx.total_f - 1})")
    fps = ctx.fps
    nat_s = ctx.prober.get(f)[0]
    nat = round(nat_s * fps)
    if nat <= 0:
        raise Fail("E_INVALID", f"VO candidate {cand!r} of line {line!r} has no length")
    lead = min(round(NEIGHBOUR_S * fps), start)
    mid = min(nat, ctx.total_f - start)
    tail = min(round(NEIGHBOUR_S * fps), ctx.total_f - start - mid)
    w0, w1 = start - lead, start + mid + tail
    au = ensure_audio(ctx)
    vp = window_video(ctx, w0, w1, {})
    ins, afc, kparts = window_audio(ctx, au, w0, w1, vo_swap=(line, (f, nat_s)))
    key = digest([[(str(p), a, b) for p, a, b in vp], [str(i) for i in ins], afc, kparts, au["audio_key"],
                  file_sig(f)])
    out = ctx.guard(ctx.pdir / "snippets" / f"vo__{line}__{cand}__{key}.mp4")
    out.parent.mkdir(parents=True, exist_ok=True)
    if not out.exists():
        encode_window(ctx, vp, ins, afc, w1 - w0, out)
        say(f"VO snippet {line}/{cand}: {w1 - w0} f ({lead} + {mid} + {tail})")
    else:
        say(f"VO snippet {line}/{cand}: cached")
    return {"file": ctx.rel(out), "lead_f": lead, "dur_f": mid, "tail_f": tail, "delta_f": nat - it["dur_f"]}


def hd(ctx, item_id):
    seg = ctx.item(item_id)
    idx = ctx.index(item_id)
    enc = cc.encoder(ctx.tl, 12)  # the compiler's defaults, so its edit/cut/seg cache is shared
    seg_dir = ctx.guard(cc.seg_dir_for(ctx.cut, ctx.tl, enc))
    (vpath,), n = render_all([seg], enc, seg_dir, 1)
    au = ensure_audio(ctx)
    b0, ns = piece_starts(au["pieces"])[idx], au["pieces"][idx][1]
    d = ctx.guard(ctx.pdir / "hd")
    d.mkdir(parents=True, exist_ok=True)
    out = ctx.guard(d / f"{item_id}-{digest([vpath.name, au['audio_key'], b0, ns])}.mp4")
    if not out.exists():
        tmp = tmp_name(out)
        try:
            run([*FF, "-i", vpath, "-i", au["premix"], "-map", "0:v", "-map", "1:a", "-c:v", "copy", *BSF,
                 "-af", f"atrim=start_sample={b0}:end_sample={b0 + ns},asetpts=PTS-STARTPTS,volume={au['gain']}dB,{LIMIT}",
                 *AAC, "-movflags", "+faststart", tmp],
                timeout=limit_for(ctx.total, 90, 0.5), label="hd mux")  # the premix is read up to the item
            tmp.replace(out)
        finally:
            tmp.unlink(missing_ok=True)
    say(f"hd {item_id}: segment {'rendered' if n else 'cached'}, {seg['nf']} f")
    return {"file": ctx.rel(out), "dur_f": seg["nf"]}


def still_cmd(ctx, frame, overlays=True, size=None, boxes=(), q=2):
    """The ffmpeg command, content key and plan details of one composited frame (renders nothing).
    size = (w, h) scales the frame; boxes = [(x, y, w, h)] pixel boxes (at size) drawn as 3 px red rectangles."""
    if not isinstance(frame, int) or not 0 <= frame < ctx.total_f:
        raise Fail("E_INVALID", f"frame {frame} is outside 0..{ctx.total_f - 1}")
    seg = next((s for s in ctx.plan if s["start_f"] <= frame < s["start_f"] + s["nf"]), None)
    if seg is None:  # with_gaps covers 0..total_f, so this only guards a broken plan
        raise Fail("E_INVALID", f"frame {frame} is inside no V1 item or gap")
    k = frame - seg["start_f"]
    seg = dict(seg, overlays=seg["overlays"] if overlays else [])
    enc = cc.encoder(ctx.tl, 12)
    inputs, fc = seg_graph(seg, enc)
    post = f",scale={size[0]}:{size[1]}" if size else ""
    post += "".join(f",drawbox=x={x}:y={y}:w={w}:h={h}:color=red:t=3" for x, y, w, h in boxes)
    fc += f";[v1]select=eq(n\\,{k}){post},scale=out_range=full,format=yuvj420p[st]"
    cmd = [*FF, *inputs, "-filter_complex", fc, "-map", "[st]", "-frames:v", "1", "-q:v", str(q), "-f", "mjpeg"]
    files = ([seg["src"]] if seg["src"] else []) + [o["file"] for o in seg["overlays"]]
    return {"cmd": cmd, "key": digest([cmd, [file_sig(f) for f in files]]), "k": k, "seg": seg}


def render_still(ctx, frame, overlays=True):
    """-> (path, plan, rendered?)"""
    pl = still_cmd(ctx, frame, overlays)
    d = ctx.guard(ctx.pdir / "still")
    d.mkdir(parents=True, exist_ok=True)
    out = ctx.guard(d / f"f{frame:06d}-{'ov' if overlays else 'noov'}-{pl['key']}.jpg")
    made = not out.exists()
    if made:
        tmp = tmp_name(out)
        try:
            run([*pl["cmd"], tmp], timeout=limit_for(pl["k"] / ctx.fps + 1, 60, 4.0), label="still")
            tmp.replace(out)
        finally:
            tmp.unlink(missing_ok=True)
    return out, pl, made


def still(ctx, frame, overlays=True):
    out, pl, _ = render_still(ctx, frame, overlays)
    seg = pl["seg"]
    what = "gap (black)" if seg["kind"] == "GAP" else seg["id"]
    say(f"still {frame}: {what} frame {pl['k']}, overlays {'on' if overlays else 'off'} ({len(seg['overlays'])})")
    return {"file": ctx.rel(out), "frame": frame}


# ---------- strip, markstill ----------

TILE_W, TILE_H, GUTTER = 640, 360, 4
GUTTER_COLOR = "0x15171a"
SRC_MARGIN_S = 0.05  # keep a seek this far before the end of a file so a frame is always found


def strip_dims(n, cols):
    """(effective cols, rows, width, height). cols never exceeds n (no empty cells across a row)."""
    cols = min(cols, n)
    rows = -(-n // cols)
    return cols, rows, cols * (TILE_W + GUTTER) + GUTTER, rows * (TILE_H + GUTTER) + GUTTER


def tile_graph(n, cols, rows, prep):
    """prep(k) -> the filter text for input k ending in a one-frame stream [pk]; one graph -> tiled [t]."""
    fc = "".join(prep(k) for k in range(n))
    fc += "".join(f"[p{k}]" for k in range(n)) + f"concat=n={n}:v=1:a=0[cc];"
    fc += f"[cc]tile=layout={cols}x{rows}:padding={GUTTER}:margin={GUTTER}:color={GUTTER_COLOR},"
    fc += "scale=out_range=full,format=yuvj420p[t]"
    return fc


FIT = (f"scale={TILE_W}:{TILE_H}:force_original_aspect_ratio=decrease,"
       f"pad={TILE_W}:{TILE_H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p")


def strip_encode(ctx, ins, fc, nframes_hint, out, label):
    tmp = tmp_name(ctx.guard(out))
    try:
        run([*FF, *ins, "-filter_complex", fc, "-map", "[t]", "-frames:v", "1", "-q:v", "3", "-f", "mjpeg", tmp],
            timeout=limit_for(nframes_hint, 60, 6.0), label=label)
        tmp.replace(out)
    finally:
        tmp.unlink(missing_ok=True)


def strip_out(ctx, name):
    d = ctx.guard(ctx.pdir / "strips")
    d.mkdir(parents=True, exist_ok=True)
    return ctx.guard(d / name)


def strip_media(ctx, label, path_secs, still_src, n, cols, rows, key_parts, name):
    """Tiles from one media file: path_secs = [seconds]; still_src = the file is an image (no seeking)."""
    out = strip_out(ctx, name)
    if out.exists():
        say(f"strip {label}: cached")
        return out, False
    ins = []
    for s in path_secs:
        ins += ([] if still_src else ["-ss", f"{s:.3f}"]) + ["-i", key_parts["src"]]
    fc = tile_graph(n, cols, rows, lambda k: f"[{k}:v]trim=end_frame=1,setpts=PTS-STARTPTS,{FIT}[p{k}];")
    strip_encode(ctx, ins, fc, n, out, f"strip {label}")
    say(f"strip {label}: {n} tiles, {cols}x{rows}")
    return out, True


def strip(ctx, args):
    n, cols = args.n, args.cols
    cols, rows, W, H = strip_dims(n, cols)
    fps = ctx.fps
    tiles, t0 = [], time.time()
    if args.item:
        seg = ctx.item(args.item)
        nf, speed = seg["nf"], seg["speed"] or 1.0
        still_src = Path(seg["src"]).suffix.lower() in STILL_EXT
        dur = None if still_src else ctx.prober.get(seg["src"])[0]
        top = seg["a_out"] - 1 / fps
        if dur is not None:
            top = min(top, dur - SRC_MARGIN_S)
        secs, offs = [], []
        for i in range(n):
            k = min(nf - 1, int((i + 0.5) * nf / n))
            s = 0.0 if still_src else max(0.0, min(seg["a_in"] + k / fps * speed, top))
            offs.append(k)
            secs.append(s)
            f = seg["start_f"] + k
            tiles.append({"i": i, "frame_f": f, "tc": cc.timecode(f / fps), "src_s": round(s, 3)})
        key = digest(["item", n, cols, offs, secs, file_sig(seg["src"]), seg["src"]])
        out, _ = strip_media(ctx, f"item {args.item}", secs, still_src, n, cols, rows, {"src": seg["src"]}, 
                             f"strip__item__{args.item}__{key}.jpg")
    elif args.slot:
        sl = ctx.tl["slots"].get(args.slot)
        if sl is None:
            raise Fail("E_NOT_FOUND", f"no slot {args.slot!r}")
        c = (sl.get("candidates") or {}).get(args.cand)
        if c is None or not c.get("file"):
            raise Fail("E_NOT_FOUND", f"slot {args.slot!r} has no candidate {args.cand!r} with a file")
        src = episode_path(ctx.root, c["file"], f"slot {args.slot!r} candidate {args.cand!r} file")
        if not src.exists():
            raise Fail("E_NOT_FOUND", f"candidate file not found: {ctx.rel(src)}")
        still_src = src.suffix.lower() in STILL_EXT
        dur = None if still_src else ctx.prober.get(src)[0]
        secs = [0.0 if still_src else max(0.0, min((i + 0.5) * dur / n, dur - SRC_MARGIN_S)) for i in range(n)]
        for i, s in enumerate(secs):
            tiles.append({"i": i, "frame_f": None, "tc": cc.timecode(s), "src_s": round(s, 3)})
        key = digest(["take", n, cols, secs, file_sig(src), str(src)])
        out, _ = strip_media(ctx, f"{args.slot}/{args.cand}", secs, still_src, n, cols, rows, {"src": str(src)},
                             f"strip__take__{args.slot}__{args.cand}__{key}.jpg")
    else:
        a, b = args.from_f, args.to_f
        if not (0 <= a < b <= ctx.total_f):
            raise Fail("E_INVALID", f"range {a}..{b} must satisfy 0 <= from-f < to-f <= {ctx.total_f}")
        if b - a < n:
            raise Fail("E_INVALID", f"range of {b - a} frames is shorter than --n {n}")
        frames = [a + int((i + 0.5) * (b - a) / n) for i in range(n)]
        plans = [still_cmd(ctx, f) for f in frames]  # keys only: nothing rendered yet
        key = digest(["range", n, cols, [p["key"] for p in plans], frames])
        for i, f in enumerate(frames):
            tiles.append({"i": i, "frame_f": f, "tc": cc.timecode(f / fps), "src_s": None})
        out = strip_out(ctx, f"strip__range__{a}-{b}__{key}.jpg")
        if out.exists():
            say(f"strip {a}..{b}: cached")
        else:
            paths = [render_still(ctx, f)[0] for f in frames]  # the still command's own frames, cached
            ins = [x for p in paths for x in ("-i", str(p))]
            fc = tile_graph(n, cols, rows, lambda k: f"[{k}:v]{FIT}[p{k}];")
            strip_encode(ctx, ins, fc, n, out, f"strip {a}..{b}")
            say(f"strip {a}..{b}: {n} tiles, {cols}x{rows}")
    for t in tiles:
        if t["src_s"] is None:
            del t["src_s"]
    say(f"strip: {W}x{H} in {time.time() - t0:.1f} s")
    return {"file": ctx.rel(out), "cols": cols, "rows": rows, "tiles": tiles}


def mark_flat(m):
    if isinstance(m.get("p"), list):
        return m["p"]
    if isinstance(m.get("pts"), list):
        return [v for pt in m["pts"] for v in (pt if isinstance(pt, (list, tuple)) else [pt])]
    return []


def finite(v):
    """v as a float when it is a real, finite number (not a bool, not NaN/Inf, not a string), else None."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    f = float(v)
    return f if math.isfinite(f) else None


def mark_box(m, aspect):
    """Bounding box (0..10000 of the frame) of one vector mark, or None when it has no usable points
    or any of its numbers is bad (non-numeric, bool, NaN, Inf): a bad mark is skipped, never an error.
    pen/box/arrow: the points (+ half the stroke); text: a small box from the point, sized like the UI draws it.
    aspect = frame width / height (the UI sizes text by width)."""
    kind = m.get("t") or m.get("kind") or m.get("tool") or "pen"
    w = m.get("w") if m.get("w") is not None else m.get("size")
    raw = 8.0 if w is None else finite(w)
    if raw is None or raw <= 0:
        return None
    flat = mark_flat(m)
    num = [finite(v) for v in flat]
    if any(v is None for v in num):
        return None
    pad = raw * 5  # half the stroke width: stroke = raw/1000 of the frame width = raw*10 units
    if kind == "text":
        text = str(m.get("s") or m.get("text") or "")
        if not text:
            return None
        x = num[0] if len(num) > 0 else finite(m.get("x", 5000))
        y = num[1] if len(num) > 1 else finite(m.get("y", 5000))
        if x is None or y is None:
            return None
        font = 240 * raw / 8                      # font px = 2.4% of width * size/8
        bw = len(text) * font * 0.58 + 2 * font * 0.35
        bh = (font * 1.25 + 2 * font * 0.2) * aspect  # same px in y units
        x0, y0 = max(0.0, min(x, 10000 - bw)), max(0.0, min(y, 10000 - bh))
        return x0, y0, x0 + bw, y0 + bh
    if kind == "pen":
        pts = list(zip(num[0::2], num[1::2]))
    elif kind in ("box", "rect", "arrow"):
        if len(num) >= 4:
            pts = [(num[0], num[1]), (num[-2], num[-1])]
        elif all(m.get(k) is not None for k in ("x0", "y0", "x1", "y1")):
            c4 = [finite(m[k]) for k in ("x0", "y0", "x1", "y1")]
            if any(v is None for v in c4):
                return None
            pts = [(c4[0], c4[1]), (c4[2], c4[3])]
        else:
            return None
    else:
        return None
    if not pts:
        return None
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    c = lambda v: max(0.0, min(10000.0, v))  # noqa: E731
    return c(min(xs) - pad), c(min(ys) - pad), c(max(xs) + pad), c(max(ys) + pad)


MIN_BOX_PX = 8


def frame_size(tl):
    """(w, h) of the timeline: size is [w, h] (the schema); a {w, h} dict is accepted too; else 1920x1080."""
    size = tl.get("size")
    if isinstance(size, (list, tuple)) and len(size) == 2:
        w, h = size
    elif isinstance(size, dict):
        w, h = size.get("w"), size.get("h")
    else:
        w = h = None
    if finite(w) and finite(h) and w > 0 and h > 0:
        return int(w), int(h)
    return 1920, 1080


def box_px(x0, y0, x1, y1, W, H):
    """A 0..10000 box as an (x, y, w, h) pixel rectangle at W x H: at least MIN_BOX_PX each way, inside the frame."""
    m = MIN_BOX_PX
    bx = min(max(0, int(x0 * W / 10000)), W - m)
    by = min(max(0, int(y0 * H / 10000)), H - m)
    bw = min(max(m, int(x1 * W / 10000) - bx), W - bx)
    bh = min(max(m, int(y1 * H / 10000) - by), H - by)
    return bx, by, bw, bh


def markstill(ctx, ident, vo):
    if vo:
        owner = (ctx.tl.get("vo_lines") or {}).get(ident)
        if owner is None:
            raise Fail("E_NOT_FOUND", f"no VO line {ident!r}")
        it = next((i for i in track(ctx.tl, "A_VO")["items"] if i.get("line") == ident), None)
        if it is None:
            raise Fail("E_NOT_FOUND", f"VO line {ident!r} is not placed on A_VO")
    else:
        owner = ctx.tl["slots"].get(ident)
        if owner is None:
            raise Fail("E_NOT_FOUND", f"no slot {ident!r}")
        # V1 first, else a slot placed on another track (an overlay slot on G1)
        it = next((i for t in ctx.tl["tracks"] for i in t["items"] if i.get("slot") == ident and t["id"] == "V1"), None) \
            or next((i for t in ctx.tl["tracks"] for i in t["items"] if i.get("slot") == ident), None)
        if it is None:
            raise Fail("E_NOT_FOUND", f"slot {ident!r} is not placed on any track")
    rv = owner.get("review") or {}
    marks = [m for m in (rv.get("marks") or []) if isinstance(m, dict)]
    frame = rv.get("marks_at_f")
    if frame is None:
        frame = min(it["start_f"] + it["dur_f"] // 2, ctx.total_f - 1)
    if not isinstance(frame, int) or isinstance(frame, bool) or not 0 <= frame < ctx.total_f:
        raise Fail("E_INVALID", f"marks_at_f {frame!r} is outside 0..{ctx.total_f - 1}")
    sw, sh = frame_size(ctx.tl)
    W = 1280
    H = max(2, round(W * sh / sw / 2) * 2)
    boxes, px = [], []
    for i, m in enumerate(marks):
        b = mark_box(m, W / H)
        if b is None:
            continue
        x0, y0, x1, y1 = (round(v, 1) for v in b)
        boxes.append({"i": i, "type": m.get("t") or m.get("kind") or m.get("tool") or "pen",
                      "color": m.get("c") or m.get("color") or "#ff3b30", "text": m.get("s") or m.get("text") or "",
                      "x0": x0, "y0": y0, "x1": x1, "y1": y1})
        px.append(box_px(x0, y0, x1, y1, W, H))
    pl = still_cmd(ctx, frame, True, (W, H), px, q=2)
    key = digest([pl["key"], "mark", boxes])
    out = strip_out(ctx, f"mark__{'vo' if vo else 'slot'}__{ident}__f{frame}__{key}.jpg")
    if not out.exists():
        tmp = tmp_name(out)
        try:
            run([*pl["cmd"], tmp], timeout=limit_for(pl["k"] / ctx.fps + 1, 60, 4.0), label="markstill")
            tmp.replace(out)
        finally:
            tmp.unlink(missing_ok=True)
    say(f"markstill {ident}: frame {frame}, {len(boxes)} box(es)")
    return {"file": ctx.rel(out), "frame_f": frame, "boxes": boxes}


# ---------- prune ----------

def _unlink(ctx, p):
    ctx.guard(p)
    p.unlink(missing_ok=True)
    return 1


def _mtime(p):
    try:
        return p.stat().st_mtime
    except FileNotFoundError:
        return None


def prune_outputs(ctx, keep=()):
    """preview-*.mp4 and captions-*.vtt (and the old fixed-name preview.mp4 / captions.vtt): the 2 newest of each
    kind and the names in keep stay; an older one goes only once it is older than 10 minutes."""
    n, now = 0, time.time()
    legacy = {"preview-": ["preview.mp4", "preview.mp4.key", "segs.txt"], "captions-": ["captions.vtt"]}
    for prefix, ext in (("preview-", ".mp4"), ("captions-", ".vtt")):
        files = sorted(((m, p) for p in ctx.pdir.glob(f"{prefix}*{ext}") if (m := _mtime(p)) is not None),
                       reverse=True)
        for k, (mt, p) in enumerate(files):
            if k < KEEP_OUTPUTS or p.name in keep or now - mt < OUTPUT_GRACE_S:
                continue
            n += _unlink(ctx, p)
        for name in legacy[prefix]:
            mt = _mtime(ctx.pdir / name)
            if mt is not None and now - mt >= OUTPUT_GRACE_S:
                n += _unlink(ctx, ctx.pdir / name)
    return n


def _old(p, now, age):
    mt = _mtime(p)
    return mt is not None and p.is_file() and now - mt > age


def prune(ctx):
    now = time.time()
    try:
        man = read_json(ctx.pdir / "manifest.json") if (ctx.pdir / "manifest.json").exists() else {}
    except ValueError:
        man = {}
    n = prune_outputs(ctx, {Path(str(man.get("file", ""))).name, Path(str(man.get("captions", ""))).name})
    for sub in ("hd", "still", "snip-work", "strips"):
        for p in (ctx.pdir / sub).glob("*"):
            if _old(p, now, CACHE_AGE_S):
                n += _unlink(ctx, p)
    slots, lines = ctx.tl["slots"], ctx.tl.get("vo_lines") or {}
    for p in (ctx.pdir / "snippets").glob("*.mp4"):
        parts = p.stem.split("__")
        if len(parts) != 4:
            continue
        kind, sid, cid, _ = parts
        owner = (slots if kind == "snip" else lines).get(sid) or {}
        if cid not in (owner.get("candidates") or {}):
            n += _unlink(ctx, p)
    # cache files no current key names (old renders, temp files of killed runs), after 24 h
    ak = audio_keys(ctx)
    full = cc.encoder(ctx.tl, 12)
    full_dir = cc.seg_dir_for(ctx.cut, ctx.tl, full)
    music = sorted(((m, p) for p in ctx.adir.glob("music-*.wav") if (m := _mtime(p)) is not None), reverse=True)
    live = {
        ctx.seg_dir: {seg_path(s, ctx.enc, ctx.seg_dir).name for s in ctx.plan},
        ctx.pdir / "thumbs": {f"{s['id']}-{seg_key(s, ctx.enc)}.jpg" for s in ctx.items},
        ctx.adir: {f"clip_sound-{ak['cs_key']}.wav", ak["mix_cs"].name, f"vo_track-{ak['vo_key']}.wav", ak["premix_path"].name,
                   f"gain-{ak['premix']}.json", f"audio-{ak['audio']}.m4a", *(p.name for _, p in music[:1])},
        ctx.snd_dir: {p.name for p, _ in ak["pieces"]},
        full_dir: {seg_path(s, full, full_dir).name for s in ctx.plan},
    }
    for d, names in live.items():
        for p in d.glob("*"):
            if p.name not in names and _old(p, now, CACHE_AGE_S):
                n += _unlink(ctx, p)
    say(f"prune: removed {n}")
    return {"removed": n}


# ---------- main ----------

class Parser(argparse.ArgumentParser):
    def error(self, message):  # a bad request value is a JSON error, not a usage dump
        raise Fail("E_INVALID", message)


def run_cmd(args):
    cutlib.ALLOW_LINKS[0] = args.allow_links
    if args.cmd == "snippet":
        if not (args.slot and args.cand):
            raise Fail("E_INVALID", "snippet needs --slot and --cand")
        check_id(args.slot, "VO line" if args.vo else "slot")
        check_id(args.cand, "candidate")
    elif args.cmd == "hd":
        if not args.item:
            raise Fail("E_INVALID", "hd needs --item")
        check_id(args.item, "item")
    elif args.cmd == "still":
        if args.frame is None:
            raise Fail("E_INVALID", "still needs --frame")
        if args.frame < 0:
            raise Fail("E_INVALID", f"--frame {args.frame} is negative")
    elif args.cmd == "strip":
        by_item, by_take = bool(args.item), bool(args.slot or args.cand)
        by_range = args.from_f is not None or args.to_f is not None
        if by_item + by_take + by_range != 1:
            raise Fail("E_INVALID", "strip needs exactly one of --item, --slot with --cand, or --from-f with --to-f")
        if args.vo:
            raise Fail("E_INVALID", "strip takes no --vo (a VO line has no picture)")
        if by_item:
            check_id(args.item, "item")
        elif by_take:
            if not (args.slot and args.cand):
                raise Fail("E_INVALID", "strip needs --slot and --cand together")
            check_id(args.slot, "slot")
            check_id(args.cand, "candidate")
        elif args.from_f is None or args.to_f is None:
            raise Fail("E_INVALID", "strip needs --from-f and --to-f together")
        if not 1 <= args.n <= 24:
            raise Fail("E_INVALID", f"--n {args.n} is outside 1..24")
        if not 1 <= args.cols <= 8:
            raise Fail("E_INVALID", f"--cols {args.cols} is outside 1..8")
    elif args.cmd == "markstill":
        if not args.id:
            raise Fail("E_INVALID", "markstill needs --id")
        check_id(args.id, "VO line" if args.vo else "slot")
    if not 1 <= args.jobs <= 32:
        raise Fail("E_INVALID", f"--jobs {args.jobs} is outside 1..32")
    ctx = Ctx(args)
    if args.cmd == "build":
        res = build(ctx, args.jobs)
    elif args.cmd == "status":
        res = status(ctx)
    elif args.cmd == "snippet":
        res = snippet_vo(ctx, args.slot, args.cand) if args.vo else snippet_video(ctx, args.slot, args.cand)
    elif args.cmd == "hd":
        res = hd(ctx, args.item)
    elif args.cmd == "still":
        res = still(ctx, args.frame, not args.no_overlays)
    elif args.cmd == "strip":
        res = strip(ctx, args)
    elif args.cmd == "markstill":
        res = markstill(ctx, args.id, args.vo)
    else:
        res = prune(ctx)
    ctx.prober.save()
    return res


def main():
    out = sys.stdout
    sys.stdout = sys.stderr  # every progress line (compiler's say() included) goes to stderr
    try:
        ap = Parser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
        ap.add_argument("cmd", choices=["build", "status", "snippet", "hd", "still", "strip", "markstill", "prune"])
        ap.add_argument("--root", required=True)
        ap.add_argument("--timeline", default="edit/timeline.json")
        ap.add_argument("--preview-dir", default="edit/cut/preview")
        ap.add_argument("--jobs", type=int, default=4)
        ap.add_argument("--slot")
        ap.add_argument("--cand")
        ap.add_argument("--vo", action="store_true")
        ap.add_argument("--item")
        ap.add_argument("--frame", type=int)
        ap.add_argument("--no-overlays", action="store_true")
        ap.add_argument("--from-f", type=int)
        ap.add_argument("--to-f", type=int)
        ap.add_argument("--n", type=int, default=6)
        ap.add_argument("--cols", type=int, default=3)
        ap.add_argument("--id")
        ap.add_argument("--allow-links", action="store_true",
                        help="let symlinks inside the episode point outside it (default: refused)")
        args = ap.parse_args()
        res, code = run_cmd(args), 0
    except Fail as e:
        res, code = {"error": e.code, "message": str(e)}, 1
    except CutError as e:
        res, code = {"error": e.ecode, "message": e.msg}, 1
    except (RuntimeError, subprocess.SubprocessError) as e:
        res, code = {"error": "E_RENDER", "message": str(e)[-1500:]}, 1
    except SystemExit as e:  # --help
        if e.code in (0, None):
            raise
        res, code = {"error": "E_INVALID", "message": f"exit {e.code}"}, 1
    except BaseException as e:  # noqa: BLE001 - every failure is one JSON object on stdout
        traceback.print_exc(file=sys.stderr)
        res, code = {"error": "E_INTERNAL", "message": f"{type(e).__name__}: {e}"[-1500:]}, 1
    if code:
        print(f"error: {res['message']}", file=sys.stderr)
    out.write(json.dumps(res, ensure_ascii=False) + "\n")
    out.flush()
    sys.exit(code)


if __name__ == "__main__":
    main()
