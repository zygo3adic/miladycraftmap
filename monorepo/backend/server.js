import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import multer from "multer";
import pg from "pg";
import sharp from "sharp";
import { createRemoteJWKSet, jwtVerify } from "jose";

const UPLOAD_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH ?? "./uploads";
const PORT = process.env.PORT || 8080;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";

function isAdmin(req) {
  const given = Buffer.from(req.get("x-admin-token") ?? "");
  const expected = Buffer.from(ADMIN_TOKEN);
  if (!ADMIN_TOKEN || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
}

/* ---- RemiliaNET identity -----------------------------------------------
   The only attribution this site keeps. A screenshot is credited to a
   RemiliaNET account that signed in and proved it through OIDC, or to
   nothing at all — the frontend shows its own placeholder for that case.

   There is deliberately no second, weaker source. Names were previously read
   out of the upload's filename, which is client-supplied text that anyone can
   rename, and nothing could ever connect one to an account anyway: the
   directory resolves only handle/x_handle/github/discord identifiers, so a
   Minecraft name isn't lookup-able. Treating a filename as identity risked
   crediting whoever happened to hold the matching handle. */

const REMILIA_ISSUER =
  process.env.REMILIA_ISSUER ?? "https://www.remilia.net/oidc/realms/remilia";
const REMILIA_CLIENT_ID = process.env.REMILIA_CLIENT_ID ?? "";
const REMILIA_API = process.env.REMILIA_API ?? "https://www.remilia.net/api/v1";

// jose refetches and caches the signing keys itself, including across a key
// rotation, so this is built once rather than per request.
const jwks = createRemoteJWKSet(
  new URL(`${REMILIA_ISSUER}/protocol/openid-connect/certs`)
);

// Same shape as PLAYER below but a different namespace — a RemiliaNET handle
// goes straight into a profile URL, so it's checked before it's ever stored.
const HANDLE = /^[A-Za-z0-9_.-]{1,64}$/;

/* Resolving a handle costs a round trip to RemiliaNET, so it's remembered per
   account rather than repeated on every upload. Keyed by `sub` (stable) and
   not by the token (rotates on every refresh). Short TTL so a rename catches
   up on its own. */
const HANDLE_TTL_MS = 10 * 60 * 1000;
const handleCache = new Map(); // sub -> { handle, at }

async function fetchHandle(sub, token) {
  const hit = handleCache.get(sub);
  if (hit && Date.now() - hit.at < HANDLE_TTL_MS) return hit.handle;
  try {
    const res = await fetch(`${REMILIA_API}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      console.error(`RemiliaNET /me returned ${res.status}`);
      return null;
    }
    const me = await res.json();

    /* The profile is nested: { user: { username, … }, viewerContext, … }.
       Reading me.username instead yields undefined rather than an error, so
       the failure surfaces as an account with no name — verified, signed in,
       and credited to nobody. The flat fallback covers the shape
       /users/{username} returns, in case the two ever converge. */
    const username = me?.user?.username ?? me?.username;
    if (!HANDLE.test(username ?? "")) {
      console.error("RemiliaNET /me carried no usable username");
      return null;
    }

    // Only successes are cached. Caching a null would make one bad response
    // stick for the whole TTL, long after whatever caused it had passed.
    handleCache.set(sub, { handle: username, at: Date.now() });
    return username;
  } catch (err) {
    // A profile we couldn't read is a missing link, not a failed upload.
    console.error("Could not read RemiliaNET profile:", err);
    return null;
  }
}

/* Verifies the bearer token locally against the realm's public keys — no
   round trip on the hot path, which matters once likes are hitting this on
   every click.

   The audience check is deliberately `azp` and not `aud`: Keycloak issues
   access tokens for a login client with `aud: "account"`, so checking `aud`
   against our client ID would reject every genuine token. `azp` is the party
   the token was actually issued to, which is the thing we care about — it
   stops a token minted for some other RemiliaNET app being replayed here. */
async function verifyAccount(req) {
  if (!REMILIA_CLIENT_ID) return null; // unset disables sign-in, fails closed
  const [, token] = (req.get("authorization") ?? "").match(/^Bearer (.+)$/) ?? [];
  if (!token) return null;

  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwks, { issuer: REMILIA_ISSUER }));
  } catch {
    return null; // expired, wrong signature, wrong issuer — all just "not signed in"
  }
  if (payload.azp !== REMILIA_CLIENT_ID || !payload.sub) return null;

  // Keycloak usually carries the handle in the token, which saves the call
  // entirely; the API is the fallback when the claim isn't granted.
  const claimed = payload.preferred_username;
  const handle = HANDLE.test(claimed ?? "")
    ? claimed
    : await fetchHandle(payload.sub, token);

  return { sub: payload.sub, handle };
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Hand back `timestamp` exactly as stored instead of letting the driver build
// a Date from it — that conversion assumes the container's zone and would
// shift the wall clock we deliberately recorded without one. Only affects
// `timestamp`; `timestamptz` (created_at) still becomes a Date as usual.
pg.types.setTypeParser(pg.types.builtins.TIMESTAMP, (value) => value);

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
});

await pool.query(`
  CREATE TABLE IF NOT EXISTS screenshots (
    id          SERIAL PRIMARY KEY,
    filename    TEXT NOT NULL,
    x           INTEGER NOT NULL,
    z           INTEGER NOT NULL,
    caption     TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`);

// When the screenshot itself was taken, read off the filename — distinct from
// created_at, which is when it was uploaded here. Nullable: plenty of
// filenames won't have a readable timestamp.
//
// Deliberately TIMESTAMP, not TIMESTAMPTZ: Minecraft's filename records the
// player's wall clock with no zone, so there's no offset to apply and none
// is invented. Good enough to sort and display by; not a precise instant.
//
// Added separately because the table already exists in production, where
// CREATE TABLE IF NOT EXISTS is a no-op that would skip a new column.
await pool.query(`
  ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS taken_at TIMESTAMP
`);

/* Legacy. This held the <player> segment scraped off the filename, back when
   that was the only way to guess who took a shot. Nothing writes or reads it
   any more — attribution comes from a signed-in RemiliaNET account or not at
   all, because a filename is client-supplied text and proves nothing.

   Kept rather than dropped: the rows written while it was in use still carry
   real values, and DROP COLUMN would throw them away for no gain. */
await pool.query(`
  ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS player TEXT
`);

/* Which world the shot was taken in. Coordinates only mean anything within a
   dimension — Overworld (735, 3980) and End (735, 3980) are unrelated places —
   so every pin has to be filtered by this before it goes on a map.
   NOT NULL DEFAULT backfills the rows that predate the column, which were all
   Overworld, and the mod's filename carries no dimension so the uploader
   picks it. */
await pool.query(`
  ALTER TABLE screenshots
    ADD COLUMN IF NOT EXISTS dimension TEXT NOT NULL DEFAULT 'overworld'
`);

/* The RemiliaNET account that posted it, when the uploader was signed in.
   `sub` is the key that lasts — handles can be changed, `sub` can't — and
   `remilia_handle` is a snapshot kept alongside it purely so rendering the
   map doesn't need an API call per pin. That makes it eventually stale after
   a rename, which is the deliberate trade: a slightly out-of-date link beats
   a request to RemiliaNET for every screenshot on the page. Both NULL for
   anonymous uploads, which stay allowed. */
await pool.query(`
  ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS remilia_sub TEXT
`);
await pool.query(`
  ALTER TABLE screenshots ADD COLUMN IF NOT EXISTS remilia_handle TEXT
`);

/* One row per account per screenshot, which is the whole anti-abuse story:
   the primary key makes a second like a no-op rather than something to detect.
   That only works because `remilia_sub` is a verified account — there is no
   anonymous equivalent, which is why liking is the one action here that does
   require signing in.

   `sub` rather than the handle, for the same reason it's the key on
   screenshots: a handle can be renamed and a like shouldn't detach when it is.
   ON DELETE CASCADE so removing a screenshot takes its likes with it instead
   of leaving rows pointing at nothing. */
await pool.query(`
  CREATE TABLE IF NOT EXISTS likes (
    screenshot_id INTEGER     NOT NULL REFERENCES screenshots(id) ON DELETE CASCADE,
    remilia_sub   TEXT        NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (screenshot_id, remilia_sub)
  )
`);

/* Who is in a screenshot. One row per person per screenshot, keyed on the
   handle case-insensitively so tagging someone twice is a no-op.

   Anyone signed in can tag anyone — the point is that the person who took a
   photo at the ball can say who's in it — and that is safe to allow only
   because the handle is checked against the RemiliaNET directory before it is
   stored (resolveHandle), and every tag records the verified account that
   made it. Since RemiliaNET was integrated with the server, a Minecraft name
   is the RemiliaNET handle, so the name someone sees over a head in game is
   the one to type here.

   Removing a tag is open to the person tagged, whoever added it, the
   screenshot's uploader and the admin token (see canRemoveTag). That is what
   makes open tagging tolerable: a wrong tag can always be undone by the one
   person it is about.

   ON DELETE CASCADE for the same reason as likes. */
await pool.query(`
  CREATE TABLE IF NOT EXISTS screenshot_tags (
    screenshot_id    INTEGER     NOT NULL REFERENCES screenshots(id) ON DELETE CASCADE,
    handle           TEXT        NOT NULL,
    tagged_by_sub    TEXT        NOT NULL,
    tagged_by_handle TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`);
await pool.query(`
  CREATE UNIQUE INDEX IF NOT EXISTS screenshot_tags_unique
    ON screenshot_tags (screenshot_id, lower(handle))
`);

/* Where a player says their base is, for remibooru profiles to point at.

   Chosen by the player rather than derived from their claim: several people
   hold chunks scattered right across the map, so the centre of what they own
   is often open ocean. They know where their base is; we don't.

   Keyed on `sub` for the same reason screenshots are — a handle can be
   renamed, a subject id can't — with the handle denormalised so a lookup by
   name needs no call to RemiliaNET. */
await pool.query(`
  CREATE TABLE IF NOT EXISTS player_bases (
    remilia_sub    TEXT        PRIMARY KEY,
    remilia_handle TEXT        NOT NULL,
    x              INTEGER     NOT NULL,
    z              INTEGER     NOT NULL,
    dimension      TEXT        NOT NULL DEFAULT 'overworld',
    label          TEXT,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`);

// Lookups arrive as whatever case the profile URL used.
await pool.query(`
  CREATE INDEX IF NOT EXISTS player_bases_handle
    ON player_bases (lower(remilia_handle))
`);

/* Claims, for deciding whether a base point sits inside one the player owns.

   Read at boot from the copy make-claims.js writes here, and deliberately not
   fetched from the frontend: that would make this service's startup depend on
   the other one being up mid-deploy. Missing is not fatal — every base simply
   comes back unverified, which is the honest answer when we can't check. */
let claimsByHandle = new Map();

try {
  const raw = fs.readFileSync(new URL("./claims.json", import.meta.url), "utf8");
  for (const team of JSON.parse(raw).teams ?? []) {
    if (team.handle) claimsByHandle.set(team.handle.toLowerCase(), team);
  }
  console.log(`claims: ${claimsByHandle.size} linked to an account`);
} catch (err) {
  console.warn("claims.json unreadable, every base will report unverified:", err.message);
}

/* Verified means: this point is inside a chunk this account actually claims.
   Computed on read rather than stored, so re-importing claims can never leave
   a stale `true` behind — a player who unclaims their base stops being
   verified the moment the next import lands. */
function baseIsInOwnClaim(handle, x, z, dimension) {
  const team = claimsByHandle.get((handle ?? "").toLowerCase());
  const rects = team?.[dimension]?.rects;
  if (!rects) return false;
  const cx = Math.floor(x / 16);
  const cz = Math.floor(z / 16);
  return rects.some(([x1, z1, x2, z2]) => cx >= x1 && cx <= x2 && cz >= z1 && cz <= z2);
}

/* The stored extension decides the Content-Type this origin later serves the
   file with, so it must come from a type we accepted — never from the
   uploaded name. Both are client-controlled: a file named "x.html" declared
   as image/png passed the filter, was stored as .html, and came back out of
   /uploads as text/html, which is arbitrary script on this domain. */
const EXT_FOR_TYPE = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/webp", ".webp"],
]);

/* And the declared type is only a header, so it's checked against the file's
   actual leading bytes below. Belt and braces: the extension alone closes the
   XSS, this stops junk being stored as a valid-looking image. */
function sniffImageType(head) {
  if (head.length >= 4 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image/jpeg";
  }
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return null;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = EXT_FOR_TYPE.get(file.mimetype) ?? ".png";
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!EXT_FOR_TYPE.has(file.mimetype)) {
      return cb(new Error("Only PNG, JPEG or WebP images are accepted"));
    }
    cb(null, true);
  },
});

const app = express();
app.use(cors());
// Only for the admin PATCH below — uploads are multipart and go to multer,
// which express.json() leaves alone.
app.use(express.json());

// Serve the stored images straight off the volume. Filenames are unique
// forever, so the content behind one never changes — cache it as immutable.
// nosniff so a browser can't second-guess the Content-Type we set.
app.use("/uploads", express.static(UPLOAD_DIR, {
  maxAge: "365d",
  immutable: true,
  setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
}));

/* ---- thumbnails --------------------------------------------------------
   Generated on first request rather than at upload, so the screenshots that
   were already on the volume work without a backfill script, and a failed
   generation is retried next time instead of leaving a permanent hole.
   Written next to the original, so it survives restarts. */

const THUMB_WIDTH = 400;

// Only ever the names we generate. This is a user-supplied path segment, so
// nothing that could climb out of the upload directory gets through.
const STORED_NAME = /^\d+-[0-9a-f]{8}\.(png|jpe?g|webp)$/;

const thumbsInFlight = new Map(); // name -> promise, so a burst generates once

function thumbPathFor(name) {
  return path.join(UPLOAD_DIR, `${name.replace(/\.[^.]+$/, "")}-thumb.webp`);
}

async function buildThumb(name) {
  const thumbPath = thumbPathFor(name);
  await sharp(path.join(UPLOAD_DIR, name))
    .resize({ width: THUMB_WIDTH, withoutEnlargement: true })
    .webp({ quality: 78 })
    .toFile(thumbPath);
  return thumbPath;
}

app.get("/thumbs/:name", async (req, res) => {
  const { name } = req.params;
  if (!STORED_NAME.test(name)) return res.status(400).end();
  if (!fs.existsSync(path.join(UPLOAD_DIR, name))) return res.status(404).end();

  // Same content forever for a given name, so it can be cached hard.
  res.set("Cache-Control", "public, max-age=31536000, immutable");
  res.set("X-Content-Type-Options", "nosniff");

  const thumbPath = thumbPathFor(name);
  if (fs.existsSync(thumbPath)) return res.sendFile(thumbPath);

  try {
    let pending = thumbsInFlight.get(name);
    if (!pending) {
      pending = buildThumb(name).finally(() => thumbsInFlight.delete(name));
      thumbsInFlight.set(name, pending);
    }
    res.sendFile(await pending);
  } catch (err) {
    // Better a heavy image than a broken one — the original still displays.
    console.error(`Could not thumbnail ${name}:`, err);
    res.sendFile(path.join(UPLOAD_DIR, name));
  }
});

/* ---- ComputerCraft renderings ------------------------------------------
   The in-game map (frontend/public/cc/map.lua) draws on a CC:Tweaked
   monitor, which is a grid of characters rather than pixels. Each cell
   carries 2x3 subpixels through the block glyphs at codepoints 128-159,
   but only two colours across all six, so encoding is per-cell: pick the
   best two palette entries for those six subpixels and the bit pattern
   that separates them.

   Same trick as make-ccmap.py in the repo, which does this offline for
   the terrain. Screenshots cannot be precomputed that way — they arrive
   on the volume at runtime — so they are generated on first request and
   cached beside the original, exactly like the thumbnails.

   Unlike the terrain, each screenshot gets its own 16 colours: the map
   palette is fitted to terrain and would render a sunset as mud. The
   viewer swaps the monitor palette while an image is open and swaps it
   back on the way out, which costs nothing because the two are never on
   screen together. */

const CC_MAX_COLS = 164;   // an 8x6 advanced monitor at text scale 0.5
const CC_MAX_ROWS = 81;
const CC_HEX = "0123456789abcdef";

const ccInFlight = new Map();

function ccPathFor(name, cols, rows) {
  return path.join(UPLOAD_DIR,
    `${name.replace(/\.[^.]+$/, "")}-cc-${cols}x${rows}.cct`);
}

/* Median cut. Repeatedly split the box of colours along its longest axis
   at the median, which keeps entries where the image actually varies
   rather than spending one on a colour that covers four pixels. */
function medianCut(pixels, depth) {
  if (depth === 0 || pixels.length === 0) {
    if (pixels.length === 0) return [[0, 0, 0]];
    const sum = [0, 0, 0];
    for (const p of pixels) { sum[0] += p[0]; sum[1] += p[1]; sum[2] += p[2]; }
    return [sum.map((v) => Math.round(v / pixels.length))];
  }

  let axis = 0, widest = -1;
  for (let c = 0; c < 3; c++) {
    let lo = 255, hi = 0;
    for (const p of pixels) { if (p[c] < lo) lo = p[c]; if (p[c] > hi) hi = p[c]; }
    if (hi - lo > widest) { widest = hi - lo; axis = c; }
  }
  if (widest === 0) return medianCut(pixels, 0);

  pixels.sort((a, b) => a[axis] - b[axis]);
  const mid = pixels.length >> 1;
  return [
    ...medianCut(pixels.slice(0, mid), depth - 1),
    ...medianCut(pixels.slice(mid), depth - 1),
  ];
}

function buildCcPalette(data, width, height) {
  // Sampling caps the cost on a 2560-wide upload; the palette barely
  // moves between using every pixel and every eighth one.
  const step = Math.max(1, Math.floor((width * height) / 20000));
  const sample = [];
  for (let i = 0; i < width * height; i += step) {
    sample.push([data[i * 3], data[i * 3 + 1], data[i * 3 + 2]]);
  }
  const palette = medianCut(sample, 4);          // 2^4 = 16
  while (palette.length < 16) palette.push([0, 0, 0]);
  return palette.slice(0, 16);
}

function encodeCc(data, width, height, palette) {
  const cols = Math.floor(width / 2);
  const rows = Math.floor(height / 3);

  const nearest = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const r = data[i * 3], g = data[i * 3 + 1], b = data[i * 3 + 2];
    let best = 0, bestD = Infinity;
    for (let k = 0; k < 16; k++) {
      const dr = r - palette[k][0], dg = g - palette[k][1], db = b - palette[k][2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestD) { bestD = d; best = k; }
    }
    nearest[i] = best;
  }

  const out = [];
  const counts = new Uint16Array(16);
  // Bit order matches the font: top-left, top-right, mid-left, mid-right,
  // bottom-left, bottom-right. The sixth has no bit of its own — it is
  // expressed by drawing the inverse glyph with the two colours swapped.
  const offsets = [[0, 0], [1, 0], [0, 1], [1, 1], [0, 2], [1, 2]];

  for (let cy = 0; cy < rows; cy++) {
    let text = "", fg = "", bg = "";
    for (let cx = 0; cx < cols; cx++) {
      const cell = new Uint8Array(6);
      for (let i = 0; i < 6; i++) {
        const px = cx * 2 + offsets[i][0];
        const py = cy * 3 + offsets[i][1];
        cell[i] = nearest[py * width + px];
      }

      counts.fill(0);
      for (const idx of cell) counts[idx]++;
      let first = 0;
      for (let k = 1; k < 16; k++) if (counts[k] > counts[first]) first = k;
      let second = -1;
      for (let k = 0; k < 16; k++) {
        if (k === first || counts[k] === 0) continue;
        if (second === -1 || counts[k] > counts[second]) second = k;
      }
      if (second === -1) second = first;

      let bits = 0;
      for (let i = 0; i < 6; i++) {
        const p = palette[cell[i]];
        const d1 = (p[0] - palette[first][0]) ** 2 + (p[1] - palette[first][1]) ** 2
                 + (p[2] - palette[first][2]) ** 2;
        const d2 = (p[0] - palette[second][0]) ** 2 + (p[1] - palette[second][1]) ** 2
                 + (p[2] - palette[second][2]) ** 2;
        if (d1 <= d2) bits |= 1 << i;
      }

      let ch, f, b;
      if (bits & 0b100000) {
        ch = 128 + (~bits & 0b011111); f = second; b = first;
      } else {
        ch = 128 + (bits & 0b011111); f = first; b = second;
      }
      text += String.fromCharCode(ch);
      fg += CC_HEX[f];
      bg += CC_HEX[b];
    }
    out.push(text, fg, bg);
  }

  return { cols, rows, lines: out };
}

async function buildCc(name, cols, rows) {
  const target = ccPathFor(name, cols, rows);

  // `fit: inside` preserves the aspect ratio; flooring to whole cells in
  // encodeCc is why the result can come back a row or column short.
  const { data, info } = await sharp(path.join(UPLOAD_DIR, name))
    .flatten({ background: "#000000" })
    .resize({ width: cols * 2, height: rows * 3, fit: "inside" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const palette = buildCcPalette(data, info.width, info.height);
  const enc = encodeCc(data, info.width, info.height, palette);

  const header = `CCI1 ${enc.cols} ${enc.rows}`;
  const paletteLine = palette
    .map(([r, g, b]) => `#${[r, g, b].map((v) =>
      Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0")).join("")}`)
    .join(" ");

  // latin1 so the 128-159 glyph codepoints are written as single bytes.
  // CC:Tweaked handles are byte-exact, so they arrive intact.
  const body = [header, paletteLine, ...enc.lines].join("\n") + "\n";
  await fs.promises.writeFile(target, Buffer.from(body, "latin1"));
  return target;
}

app.get("/cct/:name", async (req, res) => {
  const { name } = req.params;
  if (!STORED_NAME.test(name)) return res.status(400).end();
  if (!fs.existsSync(path.join(UPLOAD_DIR, name))) return res.status(404).end();

  const clamp = (value, lo, hi, dflt) => {
    const n = Number.parseInt(value, 10);
    return Number.isInteger(n) ? Math.max(lo, Math.min(hi, n)) : dflt;
  };
  const cols = clamp(req.query.cols, 16, CC_MAX_COLS, CC_MAX_COLS);
  const rows = clamp(req.query.rows, 8, CC_MAX_ROWS, CC_MAX_ROWS);

  res.set("Cache-Control", "public, max-age=31536000, immutable");
  res.set("X-Content-Type-Options", "nosniff");
  res.type("application/octet-stream");

  const target = ccPathFor(name, cols, rows);
  if (fs.existsSync(target)) return res.sendFile(target);

  const key = `${name}:${cols}x${rows}`;
  try {
    let pending = ccInFlight.get(key);
    if (!pending) {
      pending = buildCc(name, cols, rows).finally(() => ccInFlight.delete(key));
      ccInFlight.set(key, pending);
    }
    res.sendFile(await pending);
  } catch (err) {
    // No fallback worth serving: the raw image is of no use to a computer
    // that cannot decode one.
    console.error(`Could not encode ${name} for ComputerCraft:`, err);
    res.status(500).end();
  }
});

app.get("/health", (req, res) => res.json({ ok: true }));

/* Who the caller's token says they are. The page can't ask RemiliaNET this
   directly — /api/v1 publishes no cross-origin policy, and a handle the
   browser reported would be worth nothing anyway — so identity is resolved
   here, where the signature is actually checked. 401 simply means "not
   signed in": the frontend treats it as a signed-out state, not an error. */
app.get("/auth/me", async (req, res) => {
  const account = await verifyAccount(req);
  if (!account) return res.status(401).json({ error: "Not signed in" });
  res.json(account);
});

const HANDLE_PARAM = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_LABEL = 60;

/* Minecraft's own limit, give or take: beyond ±30 million blocks the world
   stops behaving. Worth bounding anyway, since these go straight into an
   image crop and a very large number would just produce a blank one. */
const WORLD_LIMIT = 30_000_000;

const baseRow = (row) => ({
  x: row.x,
  z: row.z,
  dimension: row.dimension,
  label: row.label,
  verified: baseIsInOwnClaim(row.remilia_handle, row.x, row.z, row.dimension),
  updatedAt: row.updated_at,
});

/* A player sets their own base point. Authenticated, and the account comes
   from the verified token rather than the body — the body says where, never
   who. Upsert on `sub`, so setting it again moves it rather than erroring,
   and the handle is refreshed each time in case they renamed. */
app.put("/me/base", async (req, res) => {
  const account = await verifyAccount(req);
  if (!account) return res.status(401).json({ error: "Not signed in" });
  if (!account.handle) return res.status(409).json({ error: "Account has no handle" });

  const x = Number.parseInt(req.body?.x, 10);
  const z = Number.parseInt(req.body?.z, 10);
  if (!Number.isFinite(x) || !Number.isFinite(z)) {
    return res.status(400).json({ error: "x and z must be whole numbers" });
  }
  if (Math.abs(x) > WORLD_LIMIT || Math.abs(z) > WORLD_LIMIT) {
    return res.status(400).json({ error: "x and z are outside the world" });
  }

  // DIMENSIONS is declared further down, so this has to read it at request
  // time rather than aliasing it up here, which would be a dead-zone error.
  const dimensionRaw = (req.body?.dimension ?? "").toString().trim();
  const dimension = DIMENSIONS.has(dimensionRaw) ? dimensionRaw : DEFAULT_DIMENSION;
  const label = (req.body?.label ?? "").toString().trim().slice(0, MAX_LABEL) || null;

  try {
    const { rows } = await pool.query(
      `INSERT INTO player_bases (remilia_sub, remilia_handle, x, z, dimension, label, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (remilia_sub) DO UPDATE
         SET remilia_handle = EXCLUDED.remilia_handle,
             x = EXCLUDED.x, z = EXCLUDED.z,
             dimension = EXCLUDED.dimension, label = EXCLUDED.label,
             updated_at = now()
       RETURNING *`,
      [account.sub, account.handle, x, z, dimension, label],
    );
    res.json(baseRow(rows[0]));
  } catch (err) {
    console.error("PUT /me/base failed:", err);
    res.status(500).json({ error: "Could not save that" });
  }
});

app.delete("/me/base", async (req, res) => {
  const account = await verifyAccount(req);
  if (!account) return res.status(401).json({ error: "Not signed in" });
  try {
    await pool.query(`DELETE FROM player_bases WHERE remilia_sub = $1`, [account.sub]);
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /me/base failed:", err);
    res.status(500).json({ error: "Could not remove that" });
  }
});

/* Everything a profile elsewhere needs about one player, in one call.

   Public and unauthenticated on purpose: this exists so remibooru can render
   a card, and requiring a token to read what the map already shows anyone
   would buy nothing. It carries no private data — a base point the player
   chose to publish, their claim, and counts.

   A handle with nothing to show answers 200 with nulls rather than 404: the
   caller asked a reasonable question about a real account, and "they have no
   base set" is an answer, not a failure. */
app.get("/players/:handle", async (req, res) => {
  const handle = req.params.handle;
  if (!HANDLE_PARAM.test(handle)) {
    return res.status(400).json({ error: "Not a handle" });
  }

  try {
    const [base, shots] = await Promise.all([
      pool.query(
        `SELECT * FROM player_bases WHERE lower(remilia_handle) = lower($1)`,
        [handle],
      ),
      pool.query(
        `SELECT id, filename, x, z, caption, dimension, created_at
           FROM screenshots
          WHERE lower(remilia_handle) = lower($1)
          ORDER BY created_at DESC, id DESC`,
        [handle],
      ),
    ]);

    const team = claimsByHandle.get(handle.toLowerCase());
    res.json({
      handle: base.rows[0]?.remilia_handle ?? shots.rows[0]?.remilia_handle ?? handle,
      base: base.rows[0] ? baseRow(base.rows[0]) : null,
      claim: team
        ? { name: team.name, color: team.color, chunks: team.chunks }
        : null,
      screenshots: {
        count: shots.rows.length,
        latest: shots.rows[0] ?? null,
      },
    });
  } catch (err) {
    console.error("GET /players/:handle failed:", err);
    res.status(500).json({ error: "Could not load that" });
  }
});

// Everything the map needs to place its markers.
app.get("/screenshots", async (req, res) => {
  try {
    /* Optional auth. An anonymous caller still gets every like *count* — those
       aren't private — and simply gets `liked: false` throughout, because
       there is no account to have liked anything. */
    const account = await verifyAccount(req);
    const { rows } = await pool.query(
      // Newest submission first — posting order, deliberately not taken_at.
      // The list on the site reads as a feed of what's been added, so the
      // order has to be one every row actually has; taken_at is null for old
      // rows and for filenames with no readable date. id breaks ties.
      // bool_or over a screenshot with no likes is NULL, and comparing against
      // a NULL sub is NULL for every row, so both "nobody liked this" and
      // "nobody is asking" collapse to false through the same COALESCE.
      `SELECT s.id, s.filename, s.x, s.z, s.caption, s.created_at, s.taken_at,
              s.dimension, s.remilia_handle,
              COUNT(l.remilia_sub)::int AS likes,
              COALESCE(bool_or(l.remilia_sub = $1::text), false) AS liked,
              -- A subquery rather than a second join: joining tags as well as
              -- likes would multiply the rows and inflate the like count.
              (SELECT COALESCE(json_agg(json_build_object(
                        'handle', t.handle, 'by', t.tagged_by_handle)
                        ORDER BY t.created_at, t.handle), '[]'::json)
                 FROM screenshot_tags t WHERE t.screenshot_id = s.id) AS tags
         FROM screenshots s
         LEFT JOIN likes l ON l.screenshot_id = s.id
        GROUP BY s.id
        ORDER BY s.created_at DESC, s.id DESC`,
      [account?.sub ?? null]
    );
    res.json(rows);
  } catch (err) {
    console.error("GET /screenshots failed:", err);
    res.status(500).json({ error: "Could not load screenshots" });
  }
});

// "2026-07-30 14:11:05" — what the frontend reads out of a filename. Anything
// else is dropped rather than rejected: the date is a nice-to-have derived
// from a filename we don't control, so it must never block an upload.
const TAKEN_AT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/* Anything unrecognised falls back to the Overworld rather than being stored
   as-is: an unknown dimension has no map to draw it on, so the pin would
   simply vanish. Extend this when a new dimension's tiles land. */
const DIMENSIONS = new Set(["overworld", "nether", "end", "manor"]);
const DEFAULT_DIMENSION = "overworld";

// multipart/form-data: image (file), x, z, caption, taken_at, dimension.
// Who posted it is read from the Authorization header, never from the body.
app.post("/submit", upload.single("image"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No image uploaded" });
  }

  const x = Number.parseInt(req.body.x, 10);
  const z = Number.parseInt(req.body.z, 10);
  const caption = (req.body.caption ?? "").toString().slice(0, 280).trim();
  const takenRaw = (req.body.taken_at ?? "").toString().trim();
  const takenAt = TAKEN_AT.test(takenRaw) ? takenRaw : null;
  const dimensionRaw = (req.body.dimension ?? "").toString().trim();
  const dimension = DIMENSIONS.has(dimensionRaw) ? dimensionRaw : DEFAULT_DIMENSION;

  if (!Number.isInteger(x) || !Number.isInteger(z)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: "x and z must be whole numbers" });
  }

  /* Signing in is an upgrade, never a gate: an unverified upload still goes
     through, it just carries no account. Read from the token rather than the
     form, so the body can't claim an identity it hasn't proved. */
  const account = await verifyAccount(req);

  // Multer only saw the declared type; check what actually landed on disk.
  const head = Buffer.alloc(12);
  try {
    const fd = fs.openSync(req.file.path, "r");
    fs.readSync(fd, head, 0, 12, 0);
    fs.closeSync(fd);
  } catch (err) {
    console.error("Could not read uploaded file:", err);
  }
  if (sniffImageType(head) === null) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: "That file isn't a PNG, JPEG or WebP image" });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO screenshots
         (filename, x, z, caption, taken_at, dimension,
          remilia_sub, remilia_handle)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, filename, x, z, caption, created_at, taken_at,
                 dimension, remilia_handle`,
      [req.file.filename, x, z, caption || null, takenAt, dimension,
       account?.sub ?? null, account?.handle ?? null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    // Don't leave an orphan file on the volume if the insert failed.
    fs.unlink(req.file.path, () => {});
    console.error("POST /submit failed:", err);
    res.status(500).json({ error: "Could not save submission" });
  }
});

app.delete("/screenshots/:id", async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: "Invalid admin token" });
  }

  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Invalid id" });
  }

  try {
    const { rows } = await pool.query(
      `DELETE FROM screenshots WHERE id = $1 RETURNING filename`,
      [id]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "Not found" });
    }
    fs.unlink(path.join(UPLOAD_DIR, rows[0].filename), () => {});
    // Generated lazily and never referenced again once the row is gone.
    fs.unlink(thumbPathFor(rows[0].filename), () => {});
    res.status(204).end();
  } catch (err) {
    console.error("DELETE /screenshots/:id failed:", err);
    res.status(500).json({ error: "Could not delete screenshot" });
  }
});

/* Admin edits to an existing screenshot: who it's credited to, and its
   caption. Only the fields present in the body change, so fixing a caption
   can't clear an attribution or the other way round.

   Attribution is deliberately a third state and a weaker one than the other
   two: the handle is *asserted* by the site owner rather than proved through
   OIDC, so there is no `remilia_sub` behind it — the directory can resolve a
   handle to a profile but not to a subject id, so there is nothing to store.
   The cost to accept is that if one of these people renames, the stored
   handle goes on pointing at whatever account later takes the old name. Only
   ever set this from names the owner actually knows.

   An empty handle clears the row back to unattributed, and an empty caption
   back to untitled (NULL, shown as DEFAULT_CAPTION), which is how a mistake
   gets undone. Captions get the same 280-character cap as /submit. */
app.patch("/screenshots/:id", async (req, res) => {
  if (!isAdmin(req)) {
    return res.status(401).json({ error: "Invalid admin token" });
  }

  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) {
    return res.status(400).json({ error: "Invalid id" });
  }

  const body = req.body ?? {};
  const sets = [];
  const values = [id];

  if ("remilia_handle" in body) {
    const raw = (body.remilia_handle ?? "").toString().trim();
    const handle = raw === "" ? null : raw;
    if (handle !== null && !HANDLE.test(handle)) {
      return res.status(400).json({ error: "Invalid handle" });
    }
    values.push(handle);
    sets.push(`remilia_handle = $${values.length}`);
  }

  if ("caption" in body) {
    const caption = (body.caption ?? "").toString().slice(0, 280).trim();
    values.push(caption || null);
    sets.push(`caption = $${values.length}`);
  }

  if (sets.length === 0) {
    return res.status(400).json({ error: "Nothing to change" });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE screenshots SET ${sets.join(", ")}
        WHERE id = $1
        RETURNING id, remilia_handle, caption`,
      values
    );
    if (rows.length === 0) return res.status(404).json({ error: "Not found" });
    res.json(rows[0]);
  } catch (err) {
    console.error("PATCH /screenshots/:id failed:", err);
    res.status(500).json({ error: "Could not update that screenshot" });
  }
});

