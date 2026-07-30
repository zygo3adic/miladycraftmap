#!/usr/bin/env python3
"""Slice the source map render into a 256x256 WebP tile pyramid.

Level 0 is full resolution; each level above halves the previous level's
already-downsampled image. Tile (x, y) at level z covers map pixels
[x*256*2**z, (x+1)*256*2**z) horizontally (same for y, vertically).

Usage: python make-tiles.py <source.png> <output-dir>
"""
import json
import sys
from pathlib import Path

from PIL import Image

# The source render is a legitimate ~130 megapixel image, not a decompression
# bomb, so lift Pillow's default pixel-count guard.
Image.MAX_IMAGE_PIXELS = None

TILE_SIZE = 256
LEVELS = 7


def slice_level(img, level, out_dir):
    w, h = img.size
    cols = -(-w // TILE_SIZE)
    rows = -(-h // TILE_SIZE)
    level_dir = out_dir / str(level)
    level_dir.mkdir(parents=True, exist_ok=True)

    count = 0
    for ty in range(rows):
        for tx in range(cols):
            box = (
                tx * TILE_SIZE,
                ty * TILE_SIZE,
                min((tx + 1) * TILE_SIZE, w),
                min((ty + 1) * TILE_SIZE, h),
            )
            tile = img.crop(box)
            if tile.size != (TILE_SIZE, TILE_SIZE):
                # Edge tile — pad with transparency so every tile is 256x256.
                canvas = Image.new("RGBA", (TILE_SIZE, TILE_SIZE), (0, 0, 0, 0))
                canvas.paste(tile, (0, 0))
                tile = canvas
            tile.save(level_dir / f"{tx}_{ty}.webp", "WEBP", quality=90, method=4)
            count += 1
    return cols, rows, count


def main():
    if len(sys.argv) != 3:
        print("usage: make-tiles.py <source.png> <output-dir>")
        sys.exit(1)

    src_path = Path(sys.argv[1])
    out_dir = Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"loading {src_path} ...")
    current = Image.open(src_path).convert("RGBA")
    width, height = current.size
    print(f"source is {width}x{height}")

    manifest = {
        "tileSize": TILE_SIZE,
        "levels": LEVELS,
        "width": width,
        "height": height,
        "levelInfo": [],
    }

    total_tiles = 0
    for level in range(LEVELS):
        if level > 0:
            new_w = max(1, current.width // 2)
            new_h = max(1, current.height // 2)
            current = current.resize((new_w, new_h), Image.LANCZOS)
        print(f"level {level}: {current.width}x{current.height}")
        cols, rows, count = slice_level(current, level, out_dir)
        total_tiles += count
        manifest["levelInfo"].append(
            {
                "level": level,
                "cols": cols,
                "rows": rows,
                "width": current.width,
                "height": current.height,
            }
        )
        print(f"  -> {cols}x{rows} = {count} tiles")

    manifest["totalTiles"] = total_tiles
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"done: {total_tiles} tiles written, manifest.json saved to {out_dir / 'manifest.json'}")


if __name__ == "__main__":
    main()
