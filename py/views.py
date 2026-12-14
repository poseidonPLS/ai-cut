"""P4 views: render a Short or a dub of the timeline (called by `compile.py --view ID` and `--suggest-shorts`).

Short  edit/cut/views/short/<id>/<id>.mp4 (1080x1920, shorts.cut_short (py/shorts.py) on the cached main
       master), <id>-preview.mp4 (360x640, for the Director), <id>-tiktok.mp4 with --tiktok, render.json.
Dub    edit/cut/views/dub/<id>/<id>.wav + <id>.m4a (exactly the master's length): clip sound (items whose vo_line
       is in mute_clip_lines silent) + the dub takes (each at its line's start, sped up to fit its window, at most
       max_speed) + music with the main mix's ducking, 2-pass loudnorm to the timeline's target; <id>.srt from the
       CAP items' text in the view's language when they have it; render.json lists every line's speed and over_f.

Output: stage lines (elapsed time) and, last, ONE JSON line on stdout:
  {"ok": true, "view", "kind", "key", "files": {name: episode-relative path}, "dur_s", "cached", "took_s", "rev"}
  {"ok": false, "view", "error": code, "message"}  (exit 1)
--key-only prints {"ok": true, "view", "kind", "key"} and renders nothing (the daemon compares it with render.json
to say "stale"). The key is a digest of the view (review excluded) and of everything the render reads.
--suggest-shorts prints {"ok": true, "windows": [...]} (suggest_windows on the compiled edl; each window also
carries "items": [first V1 item id, last V1 item id] for view-add).
"""
import contextlib
import copy
import json
import math
import os
import re
import shutil
import signal
import statistics
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import compile as cc  # noqa: E402
import mixdown  # noqa: E402
import cutlib  # noqa: E402
from cutlib import (BadValue, CutError, CutTimeout, PathRefused, Prober, check_id, die, digest,  # noqa: E402
                    episode_path, file_sig, is_inside, limit_for, live_items, read_json, render_lock, run, say, tmp_name, track,
                    vo_file, write_json)
from segments import SR, render_sound, seg_key, sound_key, sound_pieces  # noqa: E402

SHORTS_DIR = Path(__file__).resolve().parent  # where shorts.py lives (short_job.py puts it on sys.path)
SHORTS_PY = SHORTS_DIR / "shorts.py"
SHORT_JOB_PY = Path(__file__).resolve().parent / "short_job.py"
VIEW_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]{0,39}")  # fullmatch; never a leading "-" (argv) or "." (lib/schema.mjs)
LANG_RE = re.compile(r"[a-z]{2,3}(-[A-Za-z0-9]{2,8})?")  # fullmatch; same as lib/schema.mjs LANG_RE
DUB_FORMAT = 2  # bump when the dub VO track changes for the same inputs (2: gain 0 mutes, every dialogue track,
#                 takes stay at their start when another take is sped up)
SHORT_TIMEOUT_BASE_S = 600.0  # cut_short (1080x1920 x264 + optional HEVC copy): base + per second of Short
SHORT_TIMEOUT_PER_S = 30.0
MAKEUP_FLOOR_LUFS = -65.0  # a dub mix at or under this (or not finite) is silent: no make-up gain
COLOURS = {"WHITE", "YELLOW", "CYAN", "RED"}
FORMAT = 4  # bump when this file's output changes for the same inputs (makes every view stale)
PREVIEW = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-profile:v", "main", "-pix_fmt", "yuv420p",
           "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
           "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart"]
DUB_PAD_F = 2  # a take's window ends this many frames before the next placed take
LEVEL_CLAMP_DB = 20.0
TP_MARGIN_DB = 1.0


class NotFound(CutError):
    ecode = "E_NOT_FOUND"


class RenderFailed(CutError):
    ecode = "E_RENDER"


# ---------- shared ----------

def view_of(tl, vid):
    if not isinstance(vid, str) or not VIEW_RE.fullmatch(vid):
        die(f"view id {vid!r} is not valid (1-40 of [A-Za-z0-9._-], not starting with '-' or '.')", BadValue)
    v = (tl.get("views") or {}).get(vid)
    if not isinstance(v, dict):
        die(f"no view {vid!r} in the timeline", NotFound)
    if v.get("kind") not in ("short", "dub"):
        die(f"view {vid!r}: kind {v.get('kind')!r} is not short or dub", BadValue)
    return v


def vdigest(obj, n):
    return digest(cutlib.canon(obj), n)


def core(view):
    """The view without its review (a verdict or note never makes a render stale)."""
    return {k: v for k, v in view.items() if k != "review"}


def rel(root, p):
    return os.path.relpath(p, root)


def out_dir_for(root, kind, vid):
    d = Path(root) / "edit/cut/views" / kind / vid
    if not is_inside(d, Path(root) / "edit/cut"):
        die(f"view output {d} is outside edit/cut", PathRefused)
    return d


@contextlib.contextmanager
def heartbeat(label, every=15.0):
    """A stage line every `every` seconds while a long silent call runs."""
    stop, t0 = threading.Event(), time.time()

    def beat():
        while not stop.wait(every):
            say(f"{label}: still running ({time.time() - t0:.0f} s)")
    th = threading.Thread(target=beat, daemon=True)
    th.start()
    try:
        yield
    finally:
        stop.set()
        th.join()


def probe_dur(path):
    r = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], timeout=60)
    return float(r.stdout.strip())


def plan_all(tl, root, jobs_warn=None):
    prober = Prober(Path(root) / "edit/cut/probe-cache.json")
    warnings = [] if jobs_warn is None else jobs_warn
    segs = cc.plan_segments(tl, root, None, prober, warnings)
    return segs, cc.with_gaps(tl, root, segs), prober


