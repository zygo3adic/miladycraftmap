--[[
  shop.lua -- public ME storefront for Miladycraft SMP

  Peripherals: meBridge (required), chatBox (required), and an inventory
  to export into (barrel/chest on the same wired network).

  Players talk to it in chat. Prefixing a message with $ makes Advanced
  Peripherals hide it from everyone else, so orders do not spam chat:

      $shop help
      $shop list iron
      $shop stock iron_ingot
      $shop order 32 iron_ingot

  The ME system is read through the ME Bridge, so this is exactly as
  generous as the network it is plugged into. CONFIG.catalogue restricts
  what may be taken; openCatalogue = true sells anything the network
  holds, which on a shared server is almost never what you want.
]]

local CONFIG = {
  -- Peripheral name of the chest/barrel orders are dropped into, as it
  -- appears on the wired network (the modem prints it when attached,
  -- e.g. "minecraft:barrel_0"). nil = auto-detect the one inventory.
  output       = nil,

  prefix       = "SHOP",
  bracketColor = "&d",

  maxPerOrder  = 64,   -- items per single order
  cooldown     = 30,   -- seconds a player must wait between orders
  listLimit    = 8,    -- search results shown before truncating
  cacheTtl     = 30,   -- seconds an ME item listing is reused for

  -- Autocraft when stock is short and a pattern exists. Schedules the
  -- craft and tells the player to come back; it does not block.
  allowCraft   = true,

  openCatalogue = false,
  catalogue = {
    ["minecraft:iron_ingot"]    = true,
    ["minecraft:gold_ingot"]    = true,
    ["minecraft:copper_ingot"]  = true,
    ["minecraft:redstone"]      = true,
    ["minecraft:glass"]         = true,
    ["minecraft:torch"]         = true,
    ["minecraft:cobblestone"]   = true,
    ["minecraft:oak_planks"]    = true,
    ["mekanism:steel_ingot"]    = true,
  },

  logFile = "/shop.log",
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

local me   = findPeripheral({ "me_bridge", "meBridge" },
                           { "listItems", "exportItemToPeripheral" })
local chat = findPeripheral({ "chat_box", "chatBox" }, { "sendMessage" })

if not me   then error("No ME Bridge attached", 0) end
if not chat then error("No Chat Box attached", 0) end

local function findOutput()
  if CONFIG.output then return CONFIG.output end
  for _, name in ipairs(peripheral.getNames()) do
    if peripheral.hasType(name, "inventory") then return name end
  end
  return nil
end

local output = findOutput()
if not output then
  error("No output inventory found. Attach a barrel to the wired network " ..
        "or set CONFIG.output.", 0)
end

--------------------------------------------------------------------------
-- chat helpers
--
-- sendMessage has an internal cooldown and answers false plus a reason
-- rather than throwing, so every send retries instead of silently
-- dropping a player's reply.
--------------------------------------------------------------------------

local function send(fn, ...)
  local args = { ... }
  for _ = 1, 6 do
    local ok = fn(table.unpack(args))
    if ok then return true end
    sleep(0.5)
  end
  return false
end

local function tell(player, text)
  return send(chat.sendMessageToPlayer, text, player, CONFIG.prefix, "()",
              CONFIG.bracketColor)
end

local function announce(text)
  return send(chat.sendMessage, text, CONFIG.prefix, "()", CONFIG.bracketColor)
end

local function log(line)
  local f = fs.open(CONFIG.logFile, "a")
  if not f then return end
  f.writeLine(("[%s] %s"):format(os.date("%Y-%m-%d %H:%M:%S"), line))
  f.close()
end

--------------------------------------------------------------------------
-- ME access
--
-- listItems() over a large network is expensive and this server runs
-- computer_threads = 1, so the listing is cached and shared by every
-- request that lands inside the TTL.
--------------------------------------------------------------------------

local cache, cacheAt = nil, 0

local function items()
  local now = os.epoch("utc") / 1000
  if cache and (now - cacheAt) < CONFIG.cacheTtl then return cache end
  local ok, list = pcall(me.listItems)
  if not ok or type(list) ~= "table" then return cache or {} end
  cache, cacheAt = list, now
  return cache
end

-- AP has moved between `amount` and `count` across versions; accept both
-- rather than reporting every item as out of stock after an update.
local function amountOf(entry)
  return entry and (entry.amount or entry.count or 0) or 0
end

local function sellable(name)
  if CONFIG.openCatalogue then return true end
  return CONFIG.catalogue[name] == true
end

-- Resolve a typed query to a single item id. An id containing a colon is
-- taken literally; anything else matches the path half of the id and the
-- display name.
local function resolve(query)
  query = query:lower()
  local matches = {}

  if query:find(":", 1, true) then
    for _, entry in ipairs(items()) do
      if entry.name and entry.name:lower() == query and sellable(entry.name) then
        return entry
      end
    end
    return nil, {}
  end

  local exact
  for _, entry in ipairs(items()) do
    local name = entry.name
    if name and sellable(name) then
      local path    = (name:match(":(.+)$") or name):lower()
      local display = (entry.displayName or ""):lower()
      if path == query then
        exact = exact or entry
      elseif path:find(query, 1, true) or display:find(query, 1, true) then
        matches[#matches + 1] = entry
      end
    end
  end

  if exact then return exact end
  if #matches == 1 then return matches[1] end
  return nil, matches
end

--------------------------------------------------------------------------
-- commands
--------------------------------------------------------------------------

local lastOrder = {}   -- player -> epoch seconds

local function cmdHelp(player)
  tell(player, "&f$shop list <text>&7 - search the catalogue")
  tell(player, "&f$shop stock <item>&7 - how many are in the system")
  tell(player, "&f$shop order <n> <item>&7 - take up to " ..
       CONFIG.maxPerOrder .. ", delivered to the drop-off")
end

local function cmdList(player, query)
  if not query or query == "" then
    if CONFIG.openCatalogue then
      return tell(player, "&7Everything in the network is available. " ..
                          "Search with &f$shop list <text>&7.")
    end
    local names = {}
    for name in pairs(CONFIG.catalogue) do names[#names + 1] = name end
    table.sort(names)

    -- chatBoxMessageSize is 1024 on this server and a long catalogue
    -- would blow past it, so send it a line at a time.
    tell(player, "&7Stocked:")
    local line = {}
    for i = 1, #names do
      line[#line + 1] = names[i]
      if #line == 6 or i == #names then
        tell(player, "&f" .. table.concat(line, "&7, &f"))
        line = {}
      end
    end
    return true
  end

  local entry, matches = resolve(query)
  if entry then matches = { entry } end
  if #matches == 0 then
    return tell(player, "&cNothing in the catalogue matches '" .. query .. "'.")
  end

  local shown = math.min(#matches, CONFIG.listLimit)
  for i = 1, shown do
    local m = matches[i]
    tell(player, ("&f%s &7(%s) x&b%d"):format(
      m.displayName or m.name, m.name, amountOf(m)))
  end
  if #matches > shown then
    tell(player, ("&7... and %d more. Narrow the search."):format(#matches - shown))
  end
end

local function cmdStock(player, query)
  if not query or query == "" then return cmdHelp(player) end
  local entry, matches = resolve(query)
  if not entry then
    if #matches > 1 then
      return tell(player, "&cAmbiguous. Try &f$shop list " .. query)
    end
    return tell(player, "&cNot stocked: " .. query)
  end

  -- Re-read this one item so the answer is not a cached figure.
  local ok, fresh = pcall(me.getItem, { name = entry.name })
  local have = ok and amountOf(fresh) or amountOf(entry)
  local craftable = (ok and fresh and fresh.isCraftable) or entry.isCraftable

  tell(player, ("&f%s&7: &b%d&7 in stock%s"):format(
    entry.displayName or entry.name, have,
    craftable and " &7(craftable)" or ""))
end

local function cmdOrder(player, countText, query)
  local now = os.epoch("utc") / 1000
  local last = lastOrder[player]
  if last and (now - last) < CONFIG.cooldown then
    return tell(player, ("&cWait %d more seconds before your next order.")
      :format(math.ceil(CONFIG.cooldown - (now - last))))
  end

  local count = tonumber(countText)
  if not count then
    -- "$shop order iron_ingot" with no number means one stack.
    query, count = countText, CONFIG.maxPerOrder
  end
  if not query or query == "" then return cmdHelp(player) end

  count = math.floor(count)
  if count < 1 then return tell(player, "&cAsk for at least one.") end
  if count > CONFIG.maxPerOrder then count = CONFIG.maxPerOrder end

  local entry, matches = resolve(query)
  if not entry then
    if #matches > 1 then
      return tell(player, "&cAmbiguous. Try &f$shop list " .. query)
    end
    return tell(player, "&cNot stocked: " .. query)
  end

  local ok, fresh = pcall(me.getItem, { name = entry.name })
  local have = ok and amountOf(fresh) or 0

  if have < count then
    local craftable = ok and fresh and fresh.isCraftable
    if CONFIG.allowCraft and craftable then
      local scheduled = pcall(me.craftItem, { name = entry.name, count = count })
      if scheduled then
        -- Scheduling a craft costs the cooldown too. Without this a
        -- player could queue a craft job on every chat line and bury
        -- the crafting CPUs in duplicate requests.
        lastOrder[player] = now
        log(("%s requested craft %dx %s"):format(player, count, entry.name))
        return tell(player, ("&eOnly %d in stock. Crafting %d %s - order again shortly.")
          :format(have, count, entry.displayName or entry.name))
      end
    end
    if have == 0 then
      return tell(player, "&cOut of stock: " .. (entry.displayName or entry.name))
    end
    count = have
  end

  local exported, err = me.exportItemToPeripheral(
    { name = entry.name, count = count }, output)
  exported = tonumber(exported) or 0

  if exported == 0 then
    log(("%s FAILED %dx %s: %s"):format(player, count, entry.name,
        tostring(err or "nothing moved")))
    return tell(player, "&cCould not deliver - the drop-off is probably full.")
  end

  lastOrder[player] = now
  log(("%s took %dx %s"):format(player, exported, entry.name))

  tell(player, ("&aDelivered &f%d %s&a to the drop-off.")
    :format(exported, entry.displayName or entry.name))
  if exported < count then
    tell(player, ("&e(only %d fitted or were available)"):format(exported))
  end
end

--------------------------------------------------------------------------
-- main loop
--------------------------------------------------------------------------

local function words(s)
  local out = {}
  for w in s:gmatch("%S+") do out[#out + 1] = w end
  return out
end

announce("&7Storefront online. Say &f$shop help&7 to use it.")
print("shop.lua running. ME Bridge -> " .. output)
print("Ctrl+T to stop.")

while true do
  local _, player, message = os.pullEvent("chat")

  -- Accept both "$shop ..." (hidden from public chat) and "shop ..." so a
  -- player who forgets the dollar sign still gets an answer.
  local body = message:match("^%$?[Ss][Hh][Oo][Pp]%s*(.*)$")
  if body then
    local w = words(body)
    local verb = (w[1] or "help"):lower()

    local ok, err = pcall(function()
      if verb == "help" then
        cmdHelp(player)
      elseif verb == "list" or verb == "search" then
        cmdList(player, table.concat(w, " ", 2))
      elseif verb == "stock" or verb == "has" then
        cmdStock(player, table.concat(w, " ", 2))
      elseif verb == "order" or verb == "buy" or verb == "get" then
        cmdOrder(player, w[2], table.concat(w, " ", 3))
      else
        cmdHelp(player)
      end
    end)

    if not ok then
      log(("ERROR from %s (%s): %s"):format(player, message, tostring(err)))
      tell(player, "&cSomething went wrong. Tell an operator.")
    end
  end
end
