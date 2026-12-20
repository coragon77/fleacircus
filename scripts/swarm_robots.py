#!/usr/bin/env python3
"""
Original 1950s tin-toy robot sprites for Fleacircus swarm workers.

Pure code-defined pixel art (no LimeZu source pixels): every robot is a set of
character grids plus a palette, rendered deterministically with Pillow.

Each robot yields a horizontal strip of FRAME_W x FRAME_H frames:
  frame 0      landed / waiting  (sleepy standby eyes, lamps out, no thrust)
  frames 1..8  working loop (thrust or clockwork + lamps + one tell per robot)
plus a square ICON x ICON bust (awake, at rest).

Grid legend: '.' = untouched, letters = palette keys, digits and a few
lowercase letters = lamp/eye slots that each robot recolours per frame.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from PIL import Image

FRAME_W, FRAME_H = 24, 32
HOVER_FRAMES = 8
FRAME_MS = 110
ICON = 16
CX = FRAME_W // 2

RGBA = tuple[int, int, int, int]
Palette = dict[str, RGBA]


def rgb(hex_: str, a: int = 255) -> RGBA:
    hex_ = hex_.lstrip("#")
    return (int(hex_[0:2], 16), int(hex_[2:4], 16), int(hex_[4:6], 16), a)


# Shared inks and materials. K/k/j are LimeZu's own three character outline inks.
COMMON: Palette = {
    "K": rgb("3a3a50"),
    "k": rgb("46465e"),
    "j": rgb("565972"),
    # cream enamel
    "W": rgb("fff8e7"),
    "w": rgb("dccdb2"),
    "v": rgb("b9a98e"),
    # chrome
    "S": rgb("ebe4f2"),
    "s": rgb("989ebe"),
    "t": rgb("6c6e85"),
    "T": rgb("4e5068"),
    # flame
    "F": rgb("fff6d0"),
    "f": rgb("ffc94a"),
    "o": rgb("f08a3c"),
    # glass (translucent: the floor shows through the fishbowl)
    "H": rgb("f4fdff"),
    "G": rgb("bfeef4", 150),
    "g": rgb("7cc6d6", 150),
    "i": rgb("3f8296", 180),
    # signal red
    "R": rgb("f2705c"),
    "r": rgb("d24f42"),
    "d": rgb("8e3731"),
    "P": rgb("2d2c3f"),
}

# Body enamels, light to dark. C sits on the cockpit accent tokens (coral, sky, lemon, mint).
CORAL: Palette = {"A": rgb("f7a892"), "B": rgb("e47c6d"), "C": rgb("cf5850"), "D": rgb("a03d42"), "E": rgb("6f2a37")}
TEAL: Palette = {"A": rgb("a6e3e2"), "B": rgb("63b7c4"), "C": rgb("4592a4"), "D": rgb("2f6d82"), "E": rgb("224a60")}
LEMON: Palette = {"A": rgb("ffe89a"), "B": rgb("f0c452"), "C": rgb("dcab3c"), "D": rgb("a87628"), "E": rgb("724a20")}
MINT: Palette = {"A": rgb("b9efc4"), "B": rgb("7dca95"), "C": rgb("5ca97a"), "D": rgb("3c7c5c"), "E": rgb("285545")}

# Lamp states: (highlight, base)
LEMON_ON = (rgb("fffbd6"), rgb("ffd75e"))
LEMON_DIM = (rgb("c99a45"), rgb("9a7434"))
EMBER = (rgb("d98a4a"), rgb("a8603a"))
RED_ON, RED_OFF = rgb("ff8a6e"), rgb("8e3731")
MINT_ON = (rgb("d2fadb"), rgb("76d394"))
MINT_OFF = (rgb("3f8260"), rgb("326a50"))


def block(text: str) -> list[str]:
    return text.strip("\n").split("\n")


def full(text: str) -> list[str]:
    rows = block(text)
    for i, r in enumerate(rows):
        assert len(r) == FRAME_W, f"row {i} has {len(r)} cols, expected {FRAME_W}: {r!r}"
    return rows


def paint(img: Image.Image, rows: list[str], pal: Palette, x0: int = 0, y0: int = 0) -> None:
    px = img.load()
    assert px is not None
    for dy, row in enumerate(rows):
        for dx, ch in enumerate(row):
            if ch == ".":
                continue
            x, y = x0 + dx, y0 + dy
            if 0 <= x < img.width and 0 <= y < img.height:
                px[x, y] = pal[ch]


def arc(img: Image.Image, y: int, half: int, color: str, alpha: int) -> None:
    """Front edge of a ring seen from above: a flat run with both ends lifted one pixel."""
    px = img.load()
    assert px is not None
    for x in range(CX - half, CX + half):
        px[x, y] = rgb(color, alpha)
    for x in (CX - half - 1, CX + half):
        px[x, y - 1] = rgb(color, alpha * 2 // 3)


def ring(img: Image.Image, y: int, half: int, color: str, alpha: int) -> None:
    """A whole ring lying on the floor: three rows tall, 2 * half wide."""
    px = img.load()
    assert px is not None
    for x in range(CX - half + 1, CX + half - 1):
        px[x, y - 1] = rgb(color, alpha * 2 // 3)
        px[x, y + 1] = rgb(color, alpha)
    for x in (CX - half, CX + half - 1):
        px[x, y] = rgb(color, alpha)


def blank() -> Image.Image:
    return Image.new("RGBA", (FRAME_W, FRAME_H), (0, 0, 0, 0))


# render(awake, h, flying): awake lights eyes and lamps, h is the loop phase 0..7,
# flying selects the airborne pose plus thrust.
Render = Callable[[bool, int, bool], Image.Image]


@dataclass(frozen=True)
class Robot:
    id: str
    name: str
    render: Render
    icon_box: tuple[int, int]  # top-left of the ICON crop, taken from the awake resting pose
    grounded: bool = False  # works standing on the floor: no hover bob or hover pad while seated


# ---------------------------------------------------------------------------
# 1. BOXER — coral box-head tin robot on rocket boots, coil antenna
# ---------------------------------------------------------------------------

BOXER_HEAD = full(
    """