def ensure_master(tl, root, jobs, timeline_arg="edit/timeline.json"):
    """The main compile (every stage cached): edl.json + master.mp4 current for this timeline. Under the same
    edit/cut/.master.lock as compile.build_master (a CLI compile running meanwhile is waited for)."""
    out = Path(root) / "edit/cut"
    with render_lock(out / ".master.lock", "main master"):
        return _ensure_master(tl, root, jobs, timeline_arg, out)


def _ensure_master(tl, root, jobs, timeline_arg, out):
    warnings = []
    segs, _, _ = plan_all(tl, root, warnings)
    cutlib.refuse_drafts(tl, segs, list(tl["size"]))
    out.mkdir(parents=True, exist_ok=True)
    edl = cc.build_edl(tl, segs)
    write_json(out / "edl.json", edl)
    enc = cc.encoder(tl, 12)
    say(f"main master: making sure it is current (rev {tl['rev']})")
    report = cc.build_master(tl, root, out, segs, enc, cc.seg_dir_for(out, tl, enc), jobs, timeline_arg,
                             {}, warnings)
    return edl, report


def overlapping(items, f0, f1):
    return [i for i in items if i["start_f"] < f1 and i["start_f"] + i["dur_f"] > f0]


# ---------- Short ----------

def short_ranges(tl, vid, view):
    """[(from id, to id, f0, f1)] for the view's pieces, checked: ids on V1, in order, pieces in timeline order."""
    pieces = view.get("pieces")
    if not isinstance(pieces, list) or not 1 <= len(pieces) <= 4:
        die(f"Short {vid}: pieces must be 1 to 4 [from item, to item] pairs", BadValue)
    v1 = sorted(track(tl, "V1")["items"], key=lambda i: i["start_f"])
    idx = {it["id"]: k for k, it in enumerate(v1)}
    out, last_end = [], -1
    for p in pieces:
        if not (isinstance(p, list) and len(p) == 2):
            die(f"Short {vid}: piece {p!r} is not [from item, to item]", BadValue)
        a, b = p
        for x in (a, b):
            if x not in idx:
                die(f"Short {vid}: piece endpoint {x!r} is not a V1 item (removed?)", BadValue)
        if idx[a] > idx[b]:
            die(f"Short {vid}: piece {a}..{b} runs backwards", BadValue)
        f0, f1 = v1[idx[a]]["start_f"], v1[idx[b]]["start_f"] + v1[idx[b]]["dur_f"]
        if f0 < last_end:
            die(f"Short {vid}: piece {a}..{b} starts before the previous piece ends", BadValue)
        out.append((a, b, f0, f1))
        last_end = f1
    for name, cap in (("hook", 3), ("end", 3)):
        lines = view.get(name) or []
        if not isinstance(lines, list) or len(lines) > cap:
            die(f"Short {vid}: {name} must be at most {cap} [text, colour] lines", BadValue)
        for ln in lines:
            ok = (isinstance(ln, list) and len(ln) == 2 and isinstance(ln[0], str) and len(ln[0]) <= 60
                  and str(ln[1]).upper() in COLOURS)
            if not ok:
                die(f"Short {vid}: {name} line {ln!r} must be [text up to 60 chars, WHITE|YELLOW|CYAN|RED]", BadValue)
    return out


def fade_key(item):
    """U3 fades as extra key parts: nothing for an item without fades (its key stays what it was)."""
    f = [item.get("fade_in_f", 0), item.get("fade_out_f", 0)]
    return [f] if any(f) else []


def short_key(tl, root, vid, view):
    """Digest of the view and of what the Short reads from the timeline, measured relative to each piece's start:
    the picture + clip-sound render keys of every V1 piece in the range (G1 overlays are in them), the VO lines,
    music beds and captions that overlap it, the duck and loudness settings, and the Shorts renderer's code.
    Not covered: the master's whole-film loudness step (the Short is re-normalised by cut_short)."""
    ranges = short_ranges(tl, vid, view)
    fps = tl["fps"]
    _, rsegs, _ = plan_all(tl, root)
    enc = cc.encoder(tl, 12)
    content = []
    for _, _, f0, f1 in ranges:
        pics = [[seg_key(s, enc), sound_key(s, fps), s["start_f"] - f0, s["nf"]]
                for s in rsegs if s["start_f"] < f1 and s["start_f"] + s["nf"] > f0]
        vo = [[i["line"], i["start_f"] - f0, i["dur_f"], i.get("gain", 1), i.get("gain_pts") or [],
               file_sig(vo_file(tl, root, i["line"])), *fade_key(i), *([[i.get("in_f", 0), i.get("out_f")]] if "in_f" in i or "out_f" in i else [])] for i in overlapping(live_items(tl, "A_VO", sound=True), f0, f1)]
        mus = [[file_sig(episode_path(root, m.get("file"), f"A_MUS item {m['id']} file")), m["start_f"] - f0,
                m["dur_f"], m.get("in_f", 0), m.get("fade_in_f", 0), m.get("fade_out_f", 0), m.get("gain_db", 0),
                m.get("gain_pts") or []] for m in overlapping(live_items(tl, "A_MUS", sound=True), f0, f1)]
        lang = view.get("lang")
        if not view.get("captions", True):
            caps = []
        elif view.get("caption_srt"):  # captions come from that subtitle file, not the CAP track
            caps = [view["caption_srt"], file_sig(episode_path(root, view["caption_srt"], "view caption_srt")), f0, f1]
        else:
            caps = [[(c.get(lang) if lang else None) or c.get("en") or c.get("zh") or "", c["start_f"] - f0, c["dur_f"]]
                    for c in overlapping(track(tl, "CAP")["items"], f0, f1)]
        content.append([f1 - f0, pics, vo, mus, caps])
    return vdigest(["short", FORMAT, core(view), content, tl.get("title"), fps, tl["size"], tl["audio_master"],
                   track(tl, "A_MUS").get("duck"), file_sig(SHORTS_PY)], 16), ranges


