const CFG = window.CONFIG || {};
const API = CFG.apiUrl || "";

/* The origin is per dimension, not per site: it's the world coordinate of
   that render's top-left pixel, and the Overworld and the End are separate
   worlds. Set when the layer changes, since every coordinate conversion
   below depends on which world is currently drawn. */
let originX = 0;
let originZ = 0;

function applyOrigin(dimension) {
  const origin = (CFG.origins && CFG.origins[dimension]) || {};
  originX = origin.x || 0;
  originZ = origin.z || 0;
}

const MAX_SCALE = 8;
// Matches the backend's MAX_TAGS, so the form stops where the server would.
const MAX_FORM_TAGS = 40;
const TILE_MARGIN = 1; // extra tiles to prefetch past the viewport edge

const stage = document.getElementById("stage");
const canvas = document.getElementById("canvas");
const backdrop = document.getElementById("backdrop");
const tilesLayer = document.getElementById("tiles");
const claimLayer = document.getElementById("claims");
const pinLayer = document.getElementById("pins");
const ghost = document.getElementById("ghost");
const mapError = document.getElementById("mapError");
const claimsToggle = document.getElementById("claimsToggle");
const dimSwitch = document.getElementById("dimSwitch");
const instanceTabs = document.getElementById("instanceTabs");
const instPrev = document.getElementById("instPrev");
const instNext = document.getElementById("instNext");
const layerSwitch = document.getElementById("layerSwitch");
const countEl = document.getElementById("count");
const rx = document.getElementById("rx");
const rz = document.getElementById("rz");
const rzoom = document.getElementById("rzoom");

const detail = document.getElementById("detail");
const detailImg = document.getElementById("detailImg");
const detailCaption = document.getElementById("detailCaption");
const captionEdit = document.getElementById("captionEdit");
const detailCoords = document.getElementById("detailCoords");
const detailTaken = document.getElementById("detailTaken");
const tagsBox = document.getElementById("tags");
const tagList = document.getElementById("tagList");
const tagNone = document.getElementById("tagNone");
const tagControls = document.getElementById("tagControls");
const tagMeBtn = document.getElementById("tagMeBtn");
const tagInput = document.getElementById("tagInput");
const formTags = document.getElementById("formTags");
const formTagList = document.getElementById("formTagList");
const formTagInput = document.getElementById("formTagInput");
const formTagMeBtn = document.getElementById("formTagMeBtn");
const formTagAddBtn = document.getElementById("formTagAddBtn");
const formTagMsg = document.getElementById("formTagMsg");
const tagAddBtn = document.getElementById("tagAddBtn");
const tagMsg = document.getElementById("tagMsg");
const profileCard = document.getElementById("profileCard");
const profileCardPfp = document.getElementById("profileCardPfp");
const profileCardName = document.getElementById("profileCardName");
const profileCardStats = document.getElementById("profileCardStats");
const pinPreview = document.getElementById("pinPreview");
const clusterList = document.getElementById("clusterList");
const clusterListTitle = document.getElementById("clusterListTitle");
const clusterZoom = document.getElementById("clusterZoom");
const clusterItems = document.getElementById("clusterItems");
const pinPreviewTitle = document.getElementById("pinPreviewTitle");
const pinPreviewImg = document.getElementById("pinPreviewImg");
const pinPreviewCoords = document.getElementById("pinPreviewCoords");
const likeBtn = document.getElementById("likeBtn");
const likeCount = document.getElementById("likeCount");
const showOnMapBtn = document.getElementById("showOnMapBtn");
const randomBtn = document.getElementById("randomBtn");
const nearby = document.getElementById("nearby");
const nearbyList = document.getElementById("nearbyList");

const form = document.getElementById("form");
const detailEmpty = document.getElementById("detailEmpty");
const whoInput = document.getElementById("whoInput");
const whoList = document.getElementById("whoList");
const whoHint = document.getElementById("whoHint");
const whoResults = document.getElementById("whoResults");
const tabNearby = document.getElementById("tabNearby");
const tabPeople = document.getElementById("tabPeople");
const peoplePane = document.getElementById("peoplePane");
const shotNav = document.getElementById("shotNav");
const shotSteps = document.getElementById("shotSteps");
const shotPos = document.getElementById("shotPos");
const prevBtn = document.getElementById("prevBtn");
const nextBtn = document.getElementById("nextBtn");
const fileInput = document.getElementById("file");
const formArt = document.getElementById("formArt");
const formPreviewImg = document.getElementById("formPreviewImg");
const dimField = document.getElementById("dimField");
const fdim = document.getElementById("fdim");
const fx = document.getElementById("fx");
const fz = document.getElementById("fz");
const coordHint = document.getElementById("coordHint");
const captionInput = document.getElementById("caption");
const pickBtn = document.getElementById("pickBtn");
const submitBtn = document.getElementById("submitBtn");
const formMsg = document.getElementById("formMsg");
const formAccount = document.getElementById("formAccount");

const signInBtn = document.getElementById("signInBtn");
const accountBox = document.getElementById("account");
const baseBtn = document.getElementById("baseBtn");
const hubBtn = document.getElementById("hubBtn");
const baseMarker = document.getElementById("baseMarker");
const accountLink = document.getElementById("accountLink");
const signOutBtn = document.getElementById("signOutBtn");

let scale = 1;
let panX = 0;
let panY = 0;
let picking = false;
let pickFor = null;   // "upload" or "base" — which flow the next map click feeds
let myBase = null;    // this account's published base point, if it has one
let openPin = null;
let openShot = null;
let allShots = [];    // newest submission first, straight from the API
let shots = [];       // just the ones in the dimension currently on screen
let shotIndex = -1;   // which of them the viewer is showing
const pinsById = new Map(); // shot id -> pin button, so the viewer can highlight it

/* Each layer is its own tile pyramid under tiles/<id>/. Layers sharing a
   dimension must be rendered from the same world bounds — they're the same
   place drawn differently, which is what lets Day/Night keep the view and the
   pins. Different dimensions are different worlds: separate origins, separate
   pins, and no shared view.

   The End is a single layer: it has no day/night cycle, so there's only one
   way to draw it, and its pyramid is a different size (11328 vs 11360) —
   fine, since geometry is read per layer from its own manifest. */
const DIMENSION_LABELS = {
  overworld: "Overworld",
  nether: "Nether",
  end: "End",
  manor: "Manor",
};

/* Instances sit a level above dimensions: separate maps of separate servers
   or events, shown as browser tabs. The SMP has three worlds; the Remilia
   Grand Ball has one, the manor (`manor` in the database, so its pins can
   never land on an SMP world). Everything below that already worked per
   dimension — the switcher rows, the upload form's world picker — now only
   offers the current instance's, so an instance behaves like its own site.

   Tab order is this order, and the side arrows step through it. */
const INSTANCES = [
  { id: "smp", label: "MiladyCraft" },
  { id: "ball", label: "Remilia Grand Ball" },
];

/* Dimension buttons follow first appearance here, so this order is the UI
   order: Overworld, Nether, End. Neither the Nether nor the End has a
   day/night cycle, so each is a single layer and shows no style row. */
const LAYERS = [
  { id: "default", label: "Day", dimension: "overworld", instance: "smp" },
  { id: "night", label: "Night", dimension: "overworld", instance: "smp" },
  { id: "nether", label: "Nether", dimension: "nether", instance: "smp" },
  { id: "end", label: "End", dimension: "end", instance: "smp" },
  { id: "ball", label: "Manor", dimension: "manor", instance: "ball" },
];

const layerById = (id) => LAYERS.find((l) => l.id === id);
const layersOfInstance = (id) => LAYERS.filter((l) => l.instance === id);
// Scoped to the instance on screen: another instance's worlds aren't on offer.
const dimensionsInUse = () =>
  [...new Set(layersOfInstance(instance).map((l) => l.dimension))];
const layersIn = (dimension) => LAYERS.filter((l) => l.dimension === dimension);

let layer = LAYERS[0].id;
let dimension = LAYERS[0].dimension;
let instance = LAYERS[0].instance;
let manifest = null; // {tileSize, levels, width, height, levelInfo:[{level,cols,rows,width,height}]}
const manifests = new Map(); // layer id -> manifest
const renderedTiles = new Map(); // "z-x-y" -> <img>

/* ---- coordinate conversion -------------------------------------------
   The map is 1:1, one pixel per block, so converting is pure offset:
   the world coordinate of the image's top-left pixel is the origin.   */

const worldToMap = (x, z) => [x - originX, z - originZ];

function screenToWorld(clientX, clientY) {
  const box = stage.getBoundingClientRect();
  const mapX = (clientX - box.left - panX) / scale;
  const mapY = (clientY - box.top - panY) / scale;
  return [Math.round(mapX + originX), Math.round(mapY + originZ)];
}

/* The smallest zoom at which the map still covers the whole stage — "cover"
   rather than "contain", so the panel's own background is never visible
   behind the map. Note the consequence: in a panel that isn't square you can
   no longer see the entire map at once, since fitting it would have to letterbox. */
function minScale() {
  return Math.max(
    stage.clientWidth / manifest.width,
    stage.clientHeight / manifest.height
  );
}

/* Zoom alone isn't enough — at any scale you could still drag the map's edge
   inward and expose the background, so pan is bounded by the overhang. Both
   overhangs are guaranteed non-negative because minScale covers both axes. */
function clampView() {
  if (!manifest) return;
  scale = Math.min(MAX_SCALE, Math.max(minScale(), scale));
  const w = manifest.width * scale;
  const h = manifest.height * scale;
  panX = Math.min(0, Math.max(stage.clientWidth - w, panX));
  panY = Math.min(0, Math.max(stage.clientHeight - h, panY));
}

function applyTransform() {
  clampView();
  canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
  canvas.style.setProperty("--inv", 1 / scale);
  rzoom.textContent = scale.toFixed(2);
  // The hover card is positioned from a pin's screen rect, which this just
  // invalidated. Cheap, and it can't recurse — showing one never transforms.
  hidePinPreview();
  hideClusterList();
  // Clustering is in screen pixels, so only a zoom changes it — a pan moves
  // every pin together and leaves each pile exactly as it was.
  if (scale !== clusteredAt) updateClusters();
  scheduleTiles();
}

/* ---- tile pyramid ------------------------------------------------------
   At level z, one tile is 256 map pixels wide before zoom, 256*2^z after
   (CLAUDE.md's "256 * 2^z map pixels"). We pick the level where a tile
   pixel is about one screen pixel, then only render tiles touching the
   viewport. The coarsest level (a single tile) stays as a backdrop. */

function tileUrl(level, tx, ty) {
  return `/tiles/${layer}/${level}/${tx}_${ty}.webp`;
}

function tileLevelForScale(s) {
  const z = Math.round(Math.log2(1 / s));
  return Math.min(manifest.levels - 1, Math.max(0, z));
}

/* The underlay covers the whole map at all times, so any tile that hasn't
   arrived yet shows a coarser version of the right place rather than a gap.
   The coarsest level is one 16KB tile but only 177px for the entire world —
   so blurry that a zoom-out exposing new map looked like chunks vanishing.
   Level 4 is 9 tiles / 240KB and holds the whole map at 710px, 16x the
   detail, which is a worthwhile trade for a permanently resident layer. */
const BACKDROP_LEVEL = 4;

function renderBackdrop() {
  backdrop.replaceChildren();
  const level = Math.min(BACKDROP_LEVEL, manifest.levels - 1);
  const info = manifest.levelInfo[level];
  const span = manifest.tileSize * 2 ** level;
  for (let ty = 0; ty < info.rows; ty++) {
    for (let tx = 0; tx < info.cols; tx++) {
      const img = document.createElement("img");
      img.className = "tile";
      img.draggable = false;
      img.src = tileUrl(level, tx, ty);
      img.style.left = `${tx * span}px`;
      img.style.top = `${ty * span}px`;
      img.style.width = `${span}px`;
      img.style.height = `${span}px`;
      backdrop.appendChild(img);
    }
  }
}

/* Loading is deliberately lazier than drawing. The CSS transform rescales
   whatever tiles are already up, so a zoom that sweeps through levels can
   keep showing them instead of fetching every level it passes through. */

const TILE_SETTLE_MS = 150;
const FALLBACK_LEVELS = 2; // coarser levels kept loaded beneath the current one

let neededKeys = new Set(); // tiles the current view wants, for coverage checks

let renderedLevel = null;
let tileRaf = 0;
let tileTimer = 0;

function scheduleTiles() {
  if (!manifest) return;

  // Re-checked here, on every transform change, rather than only when tiles
  // settle: a zoom-out opens a gap in the same frame it happens, so waiting
  // for the tile update would show bare background for a frame first.
  updateBackdrop();

  // Deferring is only safe in one direction. Zooming *in* wants a finer level
  // than what's up, and the coarser tiles already on screen still cover the
  // whole viewport meanwhile — just softer — so waiting costs nothing visible
  // and skips fetching every level swept through.
  //
  // Zooming *out* is the opposite: the finer tiles on screen only ever
  // covered the old, smaller viewport, so zooming out exposes map they never
  // reached. Waiting there leaves real gaps, filled only by the level-6
  // backdrop, which at that point is a handful of enormous blurry pixels —
  // which is what made chunks appear to flicker in and out during a fast
  // zoom. So coarser levels are fetched promptly instead.
  if (renderedLevel !== null && tileLevelForScale(scale) < renderedLevel) {
    clearTimeout(tileTimer);
    tileTimer = setTimeout(updateTiles, TILE_SETTLE_MS);
    return;
  }

  // Panning, or zooming out: stream tiles in as they come into view, one
  // update per frame no matter how many pointer events arrive.
  if (tileRaf) return;
  tileRaf = requestAnimationFrame(() => {
    tileRaf = 0;
    updateTiles();
  });
}

