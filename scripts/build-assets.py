#!/usr/bin/env python3
"""
Build deterministic paid-LimeZu floor maps, sprite sheets, and floor_manifest.json
into gitignored `assets/generated/`.

Reads directly from `$LIMEZU_DIR` (default `/opt/LimeZu`) — zero paid binaries
are committed to git and zero pre-extracted scratch files are required.

Option A — Egalitarian Open West Hall + NE Quiet Room (31x27 tiles = 496x432 native -> exact 3x = 1488x1296):
- West Hall (seats 0..11): 12 open low-profile studio desks in one bright wall-free hall (4 rows of 3)
- Quiet Room (top-right, seats 12..17): 6 open overflow desks
- Server Room (mid-right, enclosed glass security door): Server racks, ops console, and blinking Hub Server Rack
- L-Shaped Office Café (bottom): Espresso bar, fridge, sofas, bistro tables, napping cat
"""
from __future__ import annotations

import json
import os
import random
import sys
from pathlib import Path
from PIL import Image, ImageDraw

import swarm_robots

T = 16
W_TILES, H_TILES = 31, 27  # 496 x 432 native 16px -> exact 3x = 1488 x 1296 px!
NATIVE_W, NATIVE_H = W_TILES * T, H_TILES * T

REPO_ROOT = Path(__file__).resolve().parent.parent
LIME = Path(os.environ.get("LIMEZU_DIR", "/opt/LimeZu"))
OUT_DIR = Path(os.environ.get("FLEACIRCUS_ASSETS_OUT", str(REPO_ROOT / "assets" / "generated")))

ROSTER_18 = [
    "Adam",
    "Alex",
    "Amelia",
    "Ash",
    "Bob",
    "Bruce",
    "Conference_man",
    "Conference_woman",
    "Dan",
    "Edward",
    "Lucy",
    "Molly",
    "Old_man_Josh",
    "Old_woman_Jenny",
    "Pier",
    "Rob",
    "Roki",
    "Samuel",
]

FEMALE_NAMES = {
    "Amelia",
    "Conference_woman",
    "Lucy",
    "Molly",
    "Old_woman_Jenny",
}
INK = (45, 44, 63, 255)
CAP = (244, 245, 250, 255)


def tile(img: Image.Image, cx: int, cy: int, cw: int = 1, ch: int = 1) -> Image.Image:
    return img.crop((cx * T, cy * T, (cx + cw) * T, (cy + ch) * T))


def trim(im: Image.Image) -> Image.Image:
    bb = im.getbbox()
    return im.crop(bb) if bb else im


def fill_floor_px(
    dst: Image.Image,
    sheet: Image.Image,
    bx: int,
    by: int,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    top_shadow: bool = True,
    left_shadow: bool = True,
) -> None:
    tl = tile(sheet, bx, by)
    tp = tile(sheet, bx + 1, by)
    lf = tile(sheet, bx, by + 1)
    cl = tile(sheet, bx + 1, by + 1)
    w, h = x1 - x0, y1 - y0
    if w <= 0 or h <= 0:
        return
    patch = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    for py in range(0, h, T):
        for px in range(0, w, T):
            is_top = top_shadow and (py == 0)
            is_left = left_shadow and (px == 0)
            t = tl if (is_top and is_left) else (tp if is_top else (lf if is_left else cl))
            patch.alpha_composite(t, (px, py))
    dst.alpha_composite(patch, (x0, y0))


def draw_hwall_px(dst: Image.Image, sheet: Image.Image, wx: int, wy: int, x0: int, x1: int, y: int) -> None:
    w_mid = tile(sheet, wx + 1, wy, 1, 2)
    w = x1 - x0
    if w <= 0:
        return
    patch = Image.new("RGBA", (w, 32), (0, 0, 0, 0))
    for px in range(0, w, T):
        patch.alpha_composite(w_mid, (px, 0))
    dst.alpha_composite(patch, (x0, y))


def draw_cap_h(dst: Image.Image, x0: int, x1: int, y: int, h: int = 5) -> None:
    ImageDraw.Draw(dst).rectangle([x0, y, x1, y + h - 1], fill=CAP, outline=INK)


def draw_cap_v(dst: Image.Image, x: int, y0: int, y1: int, w: int = 5) -> None:
    ImageDraw.Draw(dst).rectangle([x, y0, x + w - 1, y1], fill=CAP, outline=INK)


def make_rug(generic: Image.Image, w_px: int, h_px: int) -> Image.Image:
    src = tile(generic, 9, 4, 4, 3)
    out = Image.new("RGBA", (w_px, h_px), (0, 0, 0, 0))
    b = 14
    out.alpha_composite(
        src.crop((b, b, 64 - b, 48 - b)).resize((w_px - 2 * b, h_px - 2 * b), Image.NEAREST), (b, b)
    )
    out.alpha_composite(src.crop((b, 0, 64 - b, b)).resize((w_px - 2 * b, b), Image.NEAREST), (b, 0))
    out.alpha_composite(
        src.crop((b, 48 - b, 64 - b, 48)).resize((w_px - 2 * b, b), Image.NEAREST), (b, h_px - b)
    )
    out.alpha_composite(src.crop((0, b, b, 48 - b)).resize((b, h_px - 2 * b), Image.NEAREST), (0, b))
    out.alpha_composite(
        src.crop((64 - b, b, 64, 48 - b)).resize((b, h_px - 2 * b), Image.NEAREST), (w_px - b, b)
    )
    out.alpha_composite(src.crop((0, 0, b, b)), (0, 0))
    out.alpha_composite(src.crop((64 - b, 0, 64, b)), (w_px - b, 0))
    out.alpha_composite(src.crop((0, 48 - b, b, 48)), (0, h_px - b))
    out.alpha_composite(src.crop((64 - b, 48 - b, 64, 48)), (w_px - b, h_px - b))
    return out


def grade(img: Image.Image, r_m: float, g_m: float, b_m: float) -> Image.Image:
    r, g, b, a = img.split()
    return Image.merge(
        "RGBA",
        (
            r.point(lambda v: min(255, int(v * r_m))),
            g.point(lambda v: min(255, int(v * g_m))),
            b.point(lambda v: min(255, int(v * b_m))),
            a,
        ),
    )


SCREEN_BLUES = {(66, 128, 221), (22, 82, 185), (80, 167, 232)}
SCREEN_BEZEL_INKS = {(58, 58, 80), (70, 70, 94)}