......jjkkkkkkkkkk......
.....KAAAAAAAAABBCK.....
....kKAD12DBBD12DCKk....
...KSKAD33DBBD33DCKsK...
...KsKAD33DBBD33DCKtK...
....kKABDDBBBBDDBCKk....
.....KAWkWkWWkWkWCK.....
.....KBCCCCCCCCCCDK.....
......KKKKKKKKKKKK......
"""
)  # rows 8..16

BOXER_REST_BODY = full(
    """
.....KsKWWWWWWWwKtK.....
.....KSKW4W55W6wKsK.....
.....KsKwwwwwwwvKtK.....
....KBCKCDCCCCDDKBCK....
....KCKKKKKKKKKKKKCK....
.....K..KstKKstK..K.....
.......KABCKKABCK.......
......KBBCDKKBBCDK......
.......KKKK..KKKK.......
"""
)  # rows 17..25

BOXER_FLY_BODY = full(
    """
....KKsKWWWWWWWwKtKK....
...KSsKKW4W55W6wKKstK...
..KBCK.KwwwwwwwvK.KBCK..
..KCK..KCDCCCCDDK..KCK..
...K...KKKKKKKKKK...K...
........KstKKstK........
.......KABCKKABCK.......
......KBBCDKKBBCDK......
.......KKKK..KKKK.......
"""
)  # rows 17..25

# coil antenna with a lamp ball, rows 3..7, keyed by sway
BOXER_ANTENNA = {
    0: block(
        """
...........kk...........
..........k78k..........
..........k89k..........
............t...........
...........t............
"""
    ),
    -1: block(
        """
..........kk............
.........k78k...........
.........k89k...........
...........t............
...........t............
"""
    ),
    1: block(
        """
............kk..........
...........k78k.........
...........k89k.........
............t...........
............t...........
"""
    ),
}

BOOT_FLAMES = [
    block(
        """
fFFf
.fF.
.o..
....
"""
    ),
    block(
        """
fFFf
.Ff.
.ff.
..o.
"""
    ),
    block(
        """
