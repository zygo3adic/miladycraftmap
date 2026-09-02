--[[
  survey.lua -- public prospecting kiosk

  Peripherals: geoScanner (required), chatBox (required),
  playerDetector (optional but recommended).

  Put the computer, a Geo Scanner and a Chat Box wherever mining crews
  set out from. A player standing nearby says:

      $survey            -- ores within the default radius
      $survey 12         -- ores within 12 blocks
      $survey chunk      -- full block census of this chunk

  and gets a private breakdown with the offset to the nearest vein.

  The Player Detector is used only to check the asker is actually at the
  kiosk. Without it the scanner would answer anyone on the server, which
  turns a shared tool into a remote x-ray for whoever knows the command.
  That check is the whole reason this is safe to leave public.
]]

local CONFIG = {
  prefix       = "SURVEY",
  bracketColor = "&6",

  defaultRadius = 8,
  maxRadius     = 16,   -- the block scanner refuses beyond this
  useRange      = 6,    -- how close a player must stand, in blocks
  cooldown      = 20,   -- seconds between scans per player
  topResults    = 8,

  -- Anything matching these is reported. Ore-suffixed ids cover
  -- vanilla, Mekanism, Powah and the rest without listing them.
  extras = {
    ["minecraft:ancient_debris"] = true,
    ["minecraft:amethyst_cluster"] = true,
    ["minecraft:glowstone"] = true,
    ["minecraft:budding_amethyst"] = true,
  },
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

local scanner  = findPeripheral({ "geo_scanner", "geoScanner" },
                               { "scan", "chunkAnalyze" })
local chat     = findPeripheral({ "chat_box", "chatBox" }, { "sendMessage" })
local detector = findPeripheral({ "player_detector", "playerDetector" },
                               { "getOnlinePlayers", "isPlayerInRange" })

if not scanner then error("No Geo Scanner attached", 0) end
if not chat    then error("No Chat Box attached", 0) end

if not detector then
  print("WARNING: no Player Detector. Proximity checking is off, so this")
  print("kiosk will answer anyone on the server.")
end

--------------------------------------------------------------------------
-- helpers
--------------------------------------------------------------------------

local function send(fn, ...)
  local args = { ... }
  for _ = 1, 6 do
    if fn(table.unpack(args)) then return true end
    sleep(0.5)
  end
  return false
end

local function tell(player, text)
  return send(chat.sendMessageToPlayer, text, player, CONFIG.prefix, "<>",
              CONFIG.bracketColor)
end

local function isOre(name)
  if not name then return false end
  if CONFIG.extras[name] then return true end
  return name:find("_ore", 1, true) ~= nil
      or name:find("_ores", 1, true) ~= nil
end

local function pretty(name)
  local path = name:match(":(.+)$") or name
  path = path:gsub("_", " ")
  return (path:gsub("^%l", string.upper))
end

local function nearby(player)
  if not detector then return true end
  local ok, inRange = pcall(detector.isPlayerInRange, CONFIG.useRange, player)
  return ok and inRange == true
end

--------------------------------------------------------------------------
-- scanning
--------------------------------------------------------------------------

local lastScan = {}   -- player -> epoch seconds

local function cooldownLeft(player)
  local now = os.epoch("utc") / 1000
  local last = lastScan[player]
  if not last then return 0 end
  local left = CONFIG.cooldown - (now - last)
  return left > 0 and left or 0
end

-- The scanner has its own hardware cooldown on top of the per-player one.
local function scannerBusy()
  local ok, ms = pcall(scanner.getScanCooldown)
  if not ok then return 0 end
  return (tonumber(ms) or 0) / 1000
end

local function doRadius(player, radius)
  local blocks, err = scanner.scan(radius)
  if type(blocks) ~= "table" then
    return tell(player, "&cScan failed: " .. tostring(err or blocks))
  end

  local counts, nearest = {}, {}
  for _, b in ipairs(blocks) do
    if isOre(b.name) then
      counts[b.name] = (counts[b.name] or 0) + 1
      -- Coordinates come back relative to the scanner, which is exactly
      -- what a player standing at it wants to hear.
      local d = math.abs(b.x) + math.abs(b.y) + math.abs(b.z)
      local best = nearest[b.name]
      if not best or d < best.d then
        nearest[b.name] = { d = d, x = b.x, y = b.y, z = b.z }
      end
    end
  end

  local ranked = {}
  for name, n in pairs(counts) do ranked[#ranked + 1] = { name = name, n = n } end
  table.sort(ranked, function(a, b) return a.n > b.n end)

  if #ranked == 0 then
    return tell(player, ("&7Nothing worth digging within %d blocks."):format(radius))
  end

  tell(player, ("&7Within &f%d&7 blocks:"):format(radius))
  for i = 1, math.min(CONFIG.topResults, #ranked) do
    local row = ranked[i]
    local n = nearest[row.name]
    tell(player, ("&e%-18s &fx%-4d &7nearest &b%+d %+d %+d"):format(
      pretty(row.name), row.n, n.x, n.y, n.z))
  end
  if #ranked > CONFIG.topResults then
    tell(player, ("&7... and %d other kinds."):format(#ranked - CONFIG.topResults))
  end
end

local function doChunk(player)
  local data, err = scanner.chunkAnalyze()
  if type(data) ~= "table" then
    return tell(player, "&cChunk analysis failed: " .. tostring(err or data))
  end

  -- AP has returned this both as name -> count and as a list of
  -- { name = , count = } across versions; fold either into one table.
  local counts = {}
  local isList = data[1] ~= nil
  if isList then
    for _, entry in ipairs(data) do
      if entry.name then
        counts[entry.name] = (counts[entry.name] or 0) + (entry.count or entry.amount or 1)
      end
    end
  else
    for name, n in pairs(data) do counts[name] = n end
  end

  local ranked = {}
  for name, n in pairs(counts) do
    if isOre(name) then ranked[#ranked + 1] = { name = name, n = n } end
  end
  table.sort(ranked, function(a, b) return a.n > b.n end)

  if #ranked == 0 then
    return tell(player, "&7This chunk has no ore left in it.")
  end

  tell(player, "&7Whole-chunk census:")
  for i = 1, math.min(CONFIG.topResults, #ranked) do
    tell(player, ("&e%-18s &fx%d"):format(pretty(ranked[i].name), ranked[i].n))
  end
end

--------------------------------------------------------------------------
-- main loop
--------------------------------------------------------------------------

print("survey.lua running. Ctrl+T to stop.")

while true do
  local _, player, message = os.pullEvent("chat")
  local body = message:match("^%$?[Ss][Uu][Rr][Vv][Ee][Yy]%s*(.*)$")

  if body then
    local ok, err = pcall(function()
      if not nearby(player) then
        return tell(player, ("&cStand within %d blocks of the survey post.")
          :format(CONFIG.useRange))
      end

      local wait = math.max(cooldownLeft(player), scannerBusy())
      if wait > 0 then
        return tell(player, ("&cScanner recharging - %d seconds.")
          :format(math.ceil(wait)))
      end

      lastScan[player] = os.epoch("utc") / 1000

      local arg = body:match("^(%S+)")
      if arg and arg:lower() == "chunk" then
        doChunk(player)
      else
        local radius = tonumber(arg) or CONFIG.defaultRadius
        radius = math.floor(math.max(1, math.min(CONFIG.maxRadius, radius)))
        doRadius(player, radius)
      end
    end)

    if not ok then
      print("error: " .. tostring(err))
      tell(player, "&cThe scanner refused that. Try a smaller radius.")
    end
  end
end
