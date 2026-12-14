"""Text items (kind text) as transparent PNGs, one look for every episode.

ffmpeg builds often lack drawtext, so a text card is drawn once with Pillow (optional: without it the compiler
skips text items with a warning)
into <episode>/edit/cut/text/<content hash>.png at the timeline's size and then composited like a still: the
compiler and the 640x360 preview scale the same PNG. Same (text, style, size, look) = same file, never redrawn.

Look: plain sans (AI_CUT_FONT / AI_CUT_FONT_CJK, else the first system font found below), white text on a soft dark rounded box, 5% safe margins.
  style "title" (the default, also any unknown name): centred in the frame, large
  style "lower": lower third, left aligned, smaller
Change LOOK to change every card's key (so cards are redrawn).
"""
import io
import os
from pathlib import Path

from cutlib import digest, die, tmp_name

LOOK = 1
LATIN_CANDIDATES = [
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "C:/Windows/Fonts/arial.ttf",
]
CJK_CANDIDATES = [
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
    "C:/Windows/Fonts/msyh.ttc",
]


def _first_font(env, candidates):
    for f in [os.environ.get(env, "")] + candidates:
        if f and Path(f).is_file():
            return f
    return None


def have_pillow():
    try:
        import PIL  # noqa: F401
        return True
    except ImportError:
        return False
STYLES = {  # font px as a fraction of the frame height, widest text as a fraction of the width
    "title": {"font": 0.075, "wrap": 0.80},
    "lower": {"font": 0.045, "wrap": 0.62},
}


def style_of(name):
    return name if name in STYLES else "title"


def card_key(text, style, size):
    return digest([LOOK, text, style_of(style), list(size)], 16)


def card_rel(text, style, size):
    """Episode-relative path of a card (also its cache key); nothing is drawn."""
    return f"edit/cut/text/{card_key(text, style, size)}.png"


def _is_cjk(ch):
    return "⺀" <= ch <= "鿿" or "＀" <= ch <= "￯" or "　" <= ch <= "〿"


def _wrap(draw, text, font, limit):
    lines = []
    for para in text.split("\n"):
        cur = ""
        tokens, buf = [], ""
        for ch in para:  # words stay whole, every Chinese character may break
            if ch == " " or _is_cjk(ch):
                if buf:
                    tokens.append(buf)
                    buf = ""
                tokens.append(ch)
            else:
                buf += ch
        if buf:
            tokens.append(buf)
        for tk in tokens:
            if cur and draw.textlength(cur + tk, font=font) > limit and tk != " ":
                lines.append(cur.rstrip())
                cur = tk.lstrip() if tk == " " else tk
            else:
                cur += tk
        lines.append(cur.rstrip())
    return [ln for ln in lines] or [""]


def draw_card(text, style, size):
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        die("text items need Pillow (python3 -c 'import PIL'): not installed for this python3 (python3 -m pip install Pillow)")
    W, H = size
    sp = STYLES[style_of(style)]
    px = max(8, round(H * sp["font"]))
    cjk = any(_is_cjk(c) for c in text)
    path = _first_font("AI_CUT_FONT_CJK", CJK_CANDIDATES) if cjk else None
    path = path or _first_font("AI_CUT_FONT", LATIN_CANDIDATES)
    font = ImageFont.truetype(path, px) if path else ImageFont.load_default(size=px)
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dr = ImageDraw.Draw(img)
    margin_x, margin_y = round(W * 0.05), round(H * 0.05)
    pad = round(px * 0.45)
    limit = min(W * sp["wrap"], W - 2 * margin_x) - 2 * pad
    lines = _wrap(dr, text, font, limit)
    lh = round(px * 1.25)
    tw = max(dr.textlength(ln, font=font) for ln in lines)
    bw, bh = round(tw + 2 * pad), round(lh * len(lines) + pad * 1.2)
    if style_of(style) == "lower":
        x0, y0 = margin_x, H - round(H * 0.09) - bh
        align = "left"
    else:
        x0, y0 = (W - bw) // 2, (H - bh) // 2
        align = "center"
    dr.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=round(px * 0.35), fill=(8, 10, 14, 170))
    for k, ln in enumerate(lines):
        w = dr.textlength(ln, font=font)
        x = x0 + pad if align == "left" else x0 + (bw - w) / 2
        dr.text((x, y0 + pad * 0.6 + k * lh), ln, font=font, fill=(255, 255, 255, 255))
    return img


def ensure_card(root, text, style, size):
    """Draw the card if it is not cached; returns its episode-relative path."""
    rel = card_rel(text, style, size)
    out = Path(root) / rel
    if not out.exists():
        out.parent.mkdir(parents=True, exist_ok=True)
        buf = io.BytesIO()
        draw_card(text, style, size).save(buf, "PNG")
        tmp = tmp_name(out)
        try:
            tmp.write_bytes(buf.getvalue())
            os.replace(tmp, out)
        finally:
            tmp.unlink(missing_ok=True)
    return rel
