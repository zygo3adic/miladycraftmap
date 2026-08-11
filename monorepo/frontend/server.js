import path from "node:path";
import express from "express";

const app = express();
const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(import.meta.dirname, "public");

const int = (value) => Number.parseInt(value ?? "0", 10) || 0;

// Runtime config, so the map origins and API address can change
// without rebuilding anything.
app.get("/config.js", (req, res) => {
  const config = {
    apiUrl: (process.env.API_URL || "").replace(/\/+$/, ""),
    /* The RemiliaNET login client. Public by design — a PKCE client has no
       secret, and this is visible in the page source of every OIDC frontend
       there is. Unset simply hides the sign-in button, so the site still
       works with no identity provider configured. */
    remiliaClientId: process.env.REMILIA_CLIENT_ID || "",
    /* One origin per dimension — the world coordinate of that render's
       top-left pixel. They're separate worlds, so a single pair can't serve
       both. The Overworld keeps the existing MAP_ORIGIN_* names, which are
       already set in Railway; END_ORIGIN_* stays 0/0 until that render
       exists, at which point it has to be set or every End pin is offset. */
    origins: {
      overworld: {
        x: int(process.env.MAP_ORIGIN_X),
        z: int(process.env.MAP_ORIGIN_Z),
      },
      nether: {
        x: int(process.env.NETHER_ORIGIN_X),
        z: int(process.env.NETHER_ORIGIN_Z),
      },
      end: {
        x: int(process.env.END_ORIGIN_X),
        z: int(process.env.END_ORIGIN_Z),
      },
    },
  };
  res.set("Cache-Control", "no-store");
  res.type("application/javascript").send(`window.CONFIG=${JSON.stringify(config)};`);
});

app.get("/health", (req, res) => res.json({ ok: true }));

// Tiles and fonts are big and change rarely, so they keep a real cache
// lifetime. The app shell is small and must not outlive a deploy — cached
// HTML/JS meant a push could take an hour to reach anyone who'd already
// visited, and made local changes look like they hadn't applied.
const CACHED_DIRS = new Set(["tiles", "fonts"]);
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