/* ---- likes -------------------------------------------------------------
   The one action here that genuinely requires an account. A like has to
   belong to someone or "one each" means nothing, and the alternatives for an
   anonymous visitor — an IP, a cookie — are neither stable nor honest about
   what they're counting. Posting a screenshot deliberately stays open; this
   is the exception, not a change of policy. */

async function likeState(id, sub) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS likes,
            COALESCE(bool_or(remilia_sub = $2::text), false) AS liked
       FROM likes WHERE screenshot_id = $1`,
    [id, sub]
  );
  return rows[0];
}

/* Both directions reply with the resulting state rather than a bare 204, so
   the page never has to infer the new count or re-fetch the whole list to
   learn it. */
function likeRoute(apply) {
  return async (req, res) => {
    const account = await verifyAccount(req);
    if (!account) {
      return res.status(401).json({ error: "Sign in to like a screenshot" });
    }
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: "Invalid id" });
    }
    try {
      await apply(id, account.sub);
      res.json(await likeState(id, account.sub));
    } catch (err) {
      // 23503 is the foreign key: the screenshot was deleted between the page
      // loading and this click, so there's nothing left to attach a like to.
      if (err.code === "23503") {
        return res.status(404).json({ error: "Not found" });
      }
      console.error("PUT/DELETE like failed:", err);
      res.status(500).json({ error: "Could not save that" });
    }
  };
}

// Both idempotent, so a double click or a retry after a dropped response
// settles on the state the user asked for instead of erroring.
app.post("/screenshots/:id/like", likeRoute((id, sub) =>
  pool.query(
    `INSERT INTO likes (screenshot_id, remilia_sub) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [id, sub]
  )
));