oFFo
.FF.
..f.
....
"""
    ),
]


def boxer(awake: bool, h: int, flying: bool) -> Image.Image:
    pal = {**COMMON, **CORAL}
    dy = 2
    if awake:
        pal["1"], pal["2"], pal["3"] = LEMON_ON[0], LEMON_ON[1], LEMON_ON[1]
        pal["7"], pal["8"], pal["9"] = LEMON_ON[0], LEMON_ON[1], rgb("f2c14a")
    else:  # lids down over the top third, antenna lamp out
        pal["1"], pal["2"], pal["3"] = CORAL["D"], CORAL["D"], LEMON_DIM[0]
        pal["7"], pal["8"], pal["9"] = LEMON_DIM[0], LEMON_DIM[1], LEMON_DIM[1]
    step = (h // 2) % 4  # chest lamps: red, lemon, mint, all
    pal["4"] = RED_ON if (awake and step in (0, 3)) else RED_OFF
    pal["5"] = LEMON_ON[1] if (awake and step in (1, 3)) else LEMON_DIM[1]
    pal["6"] = MINT_ON[1] if (awake and step in (2, 3)) else MINT_OFF[0]
    img = blank()
    sway = (0, 1, 0, -1)[(h // 2) % 4] if flying else 0
    paint(img, BOXER_ANTENNA[sway], pal, 0, 3 + dy)
    paint(img, BOXER_HEAD, pal, 0, 8 + dy)
    paint(img, BOXER_FLY_BODY if flying else BOXER_REST_BODY, pal, 0, 17 + dy)
    if flying:
        paint(img, BOOT_FLAMES[(0, 1, 2, 1)[h % 4]], pal, 7, 26 + dy)
        paint(img, BOOT_FLAMES[(1, 2, 1, 0)[h % 4]], pal, 13, 26 + dy)
    return img


# ---------------------------------------------------------------------------
# 2. BUBBLE — teal bell-skirt robot, fishbowl globe with two valve eyes
# ---------------------------------------------------------------------------

BUBBLE_GLOBE = full(
    """
.........jjjjjj.........
.......jjHHGGGGkk.......
......jGHGGGGGGGgK......
......jHGGGGGGGGgK......
......KGG12GG34GgK......
......KGg22GG44ggK......
"""
)  # rows 4..9

BUBBLE_REST_BODY = full(
    """
......KggstggstgiK......
.......KKggggiiKK.......
......KSSsssssstTK......
......KKKKKKKKKKKK......
.....KsKAABBBBBCKtK.....
.....KSKABB56BBCKsK.....
.....KsKBBBBBBCCKtK.....
....KRrKBCCCCCCDKRrK....
.....KKAABBBBBBCCKK.....
"""
)  # rows 10..18

BUBBLE_FLY_BODY = full(
    """
...KK.KggstggstgiK.KK...
..KRrK.KKggggiiKK.KRrK..
..KrdKKSSsssssstTKKrdK..
...KsKKKKKKKKKKKKKKsK...
....KSsKAABBBBBCKstK....
.....KKKABB56BBCKKK.....
.......KBBBBBBCCK.......
.......KBCCCCCCDK.......
......KAABBBBBBCCK......
"""
)  # rows 10..18

BUBBLE_SKIRT = full(
    """
.....KAABBBBBBBBCCK.....
....KWWWWWWWWWWWWwwK....
....KBCCCCCCCCCCCCDK....
....KSSsssssssssstTK....
.....KKKKKKKKKKKKKK.....
"""
)  # rows 19..23

# hover rings fall away under the skirt: stage -> (row, half width, alpha)
RING_STAGES = ((29, 4, 235), (30, 5, 165), (31, 6, 95))


def bubble(awake: bool, h: int, flying: bool) -> Image.Image:
    pal = {**COMMON, **TEAL}
    dy = 4
    left_on = awake and (not flying or h % 8 < 4)
    right_on = awake and (not flying or h % 8 >= 4)
    pal["1"], pal["2"] = LEMON_ON if left_on else EMBER
    pal["3"], pal["4"] = LEMON_ON if right_on else EMBER
    pal["5"], pal["6"] = (RED_ON, COMMON["r"]) if (awake and h % 4 < 2) else (COMMON["d"], COMMON["d"])
    img = blank()
    paint(img, BUBBLE_GLOBE, pal, 0, 4 + dy)
    paint(img, BUBBLE_FLY_BODY if flying else BUBBLE_REST_BODY, pal, 0, 10 + dy)
    paint(img, BUBBLE_SKIRT, pal, 0, 19 + dy)
    if flying:
        for stage in (h % 4, (h + 2) % 4):
            if stage < len(RING_STAGES):
                y, half, alpha = RING_STAGES[stage]
                arc(img, y, half, "dff8ff", alpha)
    return img


# ---------------------------------------------------------------------------
# 3. TICKER — tall lemon wind-up tin can: porthole cyclops, beacon cap, side key
#    The one robot that stays on the ground: frames 1..8 run its clockwork
#    (key turns, body shudders, lens scans, chest lamps step); frame 0 is
#    "run down" (key stopped edge-on, body slumped 1 px, lid down, beacon off).
# ---------------------------------------------------------------------------

TICKER_BODY = full(
    """
