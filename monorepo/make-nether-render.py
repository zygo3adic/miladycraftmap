#!/usr/bin/env python3
"""Render FTB Chunks' stored map data into a single top-down PNG.

JourneyMap's Save Map is what produced MAP.png / MAPNIGHT.png / MAPEND.png, but
it does not draw the surface above the Nether roof. FTB Chunks does, so for the
Nether the render has to come from FTB Chunks' own data instead.

That data is not a picture. Each region .zip holds parallel layers -- blocks.png
carries block *identity* (its pixel colour is a key into block_map.txt, not a
display colour), and data.png carries surface height in R and block light in G.
The mod composites them at draw time using colours it pulls from block textures
at runtime; this does the same offline, resolving each block to a texture
through its blockstate/model chain and averaging it.

Because height is whatever the topmost mapped block was, the above-roof surface
survives with no special handling -- that is the whole reason for using this
source.

Unexplored area is left transparent rather than filled.

Usage:
    python make-nether-render.py --out frontend/public/MAPNETHER.png

Then feed the result to make-tiles.py as usual. The script prints the world
coordinate of the image's top-left pixel, which is the dimension's origin.
"""
import argparse
import io
import json
import re
import zipfile
from pathlib import Path

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None

# --- where the game keeps things -------------------------------------------
INSTANCE = Path.home() / r"AppData\Roaming\PrismLauncher\instances\Miladycraft_1.6_ALPHA\.minecraft"
VANILLA_JAR = Path.home() / r"AppData\Roaming\PrismLauncher\libraries\com\mojang\minecraft\1.21.1\minecraft-1.21.1-client.jar"
WORLD = INSTANCE / r"local\ftbchunks\data\f4ffa298-4223-427e-a9a6-ea8f7c0c82a8"

REGION = 512          # blocks per FTB Chunks region, and pixels per region image
BIAS = 60000          # region filenames are hex of the coordinate plus this
FALLBACK = (128, 128, 128)

# Relief. FTB Chunks shades a pixel against its northern neighbour, the same
# trick vanilla maps use; these constants only tune the strength.
SLOPE_CLAMP = 6
SLOPE_STRENGTH = 0.045
HEIGHT_FLOOR = 0.86
HEIGHT_RANGE = 0.26
HEIGHT_REF = 200.0
GLOW_STRENGTH = 0.22
LIGHT_MIN, LIGHT_MAX = 6.0, 126.0

ASSET_RE = re.compile(r"^assets/[^/]+/(blockstates|models|textures)/")
# Which texture slot best represents a block seen from directly above.
TEXTURE_PREFERENCE = ("top", "up", "all", "end", "texture", "side", "north", "particle", "cross", "fan")


# --- block colours ----------------------------------------------------------

class JarFS:
    """Read-only merged view of every jar. Mods are indexed first so an override
    wins, with vanilla as the backstop."""

    def __init__(self, jars):
        self.index = {}
        self.handles = {}
        for jar in jars:
            try:
                zf = zipfile.ZipFile(jar)
            except Exception:
                continue
            self.handles[jar] = zf
            for name in zf.namelist():
                if ASSET_RE.match(name) and name not in self.index:
                    self.index[name] = jar

    def read(self, path):
        jar = self.index.get(path)
        return self.handles[jar].read(path) if jar else None

    def read_json(self, path):
        raw = self.read(path)
        if raw is None:
            return None
        try:
            return json.loads(raw.decode("utf-8-sig"))
        except Exception:
            return None


def split_id(rid):
    ns, _, path = rid.partition(":")
    return (ns, path) if path else ("minecraft", ns)


def model_path(rid):
    ns, path = split_id(rid)
    if not path.startswith(("block/", "item/", "builtin/")):
        path = f"block/{path}" if "/" not in path else path
    return f"assets/{ns}/models/{path}.json"


def first_model(bs):
    """Blockstates are either `variants` or `multipart`; take the first model
    either way -- for a top-down map any variant is close enough."""
    if not isinstance(bs, dict):
        return None
    for val in (bs.get("variants") or {}).values():
        if isinstance(val, list):
            val = val[0] if val else None
        if isinstance(val, dict) and "model" in val:
            return val["model"]
    for part in bs.get("multipart") or []:
        apply = part.get("apply") if isinstance(part, dict) else None
        if isinstance(apply, list):
            apply = apply[0] if apply else None
        if isinstance(apply, dict) and "model" in apply:
            return apply["model"]
    return None


