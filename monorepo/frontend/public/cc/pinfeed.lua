--[[
  pinfeed.lua -- announces new map pins from the Miladycraft map site

  Peripherals: chatBox (required), monitor (optional).

  The map backend already exposes GET /screenshots as JSON, and CC:Tweaked
  on this server has http.enabled = true with a blanket allow rule, so a
  computer at spawn can poll the site and tell everyone in chat when a
  screenshot gets pinned. Nothing new has to be built on the web side.

  The one rule that matters: the http config denies "$private", so this
  must use the site's public origin. A LAN or localhost address will be
  refused by CC before the request leaves.

  Response shape (from backend/server.js):
    { id, filename, x, z, caption, created_at, taken_at,
      dimension, remilia_handle, likes, liked }
  newest first.
]]

local CONFIG = {
  -- Public origin of the map site, no trailing slash. Both live origins
  -- work; pick the one you want players to see in the chat link.
  site = "https://miladycraftmap-production.up.railway.app",

  pollSeconds = 60,
  prefix      = "MAP",
  bracketColor = "&b",

  -- Most pins announced in one poll. A backfill or an upload spree
  -- should not dump forty lines into chat.
  maxPerPoll  = 5,

  stateFile = "/pinfeed.state",
  monitorRecent = 8,
}

--------------------------------------------------------------------------
-- peripherals and preflight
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

local chat    = findPeripheral({ "chat_box", "chatBox" }, { "sendMessage" })
local monitor = peripheral.find("monitor")

if not chat then error("No Chat Box attached", 0) end
if not http then error("HTTP is disabled in the CC:Tweaked config", 0) end
if CONFIG.site:find("REPLACE%-ME") then
  error("Set CONFIG.site to the map site's public origin first.", 0)
end

if monitor then
  monitor.setTextScale(0.5)
  monitor.setBackgroundColour(colours.black)
  monitor.clear()
end

local DIMENSION_NAMES = {
  overworld = "the Overworld",
  nether    = "the Nether",
  ["end"]   = "the End",
}

--------------------------------------------------------------------------
-- state
--------------------------------------------------------------------------

local function loadLastId()
  if not fs.exists(CONFIG.stateFile) then return nil end
  local f = fs.open(CONFIG.stateFile, "r")
  if not f then return nil end
  local id = tonumber(f.readAll())
  f.close()
  return id
end

local function saveLastId(id)
  local f = fs.open(CONFIG.stateFile, "w")
  if not f then return end
  f.write(tostring(id))
  f.close()
end

--------------------------------------------------------------------------
-- fetch
--------------------------------------------------------------------------

-- /screenshots is served by the backend, not by the site that serves the
-- page, so the address is discovered from the frontend's own /config.js
-- exactly as the browser does it.
local API = CONFIG.site
do
  local res = http.get({ url = CONFIG.site .. "/config.js", timeout = 20 })
  if res then
    local body = res.readAll()
    res.close()
    local json = body:match("^window%.CONFIG%s*=%s*(.*);%s*$")
    local cfg = json and textutils.unserialiseJSON(json)
    if cfg and type(cfg.apiUrl) == "string" and cfg.apiUrl ~= "" then
      API = (cfg.apiUrl:gsub("/+$", ""))
    end
  end
end

local function fetch()
  local res, err = http.get({
    url = API .. "/screenshots",
    headers = { ["Accept"] = "application/json" },
    timeout = 15,
  })

  if not res then return nil, tostring(err) end

  local code = res.getResponseCode()
  local body = res.readAll()
  res.close()

  if code ~= 200 then
    return nil, ("HTTP %d"):format(code)
  end

  -- CC:Tweaked maps JSON null to nil by default, so absent captions and
  -- handles simply come back missing rather than as a sentinel.
  local data = textutils.unserialiseJSON(body)
  if type(data) ~= "table" then
    return nil, "response was not JSON"
  end
  return data
end

--------------------------------------------------------------------------
-- chat
--------------------------------------------------------------------------

local function send(fn, ...)
  local args = { ... }
  for _ = 1, 6 do
    if fn(table.unpack(args)) then return true end
    sleep(0.5)
  end
  return false
end

-- JSON numbers arrive as Lua doubles. %d on a non-integral double is an
-- error on newer Lua, and the site's x/z are whole blocks anyway, so
-- everything coming off the wire is floored before it is formatted.
local function coord(v)
  return math.floor(tonumber(v) or 0)
end

local function describe(shot)
  local who = shot.remilia_handle and ("~" .. tostring(shot.remilia_handle)) or "milady"
  local where = DIMENSION_NAMES[shot.dimension] or "the Overworld"
  local caption = shot.caption
  if caption == nil or caption == "" then
    caption = "Untitled"
  else
    caption = tostring(caption)
  end
  return who, where, caption