def extract_lit_screens(sprite: Image.Image) -> Image.Image:
    """Return only the lit monitor/laptop screen pixels from a LimeZu setup sprite."""
    px = sprite.load()
    assert px is not None
    mask = Image.new("L", sprite.size, 0)
    mp = mask.load()
    assert mp is not None
    for y in range(sprite.height):
        xs = [x for x in range(sprite.width) if px[x, y][3] and px[x, y][:3] in SCREEN_BLUES]
        if not xs:
            continue
        runs: list[tuple[int, int]] = []
        start = prev = xs[0]
        for x in xs[1:]:
            if x - prev > 3:
                runs.append((start, prev))
                start = x
            prev = x
        runs.append((start, prev))
        for a, b in runs:
            for x in range(a, b + 1):
                if px[x, y][3] and px[x, y][:3] not in SCREEN_BEZEL_INKS:
                    mp[x, y] = 255
    out = Image.new("RGBA", sprite.size, (0, 0, 0, 0))
    out.paste(sprite, (0, 0), mask)
    return out


SERVER_LED_PALETTE: tuple[tuple[int, int, int, int], ...] = (
    (148, 86, 86, 255),    # muted red
    (94, 140, 84, 255),    # muted green
    (87, 128, 158, 255),   # muted blue
    (126, 135, 145, 255),  # unlit grey
)
SERVER_LED_WEIGHTS: tuple[int, ...] = (25, 28, 21, 26)


def synth_server_strip(
    base_frame: Image.Image,
    num_frames: int,
    seed: int,
) -> tuple[Image.Image, int, int, int]:
    """Synthesize a deterministic server-rack LED blink strip from LimeZu's chassis & LED palette."""
    rng = random.Random(seed)
    fw, fh = base_frame.size
    palette_set = set(SERVER_LED_PALETTE)
    led_coords = [
        (x, y)
        for y in range(21, 40, 2)
        for x in range(3, 12, 2)
        if base_frame.getpixel((x, y)) in palette_set
    ]
    base_colors = {
        coord: rng.choices(SERVER_LED_PALETTE, weights=SERVER_LED_WEIGHTS, k=1)[0]
        for coord in led_coords
    }
    # Keep ~55% of LEDs steady and ~45% blinking (matching LimeZu's 27 steady / 20 active ratio)
    active_count = max(1, round(len(led_coords) * 0.45))
    active_coords = rng.sample(led_coords, active_count)
    led_schedules: dict[tuple[int, int], list[tuple[int, int, int, int]]] = {}
    for coord in active_coords:
        base_col = base_colors[coord]
        alt_choices = [c for c in SERVER_LED_PALETTE if c != base_col]
        alt_col = rng.choice(alt_choices)
        alt_col_2 = rng.choice([c for c in alt_choices if c != alt_col]) if rng.random() < 0.35 else alt_col
        # Toggle on 1..3 frames in the cycle so consecutive steps (and loop wrap) stay calm
        on_frames = set(rng.sample(range(num_frames), rng.randint(1, min(3, num_frames - 1))))
        schedule = []
        for fi in range(num_frames):
            if fi in on_frames:
                schedule.append(alt_col if fi % 2 == 0 else alt_col_2)
            else:
                schedule.append(base_col)
        led_schedules[coord] = schedule

    strip = Image.new("RGBA", (fw * num_frames, fh), (0, 0, 0, 0))
    for fi in range(num_frames):
        frame = base_frame.copy()
        px = frame.load()
        assert px is not None
        for coord in led_coords:
            px[coord[0], coord[1]] = (
                led_schedules[coord][fi] if coord in led_schedules else base_colors[coord]
            )
        strip.alpha_composite(frame, (fi * fw, 0))
    return strip, fw, fh, num_frames


def gif_to_strip(
    gif_path: Path, crop_box: tuple[int, int, int, int] | None = None, recolor_ginger: bool = False
) -> tuple[Image.Image, int, int, int, int]:
    """Convert an animated GIF into a horizontal PNG sprite strip for Pixi.js."""
    im = Image.open(gif_path)
    frames: list[Image.Image] = []
    duration_ms = int(im.info.get("duration", 140) or 140)
    for i in range(getattr(im, "n_frames", 1)):
        im.seek(i)
        f = im.convert("RGBA")
        if crop_box is not None:
            f = f.crop(crop_box)
        if recolor_ginger:
            px = f.load()
            assert px is not None
            for yy in range(f.height):
                for xx in range(f.width):
                    r, g, b, a = px[xx, yy]
                    if a == 0:
                        continue
                    lum = (r + g + b) / 3.0
                    if lum < 78:
                        px[xx, yy] = (58, 36, 38, a)
                    elif lum < 118:
                        px[xx, yy] = (186, 98, 42, a)
                    elif lum < 155:
                        px[xx, yy] = (232, 142, 62, a)
                    else:
                        px[xx, yy] = (252, 208, 128, a)
        frames.append(f)
    fw, fh = frames[0].size
    strip = Image.new("RGBA", (fw * len(frames), fh), (0, 0, 0, 0))
    for i, f in enumerate(frames):
        strip.alpha_composite(f, (i * fw, 0))
    return strip, fw, fh, len(frames), duration_ms


def build_drones(out_dir: Path) -> list[dict[str, object]]:
    """Render the 4 swarm-worker robot strips and square icons from `swarm_robots` (code-drawn, no LimeZu pixels)."""
    drones_out = out_dir / "drones"
    drones_out.mkdir(parents=True, exist_ok=True)
    drones_meta: list[dict[str, object]] = []

    for idx, robot in enumerate(swarm_robots.ROBOTS):
        strip_rel = f"drones/{robot.id}_strip.png"
        icon_rel = f"drones/{robot.id}_icon.png"
        swarm_robots.build_strip(robot).save(out_dir / strip_rel)
        swarm_robots.build_icon(robot).save(out_dir / icon_rel)

        drones_meta.append(
            {
                "index": idx,
                "id": robot.id,
                "strip": strip_rel,
                "icon": icon_rel,
                "frameW": swarm_robots.FRAME_W,
                "frameH": swarm_robots.FRAME_H,
                "frames": 1 + swarm_robots.HOVER_FRAMES,
                "landedFrame": 0,
                "hoverFrames": list(range(1, 1 + swarm_robots.HOVER_FRAMES)),
                "durationMs": swarm_robots.FRAME_MS,
                "grounded": robot.grounded,
            }
        )

    return drones_meta


