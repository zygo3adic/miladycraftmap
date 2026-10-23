--[[
  map.lua -- the Miladycraft overworld map on a monitor, with live players

  Peripherals: monitor (required, ADVANCED -- a normal monitor has no
  colour), playerDetector (optional, for live player positions).

  Terrain comes from the tiles that make-ccmap.py writes beside the
  website's WebP pyramid. Those are already in term.blit's three
  arguments, so this program never converts anything: it slices strings
  out of tiles and blits them. That matters because the server runs
  computer_threads = 1 with a 5 ms budget per tick.

  Pins come from the backend's GET /screenshots, the same endpoint
  pinfeed.lua polls. Players come from the Player Detector, which is
  configured here with playerDetMaxRange = -1 and morePlayerInformation,
  so getPlayerPos returns coordinates and dimension for everyone on the
  server -- the one thing the website cannot show.

  Touch the map to recentre, or touch a pin to open its screenshot on the
  monitor -- the backend re-encodes uploads into the same blit format at
  GET /cct/:name. Touch again to go back. The buttons in the status bar
  zoom. Arrow keys and +/- work too if you are sat at the computer rather
  than the monitor.
]]

local CONFIG = {
  -- Public origin of the map site, no trailing slash. The CC http config
  -- denies "$private", so a LAN address will not work.
  site = "https://miladycraftmap-production.up.railway.app",

  -- World coordinates of the top-left pixel of the overworld render.
  -- Only a fallback: these are overwritten from the site's own config.js
  -- below, so the origin is set in one place. Kept in step anyway, because a
  -- stale fallback would silently misplace every pin if that fetch failed.
  originX = -6144,
  originZ = -6144,

  playerRefresh = 2,    -- seconds
  pinRefresh    = 60,   -- seconds
  tileCacheMax  = 24,   -- tiles held in RAM (~18 KB each)

  showPlayerNames = true,
  startLevel = nil,     -- nil = start zoomed out

  -- Drawn in the corner at the widest zoom only. At that level the map is
  -- smaller than the screen and sits letterboxed, so the corner is empty
  -- chrome; at any closer zoom the terrain fills the screen and a title
  -- would just be sitting on top of somebody's base.
  title    = "MILADYCRAFT",
  titleTag = "ALPHA",
}

--------------------------------------------------------------------------
-- peripherals
--------------------------------------------------------------------------

-- Advanced Peripherals registers snake_case type names -- 0.7.62b uses
-- "player_detector", not "playerDetector" -- while older releases used
-- camelCase. peripheral.find with a name that does not match returns nil
-- silently rather than erroring, which is how this went unnoticed. Try
-- both spellings, then fall back to whichever attached peripheral
-- actually exposes the methods needed; that test cannot go stale.
local function findPeripheral(names, methods)
  for _, name in ipairs(names) do
    local found = peripheral.find(name)
    if found then return found end
  end
  for _, side in ipairs(peripheral.getNames()) do
    local wrapped = peripheral.wrap(side)
    if wrapped then
      local complete = true
      for _, method in ipairs(methods) do
        if type(wrapped[method]) ~= "function" then
          complete = false
          break
        end
      end
      if complete then return wrapped end
    end
  end
  return nil
end

-- When a chunk reloads, the computer reboots and starts running before
-- the blocks around it have necessarily finished attaching. Nothing being
-- there at t=0 is normal rather than a reason to give up.
local function waitFor(get, seconds)
  local found = get()
  local deadline = os.clock() + (seconds or 30)
  while not found and os.clock() < deadline do
    sleep(1)
    found = get()
  end
  return found
end

local mon = waitFor(function() return peripheral.find("monitor") end, 30)
local detector = findPeripheral({ "player_detector", "playerDetector" },
                               { "getOnlinePlayers", "getPlayerPos" })

if not mon  then error("No monitor attached", 0) end
if not http then error("HTTP is disabled in the CC:Tweaked config", 0) end
if CONFIG.site:find("REPLACE%-ME") then
  error("Set CONFIG.site to the map site's public origin first.", 0)
end
if not mon.setPaletteColour then
  error("That monitor has no colour. This needs an Advanced Monitor.", 0)
end

mon.setTextScale(0.5)

local HEX = "0123456789abcdef"

--------------------------------------------------------------------------
-- manifest and palette
--------------------------------------------------------------------------

