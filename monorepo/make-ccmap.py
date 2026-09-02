#!/usr/bin/env python3
"""Encode the overworld day render into ComputerCraft blit tiles.

This is a third consumer of the same source PNG that make-tiles.py slices,
not a consumer of its output: CC:Tweaked has no image decoder, so the WebP
pyramid is unusable in game. What a CC terminal can draw is a grid of
characters, each carrying one foreground and one background colour out of a
16-entry palette that the program itself defines.

Characters 128-159 in CC's font are 2x3 blocks of subpixels (verified
against term_font.png: bit 0 is top-left, then top-right, mid-left,
mid-right, bottom-left). The sixth subpixel has no bit of its own -- it is
expressed by drawing the inverse glyph with the two colours swapped. Each
3x3-pixel subpixel is square, so nothing needs aspect correction.

That gives 2x3 subpixels per cell but only two colours across them, so the
encoder's real job is per-cell: pick the best two palette entries for those
six pixels and the bit pattern that separates them. Quantising globally and
dithering afterwards looks like noise on terrain; this looks like a map.

Everything is precomputed into term.blit's three arguments, because the
server runs computer_threads = 1 with a 5ms budget -- the client should do
no conversion at all, just split lines and blit them.

Usage:
    python make-ccmap.py frontend/public/MAP.png frontend/public/ccmap

Tiles are written as <scale>/<tx>_<ty>.cct, three lines per character row
(text, foreground, background). The text line carries raw bytes 128-159;
CC:Tweaked 1.109+ handles are byte-exact, so they survive http.get intact.
"""
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

# The source render is a legitimate ~130 megapixel image, not a decompression
# bomb, so lift Pillow's default pixel-count guard.
Image.MAX_IMAGE_PIXELS = None

# One tile is 96x64 characters = 192x192 subpixels. Square, and both axes
# divide cleanly by the 2x3 cell.
TILE_W, TILE_H = 96, 64
CELL_W, CELL_H = TILE_W * 2, TILE_H * 3

# Blocks per subpixel. The source is 1:1 with the world, so these are also
# source pixels per subpixel. Stopping at 4 keeps the whole set to ~310
# tiles; going to 1 would need 3600 tiles for that level alone.
SCALES = [4, 8, 16, 32, 64]

# Three palette slots are held back from the terrain fit. Without them an
# overlay has no colour that is guaranteed to contrast with the map under
# it, and pins drawn in a terrain colour vanish over matching ground.
TERRAIN_COLOURS = 13
CHROME_INDEX, PIN_INDEX, PLAYER_INDEX = 13, 14, 15
CHROME_RGB = (16, 16, 24)     # unexplored, padding, and panel background
PIN_RGB    = (255, 95, 210)   # screenshot pins
PLAYER_RGB = (255, 238, 88)   # live players

HEX = "0123456789abcdef"


def _kmeans(points, weights, k, seed=7, iters=40):
    """Weighted k-means with k-means++ seeding, fixed seed so reruns match."""
    rng = np.random.default_rng(seed)
    centres = [points[rng.choice(len(points), p=weights / weights.sum())]]
    for _ in range(k - 1):
        d = np.min(
            ((points[:, None, :] - np.array(centres)[None, :, :]) ** 2).sum(2), axis=1
        )
        p = d * weights
        centres.append(
            points[rng.choice(len(points), p=p / p.sum())] if p.sum() > 0 else points[0]
        )

    centres = np.array(centres, dtype=np.float64)
    for _ in range(iters):
        labels = np.argmin(
            ((points[:, None, :] - centres[None, :, :]) ** 2).sum(2), axis=1
        )
        for j in range(k):
            m = labels == j
            if m.any():
                centres[j] = (points[m] * weights[m, None]).sum(0) / weights[m].sum()
    return np.clip(centres, 0, 255).astype(int)


