"""Stitch a JourneyMap export into the single PNG that make-tiles.py slices.

    python stitch-journeymap.py "<export>/overworld" day night

JourneyMap exports one 512x512 PNG per region, named "<regionX>,<regionZ>.png",
at one pixel per block. This pastes them into one image and prints the world
origin of its top-left pixel, which is what MAP_ORIGIN_X / MAP_ORIGIN_Z (or a
dimension's own pair) must be set to.

Two things it has to get right:

Bounds are computed once across *every* style requested and then shared. Day
and night are two renderings of the same place, and the viewer keeps the pan,
zoom and pins when you switch between them -- so if one style happened to have
a region the other lacked, the two images would differ in size and every pin
would be misplaced on one of them.

Unexplored area arrives transparent, including whole missing regions. The map
view is clamped so the panel background is never visible behind it, so
transparency would show the page through the world. Everything is composited
onto an opaque backdrop instead, dark enough to read as "nothing here" rather
than as terrain.
"""

import os
import re
import sys
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

REGION = 512
BACKDROP = (10, 10, 18)  # unexplored: near-black, deliberately not ocean blue
NAME = re.compile(r"^(-?\d+),(-?\d+)\.png$")


def regions(folder):
    """{(x, z): path} for every region PNG, ignoring the .jmd/.jmm LOD files."""
    found = {}
    for entry in os.listdir(folder):
        m = NAME.match(entry)
        if m:
            found[(int(m.group(1)), int(m.group(2)))] = os.path.join(folder, entry)
    return found


def main(export, styles):
    sets = {}
    for style in styles:
        folder = os.path.join(export, style)
        if not os.path.isdir(folder):
            sys.exit(f"no such style folder: {folder}")
        sets[style] = regions(folder)
        if not sets[style]:
            sys.exit(f"no region PNGs in {folder}")

    # One set of bounds for every style — see the note at the top.
    every = set().union(*(s.keys() for s in sets.values()))
    min_x = min(x for x, _ in every)
    max_x = max(x for x, _ in every)
    min_z = min(z for _, z in every)
    max_z = max(z for _, z in every)
    cols = max_x - min_x + 1
    rows = max_z - min_z + 1
    width = cols * REGION
    height = rows * REGION

    print(f"regions {min_x}..{max_x} x {min_z}..{max_z}  ->  {cols}x{rows} grid")
    print(f"output {width}x{height}px")
    print(f"ORIGIN  x={min_x * REGION}  z={min_z * REGION}   <- set this in Railway")
    missing = cols * rows - len(every)
    if missing:
        print(f"{missing} region(s) never explored; filled with the backdrop")
    print()

    for style, found in sets.items():
        out = f"MAP{'' if style == 'day' else style.upper()}.png"
        canvas = Image.new("RGB", (width, height), BACKDROP)
        for i, ((rx, rz), path) in enumerate(sorted(found.items()), 1):
            tile = Image.open(path).convert("RGBA")
            if tile.size != (REGION, REGION):
                tile = tile.resize((REGION, REGION), Image.NEAREST)
            # The alpha doubles as the mask, so unexplored pixels inside a
            # part-explored region keep the backdrop rather than going black.
            canvas.paste(tile, ((rx - min_x) * REGION, (rz - min_z) * REGION), tile)
            if i % 100 == 0:
                print(f"  {style}: {i}/{len(found)}")
        canvas.save(out)
        print(f"wrote {out}  ({os.path.getsize(out) / 1e6:.0f} MB)")
        canvas.close()


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2:])
