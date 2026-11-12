/* Turns a JourneyMap /polygons capture into frontend/public/claims.json.
 *
 *   node make-claims.js
 *
 * The capture comes from JourneyMap's web map (J -> Options -> Web Map),
 * which serves the FTB Chunks claim overlay at http://localhost:8080/polygons
 * while you are connected. It is the only place those claims are readable:
 * FTB Chunks pushes them to the client over its own protocol and never writes
 * them to disk, and the client cache under local/ftbchunks holds map
 * bookkeeping only. It answers for the dimension you are standing in, so each
 * world has to be captured from inside it.
 *
 * What the capture has and hasn't: exact chunk-aligned geometry and each
 * team's own colour, but no team names and no player names. Colour is
 * therefore the team's identity here, and `handle` is left null for someone
 * who knows the server to fill in. Re-importing matches on colour, so names
 * and handles added by hand survive a refresh.
 */

import fs from "node:fs";
import path from "node:path";

const CHUNK = 16;
const SOURCES = [
  { dimension: "overworld", file: "claims-source/journeymap-polygons-overworld.json" },
  { dimension: "nether", file: "claims-source/journeymap-polygons-nether.json" },
  { dimension: "end", file: "claims-source/journeymap-polygons-end.json" },
];
const OUT = "frontend/public/claims.json";

/* The backend gets its own copy, because it has to decide whether a player's
   chosen base point really is inside a claim they own, and it cannot read the
   frontend's files — the two deploy from separate roots. Fetching it over HTTP
   at boot would add a startup dependency on the other service mid-deploy, so a
   committed copy it is. Both are written from here, so they cannot drift. */
const OUT_BACKEND = "backend/claims.json";

/* Boundary ring -> the chunks it covers.
 *
 * Even-odd scanline, sampling the centre of each chunk row and column so a
 * boundary that runs exactly along a chunk edge — which every one of these
 * does, being chunk-aligned — is never ambiguous. Hole rings join the same
 * edge list, which is what makes even-odd exclude them for free.
 */
function ringsToChunks(rings) {
  const edges = [];
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;

  for (const ring of rings) {
    if (!ring || ring.length < 3) continue;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length]; // implicitly closed
      if (a.z !== b.z) edges.push([a.x, a.z, b.x, b.z]); // horizontal ones never cross a scanline
      minX = Math.min(minX, a.x); maxX = Math.max(maxX, a.x);
      minZ = Math.min(minZ, a.z); maxZ = Math.max(maxZ, a.z);
    }
  }
  if (!edges.length) return [];

  const cells = [];
  const cz0 = Math.floor(minZ / CHUNK);
  const cz1 = Math.ceil(maxZ / CHUNK);
  const cx0 = Math.floor(minX / CHUNK);
  const cx1 = Math.ceil(maxX / CHUNK);

  for (let cz = cz0; cz < cz1; cz++) {
    const z = cz * CHUNK + CHUNK / 2;
    const crossings = [];
    for (const [x1, z1, x2, z2] of edges) {
      const lo = Math.min(z1, z2);
      const hi = Math.max(z1, z2);
      if (z < lo || z >= hi) continue;
      crossings.push(x1 + ((z - z1) * (x2 - x1)) / (z2 - z1));
    }
    if (crossings.length < 2) continue;
    crossings.sort((a, b) => a - b);

    for (let cx = cx0; cx < cx1; cx++) {
      const x = cx * CHUNK + CHUNK / 2;
      let inside = false;
      for (let i = 0; i + 1 < crossings.length; i += 2) {
        if (x > crossings[i] && x < crossings[i + 1]) { inside = true; break; }
      }
      if (inside) cells.push([cx, cz]);
    }
  }
  return cells;
}

// Chunk cells -> as few rectangles as cover them. Runs along x, then identical
// runs merged down z. Same algorithm as renderClaims() in app.js.
function mergeChunks(cells) {
  const rows = new Map();
  for (const [cx, cz] of cells) {
    if (!rows.has(cz)) rows.set(cz, new Set());
    rows.get(cz).add(cx);
  }

  const runsByRow = new Map();
  for (const [cz, xs] of rows) {
    const sorted = [...xs].sort((a, b) => a - b);
    const runs = [];
    let start = sorted[0];
    let prev = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] === prev + 1) { prev = sorted[i]; continue; }
      runs.push([start, prev]);
      start = prev = sorted[i];
    }
    runs.push([start, prev]);
    runsByRow.set(cz, runs);
  }

  const rects = [];
  const used = new Set();
  for (const cz of [...runsByRow.keys()].sort((a, b) => a - b)) {
    for (const [x1, x2] of runsByRow.get(cz)) {
      if (used.has(`${cz}:${x1}:${x2}`)) continue;
      let z2 = cz;
      for (;;) {
        const next = runsByRow.get(z2 + 1);
        if (!next || !next.some(([a, b]) => a === x1 && b === x2)) break;
        z2++;
        used.add(`${z2}:${x1}:${x2}`);
      }
      rects.push([x1, cz, x2, z2]);
    }
  }
  return rects;
}

