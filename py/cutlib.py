"""Shared helpers for the ai-cut Python side: logging, ffmpeg runs, probing, frame math, timeline access."""
import contextlib
import fcntl
import hashlib
import json
import math
import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

T0 = time.time()


def say(msg):
    print(f"[{time.time() - T0:6.1f}s] {msg}", flush=True)


class CutError(SystemExit):
    """die(): exits with code 1 when uncaught (SystemExit); callers such as preview.py catch it for the message
    and its error code in .ecode (E_FAILED, or E_PATH / E_INVALID / E_TIMEOUT for the subclasses below; not
    .code, which SystemExit uses for the exit status)."""
    ecode = "E_FAILED"

    def __init__(self, msg):
        super().__init__(1)
        self.msg = msg


class PathRefused(CutError):
    ecode = "E_PATH"


class BadValue(CutError):
    ecode = "E_INVALID"


class CutTimeout(CutError):
    ecode = "E_TIMEOUT"


def die(msg, kind=CutError):
    print(f"error: {msg}", file=sys.stderr, flush=True)
    raise kind(msg)


# ---------- untrusted paths and ids ----------

ALLOW_LINKS = [False]  # --allow-links: symlinks inside the episode may point outside it (scratch test episodes)
ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")


def check_id(value, what):
    """Ids that end up in output file names (slot, candidate, item, VO line)."""
    if not isinstance(value, str) or not ID_RE.match(value) or value in (".", ".."):
        die(f"{what} {value!r} is not a valid id (letters, digits, . _ -, 1-80 chars)", BadValue)
    return value


def is_inside(path, base):
    """True when path (resolved) is base or below it (resolved). No file needs to exist."""
    p, b = os.path.realpath(path), os.path.realpath(base)
    return p == b or p.startswith(b.rstrip(os.sep) + os.sep)


def episode_path(root, rel, what="file", allow_links=None):
    """The one way to open a file named by the timeline. rel must be relative, without '..', and resolve inside
    the episode root. A symlink inside the episode that points outside it is refused unless allow_links (or
    --allow-links). Returns root / rel exactly as before (cache keys use that string)."""
    allow = ALLOW_LINKS[0] if allow_links is None else allow_links
    if not isinstance(rel, str) or not rel or "\x00" in rel:
        die(f"{what}: empty or invalid path {rel!r}", PathRefused)
    if os.path.isabs(rel):
        die(f"{what}: absolute path refused: {rel!r} (paths are relative to the episode root)", PathRefused)
    if ".." in Path(rel).parts or ".." in rel.replace("\\", "/").split("/"):
        die(f"{what}: '..' refused in {rel!r}", PathRefused)
    base = os.path.realpath(root)
    lex = os.path.normpath(os.path.join(base, rel))
    if not lex.startswith(base + os.sep):
        die(f"{what}: {rel!r} is outside the episode", PathRefused)
    real = os.path.realpath(lex)
    if not real.startswith(base + os.sep):
        if not allow:
            die(f"{what}: {rel!r} resolves outside the episode (symlink to {real}); refused without --allow-links",
                PathRefused)
    return Path(root) / rel


# ---------- running ffmpeg ----------

def limit_for(seconds, base=60.0, per=3.0):
    """A finite timeout for a job on <seconds> of media."""
    return base + per * max(0.0, float(seconds))


def run(cmd, timeout=300, label=None):
    """Run a command under a finite timeout; exit with its stderr tail on failure. On timeout the child is killed
    (subprocess.run kills it) and the stage fails with E_TIMEOUT."""
    try:
        r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        print(" ".join(map(str, cmd))[:800], file=sys.stderr)
        die(f"{label or Path(str(cmd[0])).name} timed out after {timeout:.0f} s (killed)", CutTimeout)
    if r.returncode:
        print(" ".join(map(str, cmd))[:800], file=sys.stderr)
        die(r.stderr[-1500:])
    return r


def run_retry(cmd, limit, tries=4):
    """ffmpeg 9.0.2 deadlocks now and then (0% CPU, threads in cond_wait): retry under a timeout (the stalled
    child is killed each time)."""
    for k in range(tries):
        try:
            r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, timeout=limit)
        except subprocess.TimeoutExpired:
            say(f"  ffmpeg stalled ({limit:.0f}s, killed), retry {k + 1}/{tries - 1}")
            continue
        if r.returncode == 0:
            return r
        raise RuntimeError(r.stderr[-1500:])
    raise RuntimeError(f"ffmpeg timed out {tries} times ({limit:.0f} s each, killed)")


def tmp_name(path):
    """A temp file next to path, unique per process and call (pid + random), same suffix."""
    path = Path(path)
    return path.with_name(f".tmp{os.getpid()}-{secrets.token_hex(4)}-{path.name}")


def probe_streams(path):
    """(duration seconds, has_audio) of a media file."""
    r = run(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", path],
            timeout=60)
    j = json.loads(r.stdout)
    dur = float(j["format"].get("duration") or 0)
    return dur, any(s["codec_type"] == "audio" for s in j.get("streams", []))


