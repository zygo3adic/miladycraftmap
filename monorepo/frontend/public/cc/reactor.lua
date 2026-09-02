--[[
  reactor.lua -- fission watchdog for a shared Mekanism reactor

  Peripherals: fissionReactorLogicAdapter (required, via wired modem on a
  Fission Reactor Logic Adapter), chatBox (optional, for server-wide
  alerts), monitor (optional, any size).

  Mekanism exposes its multiblocks to ComputerCraft natively -- there is
  no Advanced Peripherals block in the middle -- so this reads the real
  reactor state and can pull the rods itself.

  Why it exists on a multiplayer server: a fission reactor is a shared
  liability. One person tuning burn rate while another drains the water
  supply is enough to melt it, and the person who notices is usually not
  the person who can reach the SCRAM button. This watches continuously,
  shouts in chat before anything is lost, and pulls the rods on its own
  if the numbers keep going the wrong way.

  Note: this server disables Mekanism radiation via KubeJS, so a
  meltdown costs you the reactor and the building, not a fallout zone.
  That lowers the stakes; it does not remove them.
]]

local LIMITS = {
  -- Kelvin. Mekanism starts damaging the reactor above ~1200 K, so warn
  -- well below that and scram with margin left to shed heat.
  tempWarn   = 1000,
  tempScram  = 1150,

  -- Fractions of the maximum, 0..1.
  damageWarn  = 0.05,
  damageScram = 0.15,
  coolantMin  = 0.30,   -- cooled coolant remaining
  wasteMax    = 0.85,   -- waste tank filling means it is about to back up
  fuelMin     = 0.02,

  pollSeconds = 1,
  alertRepeat = 30,     -- seconds before the same warning is repeated
}

