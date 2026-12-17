"""Generate the 88x31 webring button and 468x60 banner for linking to the map.

    python make-button.py

Writes frontend/public/button/miladycraft-88x31.gif, miladycraft-468x60.gif,
miladycraft-600x90.gif (sized for a remibooru profile link) and
miladycraft-480x300.png (the picture on the 777.network hub's front page). The backgrounds are cut from the real level-4 tiles,
so rerun this if the map is re-rendered.
"""

import math
import os

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
PUBLIC = os.path.join(HERE, "frontend", "public")
OUT = os.path.join(PUBLIC, "button")
FONT_TTF = os.path.join(HERE, "frontend", "fonts", "RemiliaMincho-Regular.ttf")

# 5x7 bitmap font: at 88x31 any antialiased face turns to mush, and a hand
# drawn pixel font is the look anyway.
GLYPHS = {
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "I": ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
    ">": ["10000", "01000", "00100", "00010", "00100", "01000", "10000"],
    " ": ["00000"] * 7,
}

BLACK = (0, 0, 0)
WHITE = (255, 255, 255)
GOLD = [(255, 255, 210), (255, 246, 140), (255, 226, 70), (255, 196, 30),
        (255, 160, 20), (240, 120, 20), (210, 80, 20)]
PINK = [(255, 235, 250), (255, 200, 240), (255, 160, 225), (250, 120, 205),
        (235, 90, 185), (215, 60, 165), (190, 40, 145)]


def text_width(s):
    return len(s) * 6 - 1


def draw_text(img, x, y, s, ramp, scale=1):
    """Bitmap text with a per-row gradient and a 1px black outline."""
    px = img.load()
    w, h = img.size
    cells = []
    for i, ch in enumerate(s):
        g = GLYPHS[ch]
        for gy, row in enumerate(g):
            for gx, bit in enumerate(row):
                if bit == "1":
                    for sx in range(scale):
                        for sy in range(scale):
                            cells.append((x + (i * 6 + gx) * scale + sx,
                                          y + gy * scale + sy, gy))
    for cx, cy, _ in cells:
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1, 2):
                if 0 <= cx + dx < w and 0 <= cy + dy < h:
                    px[cx + dx, cy + dy] = BLACK
    for cx, cy, gy in cells:
        if 0 <= cx < w and 0 <= cy < h:
            px[cx, cy] = ramp[gy]


def load_map():
    """Stitch level 4 of the day map: the whole world at 710px."""
    level = os.path.join(PUBLIC, "tiles", "default", "4")
    tiles = {}
    for name in os.listdir(level):
        cx, cy = map(int, name.split(".")[0].split("_"))
        tiles[(cx, cy)] = Image.open(os.path.join(level, name)).convert("RGB")
    cols = max(c for c, _ in tiles) + 1
    rows = max(r for _, r in tiles) + 1
    out = Image.new("RGB", (cols * 256, rows * 256))
    for (cx, cy), t in tiles.items():
        out.paste(t, (cx * 256, cy * 256))
    return out


def darken(img, k):
    return Image.eval(img, lambda v: int(v * k))


def bevel(img, raised=True):
    """Classic Win9x outset border: light top-left, dark bottom-right."""
    d = ImageDraw.Draw(img)
    w, h = img.size
    hi, lo = ((255, 255, 255), (64, 64, 64)) if raised else ((64, 64, 64), (255, 255, 255))
    d.rectangle([0, 0, w - 1, h - 1], outline=BLACK)
    d.line([(1, 1), (w - 2, 1)], fill=hi)
    d.line([(1, 1), (1, h - 2)], fill=hi)
    d.line([(1, h - 2), (w - 2, h - 2)], fill=lo)
    d.line([(w - 2, 1), (w - 2, h - 2)], fill=lo)


def sparkle(img, x, y, phase):
    """A four-point twinkle: 0 = off, 1 = dot, 2 = small cross, 3 = big."""
    px = img.load()
    w, h = img.size

    def put(a, b, c):
        if 0 <= a < w and 0 <= b < h:
            px[a, b] = c

    if phase == 0:
        return
    put(x, y, WHITE)
    if phase >= 2:
        for d in (1,):
            for a, b in ((x + d, y), (x - d, y), (x, y + d), (x, y - d)):
                put(a, b, (255, 250, 180))
    if phase >= 3:
        for a, b in ((x + 2, y), (x - 2, y), (x, y + 2), (x, y - 2)):
            put(a, b, (255, 210, 120))