const levelOf = (key) => Number(key.split("-")[0]);

/* Read off the images rather than tracked in a counter. Fast zooms remove
   tiles while they're still in flight, and an aborted request may fire
   neither load nor error — a counter would stay stuck above zero and stop
   cleaning up entirely. `complete` is also true after an error, so one
   missing tile can't wedge this either. */
function levelFullyLoaded(level) {
  for (const [key, img] of renderedTiles) {
    if (levelOf(key) === level && !img.complete) return false;
  }
  return true;
}

/* The outgoing level stays up as filler until the incoming one has finished,
   so a zoom never flashes down to the bare backdrop.

   Measured against renderedLevel, never the live scale: mid-zoom the scale
   already points at a level we haven't fetched yet, so comparing against it
   deleted the tiles that were actually on screen the moment one of them
   finished loading. */
function dropStaleLevels() {
  if (renderedLevel === null || !levelFullyLoaded(renderedLevel)) return;
  for (const [key, img] of renderedTiles) {
    const l = levelOf(key);
    // Finer levels (lower numbers) are the numerous ones and cover less map
    // than the current level, so they're dead weight once we've zoomed out
    // past them. Coarser levels are few and each covers a lot of ground —
    // they're what fills the screen the instant a zoom-out exposes map the
    // current tiles never reached, so keep a couple as an instant fallback
    // rather than falling all the way back to the level-6 backdrop.
    if (l < renderedLevel || l > renderedLevel + FALLBACK_LEVELS) {
      img.remove();
      renderedTiles.delete(key);
    }
  }
}

/* The underlay only earns its keep while something above it is missing. Left
   painted the rest of the time it's 9 images CSS-upscaled to 4096px each —
   32768px apiece at full zoom — sitting under everything, which is a lot for
   the compositor to carry for no visible benefit. Hidden with `display: none`
   rather than opacity or visibility, so it drops out of painting entirely. */
function updateBackdrop() {
  backdrop.style.display = viewportCovered() ? "none" : "";
}

function viewportCovered() {
  // neededKeys spans the viewport plus a margin, so once every one of them has
  // painted there is nothing left for the underlay to show through.
  if (renderedLevel === null || neededKeys.size === 0) return false;
  if (renderedLevel !== tileLevelForScale(scale)) return false;
  for (const key of neededKeys) {
    const img = renderedTiles.get(key);
    if (!img || !img.complete || img.naturalWidth === 0) return false;
  }
  return true;
}

function onTileSettled() {
  dropStaleLevels();
  updateBackdrop();
}

function updateTiles() {
  if (!manifest) return;
  clearTimeout(tileTimer);

  const level = tileLevelForScale(scale);
  const info = manifest.levelInfo[level];
  const span = manifest.tileSize * 2 ** level;

  const mapXMin = -panX / scale;
  const mapXMax = (stage.clientWidth - panX) / scale;
  const mapYMin = -panY / scale;
  const mapYMax = (stage.clientHeight - panY) / scale;

  const txMin = Math.max(0, Math.floor(mapXMin / span) - TILE_MARGIN);
  const txMax = Math.min(info.cols - 1, Math.floor(mapXMax / span) + TILE_MARGIN);
  const tyMin = Math.max(0, Math.floor(mapYMin / span) - TILE_MARGIN);
  const tyMax = Math.min(info.rows - 1, Math.floor(mapYMax / span) + TILE_MARGIN);

  const needed = new Set();
  for (let ty = tyMin; ty <= tyMax; ty++) {
    for (let tx = txMin; tx <= txMax; tx++) {
      const key = `${level}-${tx}-${ty}`;
      needed.add(key);
      if (!renderedTiles.has(key)) {
        const img = document.createElement("img");
        img.className = "tile";
        img.draggable = false;
        img.addEventListener("load", onTileSettled, { once: true });
        img.addEventListener("error", onTileSettled, { once: true });
        img.src = tileUrl(level, tx, ty);
        img.style.left = `${tx * span}px`;
        img.style.top = `${ty * span}px`;
        img.style.width = `${span}px`;
        img.style.height = `${span}px`;
        tilesLayer.appendChild(img);
        renderedTiles.set(key, img);
      }
    }
  }

  for (const [key, img] of renderedTiles) {
    const [l, tx, ty] = key.split("-").map(Number);
    let drop;
    if (l === level) {
      // `needed` already includes the prefetch margin, so it is the authority
      // here. Testing these against the bare viewport instead deleted every
      // margin tile on the same pass that created it, so a ring of tiles was
      // requested and thrown away on every pan frame — visible as flickering
      // around the edges, and it kept the viewport from ever counting as
      // covered.
      drop = !needed.has(key);
    } else {
      // Retained coarser levels aren't in `needed`, so they'd otherwise pile
      // up across a long pan. Same margin, so they don't churn either.
      const s = manifest.tileSize * 2 ** l;
      const pad = s * TILE_MARGIN;
      drop =
        (tx + 1) * s <= mapXMin - pad || tx * s >= mapXMax + pad ||
        (ty + 1) * s <= mapYMin - pad || ty * s >= mapYMax + pad;
    }
    if (drop) {
      img.remove();
      renderedTiles.delete(key);
    }
  }

  // Both set before the calls below, which read them to decide what counts as
  // stale and whether anything still needs the underlay.
  renderedLevel = level;
  neededKeys = needed;
  onTileSettled();
}

/* ---- pan and zoom ---------------------------------------------------- */

let dragging = false;
let lastX = 0;
let lastY = 0;
let moved = 0;

// Active pointers by id, for pinch-zoom (wheel covers desktop zoom; touch
// devices have no wheel event, so multi-touch has to be tracked by hand).
const pointers = new Map();
let pinch = null; // snapshot taken when the 2nd finger lands

function pointerMidpoint() {
  const [a, b] = [...pointers.values()];
  return [(a.x + b.x) / 2, (a.y + b.y) / 2];
}

function pointerDistance() {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// draggable=false and pointer-events:none on tile <img>s aren't enough to
// stop the browser's native image drag-and-drop in every case (seen with
// the full-map-sized backdrop tile), so cancel the gesture outright.
stage.addEventListener("dragstart", (e) => e.preventDefault());

stage.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) {
    // Second finger just landed — switch from panning to pinch-zoom.
    dragging = false;
    stage.classList.remove("dragging");
    stage.setPointerCapture(e.pointerId);
    const box = stage.getBoundingClientRect();
    const [midX, midY] = pointerMidpoint();
    pinch = {
      dist: pointerDistance(),
      scale0: scale,
      panX0: panX,
      panY0: panY,
      midX: midX - box.left,
      midY: midY - box.top,
    };
    return;
  }
  if (pointers.size > 2) return;

  // Reset before the pin bail-out below, not after. Left stale from an
  // earlier drag, `moved` made pointerup on a pin look like the end of a
  // drag, so a press that slipped a pixel off the pin got neither the pin's
  // own click nor the near-miss fallback, and simply did nothing.
  moved = 0;
  lastX = e.clientX;
  lastY = e.clientY;
  hidePinPreview(); // a press means panning or opening, either way it's done

  // Capturing the pointer here (to support click-and-drag panning) would
  // redirect the click event a pin click depends on to #stage instead of
  // the pin, so leave pins alone and let their own click handler fire.
  if (e.target.closest(".pin")) return;
  if (e.target.closest("#clusterList")) return;
  hideClusterList(); // pressing the map anywhere else closes it

  dragging = true;
  stage.classList.add("dragging");
  stage.setPointerCapture(e.pointerId);
});

stage.addEventListener("pointermove", (e) => {
  const [wx, wz] = screenToWorld(e.clientX, e.clientY);
  rx.textContent = wx;
  rz.textContent = wz;

  if (picking) {
    const [mx, my] = worldToMap(wx, wz);
    ghost.hidden = false;
    ghost.style.left = `${mx}px`;
    ghost.style.top = `${my}px`;
  }

  if (pointers.has(e.pointerId)) {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  if (pointers.size === 2 && pinch) {
    const box = stage.getBoundingClientRect();
    const next = Math.min(MAX_SCALE, Math.max(minScale(), pinch.scale0 * (pointerDistance() / pinch.dist)));
    const [midX, midY] = pointerMidpoint();
    const mx = midX - box.left;
    const my = midY - box.top;

    // Keep the map point that was under the fingers at pinch-start pinned
    // under wherever the fingers' midpoint has moved to since — same
    // anchor trick as wheel-zoom, generalized to a moving anchor.
    const mapX = (pinch.midX - pinch.panX0) / pinch.scale0;
    const mapY = (pinch.midY - pinch.panY0) / pinch.scale0;
    panX = mx - mapX * next;
    panY = my - mapY * next;
    scale = next;
    applyTransform();
    return;
  }

  if (!dragging) return;
  const dx = e.clientX - lastX;
  const dy = e.clientY - lastY;
  moved += Math.abs(dx) + Math.abs(dy);
  panX += dx;
  panY += dy;
  lastX = e.clientX;
  lastY = e.clientY;
  applyTransform();
});

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;

  if (pointers.size === 1) {
    // One finger left after a pinch — resume panning from here instead of
    // jumping back to wherever the drag last tracked.
    const [remaining] = pointers.values();
    lastX = remaining.x;
    lastY = remaining.y;
    moved = 0;
    dragging = true;
    stage.classList.add("dragging");
  } else if (pointers.size === 0) {
    dragging = false;
    stage.classList.remove("dragging");
  }
}

/* How far outside a pin's edge still counts as aiming at it. Resolving by
   distance rather than by an enlarged hit area means the nearest pin always
   wins, so a pin can never swallow a click meant for one the cursor is
   closer to — which is exactly what an invisible halo did where pins
   cluster at low zoom. */
const PIN_SLOP = 12;

function nearestPin(clientX, clientY) {
  let best = null;
  let bestDist = Infinity;
  // Every child of the pin layer, so a cluster bubble catches near misses
  // too; a pin folded into one is display:none and skipped as unlaid-out.
  for (const pin of pinLayer.children) {
    const r = pin.getBoundingClientRect();
    if (!r.width) continue; // not laid out
    const d = Math.hypot(clientX - (r.left + r.width / 2), clientY - (r.top + r.height / 2));
    if (d < bestDist) {
      bestDist = d;
      best = pin;
    }
  }
  if (!best) return null;
  return bestDist <= best.getBoundingClientRect().width / 2 + PIN_SLOP ? best : null;
}

stage.addEventListener("pointerup", (e) => {
  const tap = pointers.size === 1 && moved < 4;
  const wasPickTap = tap && picking;
  endPointer(e);

  // A click, not a drag.
  if (wasPickTap) {
    const [wx, wz] = screenToWorld(e.clientX, e.clientY);
    const purpose = pickFor;
    setPicking(false);
    if (purpose === "base") saveMyBase(wx, wz);
    else {
      fx.value = wx;
      fz.value = wz;
    }
    return;
  }

  // Landing on a pin is already handled by the pin's own click; this only
  // catches the near misses around one. Pointer capture retargets to #stage,
  // so a genuine pin hit is the only case where the target is still a pin.
  if (tap && !e.target.closest(".pin") && !e.target.closest("#clusterList")) {
    const pin = nearestPin(e.clientX, e.clientY);
    if (pin) pin.click();
  }
});

stage.addEventListener("pointercancel", endPointer);

stage.addEventListener("wheel", (e) => {
  e.preventDefault();
  const box = stage.getBoundingClientRect();
  const cx = e.clientX - box.left;
  const cy = e.clientY - box.top;

  const factor = Math.exp(-e.deltaY * 0.0015);
  const next = Math.min(MAX_SCALE, Math.max(minScale(), scale * factor));
  if (next === scale) return;

  // Keep the point under the cursor pinned in place.
  panX = cx - ((cx - panX) / scale) * next;
  panY = cy - ((cy - panY) / scale) * next;
  scale = next;
  applyTransform();
}, { passive: false });

/* ---- pins ------------------------------------------------------------ */

function imageUrl(filename) {
  return `${API}/uploads/${encodeURIComponent(filename)}`;
}

// A downscaled copy for the nearby strip — the originals are megabytes each,
// and six of them behind 90px thumbnails is most of a page load for nothing.
function thumbUrl(filename) {
  return `${API}/thumbs/${encodeURIComponent(filename)}`;
}

/* Shared by the viewer image, the pin preview thumb, and the nearby
   thumbnails: marks the element as loading (img.is-loading — a pulsing
   skeleton in CSS, or a fade for #detailImg specifically) until the new image
   has actually loaded, and skips the whole thing if it's already showing this
   exact image, so re-rendering the same shot doesn't flash.

   onerror is a single property, deliberately not addEventListener: a caller
   that wants a fallback passes onFail, which itself calls setImgSrc again and
   so replaces this same slot for the fallback attempt — no risk of both an
   addEventListener handler and the onerror property firing for one failure
   in an order that differs by browser. */