def import_shorts():
    """py/shorts.py; it stops with a clear message when Pillow is missing: call this before any work is done."""
    sys.path.insert(0, str(SHORTS_DIR))
    import shorts  # noqa: E402
    return shorts


def _kill_group(proc, grace=5.0):
    """SIGTERM the child's process group (it and its ffmpeg), SIGKILL after `grace` seconds."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            return
        try:
            proc.wait(timeout=grace)
            return
        except subprocess.TimeoutExpired:
            continue


def err_fd():
    """Where a child's output goes: our stderr, or the process's real stderr when sys.stderr was swapped for a
    StringIO (selftest g25 inside parity.py raised io.UnsupportedOperation: fileno), else nowhere."""
    for f in (sys.stderr, sys.__stderr__):
        try:
            return f.fileno()
        except (AttributeError, OSError, ValueError):  # io.UnsupportedOperation is an OSError and a ValueError
            continue
    return subprocess.DEVNULL


def run_short_job(job, timeout_s, label, shorts_dir=SHORTS_DIR):
    """shorts.cut_short in a child process (py/short_job.py) in its own process group, so a timeout kills
    it and the ffmpeg it runs (cut_short has no timeout of its own). A SIGTERM to this process (the daemon's own
    timeout) also takes the child down; if this process is SIGKILLed the child notices within a second and stops.
    Returns the Path cut_short wrote. Raises CutTimeout / RenderFailed."""
    work = Path(job["work"])
    work.mkdir(parents=True, exist_ok=True)
    jf, res = work / ".short-job.json", work / ".short-job-result.json"
    res.unlink(missing_ok=True)
    write_json(jf, {**job, "shorts_dir": str(shorts_dir), "parent_pid": os.getpid(), "result": str(res)})
    proc = subprocess.Popen([sys.executable, str(SHORT_JOB_PY), str(jf)], stdin=subprocess.DEVNULL,
                            stdout=err_fd(), start_new_session=True)
    main_thread = threading.current_thread() is threading.main_thread()
    old = signal.getsignal(signal.SIGTERM) if main_thread else None

    def on_term(signum, frame):
        raise SystemExit(143)
    if main_thread:
        signal.signal(signal.SIGTERM, on_term)
    try:
        try:
            rc = proc.wait(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            _kill_group(proc)
            die(f"{label} timed out after {timeout_s:.0f} s (killed)", CutTimeout)
    except BaseException:
        _kill_group(proc)
        raise
    finally:
        if main_thread:
            signal.signal(signal.SIGTERM, old)
    try:
        out = read_json(res)
    except (OSError, ValueError):
        out = {}
    if rc != 0 or "dst" not in out:
        why = f"ffmpeg failed (exit {out['returncode']})" if out.get("error") == "ffmpeg" else f"exited {rc}"
        die(f"{label}: cut_short {why}", RenderFailed)
    return Path(out["dst"])


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def clear_stale_work(root):
    """Remove .work-<pid> folders left in edit/cut/views/<kind>/<id>/ by a render whose process is gone. Only plain
    folders (no symlinks) inside edit/cut/views; a live pid's folder is left alone."""
    base = Path(root) / "edit/cut/views"
    if not base.is_dir() or base.is_symlink():
        return 0
    n = 0
    for kind in ("short", "dub"):
        kd = base / kind
        if not kd.is_dir() or kd.is_symlink():
            continue
        for vd in kd.iterdir():
            if not vd.is_dir() or vd.is_symlink():
                continue
            for w in vd.iterdir():
                m = re.fullmatch(r"\.work-(\d+)", w.name)
                if not m or w.is_symlink() or not w.is_dir() or not is_inside(w, base):
                    continue
                if int(m.group(1)) == os.getpid() or _pid_alive(int(m.group(1))):
                    continue
                shutil.rmtree(w, ignore_errors=True)
                n += 1
    if n:
        say(f"views: removed {n} stale work folder(s) left by renders that died")
    return n


def srt_captions(path, lang):
    """An SRT on the master's clock -> edl captions [{a, z, <lang>}]. For a Short whose CAP track is older than the
    final voice (seen in a trial: the posted subtitles were right, the CAP track still had old lines)."""
    def secs(t):
        h, m, rest = t.strip().replace(".", ",").split(":")
        s, ms = rest.split(",")
        return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000
    out = []
    for block in Path(path).read_text(encoding="utf-8-sig").replace("\r", "").strip().split("\n\n"):
        lines = [x for x in block.split("\n") if x.strip()]
        arrow = next((i for i, x in enumerate(lines) if "-->" in x), None)
        if arrow is None:
            continue
        a, z = (secs(x) for x in lines[arrow].split("-->"))
        text = " ".join(lines[arrow + 1:]).strip()
        if text and z > a:
            out.append({"a": a, "z": z, lang: text})
    return out


def render_short(tl, root, vid, view, key, ranges, tiktok, jobs, timeline_arg):
    import_shorts()  # Pillow check before any work; cut_short runs in a child
    # the master lock is held until cut_short has read the master, so a CLI compile cannot swap it in between
    with render_lock(Path(root) / "edit/cut/.master.lock", "main master"):
        return _render_short(tl, root, vid, view, ranges, tiktok, jobs, timeline_arg)


