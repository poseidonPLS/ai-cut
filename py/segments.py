"""Per-V1-item renders, cached by content hash.

Picture: one video-only ffmpeg segment per item (its source, speed, hold and G1 overlays) at any encode size.
Sound: one PCM piece per item, cut straight from the item's source (gains, speed), exactly the item's own
length in samples. The clip-sound track is the pieces joined (mixdown.clip_sound), so pictures can be rendered
at preview size with no audio while the master's sound stays the same.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from cutlib import atempo_chain, digest, file_sig, fx, gain_filter, run_retry, say, tmp_name, ts

STILL_EXT = {".png", ".jpg", ".jpeg", ".webp"}
TAGS = ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"]
SR = 48000


def bound_loops(inputs, d):
    """Every -loop 1 still input gets -t <d+0.5>: endless looped inputs trigger ffmpeg 9's scheduler deadlock."""
    out, j = [], 0
    while j < len(inputs):
        out.append(inputs[j])
        if inputs[j] == "-loop" and inputs[j + 1] == "1":
            out += ["1", "-t", f"{d + 0.5:.3f}"]
            j += 1
        j += 1
    return out


def source_input(seg):
    """The item's source range as an input (seek rounded down to the microsecond, 6-decimal length)."""
    return ["-ss", ts(seg["a_in"]), "-t", fx(seg["a_out"] - seg["a_in"]), "-i", seg["src"]]


def base_picture(seg, enc):
    """Inputs and filter chain ending in [v0] for the item's own source. Clips and MOGRAPH scenes take the
    same speed (setpts) and hold (tpad clone) steps."""
    W, H, fps = enc["w"], enc["h"], enc["fps"]
    src, hold = seg["src"], seg["hold"]
    if seg["kind"] == "GAP":  # a hole in V1: black (G1 overlays still composited on top)
        return (["-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r={fps}:d={seg['nf'] / fps + 0.5:.3f}"],
                f"[0:v]fps={fps},setsar=1[v0]")
    held = f",tpad=stop_mode=clone:stop_duration={hold + 0.1:.2f}" if hold > 0.01 else ""
    speed = f"setpts=(PTS-STARTPTS)/{seg['speed']}"
    if seg["kind"] == "MOGRAPH":
        vf = (f"color=c=black:s={W}x{H}:r={fps}[bk];[0:v]{speed},fps={fps},scale={W}:{H},"
              f"format=yuva420p,setsar=1[sc];[bk][sc]overlay=shortest=1,setsar=1{held}[v0]")
        return source_input(seg), vf
    if Path(src).suffix.lower() in STILL_EXT:
        inputs = ["-loop", "1", "-framerate", str(fps), "-i", src]
        return inputs, (f"[0:v]fps={fps},scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},"
                        f"setsar=1[v0]")
    vf = (f"[0:v]{speed},fps={fps},scale={W}:{H}:force_original_aspect_ratio=increase,"
          f"crop={W}:{H},setsar=1{held}[v0]")
    return source_input(seg), vf


def at_expr(at, fps):
    """setpts offset for an overlay that starts `at` seconds into its segment. By whole frames: ffmpeg truncates the
    new PTS, so 0.958333 s at 24 fps (22.99999 frames) landed a frame early (a title card). The
    quarter-frame guard keeps the exact frame count under truncation or rounding. An overlay at the start keeps the
    old text (so nothing already compiled is rebuilt)."""
    n = round(at * fps)
    if n == 0:
        return f"{fx(at)}/TB"
    return f"({n}+0.25)/(FR*TB)"


def overlay_chain(seg, enc, k):
    """G1 overlays that touch this item, composited in timeline order; returns inputs, filter text, last label.
    Each overlay is scaled to the encode size (made at 1920x1080, it lands the same at 640x360) and stops
    exactly after its own frame count (no tail past its end)."""
    W, H, fps = enc["w"], enc["h"], enc["fps"]
    inputs, fc, last = [], "", "v0"
    for ov in seg["overlays"]:
        if ov.get("still"):  # bound_loops adds the -t
            inputs += ["-loop", "1", "-framerate", str(fps), "-i", ov["file"]]
        else:
            inputs += ["-ss", ts(ov["src_in"]), "-t", fx(ov["len"] + 0.5), "-i", ov["file"]]
        size = (f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},setsar=1" if ov.get("fill")
                else f"scale={W}:{H}")  # fill: an insert clip covers the frame; a graphic is scaled to it (key unchanged)
        fc += (f";[{k}:v]fps={fps},trim=end_frame={ov['nf']},format=yuva420p,{size},format=yuva420p,"
               f"setpts=PTS-STARTPTS+{at_expr(ov['at'], fps)}[m{k}]"
               f";[{last}][m{k}]overlay=eof_action=pass:format=auto[vm{k}]")
        last, k = f"vm{k}", k + 1
    return inputs, fc, last, k


def seg_graph(seg, enc):
    """Inputs and filter graph of an item's picture (source, speed, hold, overlays), ending in [v1]."""
    inputs, fc = base_picture(seg, enc)
    ov_in, ov_fc, last, _ = overlay_chain(seg, enc, 1)
    nf = seg["nf"]
    pad = 60 if nf / enc["fps"] < 59 else int(nf / enc["fps"]) + 2
    inputs = bound_loops(inputs + ov_in, nf / enc["fps"])
    fc += ov_fc + f";[{last}]tpad=stop_mode=clone:stop_duration={pad}[v1]"
    return inputs, fc