def save_gif(frames, durations, path):
    # One shared palette across frames keeps the map from shimmering as
    # each frame would otherwise quantise its own.
    strip = Image.new("RGB", (frames[0].width, frames[0].height * len(frames)))
    for i, f in enumerate(frames):
        strip.paste(f, (0, i * f.height))
    pal = strip.quantize(colors=255, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    out = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    # Every pixel unchanged since the previous frame becomes transparent
    # (index 255, left free by quantising to 255), so each frame stores only
    # what moved. Without it the banner was ~520KB of repeated map.
    for prev, cur in zip([f.copy() for f in out], out[1:]):
        a, b = prev.load(), cur.load()
        for y in range(cur.height):
            for x in range(cur.width):
                if a[x, y] == b[x, y]:
                    b[x, y] = 255
    out[0].save(path, save_all=True, append_images=out[1:], duration=durations,
                loop=0, optimize=False, disposal=1, transparency=255)
    print(f"{path}  {os.path.getsize(path)} bytes, {len(frames)} frames")


def button_88x31(world, logo):
    W, H, N = 88, 31, 24
    # A slow circle over the middle of the world, so the loop has no seam.
    cx, cy, r = 320, 330, 10
    icon = logo.resize((25, 25), Image.Resampling.NEAREST)
    frames, durations = [], []
    for i in range(N):
        t = i / N * 2 * math.pi
        ox, oy = int(cx + r * math.cos(t)), int(cy + r * math.sin(t))
        f = darken(world.crop((ox, oy, ox + W, oy + H)), 0.55)

        bob = 1 if (i // 3) % 2 else 0
        f.paste(icon, (4, 3 + bob), icon)

        if i < 12:
            draw_text(f, 34, 6, "MILADY", GOLD)
            draw_text(f, 37, 17, "CRAFT", PINK)
        else:
            draw_text(f, 37, 6, "WORLD", GOLD)
            blink = ">" if i % 4 < 2 else " "
            draw_text(f, 40, 17, "MAP" + blink, PINK)

        sparkle(f, 27, 5, [0, 1, 2, 3, 2, 1][i % 6])
        sparkle(f, 82, 24, [3, 2, 1, 0, 1, 2][i % 6] if i >= 12 else 0)
        bevel(f)
        frames.append(f)
        durations.append(120)
    # Hold each word pair long enough to read.
    durations[11] = 900
    durations[23] = 900
    save_gif(frames, durations, os.path.join(OUT, "miladycraft-88x31.gif"))


def banner_468x60(world, logo):
    W, H, N = 468, 60, 40
    font = ImageFont.truetype(FONT_TTF, 30)
    small = ImageFont.truetype(FONT_TTF, 13)
    icon = logo.resize((48, 48), Image.Resampling.NEAREST)
    ticker = "  ★ screenshots pinned where they were taken ★ overworld · nether · end ★ claims ★"
    tick_w = int(small.getlength(ticker))
    # Static background: panning the whole map made every frame a full
    # repaint and the GIF ~670KB; only the ticker and sparkles move now.
    base = darken(world.crop((40, 300, 40 + W, 300 + H)), 0.5)
    title = "MiladyCraft"
    tx, ty = 66, 2
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).text((tx, ty), title, font=font, fill=255)
    grad = Image.new("RGB", (W, H))
    gd = ImageDraw.Draw(grad)
    for y in range(H):
        gd.line([(0, y), (W, y)], fill=GOLD[min(6, max(0, (y - 8) * 7 // 26))])
    frames, durations = [], []
    for i in range(N):
        f = base.copy()
        d = ImageDraw.Draw(f)

        f.paste(icon, (8, 6), icon)

        for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (2, 2)):
            d.text((tx + dx, ty + dy), title, font=font, fill=BLACK)
        f.paste(grad, (0, 0), mask)

        # Ticker: scrolls left a fixed amount per frame and wraps seamlessly.
        bar = Image.new("RGB", (W - 66 - 8, 15), (20, 0, 30))
        bd = ImageDraw.Draw(bar)
        shift = (i * tick_w // N)
        for k in (0, 1, 2):
            bd.text((k * tick_w - shift, 0), ticker, font=small, fill=(255, 180, 230))
        f.paste(bar, (66, 40))
        d.rectangle([65, 39, W - 8, 55], outline=(255, 160, 225))

        btn = "ENTER >" if (i // 5) % 2 else "ENTER  "
        bw = text_width(btn) + 12
        bx, by = W - bw - 10, 11
        d.rectangle([bx, by, bx + bw, by + 16], fill=(200, 40, 40))
        bevel_rect(d, bx, by, bx + bw, by + 16)
        draw_text(f, bx + 6, by + 4, btn, GOLD)

        sparkle(f, 52, 8, [0, 1, 2, 3, 2, 1][i % 6])
        sparkle(f, 300, 10, [2, 1, 0, 0, 1, 2, 3, 3][i % 8])
        sparkle(f, 390, 34, [0, 0, 1, 2, 3, 2, 1, 0][i % 8])
        bevel(f)
        frames.append(f)
        durations.append(80)
    save_gif(frames, durations, os.path.join(OUT, "miladycraft-468x60.gif"))


def banner_600x90(world, logo):
    """The 468x60 banner re-laid at exactly 15% height, the shortest sign a
    remibooru profile link allows -- 468x60 is wider than that and got its
    right edge cropped off."""
    W, H, N = 600, 90, 40
    font = ImageFont.truetype(FONT_TTF, 46)
    small = ImageFont.truetype(FONT_TTF, 18)
    icon = logo.resize((72, 72), Image.Resampling.NEAREST)
    ticker = "  ★ screenshots pinned where they were taken ★ overworld · nether · end ★ claims ★"
    tick_w = int(small.getlength(ticker))
    base = darken(world.crop((60, 290, 60 + W, 290 + H)), 0.5)
    title = "MiladyCraft"
    tx, ty = 94, 2
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).text((tx, ty), title, font=font, fill=255)
    grad = Image.new("RGB", (W, H))
    gd = ImageDraw.Draw(grad)
    for y in range(H):
        gd.line([(0, y), (W, y)], fill=GOLD[min(6, max(0, (y - 12) * 7 // 40))])
    frames, durations = [], []
    for i in range(N):
        f = base.copy()
        d = ImageDraw.Draw(f)
        f.paste(icon, (10, 9), icon)

        for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (2, 2), (3, 3)):
            d.text((tx + dx, ty + dy), title, font=font, fill=BLACK)
        f.paste(grad, (0, 0), mask)

        bar_x, bar_y = 94, 61
        bar = Image.new("RGB", (W - bar_x - 10, 21), (20, 0, 30))
        bd = ImageDraw.Draw(bar)
        shift = (i * tick_w // N)
        for k in (0, 1, 2):
            bd.text((k * tick_w - shift, 0), ticker, font=small, fill=(255, 180, 230))
        f.paste(bar, (bar_x, bar_y))
        d.rectangle([bar_x - 1, bar_y - 1, W - 10, bar_y + 21], outline=(255, 160, 225))

        btn = "ENTER >" if (i // 5) % 2 else "ENTER  "
        bw = text_width(btn) * 2 + 18
        bx, by = W - bw - 14, 15
        d.rectangle([bx, by, bx + bw, by + 26], fill=(200, 40, 40))
        bevel_rect(d, bx, by, bx + bw, by + 26)
        draw_text(f, bx + 9, by + 6, btn, GOLD, scale=2)

        sparkle(f, 78, 12, [0, 1, 2, 3, 2, 1][i % 6])
        sparkle(f, 380, 14, [2, 1, 0, 0, 1, 2, 3, 3][i % 8])
        sparkle(f, 440, 48, [0, 0, 1, 2, 3, 2, 1, 0][i % 8])
        bevel(f)
        frames.append(f)
        durations.append(80)
    save_gif(frames, durations, os.path.join(OUT, "miladycraft-600x90.gif"))


def card_480x300(world, logo):
    """The picture for the 777.network hub's front page, which asks for about
    480x300 and at most 400KB. Static rather than a GIF: it sits in a grid
    beside other projects' cards, where an animated one would be the only
    thing moving."""
    W, H = 480, 300
    font = ImageFont.truetype(FONT_TTF, 54)
    small = ImageFont.truetype(FONT_TTF, 19)
    # The level-4 world is 768px across; take the middle, where the builds are.
    cx, cy = world.width // 2, world.height // 2
    f = darken(world.crop((cx - W // 2, cy - H // 2, cx + W // 2, cy + H // 2)), 0.62)
    d = ImageDraw.Draw(f)
    icon = logo.resize((112, 112), Image.Resampling.NEAREST)
    f.paste(icon, ((W - 112) // 2, 34), icon)

    title = "MiladyCraft"
    tw = int(font.getlength(title))
    tx, ty = (W - tw) // 2, 150
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).text((tx, ty), title, font=font, fill=255)
    grad = Image.new("RGB", (W, H))
    gd = ImageDraw.Draw(grad)
    for y in range(H):
        gd.line([(0, y), (W, y)], fill=GOLD[min(6, max(0, (y - ty - 12) * 7 // 48))])
    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1), (2, 2), (3, 3)):
        d.text((tx + dx, ty + dy), title, font=font, fill=BLACK)
    f.paste(grad, (0, 0), mask)

    line = "screenshots pinned where they were taken"
    lw = int(small.getlength(line))
    lx, ly = (W - lw) // 2, 238
    d.rectangle([lx - 10, ly - 4, lx + lw + 10, ly + 24], fill=(20, 0, 30), outline=(255, 160, 225))
    d.text((lx, ly), line, font=small, fill=(255, 180, 230))

    sparkle(f, 120, 60, 3)
    sparkle(f, 372, 92, 2)
    sparkle(f, 410, 40, 3)
    bevel(f)
    f.save(os.path.join(OUT, "miladycraft-480x300.png"), optimize=True)


def bevel_rect(d, x0, y0, x1, y1):
    d.rectangle([x0, y0, x1, y1], outline=BLACK)
    d.line([(x0 + 1, y0 + 1), (x1 - 1, y0 + 1)], fill=(255, 140, 140))
    d.line([(x0 + 1, y0 + 1), (x0 + 1, y1 - 1)], fill=(255, 140, 140))
    d.line([(x0 + 1, y1 - 1), (x1 - 1, y1 - 1)], fill=(110, 0, 0))
    d.line([(x1 - 1, y0 + 1), (x1 - 1, y1 - 1)], fill=(110, 0, 0))


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    world = load_map()
    logo = Image.open(os.path.join(PUBLIC, "miladycraft.png")).convert("RGBA")
    button_88x31(world, logo)
    banner_468x60(world, logo)
    banner_600x90(world, logo)
    card_480x300(world, logo)