def _render_short(tl, root, vid, view, ranges, tiktok, jobs, timeline_arg):
    fps = tl["fps"]
    od = out_dir_for(root, "short", vid)
    edl, _ = ensure_master(tl, root, jobs, timeline_arg)
    master = Path(root) / "edit/cut/master.mp4"
    edl_data = copy.deepcopy(edl)
    if not view.get("captions", True):
        edl_data["captions"] = []
    elif view.get("caption_srt"):
        edl_data["captions"] = srt_captions(episode_path(root, view["caption_srt"], "view caption_srt"),
                                            view.get("lang") or "en")
    spec = {"id": vid, "pieces": [[f0 / fps, f1 / fps] for _, _, f0, f1 in ranges],
            "hook": [[t, str(c).upper()] for t, c in view.get("hook") or []]}
    if view.get("end"):
        spec["end"] = [[t, str(c).upper()] for t, c in view["end"]]
    if view.get("eyebrow"):
        spec["eyebrow"] = view["eyebrow"]
    if view.get("lang"):
        spec["lang"] = view["lang"]
    od.mkdir(parents=True, exist_ok=True)
    work = od / f".work-{os.getpid()}"  # cut_short writes <root>/shorts/<id>/: point its root here, then move
    shutil.rmtree(work, ignore_errors=True)
    secs_ = sum(f1 - f0 for _, _, f0, f1 in ranges) / fps
    say(f"Short {vid}: {len(ranges)} piece(s), {secs_:.1f} s + end card; cut_short (1080x1920)")
    env_t = os.environ.get("AI_CUT_SHORT_TIMEOUT_S")
    timeout_s = float(env_t) if env_t else limit_for(secs_ + 4, SHORT_TIMEOUT_BASE_S,
                                                     SHORT_TIMEOUT_PER_S * (2 if tiktok else 1))
    try:
        with heartbeat(f"Short {vid} cut_short"):
            dst = run_short_job({"work": str(work), "edl": edl_data,
                                 "title": tl.get("title") or tl.get("episode_id", ""), "spec": spec,
                                 "master": str(master), "tiktok": bool(tiktok)}, timeout_s, f"Short {vid}")
        if not is_inside(dst, work):
            die(f"Short {vid}: cut_short wrote outside its work folder: {dst}", PathRefused)
        files = {}
        mp4 = od / f"{vid}.mp4"
        os.replace(dst, mp4)
        files["mp4"] = mp4
        tt_src, tt = dst.with_name(f"{vid}-tiktok.mp4"), od / f"{vid}-tiktok.mp4"
        if tiktok:
            os.replace(tt_src, tt)
            files["tiktok"] = tt
        else:
            tt.unlink(missing_ok=True)  # an older TikTok copy would be out of date
    finally:
        shutil.rmtree(work, ignore_errors=True)
    am = tl.get("audio_master") or {}
    tp = min(float(am.get("tp_db", SHORT_TP_DB)), SHORT_TP_DB)
    taken = {k: short_peak_fix(files[k], tp, secs_ + 4) for k in ("mp4", "tiktok") if k in files}
    say(f"Short {vid}: 360x640 preview")
    prev = od / f"{vid}-preview.mp4"
    tmp = tmp_name(prev)
    try:
        run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", mp4, "-vf", "scale=360:640,setsar=1",
             "-g", "30", *PREVIEW, tmp], timeout=limit_for(secs_ + 4, 90, 2.0), label="Short preview")
        os.replace(tmp, prev)
    finally:
        tmp.unlink(missing_ok=True)
    files["preview"] = prev
    taken["preview"] = short_peak_fix(prev, tp, secs_ + 4, rate="128k")
    dur = probe_dur(mp4)
    lufs, peak = mixdown.ebur128(mp4, secs_ + 4)
    extra = {"pieces": [{"from": a, "to": b, "start_f": f0, "end_f": f1} for a, b, f0, f1 in ranges],
             "dur_s": round(dur, 3), "source": "edit/cut/master.mp4",
             "lufs": round(lufs, 2), "true_peak": round(peak, 2), "tp_limit": tp,
             "peak_trim_db": {k: v for k, v in taken.items() if v}}
    return files, dur, extra


SHORT_TP_DB = -1.5  # a Short's true-peak ceiling (cut_short does not hold one itself)


def short_peak_fix(mp4, tp_db, total, measure=None, rate=None, tries=mixdown.TP_RETRIES):
    """A Short (or its TikTok / preview copy) whose true peak is over tp_db: re-encode only the audio (picture copied)
    turned down by the excess + 0.2 dB, at most `tries` times. -> dB taken off (0.0 when it was under the limit)."""
    measure = measure or (lambda f: mixdown.ebur128(f, total))
    mp4 = Path(mp4)
    taken = 0.0
    for _ in range(tries):
        peak = measure(mp4)[1]
        if peak is None or not math.isfinite(peak) or peak <= tp_db:
            break
        cut = round(peak - tp_db + 0.2, 2)
        say(f"{mp4.name}: true peak {peak:.1f} dBTP is over {tp_db}: audio {cut} dB down (picture copied)")
        tmp = tmp_name(mp4)
        try:
            run([*mixdown.FF, "-i", mp4, "-map", "0", "-c", "copy", "-c:a", "aac", "-b:a", rate or mixdown.AAC_RATE,
                 "-af", f"volume=-{cut}dB", "-movflags", "+faststart", tmp],
                timeout=limit_for(total, 60, 1.0), label="Short peak trim")
            os.replace(tmp, mp4)
        finally:
            tmp.unlink(missing_ok=True)
        taken = round(taken + cut, 2)
    return taken


# ---------- dub ----------

