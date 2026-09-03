--[[
  startup.lua -- keep the map running across chunk reloads

  A ComputerCraft computer does not survive its chunk unloading. When the
  chunk comes back the computer reboots, and a rebooted computer runs
  whatever is called `startup` and nothing else -- so without this file the
  map simply stops the first time everybody walks away from it, and stays
  stopped until someone types `map` at the keyboard again.

  It also restarts the program if it dies rather than exits, which covers
  the other things a chunk reload can do: the site being briefly
  unreachable, or a monitor that has not finished re-forming yet.

  Install it beside the program on the same computer:

      wget <your-site>/cc/startup.lua startup.lua

  Quitting with `q` is treated as deliberate and is not fought.

  Chunk loading is still worth setting up separately -- this makes the map
  come back when the chunk does, it does not keep the chunk loaded. Claim
  and force-load it in FTB Chunks if it is not in the spawn chunks.
]]

local PROGRAM = "map"
local RETRY   = 10

print("Miladycraft: launching " .. PROGRAM .. " ...")

while true do
  -- shell.run answers false when the program errored, and prints the
  -- error itself, so there is nothing to report here beyond the retry.
  if shell.run(PROGRAM) then
    print(("%s exited. Type '%s' to start it again."):format(PROGRAM, PROGRAM))
    return
  end

  print(("%s stopped. Restarting in %d seconds -- hold Ctrl+T to cancel.")
    :format(PROGRAM, RETRY))
  sleep(RETRY)
end
