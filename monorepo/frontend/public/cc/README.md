# Miladycraft ComputerCraft programs

Written against the actual pack: MC 1.21.1 / NeoForge 21.1.244,
CC:Tweaked 1.120.0, Advanced Peripherals 0.7.62b, and the config as it
sits in the Prism instance.

| Program | Peripherals | What it does |
|---|---|---|
| `map.lua` | monitor (advanced), player_detector | The overworld map, with pins and live players |
| `shop.lua` | me_bridge, chat_box, an inventory | Public ME storefront driven from chat |
| `reactor.lua` | Mekanism logic adapter, chat_box, monitor | Fission watchdog with auto-SCRAM |
| `pinfeed.lua` | chat_box, monitor | Announces new pins from the map site |
| `survey.lua` | geo_scanner, chat_box, player_detector | Public prospecting kiosk |
| `startup.lua` | — | Relaunches the map after a chunk reload |

## map.lua

Overworld day layer only. Terrain comes from `make-ccmap.py` in the map
repo, which is a third consumer of the same `MAP.png` that
`make-tiles.py` slices — CC has no image decoder, so the WebP pyramid is
unusable in game and the tiles have to be re-encoded.

Run the encoder once, from the repo root:

```bash
python monorepo/make-ccmap.py monorepo/frontend/public/MAP.png monorepo/frontend/public/ccmap
```

That writes 310 tiles, 6.2 MB, at five zoom levels (4, 8, 16, 32 and 64
blocks per pixel). They are not gitignored, so they commit and deploy with
everything else, and `map.lua` fetches them from
`<site>/ccmap/<scale>/<x>_<y>.cct`.

Set `CONFIG.site` and check `CONFIG.originX/originZ` match the frontend's
`MAP_ORIGIN_X` / `MAP_ORIGIN_Z` before running it.

Build the biggest monitor you can — 8×6 advanced monitors at text scale
0.5 is 164×81 characters, which is 328×243 square pixels once the 2×3
block glyphs are counted. Anything smaller works, just with less map.

Right click the map to move, right click a pin to **open its screenshot on the
monitor**, touch again to go back, and use `[-] [+] [reset]` to zoom. Arrow
keys and `+`/`-` work at the computer itself.

Screenshots go through `GET /cct/:name` on the backend, which re-encodes
an upload into the same blit format at whatever character grid the monitor
asks for. Generated on first request and cached on the volume beside the
original, exactly like `/thumbs/`. Each one carries its own sixteen
colours — the map palette is fitted to terrain and renders a sunset as mud
— so opening one swaps the monitor palette and closing it swaps back.

Re-running the encoder is safe to do at any time. `CACHED_DIRS` in
`frontend/server.js` covers only `tiles` and `fonts`, so `ccmap` is served
`no-store` and a regenerated tile is live as soon as the deploy is. There
is nothing to gain by adding it to that set either: CC:Tweaked's `http`
API does no HTTP caching, and nothing in a browser ever requests these.

Every program is standalone — one file, no shared library — because
getting files onto server computers is the awkward part and copying one
file is easier than copying three.

## Surviving a chunk reload

A computer does not survive its chunk unloading. When the chunk comes
back the computer **reboots**, and a rebooted computer runs whatever is
called `startup` and nothing else — so without `startup.lua` the map stops
the first time everybody walks away and stays stopped.

Install it beside the program:

```
wget <your-site>/cc/startup.lua startup.lua
```

Three other things bite on a reload, all handled in `map.lua`:

- **Peripherals attach after the computer boots.** A missing monitor at
  t=0 is normal, so it waits up to 30 s rather than erroring, and a Player
  Detector that turns up late is picked up on the next refresh instead of
  being absent for the whole session.
- **The network is not up the instant the computer is.** `/config.js` and
  the manifest are retried ten times rather than killing the program.
- **A monitor in a different chunk unloads on its own.** Every call on the
  stale wrapper then throws. The event loop catches that, re-attaches, and
  redraws — that is what the `peripheral` / `peripheral_detach` branch is
  for.
- **A re-formed multiblock comes back on CC's stock palette.** This is the
  one that looks like the screens have come unlinked from the computer:
  the map redraws fine, but through the default sixteen colours instead of
  the terrain ones. `monitor_resize` therefore restores the text scale and
  palette as well as the size, and the refresh tick reads one palette
  entry back each time in case the palette went without a resize to
  announce it.