def dub_plan(tl, root, vid, view, prober):
    """Placed takes in time order with window, speed, over_f; plus unplaced line ids. No rendering."""
    fps = tl["fps"]
    takes = view.get("takes") or {}
    if not isinstance(takes, dict):
        die(f"dub {vid}: takes must be {{line id: {{file, dur_f}}}}", BadValue)
    ms = view.get("max_speed", 1.2)
    if not isinstance(ms, (int, float)) or not 1.0 <= ms <= 2.0:
        die(f"dub {vid}: max_speed {ms!r} must be between 1.0 and 2.0", BadValue)
    vo_items = dialogue_items(tl)
    off = silent_item_ids(tl)
    v1 = sorted(track(tl, "V1")["items"], key=lambda i: i["start_f"])
    total_f = cc.total_frames(tl)
    placed, unplaced = [], []
    for line, t in takes.items():
        check_id(line, f"dub {vid} line id")
        if not isinstance(t, dict) or not t.get("file"):
            die(f"dub {vid}: take of line {line} has no file", BadValue)
        f = episode_path(root, t["file"], f"dub {vid} take of line {line}")
        if not f.exists():
            die(f"dub {vid}: take of line {line} not found: {t['file']}", NotFound)
        it = vo_items.get(line)
        start, gain, ref = None, 1.0, None
        if it is not None and it["id"] in off:  # the English line is disabled or on a silent track: no dub take
            unplaced.append(line)
            continue
        if it is not None:
            start, gain = it["start_f"], it.get("gain", 1.0)
            ref = vo_file(tl, root, line) if line in (tl.get("vo_lines") or {}) else None
        else:
            v = next((x for x in v1 if x.get("vo_line") == line), None)
            if v is not None:
                start = v["start_f"]
        if start is None or not 0 <= start < total_f:
            unplaced.append(line)
            continue
        dur_s = prober.get(f)[0]
        placed.append({"line": line, "file": t["file"], "path": f, "start_f": start, "len_f": dur_s * fps,
                       "dur_s": dur_s, "gain": gain, "ref": ref, **({"fades": fade_key(it)[0]} if it is not None and fade_key(it) else {})})
    prober.save()
    placed.sort(key=lambda x: (x["start_f"], x["line"]))
    # A take that still runs past its room at max_speed pushes the next take later (late_f), as the legacy dub mixes
    # did; before, the two takes played over each other (two neighbouring takes overlapped for 2.5 s in a trial).
    homes = [p["start_f"] for p in placed]
    free = 0
    for k, p in enumerate(placed):
        start = max(homes[k], free)
        end = homes[k + 1] - DUB_PAD_F if k + 1 < len(placed) else total_f
        win = max(1, end - start)
        speed = min(math.ceil(max(p["len_f"] / win, 1.0) * 1e4 - 1e-6) / 1e4, float(ms))  # rounded up: fits
        played = math.ceil(p["len_f"] / speed - 1e-6)
        p.update(start_f=start, late_f=start - homes[k], window_f=win, speed=speed,
                 over_f=max(0, math.ceil(p["len_f"] / speed - win - 1e-6)))
        free = start + played + DUB_PAD_F
    muted = view.get("mute_clip_lines") or []
    if not isinstance(muted, list):
        die(f"dub {vid}: mute_clip_lines must be a list of line ids", BadValue)
    for m in muted:
        check_id(m, f"dub {vid} mute_clip_lines entry")
    return placed, unplaced, set(muted)


def is_dialogue(t):
    """A narration track: kind audio, role dialogue (lib/views.mjs isDialogue); the legacy A_VO without a role too."""
    return t.get("kind") == "audio" and (t.get("role") == "dialogue" or (t.get("id") == "A_VO" and "role" not in t))


def dialogue_items(tl):
    """{line id: its first VO item by start_f} over every dialogue track; an item names its line by `line` or
    `vo_line` (lib/views.mjs lineStart)."""
    out = {}
    for t in tl.get("tracks") or []:
        if not is_dialogue(t):
            continue
        for i in t.get("items") or []:
            line = i.get("line") if i.get("line") is not None else i.get("vo_line")
            if line is None:
                continue
            if line not in out or i["start_f"] < out[line]["start_f"]:
                out[line] = i
    return out


def silent_item_ids(tl):
    """Ids of dialogue items that make no sound in the main mix: disabled, or on a muted / not-soloed track."""
    out = set()
    for t in tl.get("tracks") or []:
        if is_dialogue(t):
            live = {i["id"] for i in (t["items"] if cutlib.sound_on(tl, t) else []) if i.get("enabled") is not False}
            out |= {i["id"] for i in t.get("items") or []} - live
    return out


def dub_segs(rsegs, muted):
    out = []
    for s in rsegs:
        s = dict(s)
        if s.get("vo_line") in muted:
            s["has_audio"] = False  # this talking shot's own voice is left out of the dub
        out.append(s)
    return out


def dub_vo_key(tl, placed, total):
    return digest(["dubvo", FORMAT, DUB_FORMAT, [[p["line"], file_sig(p["path"]), file_sig(p["ref"]) if p["ref"] else None,
                                       p["start_f"], p["speed"], p["gain"], *p.get("fades", [])] for p in placed], round(total, 6),
                   tl["fps"]])


def srt_text(tl, lang):
    fps, rows = tl["fps"], []
    for c in sorted(track(tl, "CAP")["items"], key=lambda c: c["start_f"]):
        txt = (c.get(lang) or "").strip()
        if txt and c["dur_f"] > 0:  # a 0-frame caption (hidden: its words were trimmed away) is never shown
            rows.append((c["start_f"], c["start_f"] + c["dur_f"], txt))

    def tc(f):
        ms = round(f * 1000 / fps)
        return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"
    return "".join(f"{n}\n{tc(a)} --> {tc(b)}\n{t}\n\n" for n, (a, b, t) in enumerate(rows, 1))