function setImgSrc(img, url, onFail) {
  if (img.src === new URL(url, location.href).href) return;
  img.classList.add("is-loading");
  img.onload = () => img.classList.remove("is-loading");
  img.onerror = () => {
    img.classList.remove("is-loading");
    if (onFail) onFail();
  };
  img.src = url;
}

/* The viewer image gets its own choreography rather than using setImgSrc,
   because a skeleton and a crossfade want opposite things from a fast load.
   A skeleton that never appears because the image was already cached is
   correct; a fade that never appears for the same reason is just a broken
   fade.

   Removing the class straight from `load` doesn't work here: the fade-out
   needs the full transition duration to travel from opacity 1 to 0, and
   hover-preload means `load` typically fires within a frame or two of the
   class being added — so opacity only gets a fraction of the way down before
   being sent back to 1, which reads as no animation at all. (Deferring the
   removal by a frame or two doesn't fix it either: a rendered frame at
   opacity 0.8 still looks instant.)

   So: fade out, and wait out the fade *and* the decode before swapping the
   src, then fade the new one in. */

// Must match the #detailImg transition duration in style.css.
const DETAIL_FADE_MS = 180;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

let detailSwapToken = 0;

function swapDetailImage(url, alt) {
  const target = new URL(url, location.href).href;
  if (detailImg.src === target && !detailImg.classList.contains("is-loading")) {
    detailImg.alt = alt;
    return;
  }

  // Stepping through quickly supersedes earlier swaps; without this an older,
  // slower image could land after a newer one and win.
  const token = ++detailSwapToken;

  // Start fetching straight away — the fade and the decode overlap rather
  // than running one after the other.
  const incoming = new Image();
  const decoded = new Promise((resolve) => {
    incoming.onload = incoming.onerror = resolve;
    incoming.src = url;
  });

  if (reducedMotion.matches) {
    detailImg.src = url;
    detailImg.alt = alt;
    detailImg.classList.remove("is-loading");
    return;
  }

  detailImg.classList.add("is-loading");
  const fadedOut = new Promise((resolve) => setTimeout(resolve, DETAIL_FADE_MS));

  Promise.all([decoded, fadedOut]).then(() => {
    if (token !== detailSwapToken) return;
    // Swapped while invisible, so the incoming image never appears mid-fade.
    detailImg.src = url;
    detailImg.alt = alt;
    detailImg.classList.remove("is-loading");
  });
}

/* Warm the browser cache on hover so the image is usually decoded by the time
   it's actually asked for — these are full-size Minecraft screenshots, so
   fetching them only on click means watching them arrive. Hover only: nothing
   is fetched speculatively for shots the user hasn't pointed at. */
const preloaded = new Set();

function preload(shot) {
  if (!shot || preloaded.has(shot.id)) return;
  preloaded.add(shot.id);
  const img = new Image();
  img.decoding = "async";
  img.src = imageUrl(shot.filename);
}

/* ---- pin hover preview -------------------------------------------------
   A short delay so sweeping the cursor across a cluster doesn't strobe a card
   for every pin on the way past. The image is already being fetched by
   `preload` on the same event, so the wait usually costs nothing visible. */

const PREVIEW_DELAY_MS = 110;
const PREVIEW_GAP = 12;
const PREVIEW_EDGE = 4;

let previewTimer = 0;

function hidePinPreview() {
  clearTimeout(previewTimer);
  pinPreview.hidden = true;
}

function showPinPreview(shot, pin) {
  pinPreviewTitle.textContent = shot.caption || DEFAULT_CAPTION;
  setImgSrc(pinPreviewImg, thumbUrl(shot.filename));
  pinPreviewCoords.textContent = `X ${shot.x}   Z ${shot.z}`;

  // Unhide before measuring — the card has no size while display:none.
  pinPreview.hidden = false;

  const stageBox = stage.getBoundingClientRect();
  const pinBox = pin.getBoundingClientRect();
  const w = pinPreview.offsetWidth;
  const h = pinPreview.offsetHeight;

  let left = pinBox.left + pinBox.width / 2 - stageBox.left - w / 2;
  let top = pinBox.top - stageBox.top - h - PREVIEW_GAP;

  // Above by default, below when the pin is too near the top edge.
  if (top < PREVIEW_EDGE) top = pinBox.bottom - stageBox.top + PREVIEW_GAP;

  // #stage clips its overflow, so an unclamped card would be cut off rather
  // than merely misplaced.
  left = Math.max(PREVIEW_EDGE, Math.min(stage.clientWidth - w - PREVIEW_EDGE, left));
  top = Math.max(PREVIEW_EDGE, Math.min(stage.clientHeight - h - PREVIEW_EDGE, top));

  pinPreview.style.left = `${left}px`;
  pinPreview.style.top = `${top}px`;
}

/* ---- claimed chunks ---------------------------------------------------
   Drawn from data rather than baked into the map render, for three reasons:
   a painted image can't say who owns the pixel under the cursor, claims
   change without anyone re-rendering an 11360px PNG, and each team's colour
   can then come from its own RemiliaNET hue — the same number that themes
   the rest of the site — instead of a second palette.

   A chunk is 16 blocks, so 16 map pixels at 1:1, and every origin is
   chunk-aligned, so the grid lands exactly. */
const CHUNK = 16;

let claimTeams = [];              // as authored, all dimensions
let claimsOn = true;

/* A stable hue for a team with no declared one. Arbitrary but deterministic,
   so a claim doesn't change colour on reload. Imported claims always carry a
   hue taken from the team's own FTB colour, so this only covers hand-authored
   entries.

   Deliberately not the owner's RemiliaNET hue, even though the site themes
   itself from exactly that when you sign in: these colours are what players
   see on the in-game map, and a claim that reads as a different colour here
   than in game is worse than one that doesn't match the site palette. It
   would also cost a profile request per team on every load. */
function hueFromName(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

const claimHue = (team) => team.hue ?? hueFromName(team.name);

/* Chunk list -> as few rectangles as cover it. One element per chunk would be
   thousands of nodes for a real claim, and every internal edge would show
   through the border. Runs are merged along x, then identical runs merged
   down z, which collapses the rectangular blocks claims actually come in. */
function mergeChunks(cells) {
  const rows = new Map(); // cz -> sorted unique cx
  for (const [cx, cz] of cells) {
    if (!rows.has(cz)) rows.set(cz, new Set());
    rows.get(cz).add(cx);
  }

  // Each row becomes horizontal runs [x1, x2].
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

  // Grow each run downward while the row below has exactly the same span.
  const rects = [];
  const used = new Set();
  for (const cz of [...runsByRow.keys()].sort((a, b) => a - b)) {
    for (const [x1, x2] of runsByRow.get(cz)) {
      const key = `${cz}:${x1}:${x2}`;
      if (used.has(key)) continue;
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

/* The outline of a chunk set: the edges with nothing claimed on the far side.

   Bordering the merged rectangles instead draws every seam between them, and
   an irregular claim can never be one rectangle however hard the merging
   works — rows of different widths have to split somewhere. So the fill comes
   from rectangles and the outline is computed separately, which also means the
   two can't disagree.

   Unit edges are collected per side, then merged along their own axis, so a
   straight run of boundary is one element rather than one per chunk. */
function outlineSegments(cells) {
  const set = new Set(cells.map(([x, z]) => `${x},${z}`));
  const has = (x, z) => set.has(`${x},${z}`);

  // Horizontal edges keyed by the grid line they sit on, vertical likewise.
  const horizontal = new Map(); // line z -> set of chunk x
  const vertical = new Map();   // line x -> set of chunk z
  const add = (map, line, at) => {
    if (!map.has(line)) map.set(line, new Set());
    map.get(line).add(at);
  };

  for (const [x, z] of cells) {
    if (!has(x, z - 1)) add(horizontal, z, x);      // top edge
    if (!has(x, z + 1)) add(horizontal, z + 1, x);  // bottom edge
    if (!has(x - 1, z)) add(vertical, x, z);        // left edge
    if (!has(x + 1, z)) add(vertical, x + 1, z);    // right edge
  }

  // Consecutive positions on the same line become one segment.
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

// Everything a team claims in one dimension, as chunk cells.
function claimCells(team, dim) {
  const area = team[dim];
  if (!area) return [];
  const cells = [];
  for (const [x1, z1, x2, z2] of area.rects ?? []) {
    for (let cz = Math.min(z1, z2); cz <= Math.max(z1, z2); cz++) {
      for (let cx = Math.min(x1, x2); cx <= Math.max(x1, x2); cx++) cells.push([cx, cz]);
    }
  }
  for (const cell of area.chunks ?? []) cells.push(cell);
  return cells;
}

function renderClaims() {
  // The elements are about to be replaced; a card open against one of them
  // would be stranded, since a removed element fires no pointerleave.
  hideProfileCard();
  claimLayer.replaceChildren();

  for (const team of claimTeams) {
    const cells = claimCells(team, dimension);
    if (!cells.length) continue;

    const hue = claimHue(team);

    // Chunk coordinates are world blocks / 16, so back to blocks, then the
    // dimension's own origin makes them map pixels.
    const px = (cx) => cx * CHUNK - originX;
    const pz = (cz) => cz * CHUNK - originZ;

    // Fill: merged rectangles, no border of their own.
    for (const [x1, z1, x2, z2] of mergeChunks(cells)) {
      const el = document.createElement("div");
      el.className = "claim";
      el.style.setProperty("--h", hue);
      el.style.left = `${px(x1)}px`;
      el.style.top = `${pz(z1)}px`;
      el.style.width = `${(x2 - x1 + 1) * CHUNK}px`;
      el.style.height = `${(z2 - z1 + 1) * CHUNK}px`;
      /* Every claim raises a card, and none carries a `title`: the native
         tooltip appears a moment after the card, on top of it, saying
         strictly less, and it can be neither styled nor positioned around it.
         The difference is only where the card's contents come from — a
         RemiliaNET profile, or the claim itself. */
      if (team.handle) attachProfileCard(el, () => team.handle);
      else attachClaimCard(el, team);
      claimLayer.appendChild(el);
    }

    // Outline: only the edges where the claim actually ends.
    const { horizontal, vertical } = outlineSegments(cells);
    for (const [line, from, to] of horizontal) {
      const el = document.createElement("div");
      el.className = "claim-edge";
      el.style.setProperty("--h", hue);
      el.style.left = `${px(from)}px`;
      el.style.top = `${pz(line)}px`;
      el.style.width = `${(to - from + 1) * CHUNK}px`;
      claimLayer.appendChild(el);
    }
    for (const [line, from, to] of vertical) {
      const el = document.createElement("div");
      el.className = "claim-edge is-vertical";
      el.style.setProperty("--h", hue);
      el.style.left = `${px(line)}px`;
      el.style.top = `${pz(from)}px`;
      el.style.height = `${(to - from + 1) * CHUNK}px`;
      claimLayer.appendChild(el);
    }
  }

}

async function loadClaims() {
  try {
    const res = await fetch("/claims.json");
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    claimTeams = Array.isArray(data.teams) ? data.teams : [];
  } catch (err) {
    // An overlay that can't load is not worth breaking the map over.
    console.error("Could not load claims:", err);
    claimTeams = [];
  }
  renderClaims();
}

function setClaimsVisible(on) {
  claimsOn = on;
  claimLayer.hidden = !on;
  claimsToggle.setAttribute("aria-pressed", String(on));
  if (!on) hideProfileCard();
  try {
    localStorage.setItem("showClaims", on ? "1" : "0");
  } catch {
    /* storage disabled — the toggle just won't persist */
  }
}

function renderPins(shots) {
  // Pin elements are about to be replaced; a card pointing at one of the old
  // ones would be stranded.
  hidePinPreview();

  pinLayer.replaceChildren();
  pinsById.clear();
  for (const shot of shots) {
    const [mx, my] = worldToMap(shot.x, shot.z);
    const pin = document.createElement("button");
    pin.type = "button";
    pin.className = "pin";
    pin.style.left = `${mx}px`;
    pin.style.top = `${my}px`;
    pin.setAttribute("aria-expanded", "false");
    pin.setAttribute("aria-label",
      shot.caption ? `${shot.caption}, at ${shot.x}, ${shot.z}` : `Screenshot at ${shot.x}, ${shot.z}`);
    pin.addEventListener("pointerenter", (e) => {
      preload(shot);
      // Touch has no hover: a tap fires pointerenter, and a card that then
      // sat over the map until the next tap would just be in the way.
      if (e.pointerType && e.pointerType !== "mouse") return;
      clearTimeout(previewTimer);
      previewTimer = setTimeout(() => showPinPreview(shot, pin), PREVIEW_DELAY_MS);
    });
    pin.addEventListener("pointerleave", hidePinPreview);
    pin.addEventListener("focus", () => preload(shot));
    pin.addEventListener("click", (e) => {
      e.stopPropagation();
      playSound("CLICK");
      showShot(shots.indexOf(shot));
    });
    pinLayer.appendChild(pin);
    // So the viewer can highlight the matching pin as you step through.
    pinsById.set(shot.id, pin);
  }
  countEl.textContent = `${shots.length} pinned`;
  updateClusters();
}

/* ---- pin clusters -----------------------------------------------------
   Pins closer together on screen than CLUSTER_PX fold into one numbered
   bubble. Without it a pile only ever offered its topmost pin — the rest
   were drawn but unreachable — which matters most on the ball's small manor
   map, where a hundred photos from one ballroom land on the same spot.

   Distance is measured in screen pixels, so the piles depend on zoom:
   zooming in splits them apart, and `applyTransform` re-runs this whenever
   the scale changes. Groups merge by centre until no two are within reach,
   which is quadratic per pass and fine for the hundreds of pins a world
   gets.

   Clicking a bubble opens #clusterList, a list of everything in it. A list
   rather than only zooming, because photos taken from the same spot share
   coordinates and no zoom level ever separates them. */
const CLUSTER_PX = 22;
let clusteredAt = 0;
let clusters = []; // [{ el, members: [shot], mx, my }]

function updateClusters() {
  clusteredAt = scale;
  for (const c of clusters) c.el.remove();
  clusters = [];
  for (const pin of pinsById.values()) pin.classList.remove("in-cluster");
  if (!manifest) return;

  const reach = CLUSTER_PX / scale; // in map pixels
  let groups = shots.map((shot) => {
    const [mx, my] = worldToMap(shot.x, shot.z);
    return { members: [shot], mx, my };
  });

  // Merge any two groups whose centres are within reach, at their weighted
  // centre, until none are. Merging by *centre* rather than seeding from one
  // pin is what stops two bubbles landing on top of each other — the thing
  // clustering exists to prevent.
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const a = groups[i];
        const b = groups[j];
        if (Math.hypot(a.mx - b.mx, a.my - b.my) > reach) continue;
        const n = a.members.length + b.members.length;
        a.mx = (a.mx * a.members.length + b.mx * b.members.length) / n;
        a.my = (a.my * a.members.length + b.my * b.members.length) / n;
        a.members.push(...b.members);
        groups.splice(j, 1);
        j--;
        merged = true;
      }
    }
  }

  for (const c of groups) {
    if (c.members.length < 2) continue;
    for (const shot of c.members) pinsById.get(shot.id)?.classList.add("in-cluster");
    c.el = makeClusterBubble(c);
    pinLayer.appendChild(c.el);
    clusters.push(c);
  }
  markOpenCluster();
}

function makeClusterBubble(c) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "pin pin-cluster";
  el.style.left = `${c.mx}px`;
  el.style.top = `${c.my}px`;
  el.textContent = c.members.length > 99 ? "99+" : String(c.members.length);
  el.setAttribute("aria-label", `${c.members.length} screenshots here`);
  el.addEventListener("pointerenter", () => {
    for (const shot of c.members.slice(0, 4)) preload(shot);
  });
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    playSound("MENU_OPEN");
    showClusterList(c, el);
  });
  return el;
}