def build_palette(img):
    """Fit 13 terrain colours to the render, then append the reserved three.

    PIL's own quantisers were both tried and both lose biomes: MEDIANCUT
    washes the badlands out entirely, and MAXCOVERAGE spends slots on
    saturated extremes that barely appear. Weighted k-means over the
    distinct colours -- each weighted by how much of the map it covers --
    scored best on mean error and is the only one that kept the badlands,
    the ice sheets and the lagoon all legible at once.
    """
    # Fitting on a downsample is faster and weights by area, not detail.
    sample = np.asarray(img.resize((710, 710), Image.LANCZOS).convert("RGBA"))
    opaque = sample[sample[:, :, 3] >= 128][:, :3].astype(np.float64)
    if opaque.size == 0:
        raise SystemExit("source render is fully transparent")

    # Collapse to a 5-bit cube first, so "distinct colour" means something
    # on a render full of near-identical shading variations.
    cube = (opaque // 8).astype(np.int64)
    key = cube[:, 0] * 4096 + cube[:, 1] * 64 + cube[:, 2]
    uniq, counts = np.unique(key, return_counts=True)
    points = (
        np.stack([uniq // 4096, (uniq // 64) % 64, uniq % 64], axis=1).astype(np.float64)
        * 8
        + 4
    )

    terrain = _kmeans(points, counts.astype(np.float64), TERRAIN_COLOURS)
    return [tuple(int(v) for v in c) for c in terrain] + [
        CHROME_RGB,
        PIN_RGB,
        PLAYER_RGB,
    ]


def quantise(img, palette):
    """Map every pixel to a palette index, transparent pixels to chrome."""
    arr = np.asarray(img.convert("RGBA")).astype(np.int16)
    rgb, alpha = arr[:, :, :3], arr[:, :, 3]

    # Only terrain entries are candidates -- the reserved three must never
    # be picked by the fit, or an overlay colour would appear in the map.
    cand = np.array(palette[:TERRAIN_COLOURS], dtype=np.int16)
    diff = rgb[:, :, None, :] - cand[None, None, :, :]
    idx = np.argmin((diff.astype(np.int32) ** 2).sum(axis=3), axis=2).astype(np.uint8)

    idx[alpha < 128] = CHROME_INDEX
    return idx


def pad_to_tiles(idx):
    """Pad the index array out to whole tiles with chrome, so every tile is
    the same size and the client can blit without bounds checks."""
    h, w = idx.shape
    tw = -(-w // CELL_W) * CELL_W
    th = -(-h // CELL_H) * CELL_H
    if (tw, th) == (w, h):
        return idx, w // CELL_W, h // CELL_H
    out = np.full((th, tw), CHROME_INDEX, dtype=np.uint8)
    out[:h, :w] = idx
    return out, tw // CELL_W, th // CELL_H


def encode(idx, palette):
    """Turn a padded index array into blit text/fg/bg arrays, one entry per
    character cell.

    Per cell: take the two most common palette indices among the six
    subpixels, then assign each subpixel to whichever of the two it is
    closer to in RGB. Terrain is locally flat enough that two colours per
    cell is rarely a visible compromise, and it is exact wherever a cell
    happens to hold only one or two colours -- which is most of them.
    """
    h, w = idx.shape
    rows, cols = h // 3, w // 2

    # (rows, cols, 6) -- the six subpixels of each cell, in bit order:
    # top-left, top-right, mid-left, mid-right, bottom-left, bottom-right.
    cells = (
        idx.reshape(rows, 3, cols, 2)
        .transpose(0, 2, 1, 3)
        .reshape(rows, cols, 6)
    )

    counts = np.zeros((rows, cols, 16), dtype=np.uint8)
    for k in range(16):
        counts[:, :, k] = (cells == k).sum(axis=2)

    first = counts.argmax(axis=2).astype(np.uint8)
    remaining = counts.copy()
    np.put_along_axis(remaining, first[:, :, None].astype(np.intp), 0, axis=2)
    second = remaining.argmax(axis=2).astype(np.uint8)
    # A cell of one solid colour has no runner-up; point it back at itself
    # so both colours are defined and the pattern comes out empty.
    solid = remaining.max(axis=2) == 0
    second[solid] = first[solid]

    lut = np.array(palette, dtype=np.int32)
    px = lut[cells]                       # (rows, cols, 6, 3)
    c1 = lut[first][:, :, None, :]
    c2 = lut[second][:, :, None, :]
    to_first = ((px - c1) ** 2).sum(axis=3) <= ((px - c2) ** 2).sum(axis=3)

    bits = np.zeros((rows, cols), dtype=np.uint8)
    for b in range(6):
        bits |= (to_first[:, :, b].astype(np.uint8) << b)

    # The sixth subpixel is not in the glyph. Where it belongs to the
    # foreground, draw the inverse glyph with the colours swapped instead.
    flip = (bits & 0b100000) != 0
    bits = np.where(flip, (~bits) & 0b011111, bits & 0b011111).astype(np.uint8)
    fg = np.where(flip, second, first).astype(np.uint8)
    bg = np.where(flip, first, second).astype(np.uint8)

    return (128 + bits).astype(np.uint8), fg, bg


def write_tiles(text, fg, bg, out_dir, scale):
    hexmap = np.frombuffer(HEX.encode("ascii"), dtype=np.uint8)
    fg_ch, bg_ch = hexmap[fg], hexmap[bg]

    rows, cols = text.shape
    tiles_x, tiles_y = cols // TILE_W, rows // TILE_H
    level_dir = out_dir / str(scale)
    level_dir.mkdir(parents=True, exist_ok=True)

    for ty in range(tiles_y):
        for tx in range(tiles_x):
            r0, c0 = ty * TILE_H, tx * TILE_W
            t = text[r0 : r0 + TILE_H, c0 : c0 + TILE_W]
            f = fg_ch[r0 : r0 + TILE_H, c0 : c0 + TILE_W]
            b = bg_ch[r0 : r0 + TILE_H, c0 : c0 + TILE_W]

            nl = np.full((TILE_H, 1), 10, dtype=np.uint8)
            # text\nfg\nbg\n per character row, so the client can split
            # once and index in threes.
            block = np.concatenate([t, nl, f, nl, b, nl], axis=1)
            (level_dir / f"{tx}_{ty}.cct").write_bytes(block.tobytes())

    return tiles_x, tiles_y


def main():
    if len(sys.argv) != 3:
        print("usage: make-ccmap.py <source.png> <output-dir>")
        sys.exit(1)

    src_path, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"loading {src_path} ...")
    source = Image.open(src_path).convert("RGBA")
    width, height = source.size
    print(f"source is {width}x{height}")

    palette = build_palette(source)
    print("palette:")
    for i, c in enumerate(palette):
        tag = {CHROME_INDEX: " chrome", PIN_INDEX: " pin", PLAYER_INDEX: " player"}
        print(f"  {HEX[i]}  #{c[0]:02x}{c[1]:02x}{c[2]:02x}{tag.get(i, '')}")

    levels, total = [], 0
    for scale in SCALES:
        w, h = max(1, width // scale), max(1, height // scale)
        img = source if scale == 1 else source.resize((w, h), Image.LANCZOS)
        idx = quantise(img, palette)
        padded, _, _ = pad_to_tiles(idx)
        text, fg, bg = encode(padded, palette)
        cols, rows = write_tiles(text, fg, bg, out_dir, scale)
        total += cols * rows
        levels.append(
            {
                "scale": scale,
                "cols": cols,
                "rows": rows,
                "pixelWidth": w,
                "pixelHeight": h,
            }
        )
        print(f"scale {scale:3d}: {w}x{h} subpixels -> {cols}x{rows} = {cols*rows} tiles")

    manifest = {
        "dimension": "overworld",
        "sourceWidth": width,
        "sourceHeight": height,
        "tileWidth": TILE_W,
        "tileHeight": TILE_H,
        "palette": [f"#{r:02x}{g:02x}{b:02x}" for r, g, b in palette],
        "chromeIndex": CHROME_INDEX,
        "pinIndex": PIN_INDEX,
        "playerIndex": PLAYER_INDEX,
        "levels": levels,
        "totalTiles": total,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2))

    size = sum(f.stat().st_size for f in out_dir.rglob("*.cct"))
    print(f"done: {total} tiles, {size/1024/1024:.1f} MB, manifest written")
    print("The map origin is not stored here -- the client reads it from")
    print("MAP_ORIGIN_X/Z the same way the website does.")


if __name__ == "__main__":
    main()