def dub_key(tl, root, vid, view):
    lang = view.get("lang")
    if not isinstance(lang, str) or not LANG_RE.fullmatch(lang):
        die(f"dub {vid}: lang {lang!r} is not a language code like zh", BadValue)
    _, rsegs, prober = plan_all(tl, root)
    placed, unplaced, muted = dub_plan(tl, root, vid, view, prober)
    fps = tl["fps"]
    total = cc.total_frames(tl) / fps
    od = out_dir_for(root, "dub", vid)
    work = od / "work"
    pieces = sound_pieces(dub_segs(rsegs, muted), fps, Path(root) / "edit/cut/snd")
    cs_key = mixdown.clip_sound_key(pieces)
    vo_k = dub_vo_key(tl, placed, total)
    ov = [o for o in cc.overlay_sound(tl, root, prober) if not o["muted"]]  # connected V2+ clips keep their sound
    cs, mix_key = mixdown.overlay_sound_keyed(ov, work / f"clip_sound-{cs_key}.wav", cs_key, work, fps, total, build=False)
    vo = work / f"dubvo-{vo_k}.wav"
    _, pre_key, _ = mixdown.premix_plan(tl, root, work, cs, vo, total, mix_key, vo_k, out="OUT")
    key = vdigest(["dub", FORMAT, core(view), pre_key, tl["audio_master"], mixdown.LRA, mixdown.AAC_RATE,
                  digest(srt_text(tl, lang)), unplaced], 16)
    return key, {"placed": placed, "unplaced": unplaced, "muted": muted, "rsegs": rsegs, "cs_key": cs_key, "mix_key": mix_key, "ov": ov,
                 "vo_key": vo_k, "work": work, "od": od, "total": total, "lang": lang}


def lufs_of(path, cache):
    k = digest(file_sig(path))
    if k not in cache:
        cache[k] = mixdown.ebur128(path, 60)[0]
    return cache[k]


def take_levels(od, placed):
    """Static gain (dB) per take: the English line's loudness minus the take's, so the dub sits where the
    narration sat against the music. Lines with no English file use the median English level. Measurements are
    cached by file identity in views/dub/levels-cache.json."""
    cp = od.parent / "levels-cache.json"
    try:
        cache = read_json(cp) if cp.exists() else {}
    except ValueError:
        cache = {}
    refs = {p["line"]: lufs_of(p["ref"], cache) for p in placed if p["ref"]}
    good = [v for v in refs.values() if v > -60]
    med = statistics.median(good) if good else None
    for p in placed:
        own = lufs_of(p["path"], cache)
        ref = refs.get(p["line"], med)
        if ref is None or ref <= -60 or own <= -60:
            p["level_db"] = 0.0
        else:
            p["level_db"] = round(max(-LEVEL_CLAMP_DB, min(LEVEL_CLAMP_DB, ref - own)), 2)
    write_json(cp, cache)


def dub_vo_command(placed, total, out):
    ins, fc = [], ""
    for k, p in enumerate(placed):
        ins += ["-i", p["path"]]
        tempo = f",atempo={p['speed']}" if p["speed"] > 1.0 else ""
        gain = 1.0 if p["gain"] is None else p["gain"]
        if gain <= 0:
            vol = ",volume=0"  # the English line is muted (gain 0): so is its dub take
        else:
            g = p["level_db"] + (20 * math.log10(gain) if gain != 1 else 0.0)
            vol = f",volume={g:.2f}dB" if abs(g) > 0.005 else ""
        if p.get("fades"):  # the English line's U3 fades, in seconds of the played take
            played = p["dur_s"] / p["speed"]
            fi, fo = (min(f / p["fps"], played) for f in p["fades"])
            vol += (f",afade=t=in:d={fi:g}" if fi > 0 else "") + (f",afade=t=out:st={played - fo:.6f}:d={fo:g}" if fo > 0 else "")
        fc += (f"[{k}:a]aresample={SR},aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS{tempo}{vol},"
               f"adelay={round(p['start_f'] * SR / p['fps'])}S:all=1,asetpts=N/{SR}/TB[a{k}];")
        # asetpts after adelay: with atempo before it, ffmpeg 9's amix placed the OTHER takes early by this take's
        # delay (found 7 Dec 2026); sample-count timestamps keep every take where adelay put it
    if not placed:
        return ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"anullsrc=r={SR}:cl=stereo",
                "-af", f"atrim=0:{total:.6f}", "-c:a", "pcm_s16le", out]
    n = len(placed)
    fc += ("".join(f"[a{j}]" for j in range(n)) + f"amix=inputs={n}:normalize=0,"
           f"apad=whole_dur={total:.6f},atrim=0:{total:.6f}[a]")
    return ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", *ins, "-filter_complex", fc, "-map", "[a]",
            "-c:a", "pcm_s16le", "-ar", str(SR), out]


def aac_peak_fix(wav, m4a, am, total, write, measure=None, tries=mixdown.TP_RETRIES):
    """The AAC encode can overshoot the true-peak target (a Chinese dub: -1.0 dBTP against -1.5, trial
    7 Dec 2026). Turn the wav down by the excess + 0.2 dB and encode again, at most `tries` times. -> dB taken off."""
    measure = measure or (lambda f: mixdown.ebur128(f, total))
    taken = 0.0
    for _ in range(tries):
        peak = measure(m4a)[1]
        if peak is None or not math.isfinite(peak) or peak <= am["tp_db"]:
            break
        cut = round(peak - am["tp_db"] + 0.2, 2)
        say(f"dub: AAC true peak {peak:.1f} dBTP is over {am['tp_db']}: {cut} dB down and encode again")
        src = wav.with_name(wav.name + ".pre-trim.wav")
        os.replace(wav, src)
        try:
            write(wav, lambda o: [*mixdown.FF, "-i", src, "-af", f"volume=-{cut}dB", "-c:a", "pcm_s24le", o],
                  "dub peak trim")
        except BaseException:
            os.replace(src, wav)
            raise
        src.unlink(missing_ok=True)
        write(m4a, lambda o: [*mixdown.FF, "-i", wav, "-c:a", "aac", "-b:a", mixdown.AAC_RATE, "-movflags",
                              "+faststart", o], "dub m4a")
        taken += cut
    return taken