/* The viewer lights up the open screenshot's pin; when that pin is folded
   into a bubble, the bubble lights up instead. */
function markOpenCluster() {
  for (const c of clusters) {
    const open = Boolean(openShot) && c.members.some((s) => s.id === openShot.id);
    c.el.setAttribute("aria-expanded", String(open));
  }
}

let listedCluster = null;

function hideClusterList() {
  clusterList.hidden = true;
  listedCluster = null;
}

function showClusterList(c, bubble) {
  hidePinPreview();
  listedCluster = c;
  clusterListTitle.textContent = `${c.members.length} screenshots`;

  // Zooming only helps if the members aren't all on one spot; photos from
  // the same coordinates never separate, and the button would do nothing.
  const spread = Math.max(...c.members.map((s) => {
    const [mx, my] = worldToMap(s.x, s.z);
    return Math.hypot(mx - c.mx, my - c.my);
  }));
  clusterZoom.hidden = scale >= MAX_SCALE || spread < 0.5;

  clusterItems.replaceChildren();
  for (const shot of c.members) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "cluster-item";
    if (openShot && openShot.id === shot.id) row.classList.add("is-open");
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.loading = "lazy";
    setImgSrc(img, thumbUrl(shot.filename));
    const text = document.createElement("span");
    text.className = "cluster-item-text";
    const cap = document.createElement("span");
    cap.className = "cluster-item-caption";
    cap.textContent = shot.caption || DEFAULT_CAPTION;
    cap.classList.toggle("is-untitled", !shot.caption);
    const by = document.createElement("span");
    by.className = "cluster-item-by mono";
    by.textContent = shot.remilia_handle || DEFAULT_PLAYER;
    text.append(cap, by);
    row.append(img, text);
    row.addEventListener("pointerenter", () => preload(shot));
    row.addEventListener("click", () => {
      playSound("CLICK");
      showShot(shots.indexOf(shot));
      for (const r of clusterItems.children) r.classList.toggle("is-open", r === row);
    });
    clusterItems.append(row);
  }

  // Positioned like the pin preview: above the bubble, flipped below near
  // the top, clamped inside #stage because it clips.
  clusterList.hidden = false;
  const stageBox = stage.getBoundingClientRect();
  const b = bubble.getBoundingClientRect();
  const w = clusterList.offsetWidth;
  const h = clusterList.offsetHeight;
  let left = b.left + b.width / 2 - stageBox.left - w / 2;
  let top = b.top - stageBox.top - h - PREVIEW_GAP;
  if (top < PREVIEW_EDGE) top = b.bottom - stageBox.top + PREVIEW_GAP;
  left = Math.max(PREVIEW_EDGE, Math.min(stage.clientWidth - w - PREVIEW_EDGE, left));
  top = Math.max(PREVIEW_EDGE, Math.min(stage.clientHeight - h - PREVIEW_EDGE, top));
  clusterList.style.left = `${left}px`;
  clusterList.style.top = `${top}px`;
}

/* Zoom to fit the pile's members, centred on them, so they split apart. */
clusterZoom.addEventListener("click", () => {
  const c = listedCluster;
  if (!c) return;
  playSound("TRANSITION");
  const xs = [];
  const ys = [];
  for (const s of c.members) {
    const [mx, my] = worldToMap(s.x, s.z);
    xs.push(mx);
    ys.push(my);
  }
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  // Enough that the closest pair could clear CLUSTER_PX, capped by the view.
  const fit = Math.min(stage.clientWidth / (w + 1), stage.clientHeight / (h + 1)) * 0.6;
  const next = Math.min(MAX_SCALE, Math.max(scale * 2, fit));
  const cx = (Math.max(...xs) + Math.min(...xs)) / 2;
  const cy = (Math.max(...ys) + Math.min(...ys)) / 2;
  scale = next;
  panX = stage.clientWidth / 2 - cx * scale;
  panY = stage.clientHeight / 2 - cy * scale;
  applyTransform();
});

// The list scrolls when it's long; a wheel there shouldn't zoom the map.
clusterList.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !clusterList.hidden) hideClusterList();
});

/* `shots` is newest submission first, so index 0 is the most recent and
   walking forward goes back in time. The arrows are labelled from the
   reader's point of view rather than the array's: left is newer.

   Only updates the viewer's contents — it deliberately doesn't switch panels,
   so a reload triggered by a successful upload can't yank the form (and its
   "Added to the map." message) out from under the user. */

/* Stand-ins for what a submission can leave empty. Display only — the caption
   column stays NULL, so a screenshot someone actually captioned "Untitled" is
   still distinguishable from one with no caption, and either wording can
   change later without rewriting anyone's rows.

   DEFAULT_PLAYER is now the credit for every unsigned-in upload rather than a
   last resort, since nothing else is read about who took one. */
const DEFAULT_CAPTION = "Untitled";
const DEFAULT_PLAYER = "milady";

/* ---- profile hover card -------------------------------------------------
   Hovering a handle raises a small card from that account's public
   RemiliaNET profile. The endpoint answers `access-control-allow-origin: *`,
   so the page reads it directly — no token, and nothing for our backend to
   proxy. Unlike /auth/me, which must be verified server-side, this is only
   ever display: the card says who the credit points at, never who you are. */

const PROFILE_DELAY_MS = 180;
const PROFILE_GAP = 10;

/* Cached per handle for the session, misses included. The API documents no
   rate limit, so the safe reading is that there is one — and a handle that
   doesn't resolve would otherwise be re-requested on every single hover. */
const profiles = new Map();

let profileTimer = 0;
let profileToken = 0;

async function fetchProfile(handle) {
  if (profiles.has(handle)) return profiles.get(handle);
  let profile = null;
  try {
    const res = await fetch(Auth.profileApiUrl(handle));
    if (res.ok) profile = (await res.json())?.user ?? null;
  } catch (err) {
    // A card that can't be built is not worth interrupting anything over.
    console.error(`Could not load the profile for ${handle}:`, err);
  }
  profiles.set(handle, profile);
  return profile;
}

function hideProfileCard() {
  clearTimeout(profileTimer);
  profileToken++; // anything still in flight is now stale
  profileCard.hidden = true;
}

function placeProfileCard(anchor) {
  profileCard.hidden = false; // it has no size while display: none

  const a = anchor.getBoundingClientRect();
  const w = profileCard.offsetWidth;
  const h = profileCard.offsetHeight;

  let left = a.left + a.width / 2 - w / 2;
  let top = a.top - h - PROFILE_GAP;
  // Above by default, flipped under when the anchor is near the top edge.
  if (top < PROFILE_GAP) top = a.bottom + PROFILE_GAP;

  // position: fixed, so the viewport is what it has to stay inside.
  left = Math.max(PROFILE_GAP, Math.min(innerWidth - w - PROFILE_GAP, left));
  top = Math.max(PROFILE_GAP, Math.min(innerHeight - h - PROFILE_GAP, top));

  profileCard.style.left = `${left}px`;
  profileCard.style.top = `${top}px`;
}

async function showProfileCard(handle, anchor) {
  const token = ++profileToken;
  const profile = await fetchProfile(handle);
  // Superseded by a later hover, or nothing to show.
  if (token !== profileToken || !profile) return;

  // The account's own hue drives every colour on the card, through the same
  // formulas the site derives its surfaces from.
  profileCard.style.setProperty("--h", profile.color ?? "var(--theme-h)");
  profileCardName.textContent = profile.displayName || handle;
  profileCardStats.textContent =
    `${(profile.beetles ?? 0).toLocaleString()} beetles · ` +
    `${(profile.socialCredit ?? 0).toLocaleString()} social credit`;
  setImgSrc(profileCardPfp, Auth.imageUrl(profile.pfpUrl));

  placeProfileCard(anchor);
}

/* The same card for a claim whose owner has no RemiliaNET account. Everything
   in it is local — there is no profile to fetch and nothing to wait for — so
   it fills the fields directly rather than going through showProfileCard.

   `profileToken++` still matters: a RemiliaNET fetch from an earlier hover may
   still be in flight, and without invalidating it that response would land on
   top of this card a moment later.

   The hue is the site's own rather than a per-claim colour. There's no account
   colour to honour, and this way the card stays part of one palette — and
   follows a signed-in visitor's theme like every other surface. */
const CLAIM_PFP = "/miladycraft.png";

function showClaimCard(team, anchor) {
  profileToken++;
  profileCard.style.setProperty("--h", "var(--theme-h)");
  profileCardName.textContent = team.name;
  profileCardStats.textContent =
    `miladycrafter · ${(team.chunks ?? 0).toLocaleString()} chunks`;
  setImgSrc(profileCardPfp, CLAIM_PFP);
  placeProfileCard(anchor);
}

/* Mouse only, and after a beat. A card that appeared instantly would flash
   every time the pointer crossed a name on its way somewhere else, and the
   first appearance for a handle is a request. Touch fires pointerenter on a
   tap, and the card would then sit there until the next one. */
function attachProfileCard(el, getHandle) {
  el.addEventListener("pointerenter", (e) => {
    if (e.pointerType && e.pointerType !== "mouse") return;
    const handle = getHandle();
    if (!handle) return;
    clearTimeout(profileTimer);
    profileTimer = setTimeout(() => showProfileCard(handle, el), PROFILE_DELAY_MS);
  });
  el.addEventListener("pointerleave", hideProfileCard);
  el.addEventListener("blur", hideProfileCard);
}

// Same timing and same mouse-only rule, but the card is built locally.
function attachClaimCard(el, team) {
  el.addEventListener("pointerenter", (e) => {
    if (e.pointerType && e.pointerType !== "mouse") return;
    clearTimeout(profileTimer);
    profileTimer = setTimeout(() => showClaimCard(team, el), PROFILE_DELAY_MS);
  });
  el.addEventListener("pointerleave", hideProfileCard);
}

/* The position comes from a viewport rect that any scroll or resize
   invalidates. Capture phase, so this also catches the side column scrolling
   under the card rather than only the window. */
addEventListener("scroll", hideProfileCard, true);
addEventListener("resize", hideProfileCard);

/* Two states, and only two: a RemiliaNET account that signed in and proved
   itself, or DEFAULT_PLAYER. Nothing in between — an unverified name is not a
   weaker form of attribution, it's a guess, and a guess printed next to a
   real one reads as though the site knows something it doesn't.

   Only the verified handle is ever a link, for the same reason. Nothing maps
   a Minecraft name to an account (the directory resolves only
   handle/x_handle/github/discord), so linking one would mean betting that
   whoever holds the matching handle is the same person — and when that bet
   loses, it credits a stranger.

   taken_at arrives as the stored wall clock, "2026-07-30 14:11:05", trimmed
   to the minute. A name always shows, so every screenshot carries a credit;
   the date only when one could be read off the filename. */