def collect_textures(fs, rid, depth=0):
    """Walk the model's parent chain, merging texture slots -- child wins."""
    if depth > 12:
        return {}
    model = fs.read_json(model_path(rid))
    if model is None:
        return {}
    textures = {}
    if model.get("parent"):
        textures.update(collect_textures(fs, model["parent"], depth + 1))
    textures.update(model.get("textures") or {})
    return textures


def resolve_slot(textures, key, depth=0):
    val = textures.get(key)
    if val is None or depth > 8:
        return None
    if isinstance(val, str) and val.startswith("#"):
        return resolve_slot(textures, val[1:], depth + 1)
    return val if isinstance(val, str) else None


def pick_texture(textures):
    for key in TEXTURE_PREFERENCE:
        if (val := resolve_slot(textures, key)):
            return val
    for key in textures:
        if (val := resolve_slot(textures, key)):
            return val
    return None


def average_colour(fs, texture_id):
    ns, path = split_id(texture_id)
    raw = fs.read(f"assets/{ns}/textures/{path}.png")
    if raw is None:
        return None
    try:
        img = Image.open(io.BytesIO(raw)).convert("RGBA")
    except Exception:
        return None
    w, h = img.size
    if h > w and h % w == 0:
        img = img.crop((0, 0, w, w))  # animated strip -- first frame only
    a = np.asarray(img).astype(np.float64)
    weights = a[..., 3] / 255.0
    total = weights.sum()
    if total < 0.5:
        return None
    return [int(round((a[..., i] * weights).sum() / total)) for i in range(3)]


def build_palette(blocks, instance, vanilla_jar):
    jars = sorted((instance / "mods").glob("*.jar")) + [vanilla_jar]
    print(f"indexing {len(jars)} jars ...")
    fs = JarFS(jars)
    print(f"  {len(fs.index):,} asset paths")

    palette, misses = {}, []
    for block in sorted(blocks):
        ns, name = split_id(block)
        texture = None
        bs = fs.read_json(f"assets/{ns}/blockstates/{name}.json")
        if bs is not None and (model := first_model(bs)):
            texture = pick_texture(collect_textures(fs, model))
        if texture is None:  # no blockstate, or the model had no usable slot
            for guess in (f"{ns}:block/{name}", f"{ns}:block/{name}_top", f"{ns}:{name}"):
                gns, gpath = split_id(guess)
                if f"assets/{gns}/textures/{gpath}.png" in fs.index:
                    texture = guess
                    break
        colour = average_colour(fs, texture) if texture else None
        if colour is None:
            misses.append(block)
        else:
            palette[block] = colour

    print(f"resolved {len(palette)}/{len(blocks)} blocks")
    if misses:
        print(f"  no colour for: {', '.join(misses)}")
    return palette


# --- render -----------------------------------------------------------------

def load_block_map(world):
    out = {}
    for line in (world / "block_map.txt").read_text(encoding="utf-8").splitlines():
        if line.strip():
            key, _, block = line.strip().partition(" ")
            out[int(key.lstrip("#"), 16)] = block
    return out


def read_region(zp):
    with zipfile.ZipFile(zp) as z:
        blocks = np.array(Image.open(io.BytesIO(z.read("blocks.png"))).convert("RGB"))
        data = np.array(Image.open(io.BytesIO(z.read("data.png"))).convert("RGBA"))
    key = (blocks[..., 0].astype(np.uint32) << 16) | (blocks[..., 1].astype(np.uint32) << 8) | blocks[..., 2]
    return key, data[..., 0], data[..., 1]