app.delete("/screenshots/:id/like", likeRoute((id, sub) =>
  pool.query(
    `DELETE FROM likes WHERE screenshot_id = $1 AND remilia_sub = $2`,
    [id, sub]
  )
));

/* ---- tags --------------------------------------------------------------
   Tagging needs an account for the same reason liking does: a tag records who
   made it, and that is what lets a bad one be traced and removed. */

const MAX_TAGS = 40;

/* Checks a handle exists on RemiliaNET and returns it as the directory spells
   it, so the stored name links to a real profile with the right case. Misses
   are cached too, briefly, since a typo tends to be retried. `undefined`
   means RemiliaNET couldn't be asked, which is a different answer from "no
   such account". */
const PROFILE_TTL_MS = 10 * 60 * 1000;
const profileCache = new Map(); // lower(handle) -> { handle|null, at }

async function resolveHandle(raw) {
  const key = raw.toLowerCase();
  const hit = profileCache.get(key);
  if (hit && Date.now() - hit.at < PROFILE_TTL_MS) return hit.handle;
  try {
    const res = await fetch(`${REMILIA_API}/users/${encodeURIComponent(raw)}`);
    if (res.status === 404) {
      profileCache.set(key, { handle: null, at: Date.now() });
      return null;
    }
    if (!res.ok) {
      console.error(`RemiliaNET /users returned ${res.status}`);
      return undefined;
    }
    const profile = await res.json();
    // Same two shapes fetchHandle allows for.
    const username = profile?.user?.username ?? profile?.username;
    const handle = HANDLE.test(username ?? "") ? username : null;
    profileCache.set(key, { handle, at: Date.now() });
    return handle;
  } catch (err) {
    console.error("Could not reach RemiliaNET to check a handle:", err);
    return undefined;
  }
}