function renderCredit(shot) {
  // The link element is about to be replaced; a card still open against the
  // old one would be stranded, since a removed element fires no pointerleave.
  hideProfileCard();
  detailTaken.replaceChildren();

  const taken = (shot.taken_at || "").replace("T", " ").slice(0, 16);
  detailTaken.append(taken ? `Taken ${taken} by ` : "by ");

  if (shot.remilia_handle) {
    const link = document.createElement("a");
    link.className = "credit-link";
    link.href = Auth.profileUrl(shot.remilia_handle);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = shot.remilia_handle;
    attachProfileCard(link, () => shot.remilia_handle);
    detailTaken.append(link);
  } else {
    detailTaken.append(DEFAULT_PLAYER);
  }

  detailTaken.hidden = false;
}

/* Liking is the one action here that needs an account — a like has to belong
   to someone for "one each" to mean anything. So signed out the count still
   shows, because it isn't private, but the control is disabled rather than
   offering something that could only fail. The header's Sign in is the way
   in; this button deliberately doesn't start the flow itself, since a full
   page redirect is a lot to happen from a mis-click on a heart. */
function renderLike(shot) {
  /* Both facts, not just the row: with no account nothing can be liked *by
     you*, whatever the last response said. Signing out while looking at one
     of your own likes would otherwise leave the heart filled until the
     re-fetch landed. */
  const liked = Boolean(Auth.account && shot.liked);
  const count = shot.likes || 0;

  likeBtn.hidden = false;
  likeBtn.disabled = !Auth.account;
  likeBtn.setAttribute("aria-pressed", String(liked));
  likeBtn.setAttribute("aria-label", Auth.account
    ? `${liked ? "Unlike" : "Like"} this screenshot. ${count} so far.`
    : `${count} likes. Sign in to like this screenshot.`);
  likeCount.textContent = count;
}

/* The server answers with the resulting count either way, so nothing here has
   to predict it — no optimistic increment to unwind when a request fails. */
async function toggleLike() {
  if (!openShot || !Auth.account) return;
  const shot = openShot;

  likeBtn.disabled = true;
  try {
    const token = await Auth.token();
    const res = await fetch(`${API}/screenshots/${shot.id}/like`, {
      method: shot.liked ? "DELETE" : "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`Like failed (${res.status})`);

    // Written back onto the shot itself, so stepping away and returning shows
    // the new state without asking again.
    const state = await res.json();
    shot.likes = state.likes;
    shot.liked = state.liked;
    playSound(state.liked ? "SUCCESS" : "CLICK");
  } catch (err) {
    console.error("Could not change that like:", err);
    playSound("ERROR");
  } finally {
    // Re-rendered either way: on failure this restores the last state the
    // server confirmed, rather than leaving the button stuck disabled.
    if (openShot) renderLike(openShot);
  }
}

likeBtn.addEventListener("click", toggleLike);
likeBtn.addEventListener("pointerenter", () => {
  if (!likeBtn.disabled) playSound("HOVER");
});

/* ---- tags --------------------------------------------------------------
   Who is in a screenshot, as RemiliaNET handles. Since RemiliaNET was
   integrated with the server, a Minecraft name *is* the handle, so the name
   over someone's head in game is the one to type.

   Signed in, anyone can tag anyone; the backend checks the name exists on
   RemiliaNET before storing it and records who added it. The x shows only on
   tags this account may remove — its own, ones it added, or any on its own
   upload — and the backend makes the same decision from the verified token,
   so this is only about not offering a button that would fail.

   Signed out with nobody tagged, the row hides rather than saying so to
   someone who can't do anything about it. */
let tagsShotId = null; // which shot tagMsg is talking about

function say_tag(text) {
  tagMsg.textContent = text;
  tagMsg.hidden = !text;
}

/* People type a handle the way they've seen it written: with the profile
   URL's tilde, an @, stray spaces, or a whole pasted profile link. All of
   those mean the same account, so they're stripped rather than rejected.
   The backend does the same, since it can't trust the page to have. */
const cleanHandle = (raw) => String(raw ?? "").trim()
  .replace(/^(?:https?:\/\/)?(?:www\.)?remilia\.net\//i, "")
  .replace(/^[\s~@]+/, "")
  .replace(/[\s/]+$/, "");

const sameHandle = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();

function canRemoveTag(shot, tag) {
  const mine = Auth.account?.handle;
  return sameHandle(mine, tag.handle) || sameHandle(mine, tag.by)
    || sameHandle(mine, shot.remilia_handle);
}

function renderTags(shot) {
  // The chips are about to be replaced; a card open against one would be
  // stranded, exactly as with the credit link.
  hideProfileCard();
  tagsShotId = shot.id;
  const tags = Array.isArray(shot.tags) ? shot.tags : [];
  const mine = Auth.account?.handle;

  tagList.replaceChildren();
  for (const tag of tags) {
    const chip = document.createElement("span");
    chip.className = "tag-chip";
    const link = document.createElement("a");
    link.className = "credit-link";
    link.href = Auth.profileUrl(tag.handle);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = tag.handle;
    attachProfileCard(link, () => tag.handle);
    chip.append(link);
    if (Auth.account && canRemoveTag(shot, tag)) {
      const x = document.createElement("button");
      x.type = "button";
      x.className = "tag-x";
      x.textContent = "\u00d7";
      x.setAttribute("aria-label", `Remove the tag for ${tag.handle}`);
      x.title = "Remove tag";
      x.addEventListener("click", () => changeTag(shot, tag.handle, "DELETE"));
      chip.append(x);
    }
    tagList.append(chip);
  }

  tagNone.hidden = tags.length > 0;
  tagControls.hidden = !Auth.account;
  tagMeBtn.hidden = !mine || tags.some((t) => sameHandle(t.handle, mine));
  tagsBox.hidden = !Auth.account && tags.length === 0;
}

/* Both directions answer with the screenshot's whole tag list, written back
   onto the shot so stepping away and back shows it without a reload. */
async function changeTag(shot, handle, method) {
  if (!Auth.account) return;
  handle = cleanHandle(handle);
  if (!handle) return;

  for (const el of [tagMeBtn, tagAddBtn, tagInput]) el.disabled = true;
  say_tag(method === "POST" ? "Tagging…" : "");
  try {
    const token = await Auth.token();
    const url = method === "POST"
      ? `${API}/screenshots/${shot.id}/tags`
      : `${API}/screenshots/${shot.id}/tags/${encodeURIComponent(handle)}`;
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      body: method === "POST" ? JSON.stringify({ handle }) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Tagging failed (${res.status})`);
    shot.tags = data.tags || [];
    if (method === "POST") tagInput.value = "";
    say_tag("");
    playSound(method === "POST" ? "SUCCESS" : "CLICK");
  } catch (err) {
    playSound("ERROR");
    say_tag(err.message);
  } finally {
    for (const el of [tagMeBtn, tagAddBtn, tagInput]) el.disabled = false;
    if (openShot === shot) renderTags(shot);
  }
}

tagMeBtn.addEventListener("click", () => {
  if (openShot && Auth.account?.handle) changeTag(openShot, Auth.account.handle, "POST");
});
tagAddBtn.addEventListener("click", () => {
  if (openShot) changeTag(openShot, tagInput.value, "POST");
});
tagInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && openShot) {
    e.preventDefault();
    changeTag(openShot, tagInput.value, "POST");
  }
});

function renderShot(i) {
  if (openPin) openPin.setAttribute("aria-expanded", "false");
  openPin = null;

  if (!shots.length) {
    shotIndex = -1;
    openShot = null;
    detailEmpty.hidden = false;
    for (const el of [detailImg, shotNav, detailCaption, detailCoords, detailTaken, tagsBox, likeBtn, showOnMapBtn, nearby, randomBtn]) {
      el.hidden = true;
    }
    return;
  }

  shotIndex = Math.max(0, Math.min(shots.length - 1, i));
  const shot = shots[shotIndex];
  openShot = shot;

  detailEmpty.hidden = true;
  detailImg.hidden = false;
  // The row itself always returns; whether the stepper inside it does is
  // decided below, by how many screenshots there are.
  shotNav.hidden = false;
  showOnMapBtn.hidden = false;
  detailCoords.hidden = false;

  // A pin exists for every shot, but only once renderPins has run.
  openPin = pinsById.get(shot.id) || null;
  if (openPin) openPin.setAttribute("aria-expanded", "true");
  markOpenCluster();

  // Alt text stays the coordinates rather than "Untitled" — a screen reader
  // gets nothing from the placeholder, but the location is real information.
  swapDetailImage(imageUrl(shot.filename), shot.caption || `Screenshot at ${shot.x}, ${shot.z}`);
  detailCaption.textContent = shot.caption || DEFAULT_CAPTION;
  detailCaption.classList.toggle("is-untitled", !shot.caption);
  // It truncates with an ellipsis in the nav row now, so the full text has to
  // stay reachable somewhere.
  detailCaption.title = shot.caption || DEFAULT_CAPTION;
  detailCaption.hidden = false;
  // Moving to another screenshot abandons an unsaved caption edit.
  captionEdit.hidden = true;
  detailCoords.textContent = `X ${shot.x}   Z ${shot.z}`;
  renderCredit(shot);
  renderLike(shot);
  if (shot.id !== tagsShotId) say_tag("");
  renderTags(shot);

  /* Stepping is pointless with one screenshot, so the arrows go rather than
     sitting there permanently disabled — but only the stepper, not the row,
     which still carries the like button. Same reasoning for jumping to a
     random *other* pin. */
  shotSteps.hidden = shots.length < 2;
  randomBtn.hidden = shots.length < 2;
  shotPos.textContent = `${shotIndex + 1} / ${shots.length}`;
  prevBtn.disabled = shotIndex === 0;
  nextBtn.disabled = shotIndex === shots.length - 1;

  renderNearby(shot);
}

/* Closest few by straight-line distance in blocks, so the panel offers a way
   through the map by place rather than only by posting order. No radius
   limit: on a map this size a "nearest" that's far away is still the most
   useful thing to offer, and the distance label says so honestly. */
const NEARBY_MAX = 6;

function renderNearby(shot) {
  const others = shots
    .filter((s) => s.id !== shot.id)
    .map((s) => ({ shot: s, dist: Math.hypot(s.x - shot.x, s.z - shot.z) }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, NEARBY_MAX);

  nearbyList.replaceChildren();
  // The section also holds the person search, so it stays up with only one
  // screenshot; the Nearby tab just says there's nothing else yet.
  nearby.hidden = false;
  if (!others.length) {
    const hint = document.createElement("p");
    hint.className = "mono nearby-none";
    hint.textContent = "Nothing else on this map yet.";
    nearbyList.append(hint);
  }
  // Whichever search result is the screenshot now open gets the outline.
  for (const item of whoResults.children) {
    item.classList.toggle("is-open", item.dataset.id === String(shot.id));
  }

  for (const { shot: s, dist } of others) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "nearby-item";
    item.title = s.caption || `Screenshot at ${s.x}, ${s.z}`;
    item.addEventListener("click", () => {
      playSound("TRANSITION");
      showShot(shots.indexOf(s));
    });
    item.addEventListener("pointerenter", () => {
      playSound("HOVER");
      preload(s);
    });

    const thumb = document.createElement("img");
    thumb.className = "nearby-thumb";
    thumb.alt = s.caption || `Screenshot at ${s.x}, ${s.z}`;
    thumb.draggable = false;
    thumb.loading = "lazy";
    thumb.decoding = "async";
    // Heavy but correct beats broken, if the thumbnail can't be produced.
    // No onFail on this second call, so a failing original just clears the
    // loading state rather than trying anything further.
    setImgSrc(thumb, thumbUrl(s.filename), () => setImgSrc(thumb, imageUrl(s.filename)));

    const label = document.createElement("span");
    label.className = "nearby-dist mono";
    label.textContent = `${Math.round(dist)}m`;

    item.append(thumb, label);
    nearbyList.appendChild(item);
  }
}

function showShot(i) {
  renderShot(i);
  showPanel(detail);
}

prevBtn.addEventListener("click", () => {
  playSound("TRANSITION");
  showShot(shotIndex - 1);
});
nextBtn.addEventListener("click", () => {
  playSound("TRANSITION");
  showShot(shotIndex + 1);
});

// Same idea as hovering a pin: the arrow you're reaching for tells us which
// screenshot is about to be wanted.
prevBtn.addEventListener("pointerenter", () => preload(shots[shotIndex - 1]));
nextBtn.addEventListener("pointerenter", () => preload(shots[shotIndex + 1]));

/* The side column always holds exactly one module, so the split stays put
   instead of the map resizing every time a panel opens. The viewer is the
   resting state; the upload form is the only thing that replaces it. */
function showPanel(which) {
  detail.hidden = which !== detail;
  form.hidden = which !== form;
}

/* ---- show on map ------------------------------------------------------- */

/* The viewer and the map are independent, so stepping through screenshots can
   leave you looking at a picture with no idea where it is. Centres the pin,
   and zooms in if the view is wider than a neighbourhood — at the fully
   zoomed-out end, centring alone would move almost nothing. */
const SHOW_ON_MAP_SCALE = 1;

function showOpenShotOnMap() {
  if (!openShot || !manifest) return;

  scale = Math.max(scale, Math.min(MAX_SCALE, SHOW_ON_MAP_SCALE));
  const [mx, my] = worldToMap(openShot.x, openShot.z);
  panX = stage.clientWidth / 2 - mx * scale;
  panY = stage.clientHeight / 2 - my * scale;
  applyTransform(); // clamps both, so an edge pin stays inside the map
}

showOnMapBtn.addEventListener("click", () => {
  playSound("CLICK");
  showOpenShotOnMap();
});

/* Somewhere else on the map, chosen from the pins rather than from the world:
   most of an 11360-block map is terrain nobody has photographed, so a random
   *coordinate* would usually land on nothing worth looking at. */
randomBtn.addEventListener("click", () => {
  if (shots.length < 2) return;
  playSound("TRANSITION");

  // Uniform over the other shots — draw from a range one shorter and step
  // over the current index, rather than re-rolling until it differs.
  let i = Math.floor(Math.random() * (shots.length - 1));
  if (i >= shotIndex) i++;

  showShot(i);
  showOpenShotOnMap();
});

/* ---- admin delete (keyboard only) --------------------------------------
   No button: the only person who ever does this is the site admin, so a
   hidden shortcut avoids permanent UI weight for a single-user action.
   Shift+Delete, or Shift+Backspace for keyboards with no dedicated Delete
   key. Only fires with the viewer (not the upload form) open on an actual
   screenshot, and never while focus is in a text field, so it can't collide
   with editing X/Z/caption or typing anywhere else on the page. */

async function deleteOpenShot() {
  if (!openShot) return;
  if (!confirm(`Delete this screenshot (X ${openShot.x}, Z ${openShot.z})? This can't be undone.`)) return;

  const cached = localStorage.getItem("adminToken") || "";
  const token = prompt("Admin token:", cached);
  if (token === null) return;
  localStorage.setItem("adminToken", token);

  try {
    const res = await fetch(`${API}/screenshots/${openShot.id}`, {
      method: "DELETE",
      headers: { "x-admin-token": token },
    });
    if (res.status === 401) throw new Error("Wrong admin token.");
    if (!res.ok) throw new Error(`Delete failed (${res.status})`);

    // load() re-renders the viewer; the deleted shot is gone, so it lands on
    // whatever now occupies this position.
    openShot = null;
    await load();
  } catch (err) {
    alert(err.message);
  }
}

/* ---- admin: edit a caption ---------------------------------------------
   Same shape as deleting: no visible button, since the user is the only one
   who ever does it. Shift+E while the viewer is open swaps the caption for a
   text box; Enter saves through PATCH /screenshots/:id with the admin token,
   Escape or clicking away cancels. An empty caption goes back to untitled.

   The token is the one delete already cached, and is only prompted for when
   there isn't one — or after the server rejects it, which also forgets it so
   a mistyped token doesn't stick. */
function editOpenCaption() {
  if (!openShot) return;
  captionEdit.value = openShot.caption || "";
  detailCaption.hidden = true;
  captionEdit.hidden = false;
  captionEdit.focus();
  captionEdit.select();
}

function closeCaptionEdit() {
  captionEdit.hidden = true;
  detailCaption.hidden = false;
}

async function saveCaption() {
  const shot = openShot;
  if (!shot || captionEdit.hidden) return;
  const caption = captionEdit.value.trim();
  if (caption === (shot.caption || "")) return closeCaptionEdit();

  let token = localStorage.getItem("adminToken") || "";
  if (!token) {
    token = prompt("Admin token:", "");
    if (token === null) return closeCaptionEdit();
    localStorage.setItem("adminToken", token);
  }

  captionEdit.disabled = true;
  try {
    const res = await fetch(`${API}/screenshots/${shot.id}`, {
      method: "PATCH",
      headers: { "x-admin-token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ caption }),
    });
    if (res.status === 401) {
      localStorage.removeItem("adminToken");
      throw new Error("Wrong admin token.");
    }
    if (!res.ok) throw new Error(`Saving the caption failed (${res.status})`);
    const row = await res.json();
    shot.caption = row.caption;
    playSound("SUCCESS");
  } catch (err) {
    playSound("ERROR");
    alert(err.message);
  } finally {
    captionEdit.disabled = false;
    closeCaptionEdit();
    // Pins first (their labels carry the caption), then the viewer, which
    // re-highlights its pin in the freshly drawn set.
    renderPins(shots);
    if (openShot === shot) renderShot(shotIndex);
  }
}

captionEdit.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    saveCaption();
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeCaptionEdit();
  }
});
// Clicking away cancels rather than saves: an accidental blur shouldn't
// publish a half-typed caption.
captionEdit.addEventListener("blur", () => {
  if (!captionEdit.disabled) closeCaptionEdit();
});

document.addEventListener("keydown", (e) => {
  if (!e.shiftKey || e.key.toLowerCase() !== "e") return;
  if (detail.hidden || !openShot) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
  e.preventDefault();
  editOpenCaption();
});

document.addEventListener("keydown", (e) => {
  if (!e.shiftKey || (e.key !== "Delete" && e.key !== "Backspace")) return;
  if (detail.hidden || !openShot) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName)) return;
  e.preventDefault();
  deleteOpenShot();
});