local CONFIG = {
  prefix       = "REACTOR",
  bracketColor = "&c",

  -- Redstone output pulled low on scram, for door locks, alarms, or a
  -- turbine bypass. Set to nil to leave redstone alone.
  interlockSide = "back",

  logFile = "/reactor.log",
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

-- Mekanism builds its peripheral type from the tile at runtime rather
-- than a constant, so the method test is the reliable half here.
local reactor = findPeripheral(
  { "fissionReactorLogicAdapter", "fission_reactor_logic_adapter" },
  { "scram", "getTemperature" })
local chat    = findPeripheral({ "chat_box", "chatBox" }, { "sendMessage" })
local monitor = peripheral.find("monitor")

if not reactor then
  error("No Fission Reactor Logic Adapter on the network. Place one in " ..
        "the reactor casing and attach a wired modem to it.", 0)
end

if monitor then
  monitor.setTextScale(0.5)
  monitor.setBackgroundColour(colours.black)
  monitor.clear()
end

--------------------------------------------------------------------------
-- helpers
--------------------------------------------------------------------------

local function log(line)
  local f = fs.open(CONFIG.logFile, "a")
  if not f then return end
  f.writeLine(("[%s] %s"):format(os.date("%Y-%m-%d %H:%M:%S"), line))
  f.close()
end

-- Every Mekanism computer method can throw when the multiblock is not
-- formed, so nothing is read without a pcall.
local function read(name, default)
  local fn = reactor[name]
  if not fn then return default end
  local ok, value = pcall(fn)
  if not ok then return default end
  return value
end

-- Mekanism reports these as fractions (0..1). Some builds and some
-- wrappers hand back 0..100 instead; normalise rather than mis-scram.
local function frac(value)
  value = tonumber(value) or 0
  if value > 1.5 then value = value / 100 end
  if value < 0 then return 0 end
  if value > 1 then return 1 end
  return value
end

local lastAlert = {}

local function alert(key, text)
  local now = os.epoch("utc") / 1000
  if lastAlert[key] and (now - lastAlert[key]) < LIMITS.alertRepeat then
    return
  end
  lastAlert[key] = now
  log(text)
  if chat then
    for _ = 1, 4 do
      if chat.sendMessage(text, CONFIG.prefix, "[]", CONFIG.bracketColor) then
        break
      end
      sleep(0.5)
    end
  end
end

local function setInterlock(safe)
  if CONFIG.interlockSide then
    redstone.setOutput(CONFIG.interlockSide, safe)
  end
end

--------------------------------------------------------------------------
-- state
--------------------------------------------------------------------------

local function sample()
  return {
    formed   = read("isFormed", false) and true or false,
    active   = read("getStatus", false) and true or false,
    temp     = tonumber(read("getTemperature", 0)) or 0,
    damage   = frac(read("getDamagePercent", 0)),
    coolant  = frac(read("getCoolantFilledPercentage", 0)),
    heated   = frac(read("getHeatedCoolantFilledPercentage", 0)),
    waste    = frac(read("getWasteFilledPercentage", 0)),
    fuel     = frac(read("getFuelFilledPercentage", 0)),
    burn     = tonumber(read("getBurnRate", 0)) or 0,
    actual   = tonumber(read("getActualBurnRate", 0)) or 0,
    maxBurn  = tonumber(read("getMaxBurnRate", 0)) or 0,
  }
end

-- Returns a reason string when the reactor must be shut down now, else nil.
local function scramReason(s)
  if s.temp >= LIMITS.tempScram then
    return ("temperature %.0f K over the %d K limit"):format(s.temp, LIMITS.tempScram)
  end
  if s.damage >= LIMITS.damageScram then
    return ("structural damage at %.0f%%"):format(s.damage * 100)
  end
  if s.coolant <= LIMITS.coolantMin and s.active then
    return ("coolant down to %.0f%%"):format(s.coolant * 100)
  end
  if s.waste >= LIMITS.wasteMax then
    return ("waste tank %.0f%% full"):format(s.waste * 100)
  end
  return nil
end

local function warnings(s)
  local out = {}
  if s.temp >= LIMITS.tempWarn then
    out[#out + 1] = { "temp", ("&eTemperature %.0f K and climbing."):format(s.temp) }
  end
  if s.damage >= LIMITS.damageWarn then
    out[#out + 1] = { "damage", ("&eReactor damaged: %.0f%%."):format(s.damage * 100) }
  end
  if s.coolant <= LIMITS.coolantMin * 1.5 and s.active then
    out[#out + 1] = { "coolant", ("&eCoolant low: %.0f%%."):format(s.coolant * 100) }
  end
  if s.fuel <= LIMITS.fuelMin and s.active then
    out[#out + 1] = { "fuel", "&eFuel nearly exhausted." }
  end
  if s.waste >= LIMITS.wasteMax * 0.8 then
    out[#out + 1] = { "waste", ("&eWaste tank %.0f%% full."):format(s.waste * 100) }
  end
  return out
end

--------------------------------------------------------------------------
-- display
--------------------------------------------------------------------------

local function bar(mon, x, y, width, value, good)
  local filled = math.floor(width * math.max(0, math.min(1, value)) + 0.5)
  mon.setCursorPos(x, y)
  mon.setBackgroundColour(good and colours.lime or colours.red)
  mon.write(string.rep(" ", filled))
  mon.setBackgroundColour(colours.grey)
  mon.write(string.rep(" ", width - filled))
  mon.setBackgroundColour(colours.black)
end

local function draw(s, status, statusColour)
  if not monitor then return end
  local w = monitor.getSize()
  monitor.setBackgroundColour(colours.black)
  monitor.clear()

  monitor.setCursorPos(1, 1)
  monitor.setTextColour(colours.white)
  monitor.write("FISSION REACTOR")

  monitor.setCursorPos(1, 2)
  monitor.setTextColour(statusColour)
  monitor.write(status)
  monitor.setTextColour(colours.white)

  if not s.formed then return end

  local barWidth = math.max(8, w - 18)
  local rows = {
    { "Temp",    s.temp / 1200,  s.temp < LIMITS.tempWarn,        ("%.0f K"):format(s.temp) },
    { "Damage",  s.damage,       s.damage < LIMITS.damageWarn,    ("%.0f%%"):format(s.damage * 100) },
    { "Coolant", s.coolant,      s.coolant > LIMITS.coolantMin,   ("%.0f%%"):format(s.coolant * 100) },
    { "Heated",  s.heated,       s.heated < 0.9,                  ("%.0f%%"):format(s.heated * 100) },
    { "Fuel",    s.fuel,         s.fuel > LIMITS.fuelMin,         ("%.0f%%"):format(s.fuel * 100) },
    { "Waste",   s.waste,        s.waste < LIMITS.wasteMax * 0.8, ("%.0f%%"):format(s.waste * 100) },
  }

  for i, row in ipairs(rows) do
    local y = 3 + i
    monitor.setCursorPos(1, y)
    monitor.write(row[1])
    bar(monitor, 9, y, barWidth, row[2], row[3])
    monitor.setCursorPos(9 + barWidth + 1, y)
    monitor.write(" " .. row[4])
  end

  monitor.setCursorPos(1, 4 + #rows + 1)
  monitor.write(("Burn %.2f / %.2f mB/t (set %.2f)")
    :format(s.actual, s.maxBurn, s.burn))
end

--------------------------------------------------------------------------
-- main loop
--------------------------------------------------------------------------

log("watchdog started")
print("reactor.lua running. Ctrl+T to stop.")

local wasActive = nil

while true do
  local s = sample()

  if not s.formed then
    draw(s, "MULTIBLOCK NOT FORMED", colours.orange)
    alert("formed", "&cReactor multiblock is not formed.")
    setInterlock(false)
  else
    local reason = scramReason(s)

    if reason then
      local ok = pcall(reactor.scram)
      setInterlock(false)
      alert("scram", ("&4SCRAM: %s. Rods dropped%s."):format(
        reason, ok and "" or " -- SCRAM CALL FAILED, GET THERE NOW"))
      draw(s, "SCRAMMED: " .. reason, colours.red)
    else
      setInterlock(true)
      for _, wobj in ipairs(warnings(s)) do
        alert(wobj[1], wobj[2])
      end
      draw(s, s.active and "ONLINE" or "IDLE",
           s.active and colours.lime or colours.lightGrey)
    end

    -- Announce state changes a player made by hand, so everyone sees who
    -- turned what on without having to be at the reactor.
    if wasActive ~= nil and wasActive ~= s.active then
      alert("state" .. tostring(s.active),
            s.active and "&aReactor brought online." or "&7Reactor shut down.")
    end
    wasActive = s.active
  end

  sleep(LIMITS.pollSeconds)
end