def seg_command(seg, enc, out):
    """Video-only segment, bounded by frame count (never by a rounded -t). enc["extra"] (optional) adds encoder
    options after -crf (the preview's GOP/profile settings); without it the command is the compiler's."""
    inputs, fc = seg_graph(seg, enc)
    return ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", *inputs, "-filter_complex", fc,
            "-map", "[v1]", "-frames:v", str(seg["nf"]),
            "-c:v", "libx264", "-preset", enc["preset"], "-crf", str(enc["crf"]), *enc.get("extra", []),
            "-pix_fmt", "yuv420p", "-r", str(enc["fps"]), *TAGS, "-an", str(out)]


def seg_key(seg, enc):
    """Everything that changes this segment's pixels: the command itself and every input file's identity."""
    cmd = seg_command(seg, enc, "OUT")
    files = ([seg["src"]] if seg["src"] else []) + [ov["file"] for ov in seg["overlays"]]
    return digest([cmd, [file_sig(f) for f in files]])


def samples(seg, fps):
    """(content, total) sample counts. total is exactly the item's frames; content is where the sound is cut
    before padding: the legacy 3-decimal length when that is shorter (old cut reproduced), else total."""
    total = round(seg["nf"] * SR / fps)
    return min(round(seg["d"] * SR), total), total


def sound_command(seg, fps, out):
    """One PCM piece: the item's clip sound (legacy gains, then atempo) cut to exactly its own length."""
    content, total = samples(seg, fps)
    if not seg["has_audio"]:
        return ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-f", "lavfi", "-i", f"anullsrc=r={SR}:cl=stereo",
                "-af", f"atrim=end_sample={total}", "-c:a", "pcm_s16le", "-ar", str(SR), "-ac", "2", str(out)]
    gain = "" if seg["enabled"] and seg["gain"] == 1 else f",volume={seg['gain'] if seg['enabled'] else 0:g}"
    tempo = "," + atempo_chain(seg["speed"]) if seg["speed"] != 1 else ""
    gp = gain_filter(seg.get("gain_pts"), fps, 0.0, f"V1 item {seg['id']} audio")
    gp = f"asetpts=N/{SR}/TB,{gp}," if gp else ""  # volume shape on the item's own (timeline) clock
    fade = ""  # U3 fades on the item's own (timeline) clock, after speed
    if seg.get("fade_in_f"):
        fade += f"afade=t=in:d={seg['fade_in_f'] / fps:g},"
    if seg.get("fade_out_f"):
        fo = min(seg["fade_out_f"], seg["nf"]) / fps
        fade += f"afade=t=out:st={seg['nf'] / fps - fo:.6f}:d={fo:g},"
    af = (f"[0:a]asetpts=PTS-STARTPTS{gain}{tempo},aresample={SR},aformat=channel_layouts=stereo,"
          f"{gp}{fade}apad,atrim=end_sample={content},apad,atrim=end_sample={total}[a]")
    return ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", *source_input(seg), "-filter_complex", af,
            "-map", "[a]", "-c:a", "pcm_s16le", "-ar", str(SR), "-ac", "2", str(out)]


def sound_key(seg, fps):
    return digest([sound_command(seg, fps, "OUT"), file_sig(seg["src"])])


def _render(todo, jobs, label, build, limit):
    done = [0]

    def work(job):
        # Old renders of this item are left for prune (another process may be reading them). Outputs are named
        # by content key, so two processes writing the same file write the same bytes.
        seg, out = job
        tmp = tmp_name(out)  # per process and call: a preview and a compile may overlap
        try:
            run_retry(build(seg, tmp), limit=limit(seg))
            tmp.replace(out)
        finally:
            tmp.unlink(missing_ok=True)
        done[0] += 1
        say(f"  {label} {done[0]}/{len(todo)} {seg['id']} {seg['slot']} ({seg['kind']}, {seg['nf']} f)")

    with ThreadPoolExecutor(max_workers=jobs) as ex:
        list(ex.map(work, todo))


def seg_path(seg, enc, seg_dir):
    """Cache path of an item's segment: <item id>-<content key>.mov."""
    return seg_dir / f"{seg['id']}-{seg_key(seg, enc)}.mov"


def render_all(segs, enc, seg_dir, jobs):
    """Render missing video segments in parallel; returns (paths in order, number rebuilt)."""
    seg_dir.mkdir(parents=True, exist_ok=True)
    todo, paths = [], []
    for seg in segs:
        out = seg_path(seg, enc, seg_dir)
        paths.append(out)
        if not out.exists():
            todo.append((seg, out))
    say(f"segments {enc['w']}x{enc['h']}: {len(segs) - len(todo)} cached, {len(todo)} to render (jobs {jobs})")
    _render(todo, jobs, "segment", lambda s, o: seg_command(s, enc, o), lambda s: 45 + 6 * s["nf"] / enc["fps"])
    return paths, len(todo)


def sound_pieces(segs, fps, snd_dir):
    """[(path, samples)] of every item's clip-sound piece, in order (nothing rendered)."""
    return [(snd_dir / f"{seg['id']}-{sound_key(seg, fps)}.wav", samples(seg, fps)[1]) for seg in segs]


def render_sound(segs, fps, snd_dir, jobs):
    """Render missing clip-sound pieces; returns ([(path, samples)] in order, number rebuilt)."""
    snd_dir.mkdir(parents=True, exist_ok=True)
    pieces = sound_pieces(segs, fps, snd_dir)
    todo = [(seg, p) for seg, (p, _) in zip(segs, pieces) if not p.exists()]
    say(f"sound pieces: {len(segs) - len(todo)} cached, {len(todo)} to render")
    _render(todo, max(jobs, 4), "sound", lambda s, o: sound_command(s, fps, o), lambda s: 30 + s["nf"] / fps)
    return pieces, len(todo)