def render_dub(tl, root, vid, view, key, st, jobs):
    fps, total, od, work = tl["fps"], st["total"], st["od"], st["work"]
    placed = st["placed"]
    work.mkdir(parents=True, exist_ok=True)
    say(f"dub {vid} ({st['lang']}): {len(placed)} take(s) placed, {len(st['unplaced'])} unplaced, "
        f"{len(st['muted'])} clip line(s) muted")
    for p in placed:
        p["fps"] = fps
    take_levels(od, placed)
    segs = dub_segs(st["rsegs"], st["muted"])
    pieces, rebuilt = render_sound(segs, fps, Path(root) / "edit/cut/snd", max(jobs, 4))
    cs = mixdown.clip_sound(pieces, work, keyed_=True)
    cs, _ = mixdown.overlay_sound_keyed(st["ov"], cs, st["cs_key"], work, fps, total)
    vo = work / f"dubvo-{st['vo_key']}.wav"
    mixdown.keyed(vo, lambda o: run(dub_vo_command(placed, total, o), timeout=limit_for(total, 120, 1.0),
                                    label="dub VO track"), f"dub VO track ({len(placed)} takes)")
    pre = mixdown.premix(tl, root, work, cs, vo, total, True, st["mix_key"], st["vo_key"])
    am = tl["audio_master"]
    sr = int(am.get("sample_rate", 48000))
    n = round(cc.total_frames(tl) * sr / fps)
    wav, m4a = od / f"{vid}.wav", od / f"{vid}.m4a"
    def write(out, cmd, label):
        tmp = tmp_name(out)
        try:
            run(cmd(tmp), timeout=limit_for(total, 120, 1.0), label=label)
            os.replace(tmp, out)
        finally:
            tmp.unlink(missing_ok=True)

    exact = f"apad=whole_len={n},atrim=end_sample={n}"
    fix = 0.0
    with heartbeat(f"dub {vid} loudness"):
        pre_lufs = mixdown.ebur128(pre, total)[0]
        silent = not math.isfinite(pre_lufs) or pre_lufs <= MAKEUP_FLOOR_LUFS
        got = pre_lufs
        if silent:
            # nothing audible (no takes placed, everything muted, no music): loudnorm refuses -inf and a make-up
            # gain would run away to absurd values. Written as it is, exact length.
            say(f"dub: the mix measures {pre_lufs} LUFS (silent); no loudness step, no make-up gain")
            write(wav, lambda o: [*mixdown.FF, "-i", pre, "-af", f"aresample={sr},{exact}", "-c:a", "pcm_s24le", o],
                  "dub (silent)")
        else:
            ln = mixdown.loudnorm_filter(pre, am, total)  # the master's 2-pass loudnorm, same target
            say("dub: loudnorm pass 1 measured; pass 2")
            norm = work / "loudnorm.wav"  # written to a temp name, then os.replace (write())
            write(norm, lambda o: [*mixdown.FF, "-i", pre, "-af", f"{ln},aresample={sr},{exact}", "-c:a",
                                   "pcm_s24le", o], "dub loudnorm")
            got = mixdown.ebur128(norm, total)[0]
        if silent:
            pass
        elif not math.isfinite(got) or got <= MAKEUP_FLOOR_LUFS:
            say(f"dub: loudnorm gave {got} LUFS (near silent); no make-up gain")
            os.replace(norm, wav)
        elif abs(am["lufs"] - got) <= 0.5:
            os.replace(norm, wav)
        else:
            # A dub with few takes is mostly music + clip sound: loudnorm cannot reach the target linearly under
            # the true-peak limit (and its dynamic fallback undershoots). Make-up gain + a peak limiter instead.
            # sample-peak limiter, TP_MARGIN_DB + the AAC headroom under the true-peak target (inter-sample overshoot)
            limit = 10 ** ((am["tp_db"] - mixdown.AAC_HEADROOM_DB - TP_MARGIN_DB) / 20)
            fix = am["lufs"] - got
            for _ in range(3):
                write(wav, lambda o: [*mixdown.FF, "-i", norm, "-af",
                                      f"volume={fix:.2f}dB,alimiter=limit={limit:.4f}:level=0:latency=1,{exact}",
                                      "-c:a", "pcm_s24le", o], "dub make-up gain")
                now = mixdown.ebur128(wav, total)[0]
                if not math.isfinite(now) or abs(am["lufs"] - now) <= 0.3:
                    break
                fix += am["lufs"] - now
            say(f"dub: loudnorm gave {got:.1f} LUFS; make-up {fix:+.1f} dB + peak limiter")
        say("dub: AAC")
        write(m4a, lambda o: [*mixdown.FF, "-i", wav, "-c:a", "aac", "-b:a", mixdown.AAC_RATE, "-movflags",
                              "+faststart", o], "dub m4a")
        trim_db = 0.0 if silent else aac_peak_fix(wav, m4a, am, total, write)
    files = {"m4a": m4a, "wav": wav}
    srt = od / f"{vid}.srt"
    text = srt_text(tl, st["lang"])
    if text:
        tmp = tmp_name(srt)
        try:
            tmp.write_text(text, encoding="utf-8")
            os.replace(tmp, srt)
        finally:
            tmp.unlink(missing_ok=True)
        files["srt"] = srt
    else:
        srt.unlink(missing_ok=True)
    keep = {cs.name, vo.name, pre.name}
    for f in work.iterdir():  # older keyed stages of this view
        if f.name not in keep and f.is_file() and not f.name.startswith(".tmp"):
            f.unlink(missing_ok=True)
    lufs, peak = mixdown.ebur128(m4a, total)
    dur = probe_dur(m4a)
    say(f"dub {vid}: {dur:.3f} s (master {total:.3f} s), {lufs} LUFS, true peak {peak} dBTP")
    finite = lambda x: x if isinstance(x, (int, float)) and math.isfinite(x) else None  # noqa: E731 (JSON has no inf)
    extra = {"lang": st["lang"], "lufs": finite(lufs), "true_peak": finite(peak), "makeup_db": round(fix, 2),
             "aac_trim_db": round(trim_db, 2), "dur_s": round(dur, 3), "master_s": round(total, 6), "samples": n,
             "sample_rate": sr,
             "unplaced": st["unplaced"], "muted_items": [s["id"] for s in segs if s.get("vo_line") in st["muted"]],
             "lines": [{"line": p["line"], "start_f": p["start_f"], "late_f": p["late_f"], "speed": p["speed"],
                        "over_f": p["over_f"],
                        "window_f": p["window_f"], "take_f": round(p["len_f"], 2), "level_db": p["level_db"],
                        "file": p["file"]} for p in placed]}
    return files, dur, extra