None of this keeps the chunk *loaded*. Claim and force-load it in FTB
Chunks if it is not in the spawn chunks.

## Peripheral names

Advanced Peripherals 0.7.62b registers **snake_case** type names —
`player_detector`, `chat_box`, `me_bridge`, `geo_scanner` — where older
releases used camelCase. `peripheral.find` with a name that does not match
returns nil silently rather than erroring, so a wrong name looks like a
missing block.

Each program therefore tries both spellings and then falls back to
whichever attached peripheral actually exposes the methods it needs. That
last test is the one that cannot go stale, and it is how the Mekanism
logic adapter is found too — Mekanism builds its type name from the tile
at runtime rather than from a constant.

Peripherals work on any face of the computer, or anywhere on a wired
modem network. There is no need to put them on a particular side.

## Getting them onto the server

CC computers on a server keep their files in
`world/computercraft/computer/<id>/`, so there are two sane routes.

**Serve them from the map site.** The frontend already serves
`frontend/public/` as static files and the CC http config allows every
public host, so dropping this folder at `monorepo/frontend/public/cc/`
makes each program one command away, in-game:

```
wget https://<your-map-domain>/cc/shop.lua shop
```

`CACHED_DIRS` in `frontend/server.js` lists only `tiles` and `fonts`, so
a `cc` directory is served `no-store` and an edited program is live for
the next `wget` as soon as the deploy is. Nothing to configure.

**Or copy them into the world folder** if you have filesystem access to
wherever the server runs, then just `shop` at the prompt.

## Before you run them

Each file starts with a `CONFIG` table. `pinfeed.lua` will refuse to
start until you set `CONFIG.site`; the rest run on their defaults.

`shop.lua` ships with a deliberately small `catalogue`. Read it before
you place the computer — `openCatalogue = true` hands your whole ME
network to anyone who can type in chat.

## Things about this pack that shaped the code

**`computer_threads = 1`** in `computercraft-server.toml`. Every computer
on the server shares one thread with a 5 ms budget per tick. Nothing here
busy-waits: everything sits in `os.pullEvent` or `sleep`, and `shop.lua`
caches the ME listing for 30 s rather than calling `listItems()` per
request. If you end up running many computers, raise this to 2–4 on the
server.

**Computers stop when their chunk unloads.** A spawn kiosk is usually
inside someone's force-loaded area already; anything remote needs FTB
Chunks force-loading, the Chunky mod, or an Advanced Peripherals Chunky
Turtle (enabled, radius 0).

**Wireless modems reach 64 blocks** (384 at high altitude). That is not a
server-wide network. Use **Ender Modems** for cross-base or
cross-dimension rednet — they are unlimited range and ignore dimension.

**HTTP is on, but `$private` is denied.** `http.rules` denies private
address space and allows everything else, so a computer can reach the
public map site but not a LAN address or localhost. Worth knowing because
the KubeJS web server is enabled on port 61423 — a CC computer cannot
reach it unless it is on a public host, and its `auth` token should never
be written into a program players can open with `edit`.

**Anything on a computer is readable by anyone who can click it.** No
admin tokens, no `ADMIN_TOKEN`, no KubeJS auth on a public kiosk. If you
want the map site's `DELETE`/`PATCH` routes driven from in-game, put that
computer somewhere claimed and locked.

**Chat Box is configured generously**: infinite range, cross-dimension,
1024-character messages. `run_command` is allowed but wrapped at
permission zero with a banned-command list, so a chat box cannot be
turned into an op console.

**Radiation is disabled** by `kubejs/server_scripts/mekanism-radiation-disabled.js`.
`reactor.lua` still guards the reactor, but a meltdown costs you the
building, not a fallout zone.

**Two peripherals are enabled but inert.** `enableRsBridge` and
`enableColonyIntegrator` are true in the AP config while Refined Storage
and MineColonies are not in the pack. And `enableARGoggles = true` is a
leftover — AP 0.7.62b ships the goggles' model and texture but no AR
peripheral class at all, so nothing can wrap it. Don't plan a HUD around
it.

**Mekanism talks to CC natively.** Fission, fusion and turbine
multiblocks each carry a `ComputerHandler`, so `reactor.lua` reads the
real multiblock through a Logic Adapter with no AP block in between.
The same is true of most Mekanism machines.
