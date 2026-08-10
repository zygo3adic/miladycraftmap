import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import multer from "multer";
import pg from "pg";
import sharp from "sharp";

const UPLOAD_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH ?? "./uploads";
const PORT = process.env.PORT || 8080;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";

function isAdmin(req) {
  const given = Buffer.from(req.get("x-admin-token") ?? "");
  const expected = Buffer.from(ADMIN_TOKEN);
  if (!ADMIN_TOKEN || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(given, expected);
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

// Who took it, from the filename's <player> segment. Left NULL rather than
// defaulted here: the display name for an unknown player is a frontend
// decision, and storing it would make a real player called Milady
// indistinguishable from "we couldn't tell" the moment anyone filters by name.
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

app.get("/health", (req, res) => res.json({ ok: true }));

// Everything the map needs to place its markers.
app.get("/screenshots", async (req, res) => {
  try {
    const { rows } = await pool.query(
      // Newest submission first — posting order, deliberately not taken_at.
      // The list on the site reads as a feed of what's been added, so the
      // order has to be one every row actually has; taken_at is null for old
      // rows and for filenames with no readable date. id breaks ties.
      `SELECT id, filename, x, z, caption, created_at, taken_at, player, dimension
         FROM screenshots
        ORDER BY created_at DESC, id DESC`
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

// Minecraft names are 3-16 of these; kept lenient on length but nothing else,
// so a filename prefix that isn't plausibly a name is dropped rather than
// stored. Same rule as taken_at: never a reason to reject the upload.
const PLAYER = /^[A-Za-z0-9_]{1,16}$/;

/* Anything unrecognised falls back to the Overworld rather than being stored
   as-is: an unknown dimension has no map to draw it on, so the pin would
   simply vanish. Extend this when a new dimension's tiles land. */
const DIMENSIONS = new Set(["overworld", "nether", "end"]);
const DEFAULT_DIMENSION = "overworld";

// multipart/form-data: image (file), x, z, caption, taken_at, player
app.post("/submit", upload.single("image"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No image uploaded" });
  }

  const x = Number.parseInt(req.body.x, 10);
  const z = Number.parseInt(req.body.z, 10);
  const caption = (req.body.caption ?? "").toString().slice(0, 280).trim();
  const takenRaw = (req.body.taken_at ?? "").toString().trim();
  const takenAt = TAKEN_AT.test(takenRaw) ? takenRaw : null;
  const playerRaw = (req.body.player ?? "").toString().trim();
  const player = PLAYER.test(playerRaw) ? playerRaw : null;
  const dimensionRaw = (req.body.dimension ?? "").toString().trim();
  const dimension = DIMENSIONS.has(dimensionRaw) ? dimensionRaw : DEFAULT_DIMENSION;

  if (!Number.isInteger(x) || !Number.isInteger(z)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: "x and z must be whole numbers" });
  }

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
      `INSERT INTO screenshots (filename, x, z, caption, taken_at, player, dimension)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, filename, x, z, caption, created_at, taken_at, player, dimension`,
      [req.file.filename, x, z, caption || null, takenAt, player, dimension]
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

app.use((err, req, res, next) => {
  console.error(err);
  res.status(400).json({ error: err.message });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`backend listening on ${PORT}, storing images in ${UPLOAD_DIR}`);
});