/* ---- RemiliaNET account ------------------------------------------------
   Signing in is optional everywhere: it attaches a verified account to what
   you post, and nothing else on the site depends on it. With no client
   configured the controls stay hidden and the page behaves exactly as it did
   before. */

function renderAccount() {
  const handle = Auth.account?.handle;

  signInBtn.hidden = !Auth.enabled || Boolean(Auth.account);
  accountBox.hidden = !Auth.account;

  // A failed callback leaves the button up to try again; the reason is worth
  // keeping reachable without spending header space on it permanently.
  if (Auth.error) signInBtn.title = Auth.error;

  if (Auth.account) {
    // The tilde belongs to the profile URL, not to the name — see profileUrl.
    accountLink.textContent = handle || "Signed in";
    // An <a> with no href is not a link, which is what we want when the
    // profile couldn't be resolved — there's nowhere to send anyone.
    if (handle) accountLink.href = Auth.profileUrl(handle);
    else accountLink.removeAttribute("href");
  }

  renderFormAccount();
  // Signing in or out changes whether the open screenshot can be liked, and
  // whether it counts as liked at all.
  if (openShot) renderLike(openShot);
  if (openShot) renderTags(openShot);
  applyAccountTheme();
  // A base belongs to an account, so signing out has to drop it rather than
  // leave the previous person's marker on the map.
  loadMyBase();
  syncHub();
}

/* The whole palette is generated from one number, so signing in can simply
   hand that number to the account's own hue and every surface, border, pin
   and text tone follows — no second theme, no overrides, the same `--theme-h`
   the design was always built around.

   Reuses the hover card's profile cache, so it costs no request at all if
   you've already hovered your own name, and none on any later sign-in. */
// Same key the pre-paint restore in index.html reads. They have to agree.
const THEME_HUE_KEY = "remiliaThemeH";

// Whether sign-in has resolved yet — see the guard in applyAccountTheme.
let authSettled = false;

async function applyAccountTheme() {
  const handle = Auth.account?.handle;
  const profile = handle ? await fetchProfile(handle) : null;
  const hue = profile?.color;

  if (Number.isFinite(hue)) {
    document.documentElement.style.setProperty("--theme-h", hue);
    // Cached so the next load can paint in this colour immediately, rather
    // than after /auth/me and the profile have both come back.
    localStorage.setItem(THEME_HUE_KEY, hue);
    return;
  }

  /* Nothing to apply — but don't undo the pre-paint restore until sign-in has
     actually settled. renderAccount runs once at startup with no account yet,
     and clearing here would throw away the cached hue and flash the default
     blue: precisely what the restore exists to prevent. */
  if (!authSettled) return;

  /* Removing the inline property falls back to the :root declaration rather
     than to nothing, so signing out restores the site's own hue — and a
     profile with no colour set never leaves the page unstyled. */
  document.documentElement.style.removeProperty("--theme-h");
  localStorage.removeItem(THEME_HUE_KEY);
}

/* Names whoever the credit will actually go to, so what the form says before
   posting is exactly what ends up under the screenshot — same two states and
   the same fallback as renderCredit. */
function renderFormAccount() {
  formAccount.hidden = !Auth.enabled;
  if (!Auth.enabled) return;
  formAccount.textContent = `Posting as ${Auth.account?.handle || DEFAULT_PLAYER}`;
  renderFormTags();
}

signInBtn.addEventListener("click", () => {
  playSound("CLICK");
  Auth.signIn();
});

signOutBtn.addEventListener("click", () => {
  playSound("MENU_CLOSE");
  Auth.signOut();
  // The `liked` flags belonged to the account that just left, so they have to
  // be re-fetched rather than left showing someone else's hearts filled in.
  load();
});

/* ---- submission ------------------------------------------------------ */

/* Two different things can be waiting for a map click — filling in an upload's
   coordinates, and setting your own base — so arming it has to say which, or
   the click lands in whichever flow happens to be written first. */
function setPicking(on, purpose = "upload") {
  picking = on;
  pickFor = on ? purpose : null;
  stage.classList.toggle("picking", on);

  pickBtn.setAttribute("aria-pressed", String(on && purpose === "upload"));
  pickBtn.textContent =
    on && purpose === "upload" ? "Click the map…" : "Pick location on map";

  baseBtn.setAttribute("aria-pressed", String(on && purpose === "base"));
  baseBtn.textContent =
    on && purpose === "base" ? "Click the map…" : baseLabel();

  if (!on) ghost.hidden = true;
}

/* ---- your base ----------------------------------------------------------
   The point a player publishes for their RemiliaNET profile to point at.
   Chosen rather than derived: plenty of people hold chunks scattered across
   the whole map, so the centre of what they own is often open ocean.      */

const baseLabel = () => (myBase ? "Move my base" : "Set my base here");

function renderMyBase() {
  baseBtn.hidden = !Auth.account;
  if (!picking) baseBtn.textContent = baseLabel();

  // Only draw it in the world it's actually in — the coordinates mean
  // something else in the other two.
  const here = myBase && myBase.dimension === dimension;
  baseMarker.hidden = !here;
  if (!here) return;

  const [mx, my] = worldToMap(myBase.x, myBase.z);
  baseMarker.style.left = `${mx}px`;
  baseMarker.style.top = `${my}px`;
  baseMarker.title = `Your base — ${myBase.x}, ${myBase.z}`;
}

async function loadMyBase() {
  myBase = null;
  if (Auth.account?.handle) {
    try {
      const res = await fetch(`${API}/players/${encodeURIComponent(Auth.account.handle)}`);
      if (res.ok) myBase = (await res.json()).base;
    } catch {
      /* the map is still perfectly usable without it */
    }
  }
  renderMyBase();
}

async function saveMyBase(x, z) {
  if (!Auth.account) return;
  baseBtn.disabled = true;
  baseBtn.textContent = "Saving…";
  try {
    const token = await Auth.token();
    const res = await fetch(`${API}/me/base`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ x, z, dimension }),
    });
    if (!res.ok) throw new Error(String(res.status));
    myBase = await res.json();
    playSound("SUCCESS");
    renderMyBase();
    // `verified` is the backend's answer, not ours — it owns the claim data —
    // so this reports what came back rather than guessing from the click.
    baseBtn.textContent = myBase.verified ? "Base set ✓" : "Base set";
    setTimeout(() => { if (!picking) baseBtn.textContent = baseLabel(); }, 2000);
  } catch (err) {
    console.error("Could not save your base:", err);
    playSound("ERROR");
    baseBtn.textContent = "Couldn't save";
    setTimeout(() => { if (!picking) baseBtn.textContent = baseLabel(); }, 2000);
  } finally {
    baseBtn.disabled = false;
  }
}

baseBtn.addEventListener("click", () => {
  playSound("CLICK");
  setPicking(!(picking && pickFor === "base"), "base");
});

/* ---- 777.network ---------------------------------------------------------
   The hub shows, next to someone's name in other remilia.net games, that
   they're on MiladyCraft right now. The backend holds the key and does the
   reporting; the page only says "still here" while it's visible and signed
   in, and offers the hide switch. With no key on the backend, GET /me/hub
   answers enabled: false and none of this appears. */

const HUB_PING_MS = 45_000;
let hubTimer = null;
let hubState = null; // { enabled, hidden } for the signed-in account