async function tagsFor(id) {
  const { rows } = await pool.query(
    `SELECT handle, tagged_by_handle AS by FROM screenshot_tags
      WHERE screenshot_id = $1 ORDER BY created_at, handle`,
    [id]
  );
  return rows;
}

// "~handle" and "@handle" are both how people write a name, so accept them.
const tagHandleFrom = (value) =>
  (value ?? "").toString().trim()
    // Same clean-up as the page's cleanHandle: a pasted profile link, the
    // URL's tilde, an @ or stray spaces all name the same account.
    .replace(/^(?:https?:\/\/)?(?:www\.)?remilia\.net\//i, "")
    .replace(/^[\s~@]+/, "")
    .replace(/[\s/]+$/, "");

app.post("/screenshots/:id/tags", async (req, res) => {
  const account = await verifyAccount(req);
  if (!account) return res.status(401).json({ error: "Sign in to tag people" });
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid id" });

  const raw = tagHandleFrom(req.body?.handle);
  if (!HANDLE.test(raw)) return res.status(400).json({ error: "That isn't a RemiliaNET name" });

  // Tagging yourself needs no lookup: the token already proved the handle.
  const own = account.handle && account.handle.toLowerCase() === raw.toLowerCase();
  const handle = own ? account.handle : await resolveHandle(raw);
  if (handle === undefined) {
    return res.status(502).json({ error: "Couldn't reach RemiliaNET to check that name" });
  }
  if (handle === null) {
    return res.status(404).json({ error: `No RemiliaNET account called ${raw}` });
  }

  try {
    const { rows: [{ n }] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM screenshot_tags WHERE screenshot_id = $1`,
      [id]
    );
    if (n >= MAX_TAGS) return res.status(409).json({ error: "That screenshot has as many tags as it can take" });

    await pool.query(
      `INSERT INTO screenshot_tags (screenshot_id, handle, tagged_by_sub, tagged_by_handle)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [id, handle, account.sub, account.handle ?? null]
    );
    res.json({ tags: await tagsFor(id) });
  } catch (err) {
    if (err.code === "23503") return res.status(404).json({ error: "Not found" });
    console.error("POST /screenshots/:id/tags failed:", err);
    res.status(500).json({ error: "Could not save that tag" });
  }
});

/* The person tagged, whoever tagged them, the uploader, or the admin. Decided
   from the verified account and the stored rows, never from anything the
   request claims. */
function canRemoveTag(account, tag, shot, admin) {
  if (admin) return true;
  if (!account) return false;
  const mine = account.handle?.toLowerCase();
  return (mine && mine === tag.handle.toLowerCase())
    || tag.tagged_by_sub === account.sub
    || (shot.remilia_sub && shot.remilia_sub === account.sub);
}

app.delete("/screenshots/:id/tags/:handle", async (req, res) => {
  const account = await verifyAccount(req);
  const admin = isAdmin(req);
  if (!account && !admin) return res.status(401).json({ error: "Sign in to remove a tag" });
  const id = Number.parseInt(req.params.id, 10);
  const handle = tagHandleFrom(req.params.handle);
  if (!Number.isInteger(id) || !HANDLE.test(handle)) {
    return res.status(400).json({ error: "Invalid tag" });
  }

  try {
    const { rows: [tag] } = await pool.query(
      `SELECT t.handle, t.tagged_by_sub, s.remilia_sub
         FROM screenshot_tags t JOIN screenshots s ON s.id = t.screenshot_id
        WHERE t.screenshot_id = $1 AND lower(t.handle) = lower($2)`,
      [id, handle]
    );
    // Already gone answers with the current list, so a retry is harmless.
    if (!tag) return res.json({ tags: await tagsFor(id) });
    if (!canRemoveTag(account, tag, tag, admin)) {
      return res.status(403).json({ error: "Only the person tagged, whoever tagged them or the uploader can remove that" });
    }
    await pool.query(
      `DELETE FROM screenshot_tags WHERE screenshot_id = $1 AND lower(handle) = lower($2)`,
      [id, handle]
    );
    res.json({ tags: await tagsFor(id) });
  } catch (err) {
    console.error("DELETE /screenshots/:id/tags failed:", err);
    res.status(500).json({ error: "Could not remove that tag" });
  }
});

/* ---- 777.network hub -------------------------------------------------
   The hub (sevensevenseven.net) lists remilia.net games and sites and shows,
   next to people's names elsewhere, which of them they're on right now. For
   that it needs a report from *our server*, holding a key, of who is here.

   "Here" means a signed-in visitor with the page open: the page pings
   POST /presence while it's visible, and every HUB_REPORT_MS this sends the
   hub every handle seen within HUB_SEEN_MS. Only verified accounts count —
   the handle comes from the token, never the body — and only handles go out,
   which is all the hub accepts anyway. The hub drops a name 150s after the
   last report that listed it, so a closed tab falls off on its own.

   HUB_KEY unset turns all of it off, the same way REMILIA_CLIENT_ID does for
   sign-in: no reports, and the page hides the hide switch. The key never
   leaves this process. */

const HUB_URL = (process.env.HUB_URL ?? "https://sevensevenseven.net").replace(/\/+$/, "");
const HUB_KEY = process.env.HUB_KEY ?? "";
const HUB_REPORT_MS = 60_000;
// Twice the page's ping interval, so one late ping doesn't blink someone off.
const HUB_SEEN_MS = 90_000;
const HUB_TIMEOUT_MS = 10_000;
// The hub's own handle rule: lower case, 1-40 of a-z 0-9 _ . -
const HUB_HANDLE = /^[a-z0-9_.-]{1,40}$/;

const seen = new Map(); // lower-case handle -> last ping (ms)

function hubFetch(pathname, init = {}) {
  return fetch(`${HUB_URL}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bearer ${HUB_KEY}`,
      "content-type": "application/json",
      ...init.headers,
    },
    signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
  });
}

