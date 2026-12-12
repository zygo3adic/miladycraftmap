/* The public API, for remibooru profiles (and anything else) to show where a
   player's base is.
 *
 * It lives on the frontend rather than the backend because the two halves of
 * an answer are here: `claims.json` and the tile pyramid. The backend owns the
 * base point itself and the screenshots, so this fetches those and merges.
 * That also means one public origin — the custom domain — for every endpoint,
 * instead of asking a consumer to know about two services.
 *
 *   GET /api/v1/players/:handle            JSON
 *   GET /api/v1/players/:handle/base.png   an image, for a bare <img> tag
 *   GET /api/v1/players/:handle/embed      a small card, for an <iframe>
 *
 * All three are public and unauthenticated. They expose a base point the
 * player chose to publish, their claim and some counts — nothing the map
 * doesn't already show anyone who opens it.
 */

import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";

const OUT_PX = 512;          // every image comes back this size
const DEFAULT_BLOCKS = 512;  // how much world it covers by default
const MIN_BLOCKS = 128;
const MAX_BLOCKS = 8192;
const TILE = 256;

const HANDLE = /^[A-Za-z0-9_.-]{1,64}$/;

/* The site's own face, as a TTF rather than the woff2 the page loads: Pango
   reads TTF/OTF, not woff2. Kept outside public/ because it is only ever used
   server-side — the browser still gets the woff2. */
const FONT_FILE = path.join(import.meta.dirname, "fonts", "RemiliaMincho-Regular.ttf");
/* The family name inside the file, which is what Pango matches on — note the
   space. The CSS name (RemiliaMincho, from the @font-face) is a different
   string and would silently fail to match, falling back to the tofu this is
   meant to fix. */
const FONT_FAMILY = "Remilia Mincho";

// Which pyramid draws which world. Day for the overworld: a profile card is
// not the place for the night render.
const LAYER_FOR_DIMENSION = {
  overworld: "default",
  nether: "nether",
  end: "end",
  manor: "ball",
};

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// Inclusive chunk rectangles back to the individual chunks they cover.
function cellsOf(rects) {
  const cells = [];
  for (const [x1, z1, x2, z2] of rects) {
    for (let cz = z1; cz <= z2; cz++) for (let cx = x1; cx <= x2; cx++) cells.push([cx, cz]);
  }
  return cells;
}

/* The outline of a chunk set: the edges with nothing claimed on the far side,
   merged into runs along their own axis. Same algorithm as renderClaims() in
   app.js, and for the same reason — stroking the fill rectangles would draw
   every seam between them, and an irregular claim must split into rectangles
   somewhere, so no amount of merging removes those. */