..........KpqK..........
........jjAABBkk........
.......jAABBBBBCk.......
.......KRRRRRRrdK.......
.......KAS1234tDK.......
.......KAs5678tDK.......
.......KAs9abctDK.......
.......KABsttTCDK.......
.......KWWWWWWwwK.......
.....KsKAABBBBCDKtK.....
....KBCKABlmnBCDKBCK....
....KCKKABBBBBCDKKCK....
.....K.KABBBBBCDK.K.....
.......KABBBBBCDK.......
.......KABBBBBCDK.......
.......KABBBBBCDK.......
.......KWWWWWWwwK.......
.......KKKKKKKKKK.......
........KstKKstK........
......KBBCK..KBBCK......
......KKKKK..KKKKK......
"""
)  # 21 rows; feet land on y 27 like the others when painted at y 7

# Wind-up key seen from the front as it turns: bow face-on, half-turned, edge-on.
# Column 0 is the stem that meets the body's right outline.
TICKER_KEY_FACE = block(
    """
..KKK.
.KSSsK
tKSKsK
.KSSsK
..KKK.
"""
)
TICKER_KEY_HALF = block(
    """
..KK..
.KSsK.
tKSsK.
.KSsK.
..KK..
"""
)
TICKER_KEY_EDGE = block(
    """
..K...
.KsK..
tKsK..
.KsK..
..K...
"""
)
TICKER_KEY_TURN = (TICKER_KEY_FACE, TICKER_KEY_HALF, TICKER_KEY_EDGE, TICKER_KEY_HALF)

GLASS_HI, GLASS, GLASS_LO, GLASS_DIM = rgb("f4fdff"), rgb("9fe0ec"), rgb("5fb0c2"), rgb("6f9fae")


def porthole_lens(pupil_x: int, sleepy: bool) -> Palette:
    """4x3 porthole lens, slots 1..4 / 5..8 / 9,a,b,c; the pupil is 2x2 on the lower two rows."""
    pupil = COMMON["P"]
    grid = [
        [GLASS_HI, GLASS, GLASS, GLASS],
        [GLASS, GLASS, GLASS, GLASS_LO],
        [GLASS, GLASS, GLASS_LO, GLASS_LO],
    ]
    for row in (1, 2):
        grid[row][pupil_x] = pupil
        grid[row][pupil_x + 1] = pupil
    if sleepy:  # chrome lid over the top row, glass gone dull
        grid[0] = [COMMON["t"]] * 4
        for row in (1, 2):
            grid[row] = [c if c == pupil else GLASS_DIM for c in grid[row]]
    keys = "123456789abc"
    return {keys[r * 4 + c]: grid[r][c] for r in range(3) for c in range(4)}


def ticker(awake: bool, h: int, flying: bool) -> Image.Image:
    pal = {**COMMON, **LEMON}
    scan = (1, 1, 0, 0, 1, 1, 2, 2)[h % 8] if flying else 1
    pal.update(porthole_lens(scan, sleepy=not awake))
    beacon = awake and h % 4 < 2
    pal["p"], pal["q"] = (rgb("ffc2a8"), RED_ON) if beacon else (COMMON["R"], COMMON["r"])
    for i, slot in enumerate("lmn"):
        if not awake:
            pal[slot] = LEMON_DIM[1]
        else:
            pal[slot] = LEMON_ON[0] if flying and i == (h // 2) % 3 else LEMON_DIM[0]
    # Running: a 1 px clockwork shudder on the off-beat. Run down: slumped 1 px.
    dy = 6 + ((h % 2) if flying else 1)
    img = blank()
    paint(img, TICKER_BODY, pal, 0, dy)
    # Each key phase holds for 2 frames so the turn reads as rotation, not flicker.
    key = TICKER_KEY_TURN[(h // 2) % 4] if flying else TICKER_KEY_EDGE
    paint(img, key, pal, 17, dy + 12)
    return img


# ---------------------------------------------------------------------------
# 4. SAUCER — mint robot whose head is a flying saucer with chasing rim lamps
# ---------------------------------------------------------------------------

SAUCER_HEAD = full(
    """