# ---------- entry ----------

CTA_RE = re.compile(r"\b(subscribe|subscribed|tap like|hit like|like button|follow us|follow for)\b", re.I)


def cta_window(edl, w):
    """A window whose captions ask for a like / subscribe (the film's own mid-video ask) makes a poor Short: its
    hook was "IF YOU LIKE | THIS ONE TAP LIKE" in a trial."""
    t0, t1 = w["timeline"]
    text = " ".join(c.get("en") or c.get("zh") or "" for c in edl.get("captions", [])
                    if float(c.get("z", 0)) > t0 and float(c.get("a", 0)) < t1)
    hook = " ".join(str(h[0]) for h in w.get("hook") or [])
    return bool(CTA_RE.search(text + " " + hook))


def suggest(tl, root):
    import_shorts_mod = import_shorts()
    segs, _, _ = plan_all(tl, root)
    edl = cc.build_edl(tl, segs)
    wins = [w for w in import_shorts_mod.suggest_windows(edl, count=8) if not cta_window(edl, w)][:3]
    for n, w in enumerate(wins, 1):
        w["id"] = f"s{n}"
    for w in wins:  # its "shots" are slot ids; map the window's times back to V1 item ids
        t0, t1 = w["timeline"]
        a = min(edl["shots"], key=lambda s: abs(s["timeline_in"] - t0))
        b = min(edl["shots"], key=lambda s: abs(s["timeline_out"] - t1))
        w["items"] = [a["item"], b["item"]]
    return wins


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def run_view(args, root, tl):
    vid = args.view
    view = view_of(tl, vid)
    kind = view["kind"]
    ranges = st = None
    if kind == "short":
        key, ranges = short_key(tl, root, vid, view)
    else:
        key, st = dub_key(tl, root, vid, view)
    if args.key_only:
        emit({"ok": True, "view": vid, "kind": kind, "key": key})
        return 0
    od = out_dir_for(root, kind, vid)
    clear_stale_work(root)
    with render_lock(od / ".render.lock", f"view {vid}"):
        return _run_view_locked(args, root, tl, vid, view, kind, key, od, ranges, st)


def _run_view_locked(args, root, tl, vid, view, kind, key, od, ranges, st):
    """The render of one view, under its edit/cut/views/<kind>/<id>/.render.lock: a second render of the same view
    (CLI and daemon) waits, then finds the first one's files in render.json (cached)."""
    rj = od / "render.json"
    t0 = time.time()
    old = None
    if rj.exists():
        try:
            old = read_json(rj)
        except ValueError:
            old = None
    if kind == "short":
        want = ["mp4", "preview"] + (["tiktok"] if args.tiktok else [])
    else:
        want = ["m4a", "wav"]
    if old and old.get("key") == key and (kind != "short" or "true_peak" in old) and all(
            k in old.get("files", {}) and (Path(root) / old["files"][k]).exists() for k in want):
        say(f"view {vid}: cached (key {key})")
        emit({"ok": True, "view": vid, "kind": kind, "key": key, "files": old["files"],
              "dur_s": old.get("dur_s"), "cached": True, "took_s": round(time.time() - t0, 1), "rev": old.get("rev")})
        return 0
    if kind == "short":
        files, dur, extra = render_short(tl, root, vid, view, key, ranges, args.tiktok, args.jobs, args.timeline)
    else:
        files, dur, extra = render_dub(tl, root, vid, view, key, st, args.jobs)
    files = {k: rel(root, v) for k, v in files.items()}
    rec = {"key": key, "rev": tl["rev"], "kind": kind, "view": vid, "files": files,
           "built_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "took_s": round(time.time() - t0, 1), **extra}
    write_json(rj, rec)
    emit({"ok": True, "view": vid, "kind": kind, "key": key, "files": files, "dur_s": round(dur, 3),
          "cached": False, "took_s": rec["took_s"], "rev": tl["rev"]})
    return 0


def _sigterm(signum, frame):
    raise SystemExit(143)  # unwinds: subprocess.run kills its ffmpeg, run_short_job kills the cut_short group


def main(args):
    signal.signal(signal.SIGTERM, _sigterm)  # the daemon's / CLI's timeout: stop children instead of orphaning them
    try:
        root = Path(args.root).resolve()
        tl = cc.load_timeline(root, args.timeline)
        if args.suggest_shorts or (not args.key_only and ((tl.get("views") or {}).get(args.view) or {}).get(
                "kind") == "short"):
            import_shorts()  # Pillow check before any work
        if args.suggest_shorts:
            emit({"ok": True, "windows": suggest(tl, root)})
            return 0
        return run_view(args, root, tl)
    except CutError as e:
        emit({"ok": False, "view": getattr(args, "view", None), "error": e.ecode, "message": e.msg})
        return 1
    except Exception as e:  # an ffmpeg retry failure or a bug: still one JSON line for the daemon
        emit({"ok": False, "view": getattr(args, "view", None), "error": "E_RENDER",
              "message": f"{type(e).__name__}: {str(e)[-800:]}"})
        return 1