# A fully explored dimension is 24x24 regions -- 151 megapixels. Holding the
# colours and every float intermediate for that at once needs several GB, so the
# raw layers are kept (block key, height, light) and shading runs in horizontal
# bands. BAND_ROWS only trades memory against loop overhead.
BAND_ROWS = 1024


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--world", type=Path, default=WORLD)
    ap.add_argument("--dimension", default="minecraft_the_nether")
    ap.add_argument("--instance", type=Path, default=INSTANCE)
    ap.add_argument("--vanilla-jar", type=Path, default=VANILLA_JAR)
    ap.add_argument("--palette", type=Path, default=Path(__file__).parent / "block-colours.json")
    ap.add_argument("--rebuild-palette", action="store_true")
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    dim_dir = args.world / args.dimension
    zips = sorted(dim_dir.glob("*.zip"))
    if not zips:
        raise SystemExit(f"no region files in {dim_dir}")

    block_map = load_block_map(args.world)
    regions = [(int(zp.stem.split("-")[0], 16) - BIAS, int(zp.stem.split("-")[1], 16) - BIAS, zp) for zp in zips]

    min_x, max_x = min(r[0] for r in regions), max(r[0] for r in regions)
    min_z, max_z = min(r[1] for r in regions), max(r[1] for r in regions)
    w, h = (max_x - min_x + 1) * REGION, (max_z - min_z + 1) * REGION
    print(f"{len(regions)} regions -> canvas {w}x{h}")

    # One decode pass. The raw layers are kept and turned into pixels later, so
    # no region is read twice just to find out which blocks need a colour.
    key_canvas = np.zeros((h, w), dtype=np.uint32)
    height = np.zeros((h, w), dtype=np.uint8)
    light = np.zeros((h, w), dtype=np.uint8)

    for i, (rx, rz, zp) in enumerate(regions, 1):
        key, hgt, lit = read_region(zp)
        ox, oz = (rx - min_x) * REGION, (rz - min_z) * REGION
        sl = (slice(oz, oz + REGION), slice(ox, ox + REGION))
        key_canvas[sl] = key
        height[sl] = hgt
        light[sl] = lit
        if i % 100 == 0 or i == len(regions):
            print(f"  read {i}/{len(regions)} regions")

    present = {block_map[v] for v in np.unique(key_canvas).tolist() if v in block_map}
    print(f"{len(present)} distinct blocks")

    if args.rebuild_palette or not args.palette.exists():
        colours = build_palette(present, args.instance, args.vanilla_jar)
        args.palette.write_text(json.dumps(colours, indent=1, sort_keys=True))
    else:
        colours = json.loads(args.palette.read_text())
        if (gap := present - colours.keys()):
            print(f"palette missing {len(gap)} blocks, rebuilding ...")
            colours = build_palette(present | colours.keys(), args.instance, args.vanilla_jar)
            args.palette.write_text(json.dumps(colours, indent=1, sort_keys=True))

    lut = {k: colours.get(b, FALLBACK) for k, b in block_map.items()}
    keys = np.array(sorted(lut), dtype=np.uint32)
    cols = np.array([lut[int(k)] for k in keys], dtype=np.uint8)

    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    mapped = above_roof = 0

    # Shading needs the row above, so each band overlaps its predecessor by one
    # row -- that keeps region borders seamless without holding the whole canvas
    # as floats.
    for y0 in range(0, h, BAND_ROWS):
        y1 = min(y0 + BAND_ROWS, h)
        top = max(y0 - 1, 0)

        key_band = key_canvas[top:y1]
        idx = np.clip(np.searchsorted(keys, key_band), 0, len(keys) - 1)
        # Keys absent from block_map are unmapped chunks -- leave them blank.
        known = keys[idx] == key_band

        hf = height[top:y1].astype(np.float32)
        slope = np.zeros_like(hf)
        slope[1:] = np.where(known[:-1], hf[1:] - hf[:-1], 0.0)
        if top == y0:  # first band has no row above it
            slope[0] = 0.0

        shade = 1.0 + np.clip(slope, -SLOPE_CLAMP, SLOPE_CLAMP) * SLOPE_STRENGTH
        shade *= HEIGHT_FLOOR + HEIGHT_RANGE * np.clip(hf / HEIGHT_REF, 0.0, 1.0)

        out = cols[idx].astype(np.float32) * shade[..., None]
        glow = np.clip((light[top:y1].astype(np.float32) - LIGHT_MIN) / (LIGHT_MAX - LIGHT_MIN), 0.0, 1.0)
        out += (255.0 - out) * (glow * GLOW_STRENGTH)[..., None]

        off = y0 - top  # drop the overlap row when writing back
        rgba[y0:y1, :, :3] = np.clip(out[off:], 0, 255).astype(np.uint8)
        rgba[y0:y1, :, 3] = np.where(known[off:], 255, 0).astype(np.uint8)

        mapped += int(known[off:].sum())
        above_roof += int((height[y0:y1][known[off:]] > 127).sum())

    print(f"mapped {mapped:,} px ({100 * mapped / (h * w):.1f}% of canvas); rest left transparent")
    print(f"above the roof (y>127): {above_roof:,} px")

    del key_canvas, height, light
    args.out.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(args.out)

    ox, oz = min_x * REGION, min_z * REGION
    print(f"\nwrote {args.out} ({args.out.stat().st_size / 1024 / 1024:.1f} MB)")
    print(f"top-left world coordinate: x={ox} z={oz}  (chunk-aligned: {ox % 16 == 0 and oz % 16 == 0})")


if __name__ == "__main__":
    main()