// FTB's colours are vivid and near-saturated, so the hue carries them. The
// site derives every surface from a hue, and a claim is no exception.
function hexToHue(hex) {
  const n = parseInt(hex.replace("#", ""), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (!d) return 0;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return Math.round(((h * 60) + 360) % 360);
}

/* Owners are filled in by hand in claims-source/owners.tsv, since the capture
   carries no names. Keyed on colour, not on the generated "Claim NN" label:
   colour is the only identity FTB gives us that survives claims being added,
   dropped or resized, whereas the numbering is just size order and shifts.
   A leading "~" marks a RemiliaNET handle — the same tilde their profile URLs
   use. It belongs to the URL only and is never displayed beside the name. */
const OWNERS = "claims-source/owners.tsv";
const owners = new Map();

if (fs.existsSync(OWNERS)) {
  for (const line of fs.readFileSync(OWNERS, "utf8").split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [, colour, , , , owner] = line.split("\t");
    if (!colour) continue;
    const value = (owner ?? "").trim();
    /* A row with an empty owner is recorded as an explicit null, not skipped.
       This file is the authority on who owns what, so clearing a cell has to
       mean "nobody" — skipping it instead would fall through to whatever
       claims.json already said and silently restore the name you just
       removed, which is the opposite of what clearing it looks like. */
    owners.set(
      colour.trim().toLowerCase(),
      !value ? null
        : value.startsWith("~")
          ? { name: value.slice(1), handle: value.slice(1) }
          : { name: value, handle: null },
    );
  }
}

// Anything already in claims.json still wins over a generated placeholder, so
// an edit made directly there isn't lost either.
const existing = new Map();
if (fs.existsSync(OUT)) {
  try {
    for (const team of JSON.parse(fs.readFileSync(OUT, "utf8")).teams ?? []) {
      if (team.color) existing.set(team.color, team);
    }
  } catch {
    console.warn("! existing claims.json unreadable, starting fresh");
  }
}

const byColour = new Map();
let capturedDimensions = 0;

for (const { dimension, file } of SOURCES) {
  if (!fs.existsSync(file)) {
    console.log(`- ${dimension}: no capture (${path.basename(file)})`);
    continue;
  }
  capturedDimensions++;
  const polygons = JSON.parse(fs.readFileSync(file, "utf8"));
  let cells = 0;

  for (const poly of polygons) {
    const colour = (poly.fillColor || poly.strokeColor || "#888888").toLowerCase();
    const rings = [poly.points, ...(poly.holes ?? [])];
    const got = ringsToChunks(rings);
    if (!got.length) continue;
    cells += got.length;

    if (!byColour.has(colour)) byColour.set(colour, {});
    const team = byColour.get(colour);
    (team[dimension] ??= []).push(...got);
  }
  console.log(`- ${dimension}: ${polygons.length} polygons, ${cells} chunks`);
}

if (!capturedDimensions) {
  console.error("No captures found under claims-source/. Nothing to do.");
  process.exit(1);
}

// Largest first, so the numbering is stable and the big claims are easy to
// find when someone goes to put names to them.
const teams = [...byColour.entries()]
  .map(([colour, dims]) => {
    const out = { name: "", color: colour, hue: hexToHue(colour), handle: null };
    let area = 0;
    for (const dimension of Object.keys(dims)) {
      const cells = [...new Map(dims[dimension].map((c) => [`${c[0]},${c[1]}`, c])).values()];
      area += cells.length;
      out[dimension] = { rects: mergeChunks(cells) };
    }
    out._chunks = area;
    return out;
  })
  .sort((a, b) => b._chunks - a._chunks)
  .map((team, i) => {
    const prior = existing.get(team.color);
    const { _chunks, ...rest } = team;
    const placeholder = `Claim ${String(i + 1).padStart(2, "0")}`;

    /* owners.tsv wins whenever it has an opinion, and a row with an empty
       owner is an opinion — "nobody" — so `has` decides, not truthiness.
       Only a colour the file never mentions falls through to whatever was
       edited straight into claims.json. */
    const stated = owners.has(team.color);
    const owner = owners.get(team.color);
    const carried = stated ? null : prior;

    return {
      ...rest,
      name: owner?.name
        || (carried?.name !== placeholder ? carried?.name : null)
        || placeholder,
      handle: owner?.handle ?? carried?.handle ?? null,
      chunks: _chunks,
    };
  });

const totalChunks = teams.reduce((n, t) => n + t.chunks, 0);
const totalRects = teams.reduce(
  (n, t) => n + Object.values(t).filter((v) => v?.rects).reduce((m, v) => m + v.rects.length, 0),
  0,
);

const payload = JSON.stringify({
  _README: [
    "GENERATED by make-claims.js from claims-source/. Re-running preserves any",
    "name and handle you have filled in, matched on colour.",
    "",
    "Coordinates are CHUNK coordinates (block / 16); rects are inclusive",
    "[cx1, cz1, cx2, cz2]. handle is a RemiliaNET handle and is what makes a",
    "claim raise that account's profile card on hover. It is deliberately not",
    "a Minecraft name, since nothing maps one to the other.",
    "",
    "A copy is written to backend/claims.json as well, which is what decides",
    "whether a player's chosen base point is inside a claim they own.",
  ],
  generated: new Date().toISOString(),
  teams,
}, null, 1) + "\n";

fs.writeFileSync(OUT, payload);
fs.writeFileSync(OUT_BACKEND, payload);

const named = teams.filter((t) => !/^Claim \d\d$/.test(t.name)).length;
const linked = teams.filter((t) => t.handle).length;
console.log(`\n${teams.length} teams, ${totalChunks} chunks, ${totalRects} rectangles after merging`);
console.log(`${named} named, ${linked} linked to a RemiliaNET account, ${teams.length - named} still placeholders`);
console.log(`wrote ${OUT} and ${OUT_BACKEND}`);