...........aa...........
...........kk...........
........jjjjjjjj........
......jjAAAAAABBkk......
....jjAAAAABBBBBBBkk....
...jAAABBBBBBBBBBBBCk...
...K1s2s3s4ss5s6s7s8K...
....KEEEefEEEEefEEEK....
....KEEExxEEEExxEEEK....
.....KKDDDDDDDDDEKK.....
.......KKKKKKKKKK.......
..........KsTK..........
........KKKKKKKK........
"""
)  # rows 5..17

SAUCER_REST_BODY = full(
    """
......KsKABBBBCKtK......
......KSKBBmqCCKsK......
.....KBCKBCCCCDKBCK.....
......KKKKKKKKKKKK......
.........KsKKtK.........
........KBCKKBCK........
.........KK..KK.........
"""
)  # rows 18..24

SAUCER_FLY_BODY = full(
    """
......KsKABBBBCKtK......
.....KSKKBBmqCCKKsK.....
...KBCK.KBCCCCDK.KBCK...
....KK..KKKKKKKK..KK....
........KBCKKBCK........
.........KK..KK.........
"""
)  # rows 18..23

RIM_LAMP_OFF = rgb("7a7f9c")
# grav ring under the tucked feet breathes in place: (half width, alpha) per phase
GRAV_RING = ((4, 230), (5, 170), (6, 110), (5, 170))


def saucer(awake: bool, h: int, flying: bool) -> Image.Image:
    pal = {**COMMON, **MINT}
    dy = 3
    if awake:
        pal["e"], pal["f"], pal["x"] = LEMON_ON[0], LEMON_ON[1], LEMON_ON[1]
    else:  # eyes narrowed to dim slits
        pal["e"], pal["f"], pal["x"] = MINT["E"], MINT["E"], LEMON_DIM[0]
    for i, slot in enumerate("12345678"):
        if not awake:
            pal[slot] = RIM_LAMP_OFF
        elif not flying:
            pal[slot] = LEMON_DIM[0]
        elif i == h % 8:
            pal[slot] = LEMON_ON[0]
        elif i == (h - 1) % 8:
            pal[slot] = LEMON_ON[1]
        else:
            pal[slot] = LEMON_DIM[1]
    pal["a"] = RED_ON if (awake and h % 4 < 2) else RED_OFF
    pal["m"], pal["q"] = MINT_ON if awake else MINT_OFF
    img = blank()
    paint(img, SAUCER_HEAD, pal, 0, 5 + dy)
    paint(img, SAUCER_FLY_BODY if flying else SAUCER_REST_BODY, pal, 0, 18 + dy)
    if flying:
        half, alpha = GRAV_RING[h % 4]
        ring(img, 29, half, "fff3b0", alpha)
    return img


ROBOTS: tuple[Robot, ...] = (
    Robot("drone_1", "Boxer", boxer, (4, 9)),
    Robot("drone_2", "Bubble", bubble, (4, 7)),
    Robot("drone_3", "Ticker", ticker, (4, 6), grounded=True),
    Robot("drone_4", "Saucer", saucer, (4, 7)),
)


def build_frames(robot: Robot) -> list[Image.Image]:
    return [robot.render(False, 0, False)] + [robot.render(True, h, True) for h in range(HOVER_FRAMES)]


def build_strip(robot: Robot) -> Image.Image:
    frames = build_frames(robot)
    strip = Image.new("RGBA", (FRAME_W * len(frames), FRAME_H), (0, 0, 0, 0))
    for i, f in enumerate(frames):
        strip.alpha_composite(f, (i * FRAME_W, 0))
    return strip


def build_icon(robot: Robot) -> Image.Image:
    x, y = robot.icon_box
    return robot.render(True, 0, False).crop((x, y, x + ICON, y + ICON))