def build_all() -> None:
    if not LIME.exists():
        sys.stderr.write(f"ERROR: LimeZu directory not found at {LIME}\n")
        sys.exit(1)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    chars_out = OUT_DIR / "chars"
    chars_out.mkdir(parents=True, exist_ok=True)
    desks_out = OUT_DIR / "desks"
    desks_out.mkdir(parents=True, exist_ok=True)

    rb_office = Image.open(
        LIME / "Modern_Office_Revamped_v1.2/1_Room_Builder_Office/Room_Builder_Office_16x16.png"
    ).convert("RGBA")
    rb_walls = Image.open(
        LIME / "moderninteriors-win/1_Interiors/16x16/Room_Builder_subfiles/Room_Builder_Walls_16x16.png"
    ).convert("RGBA")
    mo_sheet = Image.open(
        LIME / "Modern_Office_Revamped_v1.2/Modern_Office_16x16.png"
    ).convert("RGBA")
    generic = Image.open(
        LIME / "moderninteriors-win/1_Interiors/16x16/Theme_Sorter/1_Generic_16x16.png"
    ).convert("RGBA")
    kt = Image.open(
        LIME / "moderninteriors-win/1_Interiors/16x16/Theme_Sorter/12_Kitchen_16x16.png"
    ).convert("RGBA")
    jail = Image.open(
        LIME / "moderninteriors-win/1_Interiors/16x16/Theme_Sorter/18_Jail_16x16.png"
    ).convert("RGBA")
    mo_dir = LIME / "Modern_Office_Revamped_v1.2/4_Modern_Office_singles/16x16"
    anim_dir = LIME / "moderninteriors-win/3_Animated_objects/16x16/gif"
    char_dir = LIME / "moderninteriors-win/2_Characters/Old/Single_Characters_Legacy/16x16"

    def mo_single(num: int) -> Image.Image:
        return Image.open(mo_dir / f"Modern_Office_Singles_{num}.png").convert("RGBA")

    # Clean transparent cubicle sprites from Modern_Office_16x16.png (zero baked-in floors or neighbor slices!)
    part_bay = mo_sheet.crop((13, 26 * T + 5, 61, 29 * T))   # 48x43: left post (3px) + 45px panel
    part_end = mo_sheet.crop((109, 26 * T + 5, 112, 29 * T))  # 3x43: closing right post

    desk_sprites = {
        "oak": tile(mo_sheet, 7, 28, 3, 2),
        "slate": tile(mo_sheet, 10, 28, 3, 2),
        "ash": tile(mo_sheet, 1, 30, 3, 2),
        "stripe": tile(mo_sheet, 7, 30, 3, 2),
    }
    setup_sprites = {
        "laptop": tile(mo_sheet, 7, 26, 3, 2),
        "dual_photo": tile(mo_sheet, 10, 26, 3, 2),
        "laptop_alt": tile(mo_sheet, 13, 26, 3, 2),
        "dual_pc": tile(mo_sheet, 13, 28, 3, 2),
        "inbox_a": tile(mo_sheet, 10, 30, 3, 2),
        "inbox_b": tile(mo_sheet, 10, 32, 3, 2),
    }
    chair_back = tile(mo_sheet, 1, 8, 1, 2)  # 16x32 complete unclipped dark swivel chair
    laptop_closed = tile(mo_sheet, 10, 7)    # 16x16 dark closed laptop for unassigned hot-desks

    # Clean room decor sprites
    win_wood = tile(generic, 7, 8, 2, 2)
    plant_tall = tile(mo_sheet, 6, 8, 1, 2)
    plant_bush = tile(mo_sheet, 6, 10, 1, 2)
    plant_snake = tile(mo_sheet, 6, 12, 1, 2)
    whiteboard = tile(mo_sheet, 9, 10, 2, 2)
    chart_line = tile(mo_sheet, 9, 12, 2, 2)
    chart_pie = tile(mo_sheet, 9, 14, 2, 2)
    bookcase = tile(mo_sheet, 7, 12, 2, 2)
    water_cooler = tile(mo_sheet, 12, 15, 1, 2)
    printer_table = tile(mo_sheet, 8, 41, 2, 2)
    art_small = tile(mo_sheet, 2, 12, 1, 1)
    art_cert = tile(mo_sheet, 7, 8, 1, 2)
    art_notice = tile(mo_sheet, 8, 8, 2, 2)
    art_landscape = trim(tile(generic, 4, 13, 2, 2))

    c = Image.new("RGBA", (NATIVE_W, NATIVE_H), (26, 19, 32, 255))

    # 1. Clean unbroken floor materials (2 calm tones: light office tile + pale café wood plank)
    # Open West Hall + central spine + NE Quiet Room + dark perforated Server Room floor
    fill_floor_px(c, rb_office, 10, 5, 5, 32, 272, 266, True, True)     # Open West Hall + Spine
    fill_floor_px(c, rb_office, 10, 5, 5, 266, 224, 344, False, True)   # South West Hall
    fill_floor_px(c, rb_office, 10, 5, 276, 32, 491, 176, True, True)   # NE Quiet Room (overflow)
    fill_floor_px(c, rb_office, 10, 5, 271, 48, 277, 96, False, False)  # Quiet Room doorway
    fill_floor_px(c, rb_office, 10, 7, 276, 212, 491, 258, True, True)  # Server Room raised floor

    # L-Shaped Office Café wood plank floor
    fill_floor_px(c, rb_office, 13, 5, 5, 348, 491, 427, True, True)
    fill_floor_px(c, rb_office, 13, 5, 272, 294, 491, 352, True, False)
    fill_floor_px(c, rb_office, 13, 5, 224, 266, 272, 352, False, True)
    fill_floor_px(c, rb_office, 13, 5, 220, 348, 276, 427, False, False)

    # 2. Clean wall faces (all aligned on exact horizontal lines)
    draw_hwall_px(c, rb_walls, 0, 6, 5, 491, 0)       # North outer wall (West Hall + Lobby + Quiet Room)
    draw_hwall_px(c, rb_walls, 0, 6, 276, 491, 180)   # Server Room north wall
    draw_hwall_px(c, rb_walls, 0, 6, 272, 491, 262)   # Café kitchen north wall

    # Threshold strips & welcome mats along the central spine & wide Café passage
    # North Glass Entrance Door centered at x=232
    glass_im = Image.open(anim_dir / "animated_door_glass_double.gif")
    glass_im.seek(0)
    glass_door = glass_im.convert("RGBA").crop((0, 18, 32, 48))
    ImageDraw.Draw(c).rectangle([234, 6, 262, 31], fill=(198, 224, 240, 255))
    c.alpha_composite(glass_door, (232, 3))
    c.alpha_composite(tile(generic, 9, 10, 2, 2).crop((0, 6, 32, 26)), (232, 34))

    # Central spine -> Café archway threshold + mat
    ImageDraw.Draw(c).rectangle([225, 265, 272, 268], fill=(166, 146, 124, 255), outline=(92, 78, 66, 255))
    c.alpha_composite(tile(generic, 9, 10, 2, 2), (232, 272))
    # Wide open West Hall -> West Café passage (clean transition, no stub cap!)
    fill_floor_px(c, rb_office, 10, 5, 160, 336, 224, 346, False, False)
    fill_floor_px(c, rb_office, 13, 5, 160, 348, 224, 364, False, False)
    ImageDraw.Draw(c).rectangle([161, 345, 223, 348], fill=(166, 146, 124, 255), outline=(92, 78, 66, 255))

    # 3. Structural 5px wall caps (West Hall stays completely open to the central spine!)
    draw_cap_h(c, 0, 495, 0, 5)          # North outer cap
    draw_cap_h(c, 0, 495, 427, 5)        # South outer cap
    draw_cap_v(c, 0, 0, 431, 5)          # West outer cap
    draw_cap_v(c, 491, 0, 431, 5)        # East outer cap

    # East spine wall (Quiet Room + enclosed Server Room west boundary, x=272..276)
    draw_cap_v(c, 272, 0, 48, 5)         # Quiet Room upper post
    draw_cap_v(c, 272, 96, 180, 5)       # Quiet Room lower wall
    draw_cap_v(c, 272, 176, 217, 5)      # Server Room upper west wall (above glass door)
    draw_cap_v(c, 272, 250, 262, 5)      # Server Room lower west wall post

    # Horizontal room dividers
    draw_cap_h(c, 272, 495, 176, 5)      # Quiet Room / Server Room divider
    draw_cap_h(c, 272, 495, 258, 5)      # Server Room / Café kitchen divider
    draw_cap_h(c, 0, 160, 344, 5)        # West Hall / West Café divider (left of wide passage)
    # Seamless T-junction caps on the Server Room west wall
    sr_draw = ImageDraw.Draw(c)
    sr_draw.rectangle([273, 177, 276, 179], fill=CAP)
    sr_draw.rectangle([273, 259, 276, 261], fill=CAP)

    # 4. Helper to draw clean open low-profile studio desks (zero tall cubicle partitions!)
    #    Unassigned (free) desks are baked as tidy hot-desks with a closed laptop; occupied
    #    desks receive their full workstation kit overlay at runtime in OfficeFloor.tsx.
    desks: list[dict[str, object]] = []
    used_desk_kits: set[tuple[str, str]] = set()

    def draw_open_rows(
        wing: str,
        seat_start: int,
        bx0: int,
        col_pitch: int,
        rows: list[tuple[int, str, tuple[str, str, str]]],
    ) -> None:
        seat_idx = seat_start
        desk_num = 1
        for by, desk_style, setups in rows:
            desk_im = desk_sprites[desk_style]
            for col in range(3):
                bx = bx0 + col * col_pitch
                setup_name = setups[col]
                used_desk_kits.add((desk_style, setup_name))
                c.alpha_composite(desk_im, (bx + 3, by))
                c.alpha_composite(laptop_closed, (bx + 19, by + 2))
                c.alpha_composite(chair_back, (bx + 18, by + 12))
                cx = bx + 26
                cy = by + 34
                desks.append(
                    {
                        "seat": seat_idx,
                        "wing": wing,
                        "label": f"{wing} · Desk {desk_num}",
                        "x": cx,
                        "y": cy,
                        "pose": "back",
                        "plateTop": 33,
                        "plateLeft": 0,
                        "catX": cx + 16,
                        "catY": cy - 18,
                        "lightX": cx,
                        "lightY": cy - 18,
                        "kit": f"{desk_style}_{setup_name}",
                        "kitX": bx + 3,
                        "kitY": by - 3,
                    }
                )
                seat_idx += 1
                desk_num += 1

    daylight_windows: list[tuple[int, int]] = []
    night_windows: list[tuple[int, int]] = []

    def place_window(wx: int, wy: int, shaft_y: int) -> None:
        c.alpha_composite(win_wood, (wx, wy))
        night_windows.append((wx, wy))
        daylight_windows.append((wx + 4, shaft_y))

    # Open West Hall (seats 0..11): 4 spacious open rows of 3 desks (fills south -> north from Café!)
    place_window(16, 4, 32)
    c.alpha_composite(whiteboard, (66, 4))
    c.alpha_composite(bookcase, (116, 4))
    place_window(166, 4, 32)
    c.alpha_composite(plant_tall, (12, 46))
    c.alpha_composite(printer_table, (9, 134))
    c.alpha_composite(water_cooler, (14, 218))
    c.alpha_composite(plant_bush, (12, 298))
    draw_open_rows(
        "West Hall",
        seat_start=0,
        bx0=52,
        col_pitch=52,
        rows=[
            (78, "slate", ("laptop_alt", "dual_photo", "inbox_b")),
            (146, "oak", ("dual_pc", "laptop", "inbox_a")),
            (214, "slate", ("laptop_alt", "dual_pc", "inbox_b")),
            (282, "oak", ("dual_pc", "laptop", "inbox_a")),
        ],
    )

    # NE Quiet Room (seats 12..17): 6 open overflow desks (2 rows of 3)
    place_window(296, 4, 32)
    c.alpha_composite(chart_line, (346, 4))
    c.alpha_composite(bookcase, (396, 4))
    place_window(444, 4, 32)
    c.alpha_composite(water_cooler, (466, 36))
    c.alpha_composite(printer_table, (456, 86))
    c.alpha_composite(plant_tall, (468, 134))
    draw_open_rows(
        "Quiet Room",
        seat_start=12,
        bx0=300,
        col_pitch=48,
        rows=[
            (52, "oak", ("inbox_a", "dual_photo", "laptop")),
            (114, "slate", ("dual_pc", "inbox_b", "laptop_alt")),
        ],
    )

    # 5. Server Room (mid-right, enclosed behind glass security door with keycard reader):
    #    Left & right server rack banks + dual-monitor ops console + live blinking Hub Server Rack at (468, 188)
    sr_d = ImageDraw.Draw(c)
    # Steel doorframe & threshold plate across doorway (y=218..249)
    sr_d.rectangle([272, 218, 276, 249], fill=(82, 88, 104, 255), outline=INK)
    # Dark industrial doormat on the central spine right outside the door
    sr_d.rectangle([260, 224, 270, 244], fill=(74, 78, 92, 255), outline=INK)
    sr_d.rectangle([262, 226, 268, 242], fill=(92, 97, 114, 255))
    # Wall-mounted keycard access pad on spine side of upper wall post
    sr_d.rectangle([269, 210, 272, 216], fill=(64, 68, 84, 255), outline=INK)
    sr_d.point((270, 212), fill=(92, 169, 122, 255))

    # Closed vertical glass security door flush inside the steel frame
    vdoor_im = Image.open(anim_dir / "animated_door_glass_vertical_left.gif")
    vdoor_im.seek(0)
    vdoor_rgba = vdoor_im.convert("RGBA")
    vdoor_bb = vdoor_rgba.getbbox()
    if vdoor_bb:
        vdoor_crop = vdoor_rgba.crop(vdoor_bb)
        vdoor_crop = vdoor_crop.crop((0, 0, vdoor_crop.width, min(32, vdoor_crop.height)))
        c.alpha_composite(vdoor_crop, (272, 218))
    sr_d.line([(274, 222), (274, 232)], fill=(176, 214, 236, 255))
    sr_d.line([(274, 236), (274, 245)], fill=(138, 182, 208, 255))
    sr_d.rectangle([271, 233, 272, 236], fill=(210, 216, 230, 255))

    rack_dark = jail.crop((8 * T, 20 * T, 9 * T, 23 * T))
    ac_vent = jail.crop((1 * T, 23 * T, 2 * T, 24 * T))
    mon_screen_1 = jail.crop((11 * T, 14 * T, 12 * T, 15 * T))
    mon_screen_2 = jail.crop((12 * T, 14 * T, 13 * T, 15 * T))
    console_desk = jail.crop((0, 19 * T + 6, 3 * T, 21 * T))

    # Left rack bank (west slot at (292, 188) holds live blinking anim_server_left)
    c.alpha_composite(rack_dark, (310, 188))
    # Center: wall AC vent + ops console with dual telemetry monitors
    c.alpha_composite(ac_vent, (360, 183))
    c.alpha_composite(console_desk, (344, 212))
    c.alpha_composite(mon_screen_1, (351, 206))
    c.alpha_composite(mon_screen_2, (369, 206))
    # Right rack bank (2 dark static racks; (432, 188) & (468, 188) hold live blinking server strips)
    c.alpha_composite(rack_dark, (414, 188))
    c.alpha_composite(rack_dark, (450, 188))

    # 6. L-Shaped Office Café & Kitchen (100% preserved coordinates & cafeSpots!)
    place_window(296, 265, 294)
    c.alpha_composite(tile(kt, 10, 7, 2, 1), (336, 268))
    c.alpha_composite(tile(kt, 12, 7, 1, 1), (370, 272))
    c.alpha_composite(tile(kt, 10, 7, 2, 1), (390, 268))
    place_window(428, 265, 294)

    c.alpha_composite(tile(kt, 2, 7, 5, 1), (304, 294))
    c.alpha_composite(tile(kt, 3, 7, 3, 1), (384, 294))
    c.alpha_composite(tile(kt, 8, 7, 2, 1), (352, 290))
    c.alpha_composite(tile(kt, 0, 21, 1, 1), (336, 286))
    c.alpha_composite(tile(kt, 9, 32, 1, 1), (392, 284))
    c.alpha_composite(tile(kt, 2, 40, 1, 1), (412, 286))
    c.alpha_composite(tile(kt, 4, 38, 2, 2), (434, 282))

    fridge_closed = kt.crop((10 * T, 23 * T + 6, 11 * T, 26 * T))
    c.alpha_composite(fridge_closed, (470, 266))

    c.alpha_composite(tile(kt, 12, 19, 3, 1), (288, 348))
    c.alpha_composite(tile(kt, 7, 11, 1, 2), (274, 336))
    c.alpha_composite(tile(kt, 4, 13, 1, 2), (334, 336))
    c.alpha_composite(tile(kt, 8, 46, 1, 1), (306, 342))
    c.alpha_composite(tile(kt, 1, 22, 1, 1), (294, 345))
    c.alpha_composite(tile(kt, 10, 19, 2, 1), (298, 394))
    c.alpha_composite(tile(generic, 0, 18, 1, 1), (284, 396))
    c.alpha_composite(tile(generic, 0, 18, 1, 1), (330, 396))
    c.alpha_composite(tile(kt, 2, 40, 1, 1), (306, 389))

    c.alpha_composite(make_rug(generic, 86, 66), (384, 346))
    c.alpha_composite(tile(generic, 6, 11, 3, 2), (402, 338))
    c.alpha_composite(tile(kt, 3, 33, 1, 3), (452, 324))
    c.alpha_composite(plant_tall, (470, 386))

    c.alpha_composite(make_rug(generic, 68, 52), (16, 370))
    c.alpha_composite(tile(generic, 6, 11, 3, 2), (26, 366))
    c.alpha_composite(tile(kt, 3, 33, 1, 3), (74, 354))
    c.alpha_composite(tile(kt, 12, 19, 3, 1), (114, 378))
    c.alpha_composite(tile(kt, 7, 11, 1, 2), (100, 366))
    c.alpha_composite(tile(kt, 4, 13, 1, 2), (160, 366))
    c.alpha_composite(tile(kt, 1, 22, 1, 1), (122, 374))
    c.alpha_composite(tile(kt, 2, 40, 1, 1), (138, 372))
    c.alpha_composite(tile(kt, 10, 19, 2, 1), (196, 386))
    c.alpha_composite(tile(generic, 0, 18, 1, 1), (182, 388))
    c.alpha_composite(tile(generic, 0, 18, 1, 1), (228, 388))
    c.alpha_composite(tile(kt, 8, 46, 1, 1), (204, 380))
    c.alpha_composite(tile(generic, 13, 25, 2, 3), (242, 374))

    # 7. Day Shift map (native 496 x 432) with crisp window daylight shafts derived from place_window()
    day_canvas = c.copy()
    sun_ov = Image.new("RGBA", day_canvas.size, (0, 0, 0, 0))
    sd = ImageDraw.Draw(sun_ov)
    for wx, wy in daylight_windows:
        sd.polygon([(wx, wy), (wx + 24, wy), (wx + 30, wy + 22), (wx + 6, wy + 22)], fill=(255, 248, 210, 22))
    day_canvas.alpha_composite(sun_ov)
    day_canvas.save(OUT_DIR / "office_day_16px.png")

    # 8. Night Shift base map (native 496 x 432): FIXED building lamps ONLY!
    # Per-desk quantized light pools are drawn dynamically in Pixi over each working agent.
    l0 = grade(c, 0.36, 0.38, 0.56)
    l1 = grade(c, 0.54, 0.55, 0.70)
    l2 = grade(c, 0.78, 0.76, 0.80)
    l3 = grade(c, 1.00, 0.96, 0.88)

    m1, m2, m3 = Image.new("L", c.size, 0), Image.new("L", c.size, 0), Image.new("L", c.size, 0)
    d1, d2, d3 = ImageDraw.Draw(m1), ImageDraw.Draw(m2), ImageDraw.Draw(m3)

    # Server Room ambient console & rack LED glow (clipped strictly inside walls x >= 277, y in 181..257)
    cm1, cm2 = Image.new("L", c.size, 0), Image.new("L", c.size, 0)
    cd1, cd2 = ImageDraw.Draw(cm1), ImageDraw.Draw(cm2)
    server_lamps = [
        (300, 214, 11),  # Left rack bank LED glow
        (368, 216, 15),  # Central dual-monitor ops console glow
        (440, 214, 11),  # Right rack bank LED glow
        (476, 214, 13),  # Live Hub Server Rack glow
    ]
    for sx, sy, rc in server_lamps:
        r1 = int(rc * 1.7)
        cd1.ellipse([sx - r1, sy - r1, sx + r1, sy + r1], fill=255)
        cd2.ellipse([sx - rc, sy - rc, sx + rc, sy + rc], fill=255)
    for cm in (cm1, cm2):
        cd = ImageDraw.Draw(cm)
        cd.rectangle([0, 0, 276, NATIVE_H], fill=0)
        cd.rectangle([0, 0, NATIVE_W, 180], fill=0)
        cd.rectangle([0, 258, NATIVE_W, NATIVE_H], fill=0)
    m1.paste(255, (0, 0), cm1)
    m2.paste(255, (0, 0), cm2)

    # Calm Café ambient lamps (capped at mid-warm l2 so empty lounge never outshines active desks!)
    cafe_lamps = [
        (320, 294, 11),  # Espresso bar lamp
        (458, 344, 13),  # East Café standing lamp
        (78, 376, 12),   # West Café standing lamp
    ]
    for sx, sy, rc in cafe_lamps:
        r2, r1 = int(rc * 1.55), int(rc * 2.15)
        d1.ellipse([sx - r1, sy - r1, sx + r1, sy + r1], fill=255)
        d2.ellipse([sx - r2, sy - r2, sx + r2, sy + r2], fill=255)

    night_16 = Image.composite(l1, l0, m1)
    night_16 = Image.composite(l2, night_16, m2)
    night_16 = Image.composite(l3, night_16, m3)

    # Starlit night windows derived directly from place_window() (zero drift!)
    for wx, wy in night_windows:
        ov = Image.new("RGBA", (26, 24), (16, 22, 56, 210))
        od = ImageDraw.Draw(ov)
        for sx, sy in [(4, 4), (15, 7), (21, 3), (8, 15), (18, 17)]:
            od.point((sx, sy), fill=(255, 248, 210, 255))
        night_16.alpha_composite(ov, (wx + 3, wy + 4))
    night_16.alpha_composite(Image.new("RGBA", (28, 24), (16, 22, 56, 185)), (234, 6))
    # Keep the tiny green Server Room keycard LED lit at night!
    ImageDraw.Draw(night_16).point((270, 212), fill=(92, 169, 122, 255))
    night_16.save(OUT_DIR / "office_night_16px.png")

    # 9. Props: static + animated coffee machine (C4), open fridge (C4), server rack, ginger cat, glass door
    coffee_im = Image.open(anim_dir / "animated_coffee.gif")
    coffee_im.seek(0)
    coffee_im.convert("RGBA").save(OUT_DIR / "prop_coffee_static.png")
    coffee_strip, cof_w, cof_h, cof_frames, cof_ms = gif_to_strip(anim_dir / "animated_coffee.gif")
    coffee_strip.save(OUT_DIR / "anim_coffee.png")

    fridge_open = kt.crop((11 * T, 26 * T + 6, 12 * T + 8, 29 * T))
    fridge_open.save(OUT_DIR / "prop_fridge_open.png")

    srv_strip, srv_w, srv_h, srv_frames, srv_ms = gif_to_strip(anim_dir / "animated_control_room_server.gif")
    srv_strip.save(OUT_DIR / "anim_server.png")

    srv_base = srv_strip.crop((0, 0, srv_w, srv_h))
    srv_left_strip, srv_left_w, srv_left_h, srv_left_frames = synth_server_strip(srv_base, num_frames=5, seed=107)
    srv_left_strip.save(OUT_DIR / "anim_server_left.png")
    srv_mid_strip, srv_mid_w, srv_mid_h, srv_mid_frames = synth_server_strip(srv_base, num_frames=7, seed=211)
    srv_mid_strip.save(OUT_DIR / "anim_server_mid.png")

    cat_strip, cat_w, cat_h, cat_frames, cat_ms = gif_to_strip(
        anim_dir / "animated_cat.gif", crop_box=(10, 0, 36, 16), recolor_ginger=True
    )
    cat_strip.save(OUT_DIR / "anim_kitty_cat.png")

    door_strip, door_w, door_h, door_frames, door_ms = gif_to_strip(
        anim_dir / "animated_door_glass_double.gif", crop_box=(0, 18, 32, 48)
    )
    door_strip.save(OUT_DIR / "anim_door_glass.png")

    # 9b. Occupied desk workstation kit overlays (48x47): desk + setup + chair (day + emissive-screen night)
    kit_w, kit_h = 48, 47
    chair_night = grade(chair_back, 0.36, 0.38, 0.56)
    desk_kits_meta: dict[str, dict[str, object]] = {}
    for desk_style, setup_name in sorted(used_desk_kits):
        kit_key = f"{desk_style}_{setup_name}"
        desk_im = desk_sprites[desk_style]
        setup_im = setup_sprites[setup_name]

        kit_base = Image.new("RGBA", (kit_w, kit_h), (0, 0, 0, 0))
        kit_base.alpha_composite(desk_im, (0, 3))
        kit_base.alpha_composite(setup_im, (0, 0))

        kit_day = kit_base.copy()
        kit_day.alpha_composite(chair_back, (15, 15))
        day_rel = f"desks/desk_{kit_key}_day.png"
        kit_day.save(OUT_DIR / day_rel)

        kit_night = grade(kit_base, 0.36, 0.38, 0.56)
        kit_night.alpha_composite(extract_lit_screens(setup_im), (0, 0))
        kit_night.alpha_composite(chair_night, (15, 15))
        night_rel = f"desks/desk_{kit_key}_night.png"
        kit_night.save(OUT_DIR / night_rel)

        desk_kits_meta[kit_key] = {
            "day": day_rel,
            "night": night_rel,
            "w": kit_w,
            "h": kit_h,
        }

    # 10. UI Emotes (exclamation mark for waiting on operator input, Zzz for idle)
    def draw_waiting_emote() -> Image.Image:
        im = Image.new("RGBA", (16, 16), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        d.rectangle([2, 1, 13, 11], fill=(255, 248, 231, 255), outline=INK)
        d.rectangle([1, 2, 14, 10], fill=(255, 248, 231, 255), outline=INK)
        d.rectangle([2, 2, 13, 10], fill=(255, 248, 231, 255))
        d.rectangle([6, 11, 9, 12], fill=(255, 248, 231, 255))
        d.point((6, 12), fill=INK)
        d.point((9, 12), fill=INK)
        d.rectangle([7, 13, 8, 13], fill=(255, 248, 231, 255))
        d.point((7, 14), fill=INK)
        d.point((8, 14), fill=INK)
        d.rectangle([7, 3, 8, 7], fill=(217, 106, 98, 255))
        d.rectangle([7, 9, 8, 10], fill=(217, 106, 98, 255))
        return im

    def draw_zzz_emote() -> Image.Image:
        im = Image.new("RGBA", (16, 16), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        d.rectangle([2, 1, 13, 11], fill=(255, 248, 231, 255), outline=INK)
        d.rectangle([1, 2, 14, 10], fill=(255, 248, 231, 255), outline=INK)
        d.rectangle([2, 2, 13, 10], fill=(255, 248, 231, 255))
        d.rectangle([7, 11, 8, 12], fill=(255, 248, 231, 255))
        d.point((7, 13), fill=INK)
        d.point((8, 13), fill=INK)
        for x in range(5, 11):
            d.point((x, 4), fill=INK)
            d.point((x, 9), fill=INK)
        for i in range(4):
            d.point((9 - i, 5 + i), fill=INK)
            d.point((10 - i, 5 + i), fill=INK)
        return im

    def draw_background_emote() -> Image.Image:
        """4-frame 18x18 animated pixel hourglass in Style A cream+ink bubble (lemon sand)."""
        fw, fh = 18, 18
        cream = (255, 248, 231, 255)
        bevel = (232, 222, 200, 255)
        lemon = (220, 171, 60, 255)
        lemon_hi = (247, 214, 118, 255)

        def base_hourglass() -> Image.Image:
            im = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
            d = ImageDraw.Draw(im)
            d.rectangle([2, 1, 15, 13], fill=cream, outline=INK)
            d.rectangle([1, 2, 16, 12], fill=cream, outline=INK)
            d.rectangle([2, 2, 15, 12], fill=cream)
            d.line([(2, 12), (15, 12)], fill=bevel)
            d.rectangle([7, 13, 10, 14], fill=cream)
            d.point((7, 14), fill=INK)
            d.point((10, 14), fill=INK)
            d.rectangle([8, 15, 9, 15], fill=cream)
            d.point((8, 16), fill=INK)
            d.point((9, 16), fill=INK)
            # Hourglass frame
            d.line([(5, 3), (12, 3)], fill=INK)
            d.line([(5, 11), (12, 11)], fill=INK)
            for pt in (
                (6, 4), (11, 4), (6, 5), (11, 5), (7, 6), (10, 6),
                (8, 7), (9, 7),
                (7, 8), (10, 8), (6, 9), (11, 9), (6, 10), (11, 10),
            ):
                d.point(pt, fill=INK)
            return im

        frames: list[Image.Image] = []
        # Frame 0: full top bulb, tiny pile at bottom
        f0 = base_hourglass()
        d = ImageDraw.Draw(f0)
        d.line([(7, 4), (10, 4)], fill=lemon_hi)
        d.line([(7, 5), (10, 5)], fill=lemon)
        d.line([(8, 6), (9, 6)], fill=lemon)
        d.line([(8, 10), (9, 10)], fill=lemon)
        frames.append(f0)

        # Frame 1: half top, falling stream, growing bottom
        f1 = base_hourglass()
        d = ImageDraw.Draw(f1)
        d.line([(7, 5), (10, 5)], fill=lemon)
        d.line([(8, 6), (9, 6)], fill=lemon)
        d.point((8, 7), fill=lemon_hi)
        d.point((8, 8), fill=lemon_hi)
        d.line([(8, 9), (9, 9)], fill=lemon)
        d.line([(7, 10), (10, 10)], fill=lemon)
        frames.append(f1)

        # Frame 2: low top, falling stream, nearly full bottom
        f2 = base_hourglass()
        d = ImageDraw.Draw(f2)
        d.line([(8, 6), (9, 6)], fill=lemon)
        d.point((9, 7), fill=lemon_hi)
        d.line([(8, 8), (9, 8)], fill=lemon_hi)
        d.line([(7, 9), (10, 9)], fill=lemon)
        d.line([(7, 10), (10, 10)], fill=lemon)
        frames.append(f2)

        # Frame 3: bottom full before flip
        f3 = base_hourglass()
        d = ImageDraw.Draw(f3)
        d.line([(8, 8), (9, 8)], fill=lemon_hi)
        d.line([(7, 9), (10, 9)], fill=lemon)
        d.line([(7, 10), (10, 10)], fill=lemon)
        frames.append(f3)

        strip = Image.new("RGBA", (fw * len(frames), fh), (0, 0, 0, 0))
        for i, f in enumerate(frames):
            strip.alpha_composite(f, (i * fw, 0))
        return strip

    draw_waiting_emote().save(OUT_DIR / "emote_waiting.png")
    draw_zzz_emote().save(OUT_DIR / "emote_zzz.png")
    draw_background_emote().save(OUT_DIR / "emote_background.png")

    # 11. Extract 18 verified office characters: 7-pose strip (112x32) + 16x16 bust + 384x32 walk
    characters_meta = []
    for idx, cname in enumerate(ROSTER_18):
        idle_path = char_dir / f"{cname}_idle_16x16.png"
        sit_path = char_dir / f"{cname}_sit3_16x16.png"
        read_path = char_dir / f"{cname}_reading_16x16.png"
        if not read_path.exists():
            read_path = char_dir / f"{cname}_read_16x16.png"
        run_path = char_dir / f"{cname}_run_16x16.png"
        if not run_path.exists():
            run_path = char_dir / f"{cname}_run16x16.png"
        for req in (idle_path, sit_path, read_path, run_path):
            if not req.exists():
                raise FileNotFoundError(f"Missing verified sprite sheet for {cname}: {req}")

        idle = Image.open(idle_path).convert("RGBA")
        sit = Image.open(sit_path).convert("RGBA")
        read = Image.open(read_path).convert("RGBA")

        poses = Image.new("RGBA", (7 * 16, 32), (0, 0, 0, 0))
        for p_idx in range(4):
            poses.alpha_composite(idle.crop((p_idx * 16, 0, (p_idx + 1) * 16, 32)), (p_idx * 16, 0))
        poses.alpha_composite(sit.crop((0, 0, 16, 32)), (4 * 16, 0))
        poses.alpha_composite(sit.crop((6 * 16, 0, 7 * 16, 32)), (5 * 16, 0))
        poses.alpha_composite(read.crop((0, 0, 16, 32)), (6 * 16, 0))
        poses.save(chars_out / f"char_{idx:02d}_poses.png")

        bust = idle.crop((3 * 16, 8, 4 * 16, 24))
        bust.save(chars_out / f"char_{idx:02d}_bust.png")

        Image.open(run_path).convert("RGBA").save(chars_out / f"char_{idx:02d}_walk.png")

        characters_meta.append(
            {
                "index": idx,
                "name": cname,
                "gender": "f" if cname in FEMALE_NAMES else "m",
                "poses": f"chars/char_{idx:02d}_poses.png",
                "walk": f"chars/char_{idx:02d}_walk.png",
                "bust": f"chars/char_{idx:02d}_bust.png",
            }
        )

    # 11b. Render 4 code-drawn swarm-worker robot strips + square icons
    drones_meta = build_drones(OUT_DIR)

    # 12. Single source of truth: floor_manifest.json (ALL coords in native 16px pixels!)
    # 31x27 walkable tile grid ('.' walkable, '#' wall/blocked exterior) matching Option A walls & doorways:
    # Open West Hall (tx=1..16) connects seamlessly to the central spine (tx=14..16) and Café;
    # East spine wall at tx=17 encloses the NE Quiet Room (doorway at ty=3..5) and the Server Room (ty=11..16).
    nav_grid = [
        "###############################",  # y=0   north outer wall
        "###############################",  # y=1   wall face
        "#................#............#",  # y=2   Open West Hall + Lobby (door tx=15) | Quiet Room
        "#.............................#",  # y=3   Open West Hall + Quiet Room doorway (tx=17)
        "#.............................#",  # y=4   Open West Hall + Quiet Room doorway
        "#.............................#",  # y=5   Open West Hall + Quiet Room doorway
        "#................#............#",  # y=6   Open West Hall + Spine | Quiet Room
        "#................#............#",  # y=7
        "#................#............#",  # y=8
        "#................#............#",  # y=9
        "#................#............#",  # y=10  bottom aisle of Quiet Room
        "#................##############",  # y=11  Quiet Room / Server Room divider wall cap
        "#................##############",  # y=12  Server Room north wall face
        "#................##############",  # y=13  Server Room (closed behind glass security door)
        "#................##############",  # y=14  Server Room
        "#................##############",  # y=15  Server Room
        "#................##############",  # y=16  Server Room / Café kitchen north wall
        "#................##############",  # y=17  Café kitchen wall face
        "#.............................#",  # y=18  Open West Hall | Café archway + East Café
        "#.............................#",  # y=19
        "#.............................#",  # y=20
        "##########....................#",  # y=21  West Hall / West Café divider (tx=0..9) + wide open passage (tx=10..16)
        "#.............................#",  # y=22  open L-shaped café interior
        "#.............................#",  # y=23
        "#.............................#",  # y=24
        "#.............................#",  # y=25
        "###############################",  # y=26  south outer wall
    ]
    assert len(nav_grid) == H_TILES and all(len(r) == W_TILES for r in nav_grid)

    manifest = {
        "tileSize": T,
        "widthTiles": W_TILES,
        "heightTiles": H_TILES,
        "nativeWidth": NATIVE_W,
        "nativeHeight": NATIVE_H,
        "navGrid": nav_grid,
        "maps": {
            "day": "office_day_16px.png",
            "night": "office_night_16px.png",
        },
        "props": {
            "coffeeStatic": {"src": "prop_coffee_static.png", "x": 314, "y": 283, "w": 16, "h": 32},
            "coffeeAnim": {
                "src": "anim_coffee.png",
                "x": 314,
                "y": 283,
                "frameW": cof_w,
                "frameH": cof_h,
                "frames": cof_frames,
                "durationMs": cof_ms,
            },
            "fridgeOpen": {"src": "prop_fridge_open.png", "x": 470, "y": 266, "w": 24, "h": 42},
            "serverRack": {
                "src": "anim_server.png",
                "x": 468,
                "y": 188,
                "frameW": srv_w,
                "frameH": srv_h,
                "frames": srv_frames,
                "durationMs": srv_ms,
            },
            "serverRacks": [
                {
                    "src": "anim_server_left.png",
                    "x": 292,
                    "y": 188,
                    "frameW": srv_left_w,
                    "frameH": srv_left_h,
                    "frames": srv_left_frames,
                    "durationMs": 620,
                },
                {
                    "src": "anim_server_mid.png",
                    "x": 432,
                    "y": 188,
                    "frameW": srv_mid_w,
                    "frameH": srv_mid_h,
                    "frames": srv_mid_frames,
                    "durationMs": 430,
                },
                {
                    "src": "anim_server.png",
                    "x": 468,
                    "y": 188,
                    "frameW": srv_w,
                    "frameH": srv_h,
                    "frames": srv_frames,
                    "durationMs": srv_ms,
                },
            ],
            "kittyCat": {
                "src": "anim_kitty_cat.png",
                "frameW": cat_w,
                "frameH": cat_h,
                "frames": cat_frames,
                "durationMs": cat_ms,
                "napX": 430,
                "napY": 376,
            },
            "entranceDoor": {
                "src": "anim_door_glass.png",
                "x": 232,
                "y": 3,
                "frameW": door_w,
                "frameH": door_h,
                "frames": door_frames,
                "durationMs": door_ms,
                "spawnX": 248,
                "spawnY": 44,
            },
            "deskKits": desk_kits_meta,
        },
        "emotes": {
            "waiting": "emote_waiting.png",
            "zzz": "emote_zzz.png",
            "background": {
                "src": "emote_background.png",
                "frameW": 18,
                "frameH": 18,
                "frames": 4,
                "durationMs": 550,
            },
        },
        "desks": desks,
        "cafeSpots": [
            {"id": "espresso", "kind": "coffee", "x": 322, "y": 318, "pose": "back"},
            {"id": "fridge", "kind": "fridge", "x": 474, "y": 314, "pose": "back"},
            {"id": "sofa-east-1", "kind": "sofa", "x": 416, "y": 348, "pose": "read"},
            {"id": "sofa-east-2", "kind": "sofa", "x": 436, "y": 348, "pose": "read"},
            {"id": "sofa-west-1", "kind": "sofa", "x": 39, "y": 374, "pose": "read"},
            {"id": "sofa-west-2", "kind": "sofa", "x": 58, "y": 374, "pose": "read"},
            {"id": "table-east-l", "kind": "table", "x": 280, "y": 352, "pose": "sit_r"},
            {"id": "table-east-r", "kind": "table", "x": 338, "y": 352, "pose": "sit_l"},
            {"id": "table-west-l", "kind": "table", "x": 106, "y": 382, "pose": "sit_r"},
            {"id": "table-west-r", "kind": "table", "x": 164, "y": 382, "pose": "sit_l"},
            {"id": "bistro-east-l", "kind": "table", "x": 290, "y": 402, "pose": "sit_r"},
            {"id": "bistro-west-l", "kind": "table", "x": 188, "y": 394, "pose": "sit_r"},
        ],
        "characters": characters_meta,
        "drones": drones_meta,
    }

    (OUT_DIR / "floor_manifest.json").write_text(f"{json.dumps(manifest, indent=2)}\n", encoding="utf-8")
    print(
        f"Built fleacircus assets into {OUT_DIR}: {NATIVE_W}x{NATIVE_H} Day/Night, "
        f"{len(desks)} desks, {len(characters_meta)} characters, {len(drones_meta)} drones."
    )


if __name__ == "__main__":
    build_all()
