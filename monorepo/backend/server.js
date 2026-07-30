import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import multer from "multer";
import pg from "pg";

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

const ALLOWED = new Set(["image/png", "image/jpeg", "image/webp"]);

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".png";
      cb(null, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`);
    },
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED.has(file.mimetype)) {
      return cb(new Error("Only PNG, JPEG or WebP images are accepted"));
    }
    cb(null, true);
  },
});

const app = express();
app.use(cors());

// Serve the stored images straight off the volume.
app.use("/uploads", express.static(UPLOAD_DIR, { maxAge: "30d" }));

app.get("/health", (req, res) => res.json({ ok: true }));

// Everything the map needs to place its markers.
app.get("/screenshots", async (req, res) => {
  try {
    const { rows } = await pool.query(
      // Newest submission first — posting order, deliberately not taken_at.
      // The list on the site reads as a feed of what's been added, so the
      // order has to be one every row actually has; taken_at is null for old
      // rows and for filenames with no readable date. id breaks ties.
      `SELECT id, filename, x, z, caption, created_at, taken_at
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

// multipart/form-data: image (file), x, z, caption, taken_at
app.post("/submit", upload.single("image"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No image uploaded" });
  }

  const x = Number.parseInt(req.body.x, 10);
  const z = Number.parseInt(req.body.z, 10);
  const caption = (req.body.caption ?? "").toString().slice(0, 280).trim();
  const takenRaw = (req.body.taken_at ?? "").toString().trim();
  const takenAt = TAKEN_AT.test(takenRaw) ? takenRaw : null;

  if (!Number.isInteger(x) || !Number.isInteger(z)) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: "x and z must be whole numbers" });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO screenshots (filename, x, z, caption, taken_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, filename, x, z, caption, created_at, taken_at`,
      [req.file.filename, x, z, caption || null, takenAt]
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
