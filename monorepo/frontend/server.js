import path from "node:path";
import express from "express";
import { mountApi } from "./api.js";

const app = express();
const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(import.meta.dirname, "public");

const int = (value) => Number.parseInt(value ?? "0", 10) || 0;
// An unset variable falls back to `fallback`, but an explicit "0" stays 0.
const intOr = (value, fallback) => {
  const n = Number.parseInt(value ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
};

const API_URL = (process.env.API_URL || "").replace(/\/+$/, "");

/* One origin per dimension — the world coordinate of that render's top-left
   pixel. They're separate worlds, so a single pair can't serve both. The
   Overworld keeps the existing MAP_ORIGIN_* names, which are already set in
   Railway; the other two must be set or every pin in that world is offset.

   Read once here rather than inside the handler, because /api/v1 needs the
   same numbers to crop a base image and the two must not drift. */
const ORIGINS = {
  overworld: { x: int(process.env.MAP_ORIGIN_X), z: int(process.env.MAP_ORIGIN_Z) },
  nether: { x: int(process.env.NETHER_ORIGIN_X), z: int(process.env.NETHER_ORIGIN_Z) },
  end: { x: int(process.env.END_ORIGIN_X), z: int(process.env.END_ORIGIN_Z) },
  /* The Remilia Grand Ball's manor, a separate instance rather than a world of
     the SMP. Unlike the others its render comes from render-ftbchunks.py,
     cropped to the manor grounds (render-ftbchunks.py's box,
     -256 -448 208 128), so the origin has a default in code. MANOR_ORIGIN_X/Z still
     override it if the manor is ever re-rendered with different bounds. */
  manor: { x: intOr(process.env.MANOR_ORIGIN_X, -256), z: intOr(process.env.MANOR_ORIGIN_Z, -448) },
};

// Runtime config, so the map origins and API address can change
// without rebuilding anything.
app.get("/config.js", (req, res) => {
  const config = {
    apiUrl: API_URL,
    /* The RemiliaNET login client. Public by design — a PKCE client has no
       secret, and this is visible in the page source of every OIDC frontend
       there is. Unset simply hides the sign-in button, so the site still
       works with no identity provider configured. */
    remiliaClientId: process.env.REMILIA_CLIENT_ID || "",
    origins: ORIGINS,
  };
  res.set("Cache-Control", "no-store");
  res.type("application/javascript").send(`window.CONFIG=${JSON.stringify(config)};`);
});

/* Mounted before the static middleware so /api/v1/... is never mistaken for a
   file. Its routes are all explicit, so nothing else is shadowed. */
mountApi(app, { publicDir: PUBLIC_DIR, apiUrl: API_URL, origins: ORIGINS });

app.get("/health", (req, res) => res.json({ ok: true }));

// Tiles and fonts are big and change rarely, so they keep a real cache
// lifetime. The app shell is small and must not outlive a deploy — cached
// HTML/JS meant a push could take an hour to reach anyone who'd already
// visited, and made local changes look like they hadn't applied.
// `button` holds the link-back GIFs, which other sites hotlink — no-store
// there would cost a download on every view of every page carrying one.
const CACHED_DIRS = new Set(["tiles", "fonts", "button"]);
const isCacheable = (filePath) =>
  CACHED_DIRS.has(path.relative(PUBLIC_DIR, filePath).split(path.sep)[0]);

app.use(express.static(PUBLIC_DIR, {
  maxAge: "1h",
  setHeaders: (res, filePath) => {
    if (!isCacheable(filePath)) res.setHeader("Cache-Control", "no-store");
  },
}));

app.get("*", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`frontend listening on ${PORT}`);
});