end

-- A formatted component rather than a plain string, so the coordinates
-- read as one clickable link straight to the map.
local function announce(shot)
  local who, where, caption = describe(shot)

  local line = {
    { text = "New pin ", color = "gray" },
    { text = caption, color = "aqua" },
    { text = " at ", color = "gray" },
    {
      text = ("(%d, %d)"):format(coord(shot.x), coord(shot.z)),
      color = "white",
      underlined = true,
      clickEvent = { action = "open_url", value = CONFIG.site },
      hoverEvent = {
        action = "show_text",
        contents = { text = "Open the Miladycraft map", color = "aqua" },
      },
    },
    { text = " in " .. where .. " by ", color = "gray" },
    { text = who, color = "light_purple" },
  }

  return send(chat.sendFormattedMessage,
    textutils.serialiseJSON(line), CONFIG.prefix, "[]", CONFIG.bracketColor)
end

local function tell(player, text)
  return send(chat.sendMessageToPlayer, text, player, CONFIG.prefix, "[]",
              CONFIG.bracketColor)
end

--------------------------------------------------------------------------
-- monitor
--------------------------------------------------------------------------

local latest = {}

local function draw()
  if not monitor then return end
  local w, h = monitor.getSize()
  monitor.setBackgroundColour(colours.black)
  monitor.clear()
  monitor.setCursorPos(1, 1)
  monitor.setTextColour(colours.white)
  monitor.write("MILADYCRAFT MAP")
  monitor.setCursorPos(1, 2)
  monitor.setTextColour(colours.grey)
  monitor.write(("%d pins"):format(#latest))

  local rows = math.min(CONFIG.monitorRecent, h - 4, #latest)
  for i = 1, rows do
    local shot = latest[i]
    local who, _, caption = describe(shot)
    monitor.setCursorPos(1, 3 + i)
    monitor.setTextColour(colours.lightBlue)
    local text = ("%-22s %6d %6d  %s"):format(
      caption:sub(1, 22), coord(shot.x), coord(shot.z), who)
    monitor.write(text:sub(1, w))
  end
end

--------------------------------------------------------------------------
-- loops
--------------------------------------------------------------------------

local lastId = loadLastId()

local function poll()
  while true do
    local data, err = fetch()

    if data then
      latest = data

      -- Rows arrive newest first. Anything above the high-water mark is
      -- new; announce oldest-first so chat reads in posting order.
      local fresh = {}
      for _, shot in ipairs(data) do
        local id = tonumber(shot.id)
        if id and (not lastId or id > lastId) then
          fresh[#fresh + 1] = shot
        end
      end

      local highest = lastId
      for _, shot in ipairs(data) do
        local id = tonumber(shot.id)
        if id and (not highest or id > highest) then highest = id end
      end

      if lastId == nil then
        -- First run: take a baseline instead of replaying the whole
        -- back catalogue into chat.
        print(("Baseline set at id %s (%d pins)."):format(
          tostring(highest), #data))
      else
        local shown = 0
        for i = #fresh, 1, -1 do
          if shown >= CONFIG.maxPerPoll then
            send(chat.sendMessage,
              ("&7... and %d more new pins."):format(#fresh - shown),
              CONFIG.prefix, "[]", CONFIG.bracketColor)
            break
          end
          announce(fresh[i])
          shown = shown + 1
        end
      end

      if highest and highest ~= lastId then
        lastId = highest
        saveLastId(lastId)
      end

      draw()
    else
      print("poll failed: " .. tostring(err))
    end

    sleep(CONFIG.pollSeconds)
  end
end

-- "$pins" in chat replies privately with the most recent handful, so
-- someone joining late can catch up without opening a browser.
local function commands()
  while true do
    local _, player, message = os.pullEvent("chat")
    if message:match("^%$?[Pp][Ii][Nn][Ss]%s*$") then
      if #latest == 0 then
        tell(player, "&7No pins loaded yet.")
      else
        tell(player, ("&7Latest of &f%d&7 pins on the map:"):format(#latest))
        for i = 1, math.min(5, #latest) do
          local shot = latest[i]
          local who, where, caption = describe(shot)
          tell(player, ("&f%s&7 at &b%d, %d&7 in %s by &d%s"):format(
            caption, coord(shot.x), coord(shot.z), where, who))
        end
        tell(player, "&7" .. CONFIG.site)
      end
    end
  end
end

print("pinfeed.lua running against " .. CONFIG.site)
print("Ctrl+T to stop.")

parallel.waitForAny(poll, commands)
