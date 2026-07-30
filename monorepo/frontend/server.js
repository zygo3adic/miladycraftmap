import path from "node:path";
import express from "express";

const app = express();
const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(import.meta.dirname, "public");

// Runtime config, so the map origin and API address can change
// without rebuilding anything.
app.get("/config.js", (req, res) => {
  const config = {
    apiUrl: (process.env.API_URL || "").replace(/\/+$/, ""),
    originX: Number.parseInt(process.env.MAP_ORIGIN_X ?? "0", 10) || 0,
    originZ: Number.parseInt(process.env.MAP_ORIGIN_Z ?? "0", 10) || 0,
  };
  res.set("Cache-Control", "no-store");
  res.type("application/javascript").send(`window.CONFIG=${JSON.stringify(config)};`);
});

app.get("/health", (req, res) => res.json({ ok: true }));

const isTile = (filePath) =>
  path.relative(PUBLIC_DIR, filePath).split(path.sep)[0] === "tiles";

// Tiles are big and change rarely, so they keep a real cache lifetime. The
// app shell is small and must not outlive a deploy — cached HTML/JS meant a
// push could take an hour to reach anyone who'd already visited.
app.use(express.static(PUBLIC_DIR, {
  maxAge: "1h",
  setHeaders: (res, filePath) => {
    if (!isTile(filePath)) res.setHeader("Cache-Control", "no-store");
  },
}));

app.get("*", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`frontend listening on ${PORT}`);
});