async function pingHub() {
  if (!Auth.account || document.visibilityState !== "visible") return;
  try {
    const token = await Auth.token();
    if (!token) return;
    await fetch(`${API}/presence`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    /* a missed ping just means the hub drops us a minute or two early */
  }
}

function renderHub() {
  hubBtn.hidden = !hubState?.enabled;
  if (hubBtn.hidden) return;
  hubBtn.setAttribute("aria-pressed", String(hubState.hidden));
  hubBtn.textContent = hubState.hidden ? "Hidden on 777" : "Shown on 777";
  hubBtn.title = hubState.hidden
    ? "777.network isn't showing that you're here. Click to show it."
    : "777.network shows that you're here, next to your name in other remilia.net games. Click to hide it.";
}

async function syncHub() {
  clearInterval(hubTimer);
  hubTimer = null;
  hubState = null;
  renderHub();
  if (!Auth.account) return;

  try {
    const token = await Auth.token();
    const res = await fetch(`${API}/me/hub`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) hubState = await res.json();
  } catch {
    /* the hub is an extra; the map works the same without it */
  }
  renderHub();
  if (!hubState?.enabled || !Auth.account) return;
  pingHub();
  hubTimer = setInterval(pingHub, HUB_PING_MS);
}

// Coming back to a background tab counts at once, rather than at the next tick.
document.addEventListener("visibilitychange", () => {
  if (hubTimer) pingHub();
});

hubBtn.addEventListener("click", async () => {
  if (!hubState?.enabled) return;
  playSound("CLICK");
  hubBtn.disabled = true;
  try {
    const token = await Auth.token();
    const res = await fetch(`${API}/me/hub`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ hidden: !hubState.hidden }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 409 && body.hidden) {
      // Hidden on the hub itself, which only the hub can undo.
      hubState.hidden = true;
      renderHub();
      hubBtn.title = body.error;
      playSound("ERROR");
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    hubState = body;
    renderHub();
    playSound("SUCCESS");
  } catch (err) {
    console.error("Could not change 777.network visibility:", err);
    playSound("ERROR");
  } finally {
    hubBtn.disabled = false;
  }
});

/* Offers only worlds that actually have a map, so a screenshot can't be filed
   somewhere it would be invisible. Defaults to whichever world is on screen —
   if you're looking at the End, that's almost certainly where the shot is. */
function renderDimensionField() {
  const dimensions = dimensionsInUse();
  dimField.hidden = dimensions.length < 2;
  fdim.replaceChildren();
  for (const d of dimensions) {
    const option = document.createElement("option");
    option.value = d;
    option.textContent = DIMENSION_LABELS[d] || d;
    fdim.appendChild(option);
  }
  fdim.value = dimension;
}

document.getElementById("addBtn").addEventListener("click", () => {
  playSound("MENU_OPEN");
  renderDimensionField();
  showPanel(form);
});

document.getElementById("formClose").addEventListener("click", () => {
  playSound("MENU_CLOSE");
  showPanel(detail);
  setPicking(false);
});

pickBtn.addEventListener("click", () => {
  playSound("CLICK");
  setPicking(!picking);
});

/* ---- ScreenshotSettings filename parsing --------------------------------
   Players set the mod's naming scheme to <player>_<datetime>_<x>_<y>_<z>.
   Minecraft's own <datetime> format (e.g. 2026-07-30_14.11.05) has an
   underscore in it too, so rather than assume a fixed segment count we
   just take the last three underscore-separated integers as x, y, z (we
   only need x and z — the map has no use for altitude). */

function coordsFromFilename(name) {
  const stem = name.replace(/\.[^.]+$/, "");
  const parts = stem.split("_").slice(-3);
  if (parts.length < 3 || !parts.every((p) => /^-?\d+$/.test(p))) return null;
  const [x, , z] = parts;
  return { x: Number.parseInt(x, 10), z: Number.parseInt(z, 10) };
}

/* The <datetime> part is Minecraft's own format, so it's there whether or not
   the player ever configured the mod — a stock 2026-07-30_14.11.05.png still
   gives us a date even though it has no coordinates. Matched anywhere in the
   name rather than at a fixed position, for the same reason as above.

   No timezone is recorded or inferred: this is the wall clock the player saw,
   stored and shown as-is. */

const TAKEN_AT_RE = /(\d{4})-(\d{2})-(\d{2})_(\d{2})\.(\d{2})\.(\d{2})/;

function takenAtFromFilename(name) {
  const m = name.match(TAKEN_AT_RE);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;

  // The pattern alone would accept 2026-02-30 or hour 24, both of which a
  // Date silently rolls forward, so confirm the parts survive a round trip.
  const probe = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}`);
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getMonth() + 1 !== Number(mo) ||
    probe.getDate() !== Number(d) ||
    probe.getHours() !== Number(h)
  ) {
    return null;
  }
  return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
}

/* No name is read out of the filename. It used to be — the <player> segment,
   anchored on the datetime — but a filename is not evidence of who took a
   screenshot: it's client-supplied text that anyone can rename. Now that
   signing in can prove an identity, an unverified name alongside a verified
   one would just be a second, weaker answer to the same question. So the
   credit has exactly two states: a RemiliaNET account, or DEFAULT_PLAYER. */

let takenAt = null;

/* The chosen file takes the decoration's place, so the panel shows what is
   about to be posted rather than a placeholder. Read straight off the File
   with an object URL — nothing is uploaded to produce it and there's no
   FileReader round trip to wait on.

   Deliberately not setImgSrc: that exists to cover network latency with a
   skeleton, and a blob from the local disk has none to cover. */
let previewUrl = null;

function setFormPreview(file) {
  // An object URL pins the file in memory until it's revoked, and this form
  // gets used repeatedly without a reload.
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;

  if (!file) {
    formPreviewImg.hidden = true;
    formPreviewImg.removeAttribute("src");
    formArt.hidden = false;
    return;
  }

  previewUrl = URL.createObjectURL(file);
  formPreviewImg.src = previewUrl;
  formPreviewImg.hidden = false;
  formArt.hidden = true;
}

// A file the browser can't decode would leave an empty frame, so fall back to
// the art. The accept attribute filters the picker, not what can be dropped
// in or renamed into place.
formPreviewImg.addEventListener("error", () => setFormPreview(null));

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  const coords = file && coordsFromFilename(file.name);
  takenAt = file ? takenAtFromFilename(file.name) : null;
  setFormPreview(file);

  const found = [];
  if (coords) {
    fx.value = coords.x;
    fz.value = coords.z;
    found.push(`X ${coords.x}, Z ${coords.z}`);
  }
  if (takenAt) found.push(`taken ${takenAt}`);

  coordHint.textContent = found.length ? `From filename: ${found.join(" · ")}` : "";
  coordHint.hidden = found.length === 0;
});

/* ---- tagging while uploading ------------------------------------------
   The same tags the viewer adds afterwards, collected before the screenshot
   exists. Each name is looked up on RemiliaNET as it's added, so a typo is
   caught while the person is still at the form rather than after the upload,
   and the directory's own spelling is what's kept. The backend checks every
   one again when they're posted — this lookup is for the person typing, not
   for trust. */
let formTagHandles = [];
let formTagBusy = false;

function sayFormTag(text) {
  formTagMsg.textContent = text;
  formTagMsg.hidden = !text;
}

function renderFormTags() {
  const mine = Auth.account?.handle;
  formTags.hidden = !Auth.account;
  formTagList.replaceChildren();
  for (const handle of formTagHandles) {
    const chip = document.createElement("span");
    chip.className = "tag-chip";
    const name = document.createElement("span");
    name.textContent = handle;
    const x = document.createElement("button");
    x.type = "button";
    x.className = "tag-x";
    x.textContent = "\u00d7";
    x.setAttribute("aria-label", `Don't tag ${handle}`);
    x.addEventListener("click", () => {
      formTagHandles = formTagHandles.filter((h) => h !== handle);
      playSound("CLICK");
      renderFormTags();
    });
    chip.append(name, x);
    formTagList.append(chip);
  }
  formTagMeBtn.hidden = !mine || formTagHandles.some((h) => sameHandle(h, mine));
  for (const el of [formTagMeBtn, formTagAddBtn, formTagInput]) el.disabled = formTagBusy;
}

async function addFormTag(raw) {
  const handle = cleanHandle(raw);
  if (!handle || formTagBusy) return;
  if (formTagHandles.some((h) => sameHandle(h, handle))) {
    formTagInput.value = "";
    return sayFormTag(`${handle} is already tagged.`);
  }
  if (formTagHandles.length >= MAX_FORM_TAGS) return sayFormTag("That's as many people as one screenshot can take.");

  let spelled = handle;
  // Your own handle came from a verified token; anyone else is looked up.
  if (!sameHandle(handle, Auth.account?.handle)) {
    formTagBusy = true;
    renderFormTags();
    sayFormTag("Checking…");
    const profile = await fetchProfile(handle);
    formTagBusy = false;
    if (!profile) {
      renderFormTags();
      playSound("ERROR");
      return sayFormTag(`No RemiliaNET account called ${handle}.`);
    }
    spelled = profile.username || handle;
  } else {
    spelled = Auth.account.handle;
  }
  formTagHandles.push(spelled);
  formTagInput.value = "";
  sayFormTag("");
  playSound("CLICK");
  renderFormTags();
}

formTagMeBtn.addEventListener("click", () => {
  if (Auth.account?.handle) addFormTag(Auth.account.handle);
});
formTagAddBtn.addEventListener("click", () => addFormTag(formTagInput.value));
formTagInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addFormTag(formTagInput.value);
  }
});

/* Posted one at a time once the upload has an id, through the same route the
   viewer uses — so the checks, the cap and who-may-remove are all unchanged.
   Answers with the handles that didn't stick; the screenshot is already up by
   then, so a failed tag is reported, never a reason to fail the upload. */
async function postFormTags(shotId, handles) {
  const failed = [];
  const token = await Auth.token();
  if (!token) return handles;
  for (const handle of handles) {
    try {
      const res = await fetch(`${API}/screenshots/${shotId}/tags`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ handle }),
      });
      if (!res.ok) failed.push(handle);
    } catch {
      failed.push(handle);
    }
  }
  return failed;
}

function say(text, kind) {
  formMsg.textContent = text;
  formMsg.className = kind || "";
  formMsg.hidden = !text;
}

submitBtn.addEventListener("click", async () => {
  const file = fileInput.files?.[0];
  if (!file) return say("Choose a screenshot first.", "err");
  if (fx.value === "" || fz.value === "") return say("Enter both X and Z.", "err");

  const body = new FormData();
  body.append("image", file);
  body.append("x", String(Number.parseInt(fx.value, 10)));
  body.append("z", String(Number.parseInt(fz.value, 10)));
  body.append("caption", captionInput.value);
  if (takenAt) body.append("taken_at", takenAt);
  // Whichever world the picker offered; falls back to the one on screen when
  // the field is hidden because only one world has a map.
  body.append("dimension", fdim.value || dimension);

  submitBtn.disabled = true;
  say("Uploading…");
  try {
    /* Sent as a bearer token, never as a form field. The backend reads the
       account out of the signature and ignores anything the body claims —
       otherwise a submission could credit itself to anyone. Absent when
       signed out, which is still a valid upload. */
    const accessToken = await Auth.token();
    const res = await fetch(`${API}/submit`, {
      method: "POST",
      body,
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);

    const failedTags = formTagHandles.length && data.id != null
      ? await postFormTags(data.id, formTagHandles)
      : [];

    playSound("SUCCESS");
    say(failedTags.length
      ? `Added to the map, but couldn't tag ${failedTags.join(", ")}. You can tag them from the viewer.`
      : "Added to the map.", "ok");
    fileInput.value = "";
    captionInput.value = "";
    formTagHandles = [];
    formTagInput.value = "";
    sayFormTag("");
    renderFormTags();
    setFormPreview(null); // back to the decoration, ready for the next one
    // Clear alongside the file input, or the next upload inherits it.
    takenAt = null;
    coordHint.hidden = true;
    await load();
  } catch (err) {
    playSound("ERROR");
    say(err.message, "err");
  } finally {
    submitBtn.disabled = false;
  }
});

/* ---- startup -------------------------------------------------------- */

/* Everything downstream — pins, the viewer, nearby, random — works off the
   current dimension only. Coordinates aren't comparable across worlds, so a
   pin from another dimension on this map would be pointing at an unrelated
   place, and a distance to it would be meaningless.

   `keepOpen` holds the viewer on the same screenshot across a reload; a
   dimension change passes false, since that shot isn't in this world. */
/* ---- nearby / find a person tabs ---------------------------------------
   Two tabs under the screenshot, like the map's instance tabs. "Find a
   person" lists every photo on the current map that a handle is tagged in or
   posted — a substring match, through cleanHandle so `~fin` works, with the
   handles already on this map as suggestions. It searches rather than
   filtering `shots`: the map, the viewer and its stepper stay whole, and
   clicking a result opens it like a nearby thumbnail does. The query lives
   in the URL as ?who=, so "all my ball photos" is a link someone can share,
   and a link with it opens on this tab. */
let who = "";

function involves(shot) {
  const q = who.toLowerCase();
  const hit = (h) => Boolean(h) && h.toLowerCase().includes(q);
  return hit(shot.remilia_handle) || (shot.tags || []).some((t) => hit(t.handle));
}

function renderWhoSuggestions(list) {
  const names = new Map();
  for (const s of list) {
    for (const h of [s.remilia_handle, ...(s.tags || []).map((t) => t.handle)]) {
      if (h) names.set(h.toLowerCase(), h);
    }
  }
  whoList.replaceChildren(...[...names.values()]
    .sort((a, b) => a.localeCompare(b))
    .map((h) => Object.assign(document.createElement("option"), { value: h })));
}

function setSideTab(name) {
  const people = name === "people";
  tabNearby.setAttribute("aria-selected", String(!people));
  tabPeople.setAttribute("aria-selected", String(people));
  nearbyList.hidden = people;
  peoplePane.hidden = !people;
}
tabNearby.addEventListener("click", () => {
  playSound("CLICK");
  setSideTab("nearby");
});
tabPeople.addEventListener("click", () => {
  playSound("CLICK");
  setSideTab("people");
  whoInput.focus();
});

function renderWhoResults() {
  whoResults.replaceChildren();
  if (!who) {
    whoHint.textContent = "Type a handle to see every photo they're in or posted.";
    return;
  }
  const found = shots.filter(involves);
  whoHint.textContent = found.length
    ? `${found.length} photo${found.length === 1 ? "" : "s"} with ${who}`
    : `No photos with ${who} on this map yet.`;
  for (const s of found) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "nearby-item";
    item.dataset.id = String(s.id);
    if (openShot && openShot.id === s.id) item.classList.add("is-open");
    item.title = s.caption || `Screenshot at ${s.x}, ${s.z}`;
    item.addEventListener("click", () => {
      playSound("TRANSITION");
      showShot(shots.indexOf(s));
    });
    item.addEventListener("pointerenter", () => {
      playSound("HOVER");
      preload(s);
    });
    const thumb = document.createElement("img");
    thumb.className = "nearby-thumb";
    thumb.alt = item.title;
    thumb.draggable = false;
    thumb.loading = "lazy";
    thumb.decoding = "async";
    setImgSrc(thumb, thumbUrl(s.filename), () => setImgSrc(thumb, imageUrl(s.filename)));
    const label = document.createElement("span");
    label.className = "nearby-dist mono";
    label.textContent = s.caption || DEFAULT_CAPTION;
    item.append(thumb, label);
    whoResults.appendChild(item);
  }
}