// Log a failing hub once, not every minute, and say when it recovers.
let hubFailing = false;

async function reportPresence() {
  const cutoff = Date.now() - HUB_SEEN_MS;
  for (const [handle, at] of seen) if (at < cutoff) seen.delete(handle);
  const here = [...seen.keys()];
  try {
    const res = await hubFetch("/api/presence", {
      method: "POST",
      body: JSON.stringify({ here }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 401 ? " (HUB_KEY wrong or switched off)" : ""}`);
    if (hubFailing) console.log("777.network presence report recovered");
    hubFailing = false;
  } catch (err) {
    if (!hubFailing) console.error("777.network presence report failed:", err.message);
    hubFailing = true;
  }
}

if (HUB_KEY) {
  reportPresence();
  setInterval(reportPresence, HUB_REPORT_MS).unref();
}

/* The page's "I'm still here". Signed out is a quiet no-op rather than a 401:
   the page only pings when signed in, and an anonymous visitor isn't someone
   the hub can be told about anyway. */
app.post("/presence", async (req, res) => {
  if (!HUB_KEY) return res.status(204).end();
  const account = await verifyAccount(req);
  const handle = account?.handle?.toLowerCase();
  if (handle && HUB_HANDLE.test(handle)) seen.set(handle, Date.now());
  res.status(204).end();
});

/* The hide switch. Both directions act only on the caller's own handle, from
   the verified token — a player may hide themselves and nobody else. */
app.get("/me/hub", async (req, res) => {
  if (!HUB_KEY) return res.json({ enabled: false });
  const account = await verifyAccount(req);
  if (!account) return res.status(401).json({ error: "Not signed in" });
  const handle = account.handle?.toLowerCase();
  if (!HUB_HANDLE.test(handle ?? "")) return res.status(409).json({ error: "Account has no usable handle" });
  try {
    const hub = await hubFetch(`/api/hidden?handle=${encodeURIComponent(handle)}`);
    if (!hub.ok) throw new Error(`HTTP ${hub.status}`);
    res.json({ enabled: true, hidden: (await hub.json()).hidden === true });
  } catch (err) {
    console.error("777.network /api/hidden failed:", err.message);
    res.status(502).json({ error: "Could not reach 777.network" });
  }
});

app.put("/me/hub", async (req, res) => {
  if (!HUB_KEY) return res.status(404).json({ error: "Not connected to 777.network" });
  const account = await verifyAccount(req);
  if (!account) return res.status(401).json({ error: "Not signed in" });
  const handle = account.handle?.toLowerCase();
  if (!HUB_HANDLE.test(handle ?? "")) return res.status(409).json({ error: "Account has no usable handle" });
  if (typeof req.body?.hidden !== "boolean") return res.status(400).json({ error: "hidden must be true or false" });
  try {
    const hub = await hubFetch("/api/hide", {
      method: "POST",
      body: JSON.stringify({ handle, hidden: req.body.hidden }),
    });
    // 409: they hid on the hub itself, and can only show again there.
    if (hub.status === 409) {
      return res.status(409).json({ error: "You hid on 777.network itself, so you can only show again there", hidden: true });
    }
    if (!hub.ok) throw new Error(`HTTP ${hub.status}`);
    res.json({ enabled: true, hidden: (await hub.json()).hidden === true });
  } catch (err) {
    console.error("777.network /api/hide failed:", err.message);
    res.status(502).json({ error: "Could not reach 777.network" });
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(400).json({ error: err.message });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`backend listening on ${PORT}, storing images in ${UPLOAD_DIR}`);
});
