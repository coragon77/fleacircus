#!/usr/bin/env python3
"""Build the Fleacircus desktop/window icon from the LimeZu ginger tabby sprite.

Outputs gitignored `assets/generated/icon.png` (512x512 RGBA) so paid LimeZu
art never gets committed to git. Uses `assets/generated/anim_kitty_cat.png`
when present, or falls back to extracting and recoloring from `/opt/LimeZu`.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_ICON = REPO_ROOT / "assets" / "generated" / "icon.png"
KITTY_STRIP = REPO_ROOT / "assets" / "generated" / "anim_kitty_cat.png"
LIMEZU_DIR = Path(os.environ.get("LIMEZU_DIR", "/opt/LimeZu"))

# Warm Ink tokens (mirrored from src/renderer/src/design/tokens.ts)
BG_TOP = (58, 43, 74, 255)      # warm plum highlight above surface-2
BG_BOT = (31, 23, 41, 255)      # #1F1729 deep warm plum
RING_LEMON = (220, 171, 60, 255)  # #DCAB3C lemon
BORDER_INK = (20, 14, 25, 255)    # #140E19 termBg / deep ink
GROUND_RUG = (142, 55, 49, 255)   # #8E3731 coralDark
GROUND_TRIM = (217, 106, 98, 255)  # #D96A62 coral

SIZE = 512
FRAME_W = 26
FRAME_H = 16
# Frame 4 has the tail flicked up cleanly (expressive, balanced silhouette at 32-48px)
CAT_FRAME_INDEX = 4


def recolor_ginger(im: Image.Image) -> Image.Image:
    """Match build-assets.py ginger tabby recolor when reading directly from /opt/LimeZu."""
    out = im.convert("RGBA")
    px = out.load()
    w, h = out.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            lum = (r * 299 + g * 587 + b * 114) // 1000
            if lum < 65:
                px[x, y] = (62, 34, 24, a)
            elif lum < 120:
                px[x, y] = (176, 92, 42, a)
            elif lum < 175:
                px[x, y] = (226, 142, 68, a)
            else:
                px[x, y] = (252, 224, 168, a)
    return out


def load_cat_sprite() -> Image.Image:
    if KITTY_STRIP.exists():
        strip = Image.open(KITTY_STRIP).convert("RGBA")
        x0 = CAT_FRAME_INDEX * FRAME_W
        if x0 + FRAME_W <= strip.width:
            frame = strip.crop((x0, 0, x0 + FRAME_W, min(FRAME_H, strip.height)))
            bb = frame.getbbox()
            return frame.crop(bb) if bb else frame

    gif_path = LIMEZU_DIR / "moderninteriors-win" / "3_Animated_objects" / "16x16" / "gif" / "animated_cat.gif"
    if not gif_path.exists():
        raise FileNotFoundError(
            f"Neither {KITTY_STRIP} nor {gif_path} found. Run `npm run build:assets` or set LIMEZU_DIR."
        )
    gif = Image.open(gif_path)
    gif.seek(min(CAT_FRAME_INDEX, getattr(gif, "n_frames", 1) - 1))
    frame = recolor_ginger(gif.convert("RGBA").crop((10, 0, 36, 16)))
    bb = frame.getbbox()
    return frame.crop(bb) if bb else frame


def build_icon() -> Image.Image:
    canvas = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))

    # Subtle ambient shadow under the rounded tile (matches GNOME / munder-difflin icon weight)
    pad = 36
    radius = 96
    shadow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    sd.rounded_rectangle(
        (pad, pad + 8, SIZE - pad, SIZE - pad + 8),
        radius=radius,
        fill=(10, 6, 14, 120),
    )
    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=12))
    canvas.alpha_composite(shadow)

    # Outer dark ink squircle
    tile = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    td = ImageDraw.Draw(tile)
    td.rounded_rectangle(
        (pad, pad, SIZE - pad, SIZE - pad),
        radius=radius,
        fill=BORDER_INK,
    )

    # Lemon-gold inner accent ring
    ring_pad = pad + 14
    ring_radius = radius - 12
    td.rounded_rectangle(
        (ring_pad, ring_pad, SIZE - ring_pad, SIZE - ring_pad),
        radius=ring_radius,
        fill=RING_LEMON,
    )

    # Warm plum vertical gradient inside the ring
    inner_pad = ring_pad + 12
    inner_radius = ring_radius - 10
    grad = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    gpx = grad.load()
    span = max(1, (SIZE - inner_pad) - inner_pad)
    for y in range(inner_pad, SIZE - inner_pad):
        t = (y - inner_pad) / span
        r = int(BG_TOP[0] * (1 - t) + BG_BOT[0] * t)
        g = int(BG_TOP[1] * (1 - t) + BG_BOT[1] * t)
        b = int(BG_TOP[2] * (1 - t) + BG_BOT[2] * t)
        for x in range(inner_pad, SIZE - inner_pad):
            gpx[x, y] = (r, g, b, 255)

    mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        (inner_pad, inner_pad, SIZE - inner_pad, SIZE - inner_pad),
        radius=inner_radius,
        fill=255,
    )
    tile.paste(grad, (0, 0), mask)

    # Small warm pixel rug cushion beneath the cat (echoes the café rug)
    cat = load_cat_sprite()
    scale = 13  # 25*13 = 325px wide, 15*13 = 195px tall — crisp integer pixel scaling
    cat_up = cat.resize((cat.width * scale, cat.height * scale), Image.NEAREST)

    cx = (SIZE - cat_up.width) // 2
    cy = (SIZE - cat_up.height) // 2 - 4

    # Ground cushion & subtle pixel shadow clipped cleanly inside inner tile
    fg = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    fd = ImageDraw.Draw(fg)
    rug_w = cat_up.width + scale * 4
    rug_h = scale * 4
    rx0 = (SIZE - rug_w) // 2
    ry0 = cy + cat_up.height - scale * 2
    fd.rectangle((rx0, ry0, rx0 + rug_w, ry0 + rug_h), fill=GROUND_TRIM)
    fd.rectangle((rx0 + scale, ry0 + scale, rx0 + rug_w - scale, ry0 + rug_h - scale), fill=GROUND_RUG)

    # Pixel-crisp drop shadow offset by 1 native pixel down-right
    cat_shadow = Image.new("RGBA", cat_up.size, (0, 0, 0, 0))
    cat_alpha = cat_up.getchannel("A")
    cat_shadow.paste((14, 9, 20, 150), (0, 0), cat_alpha)
    fg.alpha_composite(cat_shadow, (cx + scale // 2, cy + scale // 2))
    fg.alpha_composite(cat_up, (cx, cy))

    # Clip fg cleanly to inner rounded tile, then alpha-composite over the plum gradient
    fg_clipped = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    fg_clipped.paste(fg, (0, 0), mask)
    tile.alpha_composite(fg_clipped)
    canvas.alpha_composite(tile)
    return canvas


def main() -> int:
    out_path = OUT_ICON
    target_size = SIZE
    args = sys.argv[1:]
    i = 0
    while i < len(args):
        if args[i] == "--out" and i + 1 < len(args):
            out_path = Path(args[i + 1])
            i += 2
        elif args[i] == "--size" and i + 1 < len(args):
            target_size = int(args[i + 1])
            i += 2
        else:
            print(f"Usage: {sys.argv[0]} [--out PATH] [--size PX]", file=sys.stderr)
            return 2

    out_path.parent.mkdir(parents=True, exist_ok=True)
    icon = build_icon()
    if target_size != SIZE:
        icon = icon.resize((target_size, target_size), Image.LANCZOS)
    icon.save(out_path, format="PNG")
    print(f"[fleacircus] wrote {out_path} ({icon.width}x{icon.height})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