class Prober:
    """probe_streams with a small on-disk cache keyed by file identity (path, size, mtime)."""

    def __init__(self, cache_path=None):
        self.path = Path(cache_path) if cache_path else None
        self.data = {}
        if self.path and self.path.exists():
            try:
                self.data = read_json(self.path)
            except ValueError:
                self.data = {}
        self.dirty = False

    def get(self, path):
        k = digest(file_sig(path))
        if k not in self.data:
            self.data[k] = list(probe_streams(path))
            self.dirty = True
        return tuple(self.data[k])

    def save(self):
        if self.path and self.dirty:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            write_json(self.path, self.data)
            self.dirty = False


def video_duration(path):
    r = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=duration",
             "-of", "csv=p=0", path], timeout=60)
    return float(r.stdout.strip())


def file_sig(path):
    """Identity of an input file for cache keys: path, size, mtime (ns). An empty path (gap: no file) is None."""
    if not str(path):
        return None
    st = Path(path).stat()
    return [str(path), st.st_size, st.st_mtime_ns]


def canon(x):
    """Whole floats as ints, so a view key does not change when the timeline is re-saved by node (the importer
    writes -14.0 and 1.0, JSON.stringify writes -14 and 1; trial 7 Dec 2026: any edit made every Short stale)."""
    if isinstance(x, float) and x.is_integer():
        return int(x)
    if isinstance(x, dict):
        return {k: canon(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [canon(v) for v in x]
    return x


def digest(obj, n=12):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:n]


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


_HELD_LOCKS = {}  # real lock path -> [open file, depth]: render_lock is re-entrant inside one process


@contextlib.contextmanager
def render_lock(path, label, every=15.0):
    """An exclusive flock on `path` (made if missing) for one render stage: a CLI compile and a daemon render of the
    same episode never write the same cache files at once. Re-entrant in one process (ensure_master inside a view
    render). A second process waits, with a progress line every `every` seconds; it never fails for the wait. The
    kernel drops the lock if the holder dies."""
    key = os.path.realpath(path)
    held = _HELD_LOCKS.get(key)
    if held is not None:
        held[1] += 1
        try:
            yield
        finally:
            held[1] -= 1
        return
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    f = open(path, "a")
    try:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            t0 = last = time.time()
            say(f"{label}: waiting for another render of this episode to finish ({Path(path).name})")
            while True:
                time.sleep(0.25)
                try:
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.time() - last >= every:
                        last = time.time()
                        say(f"{label}: still waiting ({last - t0:.0f} s)")
            say(f"{label}: the other render finished after {time.time() - t0:.0f} s; going on")
        _HELD_LOCKS[key] = [f, 1]
        try:
            yield
        finally:
            _HELD_LOCKS.pop(key, None)
            fcntl.flock(f, fcntl.LOCK_UN)
    finally:
        f.close()


def write_json(path, obj):
    """Atomic write (per-process temp file + rename)."""
    path = Path(path)
    tmp = tmp_name(path)
    try:
        tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def ts(x):
    """A seek time for ffmpeg, rounded DOWN to the microsecond, so a frame that starts exactly at a frame
    boundary (1/30 s = 0.0333...) is never skipped by an accurate seek. Legacy 3-decimal floats print unchanged."""
    return f"{math.floor(x * 1e6 + 1e-3) / 1e6:.6f}"


def fx(x):
    """A duration or offset for ffmpeg, 6 decimals (3 decimals can lose a frame: 10 f at 30 fps = 0.3333 s)."""
    return f"{x:.6f}"


def atempo_chain(speed):
    """atempo filters for any speed: each stage must stay inside 0.5..2.0, so chain them."""
    stages, s = [], float(speed)
    while s > 2.0:
        stages.append(2.0)
        s /= 2.0
    while s < 0.5:
        stages.append(0.5)
        s /= 0.5
    stages.append(s)
    return ",".join(f"atempo={x:g}" if x in (0.5, 2.0) else f"atempo={x}" for x in stages)


GAIN_PTS_MAX = 64


def check_gain_pts(pts, what):
    """gain_pts = [[frame from the item's start, dB], ...]: whole frames (an int, or a float with no fraction) >= 0
    and strictly rising, so two points are at least a frame apart (the volume expression divides by their distance);
    dB in -60..12; at most 64 points."""
    if pts is None or pts == []:
        return []
    if not isinstance(pts, list) or len(pts) > GAIN_PTS_MAX:
        die(f"{what}: gain_pts must be a list of at most {GAIN_PTS_MAX} [frame, dB] points", BadValue)
    out, last = [], None
    for p in pts:
        ok = isinstance(p, (list, tuple)) and len(p) == 2 and all(
            isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in p)
        ok = ok and (isinstance(p[0], int) or float(p[0]).is_integer())
        if not ok or p[0] < 0 or not -60 <= p[1] <= 12 or (last is not None and p[0] <= last):
            die(f"{what}: bad gain point {p!r} (whole frames >= 0 and strictly rising, dB in -60..12)", BadValue)
        last = int(p[0])
        out.append([int(p[0]), p[1]])
    return out


def gain_filter(pts, fps, offset_s=0.0, what="gain_pts"):
    """The volume filter text for a gain_pts shape ("" for none): linear in dB between points, flat outside,
    evaluated per audio frame. t of the filter's input = item time - offset_s (the item's own start is t=0
    unless the input was cut later, e.g. a preview window that starts inside the item)."""
    pts = check_gain_pts(pts, what)
    if not pts:
        return ""
    T = f"(t+{offset_s:.6f})" if offset_s else "t"
    ts = [(f / fps, db) for f, db in pts]
    expr = f"{ts[-1][1]:g}"
    for (t0, d0), (t1, d1) in reversed(list(zip(ts, ts[1:]))):
        expr = f"if(lt({T},{t1:.6f}),{d0:g}+({d1 - d0:g})*({T}-{t0:.6f})/{t1 - t0:.6f},{expr})"
    expr = f"if(lt({T},{ts[0][0]:.6f}),{ts[0][1]:g},{expr})"
    return f"volume='pow(10,({expr})/20)':eval=frame"


VO_EDGE_FADE_F = 2  # frames of fade at a narration edge that was trimmed or bladed (a cut mid-sound would click)


def vo_cut(it, fps):
    """A narration item's range in its line file and the fades its cut edges need: (src_in_s, edge_in_s, edge_out_s).
    in_f / out_f are frames into the WAV (absent = the file's start / natural end, no edge fade)."""
    e = VO_EDGE_FADE_F / fps
    return (it.get("in_f") or 0) / fps, (e if it.get("in_f") else 0.0), (e if "out_f" in it else 0.0)


def vo_file(tl, root, line_id):
    """The VO file for a line: candidates[active].file when a candidate is active, else the line's wav."""
    ln = (tl.get("vo_lines") or {}).get(line_id)
    if ln is None:
        die(f"VO line {line_id!r} is used on A_VO but missing from vo_lines")
    act = ln.get("active")
    if act:
        cand = (ln.get("candidates") or {}).get(act)
        if cand is None:
            die(f"VO line {line_id!r}: active candidate {act!r} is not in its candidates")
        f = cand.get("file")
        where = f"candidate {act!r}"
    else:
        f = ln.get("wav")
        where = "wav"
    if not f:
        die(f"VO line {line_id!r} has no file ({where} is empty)")
    p = episode_path(root, f, f"VO line {line_id!r} {where}")
    if not p.exists():
        die(f"VO line {line_id!r}: {where} file not found: {p}")
    return p


def secs(frames, fps, legacy=None):
    """Seconds for a frame value. A legacy float is used only while it still rounds to the same frame,
    so the old cut is reproduced exactly until an edit moves the item, then frames win."""
    if legacy is not None and round(legacy * fps) == frames:
        return legacy
    return frames / fps


DRAFT_MAX = (640, 360)


def refuse_drafts(tl, segs, size=None):
    """A compile larger than a draft (640x360) in either dimension never plays a draft graphic (P3): name the slot and
    the command that fixes it. size = the output size [w, h] (default: the timeline's)."""
    w, h = size or tl["size"]
    if w <= DRAFT_MAX[0] and h <= DRAFT_MAX[1]:
        return
    drafts = []
    for seg in segs:
        cand = ((tl["slots"].get(seg["slot"]) or {}).get("candidates") or {}).get(seg["cand"]) or {}
        if (cand.get("provenance") or {}).get("draft") is True:
            drafts.append((seg["slot"], seg["cand"]))
    if drafts:
        names = ", ".join(f"{s} (take {c})" for s, c in drafts)
        fix = " && ".join(f"ai-cut gfx finalize {s}" for s, _ in dict.fromkeys(drafts))
        die(f"draft graphic take(s) in the cut: {names}. A full-size compile needs final bakes: {fix} "
            f"(or compile with --size 640x360 for a preview)", BadValue)


def track(tl, tid):
    return next((t for t in tl["tracks"] if t["id"] == tid), {"id": tid, "items": []})


def item_seconds(item, fps):
    """Start, duration and end in seconds for a track item, honouring consistent legacy floats."""
    lg = item.get("legacy") or {}
    s0 = secs(item["start_f"], fps, lg.get("start"))
    d = secs(item["dur_f"], fps, lg.get("dur"))
    return s0, d, s0 + d


def sound_on(tl, t):
    """U3: does track t make sound? Not muted, and when any track is soloed, only the soloed ones (flags are true or absent)."""
    if t.get("mute"):
        return False
    return bool(t.get("solo")) or not any(x.get("solo") for x in tl["tracks"])


def live_items(tl, tid, sound=False):
    """A track's items with the disabled ones (enabled: false) left out; sound=True: [] when the track is silent
    (muted, or another track is soloed). An untouched timeline gets its own item list back."""
    t = track(tl, tid)
    if sound and not sound_on(tl, t):
        return []
    return [i for i in t["items"] if i.get("enabled") is not False]
