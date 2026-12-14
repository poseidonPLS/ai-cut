"""Vertical Shorts (1080x1920) cut from a finished master, plus suggested 35-60 s windows. Used by py/views.py
(`ai-cut view suggest` and `ai-cut compile --view <short id>`); it never reads the timeline itself.

Look: the 16:9 master sits in the middle over a blurred, darkened copy of itself; hook lines on top, captions below,
an end card (spec["end"] lines, optional call-to-action pill spec["cta"]) for END_SEC after the last piece.
Needs Pillow. Fonts: AI_CUT_FONT_BLACK / AI_CUT_FONT_BOLD / AI_CUT_FONT_CJK, else the first one found in FONT_CANDIDATES,
else Pillow's built-in font.
"""
import os
import subprocess
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError as e:  # only Shorts need it
    raise SystemExit("Shorts need Pillow: python3 -m pip install Pillow") from e

FONT_CANDIDATES = {
    "black": ["/System/Library/Fonts/Supplemental/Arial Black.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
              "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf", "C:/Windows/Fonts/ariblk.ttf"],
    "bold": ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
             "/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf", "C:/Windows/Fonts/arialbd.ttf"],
    "cjk": ["/System/Library/Fonts/STHeiti Medium.ttc", "/System/Library/Fonts/PingFang.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", "/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc"],
}


def _font_path(kind):
    env = os.environ.get(f"AI_CUT_FONT_{kind.upper()}")
    if env:
        return env
    return next((p for p in FONT_CANDIDATES[kind] if Path(p).exists()), None)


BLACK, BOLD, ZH_FONT = _font_path("black"), _font_path("bold"), _font_path("cjk")
YELLOW, WHITE, INK, RED, CYAN = (255, 214, 64), (255, 255, 255), (12, 12, 14), (240, 52, 40), (99, 242, 255)
W, H, FG_Y, CAP_Y, END_SEC = 1080, 1920, 580, 1200, 3.5
FADE = 0.04
LANG = None  # set by cut_short from spec["lang"]; "zh*" = CJK font and Chinese captions
CTA = "SUBSCRIBE FOR MORE"  # spec["cta"] replaces it; "" = no pill
CTA_ZH = "订阅看更多"


def is_zh():
    return bool(LANG) and LANG.split("-")[0] in ("zh", "yue")


def font(path, size):
    """The display font, or the CJK one for Chinese Shorts (Latin fonts draw empty boxes for CJK)."""
    p = ZH_FONT if is_zh() and ZH_FONT else path
    if p:
        return ImageFont.truetype(p, size)
    return ImageFont.load_default(size=size)


def cap_text(c):
    return (c.get(LANG) if LANG else None) or c.get("en") or c.get("zh") or ""


def clean_text(s):
    """Em and en dashes become plain " - " (they render badly in heavy display fonts)."""
    return s.replace("\u2014", " - ").replace("\u2013", " - ").strip()