local function getJSON(url)
  local res, err = http.get({ url = url, headers = { Accept = "application/json" },
                              timeout = 20 })
  if not res then return nil, tostring(err) end
  local code, body = res.getResponseCode(), res.readAll()
  res.close()
  if code ~= 200 then return nil, ("HTTP %d"):format(code) end
  local data = textutils.unserialiseJSON(body)
  if type(data) ~= "table" then return nil, "response was not JSON" end
  return data
end

-- The pins live on the backend service, not on the frontend that serves
-- the tiles, so the site origin alone is not enough. Rather than make
-- that a second address to configure and keep in step, read the very
-- same /config.js the browser reads: it carries apiUrl and the map
-- origin, both straight from the frontend service's env vars. That means
-- MAP_ORIGIN_X/Z can only ever be set in one place.
local function loadSiteConfig()
  local res = http.get({ url = CONFIG.site .. "/config.js", timeout = 20 })
  if not res then return nil end
  local body = res.readAll()
  res.close()
  local json = body:match("^window%.CONFIG%s*=%s*(.*);%s*$")
  if not json then return nil end
  return textutils.unserialiseJSON(json)
end

print("reading site config ...")
local siteConfig
for attempt = 1, 10 do
  siteConfig = loadSiteConfig()
  if siteConfig then break end
  print(("  no answer yet (%d/10), retrying ..."):format(attempt))
  sleep(3)
end
CONFIG.api = CONFIG.site
if siteConfig then
  if type(siteConfig.apiUrl) == "string" and siteConfig.apiUrl ~= "" then
    CONFIG.api = (siteConfig.apiUrl:gsub("/+$", ""))
  end
  -- An unset MAP_ORIGIN_* reaches config.js as 0, which is a real
  -- coordinate, so a zero pair is treated as "not configured" and the
  -- value in CONFIG is kept rather than silently offsetting every pin.
  local o = siteConfig.origins and siteConfig.origins.overworld
  if o and (o.x ~= 0 or o.z ~= 0) then
    CONFIG.originX, CONFIG.originZ = o.x, o.z
  end
end
print(("  api %s"):format(CONFIG.api))
print(("  origin %d, %d"):format(CONFIG.originX, CONFIG.originZ))

print("loading manifest ...")
local manifest, mErr
for attempt = 1, 10 do
  manifest, mErr = getJSON(CONFIG.site .. "/ccmap/manifest.json")
  if manifest then break end
  print(("  %s (%d/10), retrying ..."):format(tostring(mErr), attempt))
  sleep(3)
end
if not manifest then error("Could not load ccmap manifest: " .. tostring(mErr), 0) end

local TILE_W  = manifest.tileWidth
local TILE_H  = manifest.tileHeight
local LEVELS  = manifest.levels          -- finest first
local CHROME  = HEX:sub(manifest.chromeIndex + 1, manifest.chromeIndex + 1)
local PIN     = HEX:sub(manifest.pinIndex + 1, manifest.pinIndex + 1)
local PLAYER  = HEX:sub(manifest.playerIndex + 1, manifest.playerIndex + 1)

local CHROME_C = 2 ^ manifest.chromeIndex

-- Every one of the sixteen slots is redefined below, so colours.white and
-- colours.black no longer mean what their names say -- slot 0 here is an
-- olive terrain green. The status bar picks its own pair instead: chrome
-- for the background, and whichever terrain colour came out brightest for
-- the text, which is reliably a near-white on any render.
local TEXT_INDEX, best = 0, -1
for i = 1, manifest.chromeIndex do
  local r, g, b = manifest.palette[i]:match("^#(%x%x)(%x%x)(%x%x)$")
  if r then
    local lum = 0.2126 * tonumber(r, 16) + 0.7152 * tonumber(g, 16)
              + 0.0722 * tonumber(b, 16)
    if lum > best then best, TEXT_INDEX = lum, i - 1 end
  end
end
local TEXT   = HEX:sub(TEXT_INDEX + 1, TEXT_INDEX + 1)
local TEXT_C = 2 ^ TEXT_INDEX

local function applyPalette(list)
  for i, hexColour in ipairs(list) do
    local r, g, b = hexColour:match("^#(%x%x)(%x%x)(%x%x)$")
    if r and i <= 16 then
      mon.setPaletteColour(2 ^ (i - 1),
        tonumber(r, 16) / 255, tonumber(g, 16) / 255, tonumber(b, 16) / 255)
    end
  end