function setWho(raw) {
  const next = cleanHandle(raw);
  if (next === who) return;
  who = next;
  const url = new URL(location.href);
  if (who) url.searchParams.set("who", who);
  else url.searchParams.delete("who");
  history.replaceState(history.state, "", url);
  renderWhoResults();
}

let whoTimer = 0;
whoInput.addEventListener("input", () => {
  clearTimeout(whoTimer);
  // Picking a suggestion should apply at once; typing waits a beat.
  const picked = [...whoList.options].some((o) => o.value === whoInput.value);
  whoTimer = setTimeout(() => setWho(whoInput.value), picked ? 0 : 200);
});
whoInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    whoInput.value = "";
    setWho("");
  }
});

{
  const fromUrl = new URLSearchParams(location.search).get("who");
  if (fromUrl) {
    who = cleanHandle(fromUrl);
    whoInput.value = who;
    setSideTab("people");
  }
}

function applyDimensionFilter({ keepOpen = true } = {}) {
  // Rows written before the dimension column are Overworld, and the backend
  // defaults the column, but a cached response could still lack the field.
  shots = allShots.filter((s) => (s.dimension || "overworld") === dimension);
  renderPins(shots);
  renderWhoSuggestions(shots);
  renderWhoResults();
  // Claims are per world too, and their positions depend on this world's
  // origin, so they're redrawn on the same pass as the pins.
  renderClaims();
  renderMyBase();

  let i = keepOpen && openShot ? shots.findIndex((s) => s.id === openShot.id) : -1;
  if (i < 0) i = !keepOpen || shotIndex < 0 ? 0 : shotIndex;
  renderShot(i);
}

async function load() {
  try {
    /* Sent so the server can mark which of these the account has already
       liked. Absent when signed out, which only means every `liked` comes
       back false — the counts themselves are the same either way. */
    const token = await Auth.token();
    const res = await fetch(`${API}/screenshots`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) throw new Error(String(res.status));
    allShots = await res.json();
    // Stay on whatever was being viewed if it survived the reload; otherwise
    // hold the position (so deleting lands on the next one along), and on
    // first load that leaves index 0 — the most recent submission.
    applyDimensionFilter();
  } catch (err) {
    console.error("Could not load screenshots:", err);
    countEl.textContent = "can't reach the API";
    allShots = [];
    shots = [];
    renderShot(0);
    detailEmpty.textContent = "Can't reach the API, so screenshots are unavailable.";
  }
}

function fitMap() {
  const w = manifest.width;
  const h = manifest.height;
  // Deliberately no width/height on the three layers. Every child is
  // absolutely positioned, so sizing the containers changes nothing visually
  // — but it did stretch #canvas's paint bounds to the full 11360px map at
  // every zoom, which is a big part of what the compositor had to budget for.
  //
  // Starts fully zoomed out, which is now the covering scale, centred on the
  // axis that overhangs. applyTransform re-clamps both.
  scale = minScale();
  panX = (stage.clientWidth - w * scale) / 2;
  panY = (stage.clientHeight - h * scale) / 2;
  applyTransform();
}

/* The stage changes size on window resize and when the layout switches
   between side-by-side and stacked. Both change what "covering" means, so the
   view has to be re-clamped or the background would show through. */
new ResizeObserver(() => {
  if (manifest) applyTransform();
}).observe(stage);

/* ---- layers ---------------------------------------------------------- */

// Throws if the layer's tiles aren't there, leaving the current one up.
async function setLayer(id, { fit = false } = {}) {
  let m = manifests.get(id);
  if (!m) {
    const res = await fetch(`/tiles/${id}/manifest.json`);
    if (!res.ok) throw new Error(`manifest ${res.status}`);
    m = await res.json();
    manifests.set(id, m);
  }

  const nextDimension = layerById(id).dimension;
  const changedWorld = nextDimension !== dimension;

  layer = id;
  dimension = nextDimension;
  instance = layerById(id).instance;
  manifest = m;
  applyOrigin(dimension); // every coordinate conversion below depends on this
  localStorage.setItem("mapLayer", id);

  // The outgoing layer's tiles are the wrong imagery, not just the wrong
  // level, so they go immediately rather than lingering as filler.
  clearTimeout(tileTimer);
  for (const img of renderedTiles.values()) img.remove();
  renderedTiles.clear();
  renderedLevel = null;
  neededKeys = new Set();
  renderBackdrop();
  updateBackdrop(); // nothing above it yet, so it has to be showing

  /* Restyling the same world keeps the view; moving to another world can't,
     because the coordinates underneath mean something else. Re-frame and
     swap the pins for that world's. */
  if (fit || changedWorld) fitMap();
  else applyTransform();
  if (changedWorld) applyDimensionFilter({ keepOpen: false });
}

/* One button that swaps to `target`, shared by both rows: picking a dimension
   and picking a style are the same operation underneath — load a layer. */
function switchButton(target, { label, pressed }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "layerBtn";
  btn.textContent = label;
  btn.setAttribute("aria-pressed", String(pressed));
  btn.addEventListener("click", async () => {
    if (pressed) return;
    playSound("CLICK");
    btn.disabled = true;
    try {
      await setLayer(target);
      renderSwitchers();
    } catch (err) {
      console.error(`Could not load the ${label} layer:`, err);
      btn.disabled = false;
    }
  });
  return btn;
}

/* Two rows: which world, then how it's drawn. Each hides when it has nothing
   to offer — with only the Overworld built there's no world to choose, and
   the End has no day/night so it will have no style to choose. */
function renderSwitchers() {
  renderInstanceTabs();
  const dimensions = dimensionsInUse();
  const styles = layersIn(dimension);

  dimSwitch.replaceChildren();
  dimSwitch.hidden = dimensions.length < 2;
  if (!dimSwitch.hidden) {
    for (const d of dimensions) {
      // Entering a world lands on its first layer; leaving and returning
      // doesn't try to remember which style you had there.
      dimSwitch.appendChild(switchButton(layersIn(d)[0].id, {
        label: DIMENSION_LABELS[d] || d,
        pressed: d === dimension,
      }));
    }
  }

  layerSwitch.replaceChildren();
  layerSwitch.hidden = styles.length < 2;
  if (!layerSwitch.hidden) {
    for (const l of styles) {
      layerSwitch.appendChild(switchButton(l.id, {
        label: l.label,
        pressed: l.id === layer,
      }));
    }
  }
}

/* ---- instances -------------------------------------------------------
   Behaves like browser tabs: each instance remembers the layer and the view
   it was left on, and coming back restores them rather than re-fitting. The
   map slides out in the direction of travel and the next one slides in from
   the other side.

   The slide moves #stage, not #canvas. Animating the canvas would promote it
   to its own compositing layer at the map's full extent — the same thing
   CLAUDE.md warns `will-change: transform` does — and it showed: rows of
   tiles blanked out mid-slide. The stage is only ever the size of the panel,
   and the module around it clips the slide to the panel's rounded edge. */

const SLIDE_MS = 240;
const instanceViews = new Map(); // instance id -> { layer, scale, panX, panY }
let switchingInstance = false;

function slideCanvas(from, to, easing) {
  if (reducedMotion.matches) return Promise.resolve();
  const anim = stage.animate(
    [{ translate: from, opacity: from === "0px 0px" ? 1 : 0 },
     { translate: to, opacity: to === "0px 0px" ? 1 : 0 }],
    { duration: SLIDE_MS, easing },
  );
  return anim.finished.catch(() => {});
}

async function switchInstance(id, dir) {
  if (switchingInstance || id === instance) return;
  const target = INSTANCES.find((i) => i.id === id);
  if (!target) return;
  // Which way to slide, if the caller didn't say: by tab order, like Chrome.
  const order = (x) => INSTANCES.findIndex((i) => i.id === x);
  dir = dir || Math.sign(order(id) - order(instance)) || 1;

  switchingInstance = true;
  playSound("TRANSITION");
  instanceViews.set(instance, { layer, scale, panX, panY });
  const saved = instanceViews.get(id);
  const nextLayer = saved?.layer ?? layersOfInstance(id)[0].id;
  const w = stage.clientWidth;

  try {
    // Fetch the next manifest during the slide out, not after it.
    const ready = manifests.has(nextLayer)
      ? Promise.resolve()
      : fetch(`/tiles/${nextLayer}/manifest.json`).then((r) => {
          if (!r.ok) throw new Error(`manifest ${r.status}`);
          return r.json();
        }).then((m) => manifests.set(nextLayer, m));
    await Promise.all([
      ready,
      slideCanvas("0px 0px", `${-dir * w}px 0px`, "cubic-bezier(.55,0,.75,.45)"),
    ]);
    // Hidden between the two halves, so the re-fit and the tile swap happen
    // off screen instead of as a jump mid-slide.
    stage.style.opacity = "0";
    await setLayer(nextLayer, { fit: true });
    if (saved) {
      scale = saved.scale;
      panX = saved.panX;
      panY = saved.panY;
      applyTransform();
    }
    renderSwitchers();
    stage.style.opacity = "";
    await slideCanvas(`${dir * w}px 0px`, "0px 0px", "cubic-bezier(.25,.55,.45,1)");
  } catch (err) {
    console.error(`Could not open the ${target.label} map:`, err);
    stage.style.opacity = "";
    playSound("ERROR");
  } finally {
    switchingInstance = false;
  }
}

function stepInstance(dir) {
  const i = INSTANCES.findIndex((x) => x.id === instance);
  const next = INSTANCES[(i + dir + INSTANCES.length) % INSTANCES.length];
  switchInstance(next.id, dir);
}

function renderInstanceTabs() {
  const many = INSTANCES.length > 1;
  instanceTabs.hidden = !many;
  instPrev.hidden = !many;
  instNext.hidden = !many;
  instanceTabs.replaceChildren();
  for (const inst of INSTANCES) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "inst-tab";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(inst.id === instance));
    tab.textContent = inst.label;
    tab.addEventListener("click", () => switchInstance(inst.id));
    instanceTabs.appendChild(tab);
  }
  // The arrows name where they lead, since "next map" alone says little.
  const i = INSTANCES.findIndex((x) => x.id === instance);
  const label = (d) => INSTANCES[(i + d + INSTANCES.length) % INSTANCES.length].label;
  instPrev.title = instPrev.ariaLabel = label(-1);
  instNext.title = instNext.ariaLabel = label(1);
}

for (const [btn, dir] of [[instPrev, -1], [instNext, 1]]) {
  btn.addEventListener("click", () => stepInstance(dir));
  btn.addEventListener("pointerenter", () => playSound("HOVER"));
}

async function start() {
  const saved = localStorage.getItem("mapLayer");
  const wanted = LAYERS.some((l) => l.id === saved) ? saved : LAYERS[0].id;
  try {
    await setLayer(wanted, { fit: true });
  } catch (err) {
    console.error(`Could not load the ${wanted} layer:`, err);
    if (wanted === LAYERS[0].id) {
      mapError.hidden = false;
      return;
    }
    // A stale saved preference shouldn't leave the map blank.
    try {
      await setLayer(LAYERS[0].id, { fit: true });
    } catch (err2) {
      console.error("Could not load map tiles:", err2);
      mapError.hidden = false;
      return;
    }
  }
  renderSwitchers();
}

/* Painted signed-out immediately, then repainted when init settles: returning
   from the authorization endpoint means a token exchange and a profile
   lookup, and the header shouldn't sit empty while those run. The map and the
   screenshots don't wait on any of it. */
Auth.onChange(renderAccount);
renderAccount();

/* Attached once, unlike the credit link which is rebuilt per screenshot —
   accountLink is a permanent element, so the handle is read at hover time
   rather than baked in while it may still be unknown. */
attachProfileCard(accountLink, () => Auth.account?.handle);

/* The screenshots are fetched immediately below rather than waiting on any of
   this, so pins appear without a round trip to RemiliaNET in the way. The
   catch is that the first load can go out before a token exists — on a
   sign-in callback it certainly does, since the code is still being exchanged
   — and its `liked` flags would all come back false. So it runs a second time
   once an account has actually resolved, and only then. */
Auth.init().then(() => {
  // From here a missing account genuinely means signed out, rather than
  // "hasn't finished checking" — which is what lets the theme be cleared.
  authSettled = true;
  applyAccountTheme();
  if (Auth.account) load();
});

claimsToggle.addEventListener("click", () => {
  playSound("CLICK");
  setClaimsVisible(!claimsOn);
});

// Default on; a stored "0" is the only thing that turns it off.
try {
  setClaimsVisible(localStorage.getItem("showClaims") !== "0");
} catch {
  setClaimsVisible(true);
}

start();
load();
loadClaims();