def pick_hook_lines(captions):
    """Build 2-3 punchy uppercase hook lines from leading captions in a window."""
    raw = " ".join(clean_text(c.get("en") or c.get("zh") or "") for c in captions[:2]).strip()
    words = [w.strip(",.;:") for w in raw.split() if w.strip(",.;:")][:7]
    if len(words) < 3:
        return [("THE MOMENT", WHITE), ("EVERYTHING CHANGED", YELLOW)]
    mid = max(2, len(words) // 2)
    return [
        (" ".join(words[:mid]).upper(), WHITE),
        (" ".join(words[mid:]).upper(), YELLOW),
    ]


def suggest_windows(edl_data, count=3):
    """Find top non-overlapping 35-60s contiguous shot windows with zero GAP/PENDING shots."""
    shots = edl_data.get("shots", [])
    caps = edl_data.get("captions", [])
    candidates = []
    n = len(shots)
    for i in range(n):
        t0 = float(shots[i].get("timeline_in", 0.0))
        valid = True
        for j in range(i, n):
            med = str(shots[j].get("medium", "")).upper()
            sk = str(shots[j].get("source_kind", "")).upper()
            if med == "GAP" or "PENDING" in sk or "GAP" in sk:
                valid = False
                break
            t1 = float(shots[j].get("timeline_out", 0.0))
            dur = t1 - t0
            if dur > 60.0:
                break
            if dur >= 35.0:
                win_caps = [c for c in caps if float(c.get("z", 0)) > t0 and float(c.get("a", 0)) < t1]
                # Score rewards dense captions, diverse mediums, and sweet-spot ~48s length
                meds = {str(shots[k].get("medium", "")) for k in range(i, j + 1)}
                score = len(win_caps) * 2.5 + len(meds) * 4.0 - abs(dur - 48.0) * 0.25
                candidates.append((score, i, j, t0, t1, win_caps))
        if not valid:
            continue

    candidates.sort(key=lambda x: -x[0])
    chosen, used_ranges = [], []
    for score, i, j, t0, t1, win_caps in candidates:
        if any(not (t1 <= u0 or t0 >= u1) for u0, u1 in used_ranges):
            continue
        used_ranges.append((t0, t1))
        idx = len(chosen) + 1
        chosen.append({
            "id": f"s{idx}",
            "shots": [shots[i]["id"], shots[j]["id"]],
            "timeline": [round(t0, 2), round(t1, 2)],
            "duration": round(t1 - t0, 2),
            "hook": [[txt, "YELLOW" if col == YELLOW else "WHITE"] for txt, col in pick_hook_lines(win_caps)],
            "end": [["FULL EPISODE", "WHITE"], ["WATCH NOW ON THE CHANNEL", "YELLOW"]],
        })
        if len(chosen) >= count:
            break
    return chosen


def color_of(val):
    if isinstance(val, (list, tuple)) and len(val) == 3:
        return tuple(val)
    return {"YELLOW": YELLOW, "WHITE": WHITE, "CYAN": CYAN, "RED": RED}.get(str(val).upper(), WHITE)


def render_hook_png(eyebrow, lines, path):
    im = Image.new("RGBA", (W, FG_Y), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    f_small = font(BOLD, 34)
    eb = clean_text(eyebrow) if is_zh() else clean_text(eyebrow).upper()
    d.text(((W - d.textlength(eb, font=f_small)) / 2, 110), eb, font=f_small, fill=CYAN)
    y = 175
    for text, col in lines:
        txt = clean_text(str(text))
        size = 96
        while font(BLACK, size).getlength(txt) > W - 90 and size > 42:
            size -= 2
        f = font(BLACK, size)
        w = d.textlength(txt, font=f)
        d.text(((W - w) / 2, y), txt, font=f, fill=color_of(col), stroke_width=max(6, size // 13), stroke_fill=INK)
        y += int(size * 1.14)
    im.save(path)


def render_end_png(lines, path):
    im = Image.new("RGBA", (W, H), (4, 10, 16, 215))
    d = ImageDraw.Draw(im)
    y = 560
    for text, col in lines:
        txt = clean_text(str(text))
        size = 100
        while font(BLACK, size).getlength(txt) > W - 100 and size > 46:
            size -= 2
        f = font(BLACK, size)
        w = d.textlength(txt, font=f)
        d.text(((W - w) / 2, y), txt, font=f, fill=color_of(col), stroke_width=max(6, size // 13), stroke_fill=INK)
        y += int(size * 1.15)
    cta = CTA_ZH if is_zh() else CTA
    if cta:
        y += 60
        f = font(BLACK, 60)
        w = d.textlength(cta, font=f)
        d.rounded_rectangle(((W - w) / 2 - 40, y - 18, (W + w) / 2 + 40, y + 92), 55, fill=RED)
        d.text(((W - w) / 2, y), cta, font=f, fill=WHITE)
    im.save(path)


def render_caption_png(text, path):
    f = font(BLACK, 60)
    if is_zh():  # no spaces to break on: even lines of at most 13 characters
        import re as _re
        t = clean_text(text).replace(" ", "").rstrip("。")
        parts = [p for p in _re.split(r"(?<=[，、；：！？。,;:!?])", t) if p]  # break after punctuation, never before
        zl = []
        for p in parts:
            while len(p) > 13:  # a phrase too long for one line: even halves
                cut = -(-len(p) // -(-len(p) // 13))
                zl.append(p[:cut]); p = p[cut:]
            if zl and len(zl[-1]) + len(p) <= 13:
                zl[-1] += p
            else:
                zl.append(p)
        zl = [z.rstrip("，、；：,;:") for z in zl] or [""]
        im = Image.new("RGBA", (W, 88 * len(zl) + 20), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        for j, t2 in enumerate(zl):
            d.text(((W - d.textlength(t2, font=f)) / 2, 10 + 88 * j), t2, font=f, fill=WHITE, stroke_width=6, stroke_fill=INK)
        im.save(path)
        return
    words = clean_text(text).split()
    lines, cur = [], []
    for w in words:
        if len(" ".join(cur + [w])) > 24 and cur:
            lines.append(cur)
            cur = [w]
        else:
            cur.append(w)
    if cur:
        lines.append(cur)
    im = Image.new("RGBA", (W, 88 * max(1, len(lines)) + 20), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    for j, ln in enumerate(lines):
        t = " ".join(ln)
        d.text(((W - d.textlength(t, font=f)) / 2, 10 + 88 * j), t, font=f, fill=WHITE, stroke_width=6, stroke_fill=INK)
    im.save(path)


def resolve_ranges(spec, edl_data):
    """Map spec `pieces` or `[start_shot_id, end_shot_id]` to timeline (start, end) ranges."""
    by_id = {s["id"]: s for s in edl_data.get("shots", [])}
    if "pieces" in spec:
        ranges = []
        for p in spec["pieces"]:
            a, b = p
            t0 = float(a) if isinstance(a, (int, float)) else float(by_id[a]["timeline_in"])
            t1 = float(b) if isinstance(b, (int, float)) else float(by_id[b]["timeline_out"])
            ranges.append((t0, t1))
        return ranges
    a_id, b_id = spec["shots"]
    return [(float(by_id[a_id]["timeline_in"]), float(by_id[b_id]["timeline_out"]))]


def cut_short(root_p, edl_data, title, spec, src_video, strip_captions, tiktok):
    global LANG, CTA, CTA_ZH
    LANG = spec.get("lang")
    CTA = spec.get("cta", CTA)
    CTA_ZH = spec.get("cta", CTA_ZH)
    sid = spec["id"]
    out = root_p / "shorts" / sid
    out.mkdir(parents=True, exist_ok=True)
    ranges = resolve_ranges(spec, edl_data)
    dur = sum(b - a for a, b in ranges)
    eyebrow = spec.get("eyebrow") or clean_text(title)
    render_hook_png(eyebrow, spec.get("hook", []), out / "hook.png")
    render_end_png(spec.get("end", [["FULL EPISODE", "WHITE"], ["ON THE CHANNEL", "YELLOW"]]), out / "end.png")

    caps, off = [], 0.0
    for a, b in ranges:
        for c in edl_data.get("captions", []):
            st, en = float(c.get("a", 0)), float(c.get("z", 0))
            txt = cap_text(c)
            if txt and en > a and st < b:
                caps.append((txt, max(st, a) - a + off, min(en, b) - a + off))
        off += b - a
    for k, (txt, _, _) in enumerate(caps):
        render_caption_png(txt, out / f"cap{k:04d}.png")

    crop_src = "crop=iw:ih*0.852:0:0," if strip_captions else ""  # drop a burned-in caption band at the bottom
    fg_y = FG_Y + (22 if strip_captions else 0)
    inputs = []
    for a, b in ranges:
        inputs += ["-ss", f"{a:.3f}", "-t", f"{b - a:.3f}", "-i", str(src_video)]
    n = len(ranges)
    # stills loop at 30 fps: a one-frame PNG input can stop feeding overlay a few seconds in (hook, captions and end
    # card vanished ~4 s into some Shorts); the -t on the output bounds the loops
    still = ["-loop", "1", "-framerate", "30", "-t", f"{dur + END_SEC + 1:.3f}", "-i"]
    inputs += [*still, str(out / "hook.png"), *still, str(out / "end.png")]
    for k in range(len(caps)):
        inputs += [*still, str(out / f"cap{k:04d}.png")]

    fc = [f"[{i}:a]afade=t=in:d={FADE},afade=t=out:st={ranges[i][1] - ranges[i][0] - FADE:.3f}:d={FADE}[a{i}]" for i in range(n)]
    fc.append("".join(f"[{i}:v][a{i}]" for i in range(n)) + f"concat=n={n}:v=1:a=1[cv][ca]")
    fc += [
        f"[cv]{crop_src}tpad=stop_mode=clone:stop_duration={END_SEC},split[v1][v2]",
        f"[v1]scale=-2:{H},crop={W}:{H},boxblur=28:2,eq=brightness=-0.22:saturation=0.8[bg]",
        f"[v2]scale={W}:-2[fg]",
        f"[bg][fg]overlay=0:{fg_y}[s0]",
        f"[s0][{n}:v]overlay=0:0:enable='lt(t,{dur:.3f})'[s1]",
    ]
    last = "s1"
    for k, (_, st, en) in enumerate(caps):
        fc.append(f"[{last}][{n + 2 + k}:v]overlay=0:{CAP_Y}:enable='between(t,{st:.3f},{en:.3f})'[c{k}]")
        last = f"c{k}"
    fc.append(f"[{last}][{n + 1}:v]overlay=0:0:enable='gte(t,{dur:.3f})',format=yuv420p[v]")
    fc.append(f"[ca]apad=pad_dur={END_SEC},afade=t=out:st={dur + END_SEC - 0.8:.3f}:d=0.8,loudnorm=I=-14:TP=-1.5:LRA=11[a]")

    dst = out / f"{sid}.mp4"
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(fc),
        "-map", "[v]", "-map", "[a]", "-t", f"{dur + END_SEC:.3f}",
        "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-r", "30",
        "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709",
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", "-map_metadata", "-1", str(dst),
    ], check=True)
    if tiktok:
        tt = out / f"{sid}-tiktok.mp4"
        vid_kbps = max(400, int(9.0 * 8192 / (dur + END_SEC)) - 96)
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-i", str(dst), "-c:v", "libx265", "-tag:v", "hvc1", "-preset", "medium",
            "-b:v", f"{vid_kbps}k", "-maxrate", f"{int(vid_kbps * 1.15)}k", "-bufsize", f"{vid_kbps * 2}k",
            "-c:a", "aac", "-b:a", "96k", "-ar", "48000", "-movflags", "+faststart", "-map_metadata", "-1", str(tt),
        ], check=True)
    return dst