end

-- A screenshot brings its own sixteen colours, so its chrome and text have
-- to be found in that palette rather than the map's. Darkest and brightest
-- is a crude pair but it is the only one guaranteed to contrast.
local function paletteExtremes(list)
  local darkIdx, brightIdx, lo, hi = 0, 0, math.huge, -1
  for i = 1, math.min(16, #list) do
    local r, g, b = list[i]:match("^#(%x%x)(%x%x)(%x%x)$")
    if r then
      local lum = 0.2126 * tonumber(r, 16) + 0.7152 * tonumber(g, 16)
                + 0.0722 * tonumber(b, 16)
      if lum < lo then lo, darkIdx = lum, i - 1 end
      if lum > hi then hi, brightIdx = lum, i - 1 end
    end
  end
  return darkIdx, brightIdx
end

applyPalette(manifest.palette)

-- A monitor whose chunk has reloaded can end up showing a stale frame on
-- the client while the server-side terminal is perfectly up to date --
-- writing to it then changes nothing anybody can see, and the program has
-- no way to tell from inside. ServerMonitor.rebuild() is what makes CC
-- re-send a terminal in full, and setTextScale is the only thing reachable
-- from Lua that reaches it. It returns early when the value is unchanged,
-- though, so re-applying 0.5 over 0.5 does nothing whatsoever: the scale
-- has to be bounced to another value and back.
--
-- Rate limited because each bounce fires its own monitor_resize, which
-- arrives back here through reacquire; without the guard that recurses.
local lastForce = -100

local function forceRefresh()
  if os.clock() - lastForce < 2 then return end
  lastForce = os.clock()
  pcall(function()
    mon.setTextScale(1)
    mon.setTextScale(0.5)
  end)
  applyPalette(manifest.palette)   -- the rebuild resets it
end

--------------------------------------------------------------------------
-- tile cache
--
-- Tiles are held in RAM, never written to disk: computer_space_limit is
-- 1 MB here, which is only about 25 full screens of blit data.
--------------------------------------------------------------------------

local cache, cacheOrder = {}, {}

local function cacheKey(li, tx, ty) return li .. ":" .. tx .. ":" .. ty end

local function cachePut(key, tile)
  if not cache[key] then cacheOrder[#cacheOrder + 1] = key end
  cache[key] = tile
  while #cacheOrder > CONFIG.tileCacheMax do
    local oldest = table.remove(cacheOrder, 1)
    if oldest ~= key then cache[oldest] = nil end
  end
end

local function parseTile(body)
  local lines = {}
  for line in body:gmatch("([^\n]*)\n") do lines[#lines + 1] = line end
  local tile = { text = {}, fg = {}, bg = {} }
  for r = 1, TILE_H do
    local base = (r - 1) * 3
    tile.text[r] = lines[base + 1]
    tile.fg[r]   = lines[base + 2]
    tile.bg[r]   = lines[base + 3]
    if not tile.bg[r] then return nil end
  end
  return tile
end

local blankTile
local function blank()
  if not blankTile then
    blankTile = { text = {}, fg = {}, bg = {} }
    for r = 1, TILE_H do
      blankTile.text[r] = string.rep(" ", TILE_W)
      blankTile.fg[r]   = string.rep(CHROME, TILE_W)
      blankTile.bg[r]   = string.rep(CHROME, TILE_W)
    end
  end
  return blankTile
end

-- Fetch whatever is missing for this frame, several at once. Each
-- http.get runs in its own coroutine under parallel, so the round trips
-- overlap instead of stacking up.
local function fetchTiles(wanted)
  local jobs = {}
  for _, w in ipairs(wanted) do
    if not cache[w.key] then
      jobs[#jobs + 1] = function()
        local url = ("%s/ccmap/%d/%d_%d.cct")
          :format(CONFIG.site, LEVELS[w.li].scale, w.tx, w.ty)
        local res = http.get({ url = url, timeout = 20 })
        if res then
          local body = res.readAll()
          res.close()
          cachePut(w.key, parseTile(body) or blank())
        else
          -- A miss is cached as blank so a hole outside the map, or a
          -- tile that genuinely is not there, is not re-requested every
          -- single frame.
          cachePut(w.key, blank())
        end
      end
    end
  end
  if #jobs > 0 then parallel.waitForAll(table.unpack(jobs)) end
end

--------------------------------------------------------------------------
-- view
--------------------------------------------------------------------------

local cols, rows = mon.getSize()
local BAR = 2                       -- status bar rows at the bottom
local mapRows = rows - BAR

local view = {
  li = CONFIG.startLevel or #LEVELS, -- index into LEVELS; higher = coarser
  cx = 0,                            -- top-left character cell of the view
  cy = 0,
}

local function level() return LEVELS[view.li] end

-- Character-grid size of the map *content* at this level. Deliberately not
-- the tile grid: the encoder pads the last row and column of tiles out
-- with chrome, and centring on the padded grid puts the world off-centre
-- and makes the coordinate readout disagree with the map underneath.
local function levelChars()
  local l = level()
  return math.ceil(l.pixelWidth / 2), math.ceil(l.pixelHeight / 3)
end

local function clampView()
  local lw, lh = levelChars()
  if lw >= cols then
    view.cx = math.max(0, math.min(view.cx, lw - cols))
  else
    view.cx = -math.floor((cols - lw) / 2)   -- map narrower than the screen
  end
  if lh >= mapRows then
    view.cy = math.max(0, math.min(view.cy, lh - mapRows))
  else
    view.cy = -math.floor((mapRows - lh) / 2)
  end
end

-- World <-> subpixel. A subpixel is square and covers `scale` blocks on
-- both axes; a character cell is 2 subpixels wide and 3 tall, which is
-- why the two axes divide differently.
local function worldToCell(x, z)
  local s = level().scale
  local sx = (x - CONFIG.originX) / s
  local sy = (z - CONFIG.originZ) / s
  return math.floor(sx / 2), math.floor(sy / 3)
end

local function cellToWorld(cx, cy)
  local s = level().scale
  return math.floor(CONFIG.originX + (cx * 2 + 1) * s),
         math.floor(CONFIG.originZ + (cy * 3 + 1.5) * s)
end

local function centreOn(x, z)
  local cx, cy = worldToCell(x, z)
  view.cx = cx - math.floor(cols / 2)
  view.cy = cy - math.floor(mapRows / 2)
  clampView()
end

local function centreWorld()
  return cellToWorld(view.cx + math.floor(cols / 2),
                     view.cy + math.floor(mapRows / 2))
end

local function setLevel(li)
  li = math.max(1, math.min(#LEVELS, li))
  if li == view.li then return false end
  local x, z = centreWorld()
  view.li = li
  centreOn(x, z)
  return true
end

--------------------------------------------------------------------------
-- data
--------------------------------------------------------------------------

local pins, players, selected = {}, {}, nil
local pinError, playerError

local function refreshPins()
  local data, err = getJSON(CONFIG.api .. "/screenshots")
  if not data then pinError = err; return false end
  pinError = nil
  local out = {}
  for _, s in ipairs(data) do
    -- Coordinates are not comparable across dimensions, and this map is
    -- the overworld only, so anything else is dropped rather than drawn
    -- at a meaningless place.
    if (s.dimension or "overworld") == "overworld" and s.x and s.z then
      out[#out + 1] = {
        id = s.id,
        filename = s.filename,
        x = math.floor(tonumber(s.x) or 0),
        z = math.floor(tonumber(s.z) or 0),
        caption = (s.caption ~= nil and s.caption ~= "") and tostring(s.caption)
                  or "Untitled",
        who = s.remilia_handle and ("~" .. tostring(s.remilia_handle)) or "milady",
        likes = tonumber(s.likes) or 0,
      }
    end
  end
  pins = out
  return true
end

local function refreshPlayers()
  if not detector then
    -- It may simply not have finished attaching when the computer booted,
    -- in which case players would never appear for the whole session.
    detector = findPeripheral({ "player_detector", "playerDetector" },
                              { "getOnlinePlayers", "getPlayerPos" })
    if not detector then return false end
  end
  local ok, names = pcall(detector.getOnlinePlayers)
  if not ok or type(names) ~= "table" then playerError = "detector unavailable"; return false end
  playerError = nil
  local out = {}
  for _, name in ipairs(names) do
    local gotPos, pos = pcall(detector.getPlayerPos, name)
    if gotPos and type(pos) == "table" and pos.x then
      local dim = tostring(pos.dimension or "minecraft:overworld")
      if dim:find("overworld", 1, true) then
        out[#out + 1] = {
          name = name,
          x = math.floor(pos.x),
          z = math.floor(pos.z),
          y = math.floor(pos.y or 0),
        }
      end
    end
  end
  players = out
  return true
end

--------------------------------------------------------------------------
-- drawing
--------------------------------------------------------------------------

local base = nil   -- composed terrain rows, reused for overlay-only redraws

local function composeBase()
  local wanted, seen = {}, {}
  local ty0 = math.floor(view.cy / TILE_H)
  local ty1 = math.floor((view.cy + mapRows - 1) / TILE_H)
  local tx0 = math.floor(view.cx / TILE_W)
  local tx1 = math.floor((view.cx + cols - 1) / TILE_W)
  local l = level()

  for ty = ty0, ty1 do
    for tx = tx0, tx1 do
      if tx >= 0 and ty >= 0 and tx < l.cols and ty < l.rows then
        local key = cacheKey(view.li, tx, ty)
        if not seen[key] then
          seen[key] = true
          wanted[#wanted + 1] = { key = key, li = view.li, tx = tx, ty = ty }
        end
      end
    end
  end
  fetchTiles(wanted)

  local out = {}
  for r = 0, mapRows - 1 do
    local levelRow = view.cy + r
    local ty = math.floor(levelRow / TILE_H)
    local within = levelRow % TILE_H + 1
    local text, fg, bg = {}, {}, {}
    local x, remaining = view.cx, cols

    while remaining > 0 do
      local tx = math.floor(x / TILE_W)
      local off = x % TILE_W
      local take = math.min(TILE_W - off, remaining)
      local tile
      if tx >= 0 and ty >= 0 and tx < l.cols and ty < l.rows then
        tile = cache[cacheKey(view.li, tx, ty)]
      end
      tile = tile or blank()
      text[#text + 1] = tile.text[within]:sub(off + 1, off + take)
      fg[#fg + 1]     = tile.fg[within]:sub(off + 1, off + take)
      bg[#bg + 1]     = tile.bg[within]:sub(off + 1, off + take)
      x = x + take
      remaining = remaining - take
    end

    out[r + 1] = { table.concat(text), table.concat(fg), table.concat(bg) }
  end
  base = out
end

local function splice(s, pos, piece)
  return s:sub(1, pos - 1) .. piece .. s:sub(pos + #piece)
end

-- A marker fills its whole character cell rather than lighting a single
-- subpixel: one 3x3-pixel dot is invisible at arm's length on a monitor.
local function mark(row, col, colourHex)
  if col < 1 or col > cols then return end
  row[1] = splice(row[1], col, " ")
  row[2] = splice(row[2], col, colourHex)
  row[3] = splice(row[3], col, colourHex)
end

local function label(row, col, text, fgHex, bgHex)
  if col > cols then return end
  if col < 1 then text = text:sub(2 - col); col = 1 end
  if col + #text - 1 > cols then text = text:sub(1, cols - col + 1) end
  if #text == 0 then return end
  row[1] = splice(row[1], col, text)
  row[2] = splice(row[2], col, string.rep(fgHex, #text))
  row[3] = splice(row[3], col, string.rep(bgHex, #text))
end

--------------------------------------------------------------------------
-- screenshot viewer
--
-- The backend re-encodes an upload into the same blit format the terrain
-- uses (GET /cct/:name), generated on first request and cached on the
-- volume. It carries its own sixteen colours, because a palette fitted to
-- terrain renders a sunset as mud -- so opening one swaps the monitor
-- palette and closing it swaps back. The two are never on screen at once,
-- so nothing is given up by doing that.
--------------------------------------------------------------------------

local viewing = nil

local function parseImage(body)
  local lines = {}
  for line in body:gmatch("([^\n]*)\n") do lines[#lines + 1] = line end

  local w, h = (lines[1] or ""):match("^CCI1 (%d+) (%d+)$")
  if not w then return nil end
  w, h = tonumber(w), tonumber(h)

  local palette = {}
  for hexColour in (lines[2] or ""):gmatch("#%x%x%x%x%x%x") do
    palette[#palette + 1] = hexColour
  end
  if #palette < 16 then return nil end

  local img = { cols = w, rows = h, palette = palette, text = {}, fg = {}, bg = {} }
  for r = 1, h do
    local base = 2 + (r - 1) * 3
    img.text[r], img.fg[r], img.bg[r] = lines[base + 1], lines[base + 2], lines[base + 3]
    if not img.bg[r] then return nil end
  end
  return img
end

local function drawImage()
  local img = viewing
  local darkIdx, brightIdx = paletteExtremes(img.palette)
  local darkC, brightC = 2 ^ darkIdx, 2 ^ brightIdx

  applyPalette(img.palette)

  mon.setBackgroundColour(darkC)
  for r = 1, rows do
    mon.setCursorPos(1, r)
    mon.write(string.rep(" ", cols))
  end

  -- Centred, since the aspect ratio almost never matches the monitor.
  local ox = math.max(0, math.floor((cols - img.cols) / 2))
  local oy = math.max(0, math.floor((mapRows - img.rows) / 2))
  for r = 1, math.min(img.rows, mapRows) do
    mon.setCursorPos(ox + 1, oy + r)
    mon.blit(img.text[r], img.fg[r], img.bg[r])
  end

  local shot = img.shot
  mon.setBackgroundColour(darkC)
  mon.setTextColour(brightC)
  mon.setCursorPos(1, mapRows + 1)
  mon.write((("%s  (%d, %d)  by %s  %d likes"):format(
    shot.caption, shot.x, shot.z, shot.who, shot.likes)):sub(1, cols))
  mon.setCursorPos(1, mapRows + 2)
  mon.write(("right click anywhere to go back"):sub(1, cols))
end

local function closeShot()
  viewing = nil
  applyPalette(manifest.palette)
end

--------------------------------------------------------------------------
-- drawing
--------------------------------------------------------------------------

local buttons = {}

local function drawBar()
  local x, z = centreWorld()
  local l = level()

  mon.setBackgroundColour(CHROME_C)
  mon.setTextColour(TEXT_C)
  for r = mapRows + 1, rows do
    mon.setCursorPos(1, r)
    mon.write(string.rep(" ", cols))
  end

  -- Laid out from the right edge and measured from the labels, so
  -- renaming a button cannot shove its neighbours off the bar.
  local labels = { { " - ", "out" }, { " + ", "in" }, { " reset ", "fit" } }
  local width = -1
  for _, b in ipairs(labels) do width = width + #b[1] + 1 end
  local at = cols - width + 1

  local left = ("X %d  Z %d   1px=%db   pins %d   online %d")
    :format(x, z, l.scale, #pins, #players)
  mon.setCursorPos(1, mapRows + 1)
  mon.write(left:sub(1, math.max(0, at - 2)))

  buttons = {}
  for _, b in ipairs(labels) do
    mon.setCursorPos(at, mapRows + 1)
    mon.setBackgroundColour(TEXT_C)
    mon.setTextColour(CHROME_C)
    mon.write(b[1])
    mon.setBackgroundColour(CHROME_C)
    mon.setTextColour(TEXT_C)
    buttons[#buttons + 1] = { c0 = at, c1 = at + #b[1] - 1, action = b[2] }
    at = at + #b[1] + 1
  end

  mon.setCursorPos(1, mapRows + 2)
  local status
  if selected then
    status = ("%s  (%d, %d) by %s  %d likes")
      :format(selected.caption, selected.x, selected.z, selected.who, selected.likes)
  elseif pinError then
    status = "pins unavailable: " .. tostring(pinError)
  elseif not detector then
    status = "no Player Detector attached - terrain and pins only"
  elseif playerError then
    status = "players unavailable: " .. tostring(playerError)
  else
    status = "right click the map to move or right click a pin to view it"
  end
  mon.write(status:sub(1, cols))
end

local function draw(recompose)
  if recompose or not base then composeBase() end

  -- Copy the composed rows before splicing, so the terrain does not have
  -- to be rebuilt every time a player moves two blocks.
  local frame = {}
  for r = 1, mapRows do
    local b = base[r]
    frame[r] = { b[1], b[2], b[3] }
  end

  for _, pin in ipairs(pins) do
    local cx, cy = worldToCell(pin.x, pin.z)
    local col, row = cx - view.cx + 1, cy - view.cy + 1
    if row >= 1 and row <= mapRows then
      mark(frame[row], col, PIN)
    end
  end

  for _, p in ipairs(players) do
    local cx, cy = worldToCell(p.x, p.z)
    local col, row = cx - view.cx + 1, cy - view.cy + 1
    if row >= 1 and row <= mapRows then
      mark(frame[row], col, PLAYER)
      if CONFIG.showPlayerNames then
        label(frame[row], col + 2, p.name:sub(1, 12), PLAYER, CHROME)
      end
    end
  end

  -- #LEVELS is the coarsest entry, so this is the fully zoomed out view.
  if view.li == #LEVELS and mapRows >= 2 then
    label(frame[2], 3, CONFIG.title, TEXT, CHROME)
    label(frame[2], 3 + #CONFIG.title + 1, CONFIG.titleTag, PIN, CHROME)
  end

  for r = 1, mapRows do
    mon.setCursorPos(1, r)
    mon.blit(frame[r][1], frame[r][2], frame[r][3])
  end
  drawBar()
end

-- Asks for exactly the character grid this monitor has, so the backend
-- resizes once per monitor size and caches that. A first open pays for the
-- encode (~100 ms of it, plus the download); every open after is a file
-- read on the volume.
local function openShot(pin)
  if not pin.filename then
    selected = pin
    draw(false)
    return
  end

  mon.setBackgroundColour(CHROME_C)
  mon.setTextColour(TEXT_C)
  mon.setCursorPos(1, mapRows + 2)
  mon.write((("loading %s ..."):format(pin.caption)):sub(1, cols)
            .. string.rep(" ", math.max(0, cols - #pin.caption - 12)))

  local url = ("%s/cct/%s?cols=%d&rows=%d")
    :format(CONFIG.api, pin.filename, cols, mapRows)
  local res = http.get({ url = url, timeout = 30 })

  local img
  if res then
    local body = res.readAll()
    res.close()
    img = parseImage(body)
  end

  if not img then
    selected = pin
    draw(false)
    mon.setCursorPos(1, mapRows + 2)
    mon.write(("could not load that screenshot"):sub(1, cols)
              .. string.rep(" ", math.max(0, cols - 30)))
    return
  end

  img.shot = pin
  viewing = img
  drawImage()
end

--------------------------------------------------------------------------
-- input
--------------------------------------------------------------------------

local function pinAt(col, row)
  local best, bestD
  for _, pin in ipairs(pins) do
    local cx, cy = worldToCell(pin.x, pin.z)
    local dc, dr = (cx - view.cx + 1) - col, (cy - view.cy + 1) - row
    local d = dc * dc + dr * dr
    if d <= 9 and (not bestD or d < bestD) then best, bestD = pin, d end
  end
  return best
end

local function touch(col, row)
  if row > mapRows then
    for _, b in ipairs(buttons) do
      if col >= b.c0 and col <= b.c1 then
        if b.action == "in"  then return setLevel(view.li - 1) end
        if b.action == "out" then return setLevel(view.li + 1) end
        if b.action == "fit" then
          view.li = #LEVELS
          centreOn(CONFIG.originX + manifest.sourceWidth / 2,
                   CONFIG.originZ + manifest.sourceHeight / 2)
          return true
        end
      end
    end
    return false
  end

  local hit = pinAt(col, row)
  if hit then
    selected = hit
    openShot(hit)
    return false          -- openShot has already repainted
  end

  selected = nil
  local x, z = cellToWorld(view.cx + col - 1, view.cy + row - 1)
  centreOn(x, z)
  return true
end

--------------------------------------------------------------------------
-- main
--------------------------------------------------------------------------

print("loading pins ...")
refreshPins()
refreshPlayers()

view.li = CONFIG.startLevel or #LEVELS
centreOn(CONFIG.originX + manifest.sourceWidth / 2,
         CONFIG.originZ + manifest.sourceHeight / 2)
forceRefresh()
draw(true)

print(("map.lua running: %dx%d chars, %d levels, %d pins")
  :format(cols, rows, #LEVELS, #pins))
print("Ctrl+T to stop.")

-- A monitor in a different chunk from the computer unloads on its own,
-- and afterwards every call on the old wrapper throws. Picking up a fresh
-- one is the difference between the map coming back and the program dying
-- the first time somebody walks away.
local function reacquire()
  local found = peripheral.find("monitor")
  if not found or not found.setPaletteColour then return false end
  mon = found
  forceRefresh()
  local ok = pcall(function()
    mon.setTextScale(0.5)
    applyPalette(manifest.palette)
    cols, rows = mon.getSize()
  end)
  if not ok then return false end
  mapRows = rows - BAR
  viewing = nil          -- its encoding was cut for the old grid
  clampView()
  if not detector then
    detector = findPeripheral({ "player_detector", "playerDetector" },
                              { "getOnlinePlayers", "getPlayerPos" })
  end
  return true
end

-- Re-forming does not always end with a resize event -- a monitor can
-- come back the same size it left and simply have lost its palette. One
-- read per refresh is cheap enough to check every time, where re-applying
-- all sixteen blindly would push a full screen of monitor traffic on
-- every tick.
local function ensurePalette()
  if viewing then return end          -- the image's palette is meant to differ
  local ok, red = pcall(mon.getPaletteColour, 1)   -- colour 1 is palette slot 0
  if not ok or type(red) ~= "number" then return end
  local hex = manifest.palette[1]:match("^#(%x%x)")
  if not hex then return end
  if math.abs(red - tonumber(hex, 16) / 255) > 0.01 then
    applyPalette(manifest.palette)
  end
end

local playerTimer = os.startTimer(CONFIG.playerRefresh)
local pinTimer    = os.startTimer(CONFIG.pinRefresh)

local function handleEvent(ev)
    local name = ev[1]

    if name == "monitor_touch" then
      if viewing then
        closeShot()
        draw(false)
      else
        local moved = touch(ev[3], ev[4])
        if not viewing then draw(moved) end
      end

    elseif name == "timer" and ev[2] == playerTimer then
      refreshPlayers()
      ensurePalette()
      if not viewing then draw(false) end
      playerTimer = os.startTimer(CONFIG.playerRefresh)

    elseif name == "timer" and ev[2] == pinTimer then
      refreshPins()
      if not viewing then draw(false) end
      pinTimer = os.startTimer(CONFIG.pinRefresh)

    elseif name == "key" and viewing then
      if ev[2] == keys.q then error("quit", 0) end
      closeShot()
      draw(false)

    elseif name == "key" then
      local key, moved = ev[2], false
      local step = math.floor(cols / 4)
      if     key == keys.left  then view.cx = view.cx - step; clampView(); moved = true
      elseif key == keys.right then view.cx = view.cx + step; clampView(); moved = true
      elseif key == keys.up    then view.cy = view.cy - step; clampView(); moved = true
      elseif key == keys.down  then view.cy = view.cy + step; clampView(); moved = true
      elseif key == keys.equals or key == keys.numPadAdd      then moved = setLevel(view.li - 1)
      elseif key == keys.minus  or key == keys.numPadSubtract then moved = setLevel(view.li + 1)
      elseif key == keys.q then error("quit", 0)
      end
      if moved then draw(true) end

    elseif name == "monitor_resize" then
      -- This is what a multiblock monitor fires as it re-forms, block by
      -- block, after its chunk comes back. It returns on CC's stock
      -- sixteen colours and default text scale, so re-reading the size
      -- alone would redraw the map through the wrong palette entirely --
      -- which looks like the screens have come unlinked from the
      -- computer. reacquire puts the scale, the palette and the size
      -- back together.
      if reacquire() then draw(true) end

    elseif name == "peripheral" or name == "peripheral_detach" then
      -- Something attached or went away. If it was the monitor coming
      -- back from a chunk reload, this is what picks it up again.
      if reacquire() then draw(true) end
    end
end

local ok, err = pcall(function()
  while true do
    local ev = { os.pullEvent() }
    local handled, failure = pcall(handleEvent, ev)
    if not handled then
      if tostring(failure):find("quit", 1, true) then error("quit", 0) end
      -- Nearly always a stale peripheral wrapper after its chunk came
      -- back. Re-attach and carry on rather than dropping the map.
      print("recovering: " .. tostring(failure))
      if reacquire() then
        pcall(draw, true)
      else
        sleep(2)
      end
    end
  end
end)

-- Leave the monitor as it was found; a redefined palette otherwise
-- persists and makes every other program on it look wrong. Wrapped
-- because the usual reason for getting here is the monitor having gone.
pcall(function()
  mon.setBackgroundColour(colours.black)
  mon.setTextColour(colours.white)
  for i = 0, 15 do mon.setPaletteColour(2 ^ i, term.nativePaletteColour(2 ^ i)) end
  mon.clear()
  mon.setCursorPos(1, 1)
end)

if not ok and err ~= "quit" then error(err, 0) end