function outlineSegments(cells) {
  const set = new Set(cells.map(([x, z]) => `${x},${z}`));
  const has = (x, z) => set.has(`${x},${z}`);

  const horizontal = new Map(); // grid line z -> chunk xs
  const vertical = new Map();   // grid line x -> chunk zs
  const add = (map, line, at) => {
    if (!map.has(line)) map.set(line, new Set());
    map.get(line).add(at);
  };

  for (const [x, z] of cells) {
    if (!has(x, z - 1)) add(horizontal, z, x);
    if (!has(x, z + 1)) add(horizontal, z + 1, x);
    if (!has(x - 1, z)) add(vertical, x, z);
    if (!has(x + 1, z)) add(vertical, x + 1, z);
  }

  const runs = (map) => {
    const out = [];
    for (const [line, positions] of map) {
      const sorted = [...positions].sort((a, b) => a - b);
      let start = sorted[0];
      let prev = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] === prev + 1) { prev = sorted[i]; continue; }
        out.push([line, start, prev]);
        start = prev = sorted[i];
      }
      out.push([line, start, prev]);
    }
    return out;
  };

  return { horizontal: runs(horizontal), vertical: runs(vertical) };
}
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function mountApi(app, { publicDir, apiUrl, origins, themeHue = 227 }) {
  const manifests = new Map();
  let claims = null;

  const claimFor = (handle) => {
    if (!claims) {
      try {
        claims = new Map();
        const raw = fs.readFileSync(path.join(publicDir, "claims.json"), "utf8");
        for (const team of JSON.parse(raw).teams ?? []) {
          if (team.handle) claims.set(team.handle.toLowerCase(), team);
        }
      } catch {
        claims = new Map(); // no claims is not a reason to fail a request
      }
    }
    return claims.get((handle ?? "").toLowerCase()) ?? null;
  };

  const manifestFor = (layer) => {
    if (!manifests.has(layer)) {
      try {
        manifests.set(layer, JSON.parse(
          fs.readFileSync(path.join(publicDir, "tiles", layer, "manifest.json"), "utf8"),
        ));
      } catch {
        manifests.set(layer, null);
      }
    }
    return manifests.get(layer);
  };

  /* Ask the backend what it knows about this player. Any failure comes back as
     null rather than throwing: an image endpoint that 500s renders as a broken
     image on someone's profile, which is worse than a card saying nothing is
     set. */
  async function fetchPlayer(handle) {
    if (!apiUrl) return null;
    try {
      const res = await fetch(`${apiUrl}/players/${encodeURIComponent(handle)}`, {
        signal: AbortSignal.timeout(8000),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  // ---- image -----------------------------------------------------------

  /* A card for "no base set" and for anything that went wrong. Returned with
     200 on purpose: it is a real answer to a real question, and a 404 would
     render as a broken image in a profile.

     The figure is composited rather than embedded in the SVG, because
     referencing a local file from inside SVG markup is blocked, and inlining
     56KB of base64 on every miss is wasteful when sharp can just overlay it.
     Decoded once and kept, since every placeholder uses the same one. */
  let figure = null;
  async function noBaseFigure() {
    if (figure === undefined) return null;
    if (figure) return figure;
    try {
      figure = await sharp(path.join(publicDir, "no-base.gif"))
        .resize(300, 300, { fit: "inside" })
        .png()
        .toBuffer();
    } catch {
      figure = undefined; // missing art shouldn't cost us the card
      return null;
    }
    return figure;
  }

  /* Text is rendered through sharp's own text input with an explicit
     `fontfile`, NOT as <text> in the SVG.

     The container has no fonts installed, so an SVG asking for "Georgia,
     serif" — or any family name — resolves to nothing and draws a row of tofu
     boxes. It looked right in development only because the machine had the
     font. Pointing sharp at a file skips fontconfig altogether, and the file
     is the site's own face, converted from the woff2 the page already uses. */
  /* Pango wants #rrggbb — an hsl() string throws, and the throw is invisible
     because the caller degrades to a card with no caption. Everything else
     here is expressed in the site's hue, so convert rather than hardcode. */
  function hslHex(h, s, l) {
    const sat = s / 100;
    const lum = l / 100;
    const a = sat * Math.min(lum, 1 - lum);
    const f = (n) => {
      const k = (n + h / 30) % 12;
      const v = lum - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
      return Math.round(v * 255).toString(16).padStart(2, "0");
    };
    return `#${f(0)}${f(8)}${f(4)}`;
  }

  /* Returns the rendered text and its size: sharp shrink-wraps the image to
     the text, so `align` does nothing here and the caller has to centre it
     from the measured width. */
  async function textImage(str, { size, colour }) {
    if (!str) return null;
    const markup = String(str).replace(/[&<>]/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
    try {
      const buffer = await sharp({
        text: {
          text: `<span foreground="${colour}">${markup}</span>`,
          font: `${FONT_FAMILY} ${size}`,
          fontfile: FONT_FILE,
          width: OUT_PX - 48,
          rgba: true,
        },
      }).png().toBuffer();
      const { width, height } = await sharp(buffer).metadata();
      return { buffer, width, height };
    } catch (err) {
      console.error("text render failed:", err.message);
      return null; // a card with no caption still beats no card
    }
  }

  async function placeholder(title, subtitle) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${OUT_PX}" height="${OUT_PX}">
      <rect width="100%" height="100%" fill="hsl(${themeHue},80%,95%)"/>
      <rect x="8" y="8" width="${OUT_PX - 16}" height="${OUT_PX - 16}" rx="12"
            fill="hsl(${themeHue},70%,89%)" stroke="hsl(${themeHue},50%,75%)" stroke-width="3"/>
    </svg>`;

    const [art, head, sub] = await Promise.all([
      noBaseFigure(),
      textImage(title, { size: 26, colour: hslHex(themeHue, 35, 18) }),
      textImage(subtitle, { size: 15, colour: hslHex(themeHue, 25, 40) }),
    ]);

    const layers = [];
    if (art) layers.push({ input: art, left: (OUT_PX - 300) / 2, top: 44 });
    const centred = (t, top) =>
      ({ input: t.buffer, left: Math.round((OUT_PX - t.width) / 2), top });
    if (head) layers.push(centred(head, OUT_PX - 112));
    if (sub) layers.push(centred(sub, OUT_PX - 66));

    const card = sharp(Buffer.from(svg));
    return (layers.length ? card.composite(layers) : card).png().toBuffer();
  }

  /* Crop the pyramid around a point.

     The level is chosen so the requested span lands near the output size —
     asking for 4096 blocks reads level 3 rather than stitching 256 full-res
     tiles and throwing away seven eighths of every one. */
  async function renderBase({ x, z, dimension, blocks, team }) {
    const layer = LAYER_FOR_DIMENSION[dimension] ?? "default";
    const manifest = manifestFor(layer);
    const origin = origins?.[dimension];
    if (!manifest || !origin) return null;

    const level = clamp(Math.round(Math.log2(blocks / OUT_PX)), 0, manifest.levels - 1);
    const info = manifest.levelInfo[level];
    const scale = 2 ** level;

    // The window, in this level's pixels.
    const span = Math.max(1, Math.round(blocks / scale));
    const centreX = (x - origin.x) / scale;
    const centreZ = (z - origin.z) / scale;
    let left = Math.round(centreX - span / 2);
    let top = Math.round(centreZ - span / 2);

    // Keep it inside the render, so an edge base doesn't come back half blank.
    left = clamp(left, 0, Math.max(0, info.width - span));
    top = clamp(top, 0, Math.max(0, info.height - span));
    const width = Math.min(span, info.width);
    const height = Math.min(span, info.height);

    // Stitch only the tiles the window touches.
    const tx0 = Math.floor(left / TILE);
    const ty0 = Math.floor(top / TILE);
    const tx1 = Math.floor((left + width - 1) / TILE);
    const ty1 = Math.floor((top + height - 1) / TILE);

    const composites = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) {
        if (tx < 0 || ty < 0 || tx >= info.cols || ty >= info.rows) continue;
        const file = path.join(publicDir, "tiles", layer, String(level), `${tx}_${ty}.webp`);
        if (!fs.existsSync(file)) continue;
        composites.push({ input: file, left: (tx - tx0) * TILE, top: (ty - ty0) * TILE });
      }
    }
    if (!composites.length) return null;

    const stitched = await sharp({
      create: {
        width: (tx1 - tx0 + 1) * TILE,
        height: (ty1 - ty0 + 1) * TILE,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    }).composite(composites).png().toBuffer();

    // Extract has to run on a fresh pipeline — sharp fixes the order of
    // operations, so extracting in the same chain would pre-date the composite.
    const cropped = await sharp(stitched)
      .extract({ left: left - tx0 * TILE, top: top - ty0 * TILE, width, height })
      .resize(OUT_PX, OUT_PX, { kernel: "nearest" }) // blocks should stay crisp
      .png()
      .toBuffer();

    // World coordinate -> output pixel, for anything drawn on top.
    const worldLeft = left * scale + origin.x;
    const worldTop = top * scale + origin.z;
    const perBlock = OUT_PX / (width * scale);
    const px = (wx) => (wx - worldLeft) * perBlock;
    const pz = (wz) => (wz - worldTop) * perBlock;

    /* Their claim, in their team colour, so the image matches the live map —
       and drawn the same way: fill from the rectangles with no stroke of their
       own, outline only where the claim actually ends. Stroking each rectangle
       instead draws every seam between them, which reads as lines through the
       middle of a claim and which no amount of merging removes. */
    let claimShapes = "";
    const rects = team?.[dimension]?.rects;
    if (rects) {
      const hue = team.hue ?? themeHue;
      const visible = (l, t, w, h) => !(l > OUT_PX || t > OUT_PX || l + w < 0 || t + h < 0);

      const fills = rects.map(([x1, z1, x2, z2]) => {
        const l = px(x1 * 16);
        const t = pz(z1 * 16);
        const w = ((x2 - x1 + 1) * 16) * perBlock;
        const h = ((z2 - z1 + 1) * 16) * perBlock;
        if (!visible(l, t, w, h)) return "";
        return `<rect x="${l.toFixed(1)}" y="${t.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}"
                 fill="hsl(${hue},70%,55%)" fill-opacity="0.22"/>`;
      }).join("");

      const { horizontal, vertical } = outlineSegments(cellsOf(rects));
      const strokes = [
        ...horizontal.map(([line, from, to]) =>
          [px(from * 16), pz(line * 16), px((to + 1) * 16), pz(line * 16)]),
        ...vertical.map(([line, from, to]) =>
          [px(line * 16), pz(from * 16), px(line * 16), pz((to + 1) * 16)]),
      ].map(([x1, y1, x2, y2]) =>
        `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"/>`,
      ).join("");

      claimShapes = `${fills}<g stroke="hsl(${hue},65%,40%)" stroke-opacity="0.85"
        stroke-width="1.5" stroke-linecap="square">${strokes}</g>`;
    }

    const mx = px(x);
    const mz = pz(z);
    const overlay = `<svg xmlns="http://www.w3.org/2000/svg" width="${OUT_PX}" height="${OUT_PX}">
      ${claimShapes}
      <g stroke="#fff" stroke-width="3" fill="none" opacity="0.9">
        <circle cx="${mx.toFixed(1)}" cy="${mz.toFixed(1)}" r="9"/>
      </g>
      <g stroke="hsl(${themeHue},60%,45%)" stroke-width="2" fill="none">
        <circle cx="${mx.toFixed(1)}" cy="${mz.toFixed(1)}" r="9"/>
        <circle cx="${mx.toFixed(1)}" cy="${mz.toFixed(1)}" r="1.5"/>
      </g>
    </svg>`;

    return sharp(cropped)
      .composite([{ input: Buffer.from(overlay) }])
      .png()
      .toBuffer();
  }

  // ---- routes ----------------------------------------------------------

  const cors = (res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Vary", "Accept-Encoding");
  };

  const siteOrigin = (req) =>
    `${req.get("x-forwarded-proto") ?? req.protocol}://${req.get("host")}`;

  app.get("/api/v1/players/:handle", async (req, res) => {
    cors(res);
    const { handle } = req.params;
    if (!HANDLE.test(handle)) return res.status(400).json({ error: "Not a handle" });

    const player = await fetchPlayer(handle);
    if (!player) return res.status(502).json({ error: "Upstream unavailable" });

    const site = siteOrigin(req);
    const base = player.base;

    /* The backend answers with a bare filename, which is useless to anyone who
       doesn't already know where uploads live. Resolve it here, where the API
       address is known, so a consumer can render the screenshot from the
       response alone. The thumbnail is the one to use in a profile card: it's
       a few KB against a few MB. */
    const latest = player.screenshots?.latest;
    const screenshots = {
      ...player.screenshots,
      latest: latest && apiUrl
        ? {
            ...latest,
            url: `${apiUrl}/uploads/${encodeURIComponent(latest.filename)}`,
            thumbUrl: `${apiUrl}/thumbs/${encodeURIComponent(latest.filename)}`,
          }
        : latest ?? null,
    };

    res.setHeader("Cache-Control", "public, max-age=60");
    res.json({
      ...player,
      screenshots,
      links: {
        profile: `https://www.remilia.net/~${encodeURIComponent(player.handle)}`,
        image: `${site}/api/v1/players/${encodeURIComponent(handle)}/base.png`,
        embed: `${site}/api/v1/players/${encodeURIComponent(handle)}/embed`,
        map: base
          ? `${site}/?x=${base.x}&z=${base.z}&dimension=${encodeURIComponent(base.dimension)}`
          : site,
      },
    });
  });

  app.get("/api/v1/players/:handle/base.png", async (req, res) => {
    cors(res);
    const { handle } = req.params;
    res.type("png");
    // Short, because a player can move their base at any moment, but long
    // enough that a busy profile page isn't re-rendering this every hit.
    res.setHeader("Cache-Control", "public, max-age=300");

    try {
      if (!HANDLE.test(handle)) {
        return res.send(await placeholder("Unknown player", ""));
      }
      const player = await fetchPlayer(handle);
      if (!player?.base) {
        return res.send(await placeholder(handle, "no base set on the map"));
      }

      const blocks = clamp(
        Number.parseInt(req.query.blocks ?? DEFAULT_BLOCKS, 10) || DEFAULT_BLOCKS,
        MIN_BLOCKS,
        MAX_BLOCKS,
      );
      const image = await renderBase({
        x: player.base.x,
        z: player.base.z,
        dimension: player.base.dimension,
        blocks,
        team: claimFor(handle),
      });
      res.send(image ?? await placeholder(handle, "no map for that world"));
    } catch (err) {
      console.error("base.png failed:", err);
      res.send(await placeholder(handle, "could not draw that"));
    }
  });

  /* The iframe version: the same image with a caption and a link out. Kept to
     one self-contained document with no external requests, so it costs the
     host page nothing beyond the frame itself. */
  app.get("/api/v1/players/:handle/embed", async (req, res) => {
    cors(res);
    const { handle } = req.params;
    if (!HANDLE.test(handle)) return res.status(400).send("Not a handle");

    const player = await fetchPlayer(handle);
    const site = siteOrigin(req);
    const base = player?.base;
    const claim = player?.claim;
    const hue = themeHue;

    const where = base
      ? `${base.x}, ${base.z}${base.dimension === "overworld" ? "" : ` · ${base.dimension}`}`
      : "no base set";
    const mapUrl = base
      ? `${site}/?x=${base.x}&z=${base.z}&dimension=${encodeURIComponent(base.dimension)}`
      : site;

    res.setHeader("Cache-Control", "public, max-age=60");
    res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(handle)} on MiladyCraft</title>
<style>
  :root { --h: ${hue}; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Georgia, serif; color: hsl(var(--h),35%,18%);
         background: hsl(var(--h),80%,95%); }
  a.card { display: block; text-decoration: none; color: inherit;
           border: 1.5px solid hsl(var(--h),50%,75%); border-radius: 12px;
           background: hsl(var(--h),70%,89%); overflow: hidden; }
  img { display: block; width: 100%; height: auto; background: hsl(var(--h),70%,89%); }
  .meta { display: flex; align-items: baseline; gap: 8px; padding: 8px 10px; }
  .name { font-size: 15px; }
  .where { font-size: 12px; color: hsl(var(--h),25%,40%); margin-left: auto; }
  .tick { color: hsl(var(--h),60%,45%); }
</style></head>
<body>
<a class="card" href="${esc(mapUrl)}" target="_blank" rel="noopener noreferrer">
  <img src="${site}/api/v1/players/${encodeURIComponent(handle)}/base.png"
       alt="${esc(handle)}'s base on the MiladyCraft map">
  <div class="meta">
    <span class="name">${esc(claim?.name ?? handle)}</span>
    ${base?.verified ? '<span class="tick" title="inside a chunk they claim">&#10003;</span>' : ""}
    <span class="where">${esc(where)}</span>
  </div>
</a>
</body></html>`);
  });
}
