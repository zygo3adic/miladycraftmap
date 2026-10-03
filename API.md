# MiladyCraft Map API

A read-only API for showing where a player's base is on the MiladyCraft map,
built so a RemiliaNET profile elsewhere — remibooru.com in particular — can
render a card for someone without knowing anything about Minecraft.

**Base URL:** `https://miladycraftviewer.net`

Everything under `/api/v1/` is public, needs no key, and answers
`Access-Control-Allow-Origin: *`. It exposes a point the player chose to
publish, their land claim, and counts — nothing the map doesn't already show
anyone who opens it.

---

## Quick start

The whole integration can be one tag:

```html
<img src="https://miladycraftviewer.net/api/v1/players/sin/base.png"
     alt="sin's base on the MiladyCraft map" width="512" height="512">
```

That always returns an image. If the player has set no base, it returns a card
saying so rather than a 404 — see [Why images never 404](#why-images-never-404).

---

## `GET /api/v1/players/{handle}`

Everything known about one player, in one call.

`{handle}` is a **RemiliaNET handle** — the name in `remilia.net/~handle`,
without the tilde. Matching is case-insensitive.

### Response

```json
{
  "handle": "aviatorsaurus",
  "base": {
    "x": -2883,
    "z": 1422,
    "dimension": "overworld",
    "label": null,
    "verified": true,
    "updatedAt": "2026-10-03T00:14:24.532Z"
  },
  "claim": {
    "name": "REMILIA LATAM",
    "color": "#ff7108",
    "chunks": 379
  },
  "screenshots": {
    "count": 10,
    "latest": {
      "id": 96,
      "filename": "1788490449674-fcec0fb9.png",
      "x": -2883,
      "z": 1422,
      "caption": "Remilia Latam Mountain Base",
      "dimension": "overworld",
      "created_at": "2026-09-04T02:54:10.097Z",
      "url": "https://<api>/uploads/1788490449674-fcec0fb9.png",
      "thumbUrl": "https://<api>/thumbs/1788490449674-fcec0fb9.png"
    }
  },
  "links": {
    "profile": "https://www.remilia.net/~aviatorsaurus",
    "image": "https://miladycraftviewer.net/api/v1/players/aviatorsaurus/base.png",
    "embed": "https://miladycraftviewer.net/api/v1/players/aviatorsaurus/embed",
    "map": "https://miladycraftviewer.net/?x=-2883&z=1422&dimension=overworld"
  }
}
```

| Field | Meaning |
|---|---|
| `base` | Where the player says their base is, or `null` if they haven't set one. |
| `base.dimension` | `overworld`, `nether` or `end`. |
| `base.verified` | The point is inside a chunk that account actually claims — see [Verified](#verified). |
| `base.label` | An optional short name the player gave it. Usually `null`. |
| `claim` | Their land claim, or `null` if they have none or it isn't linked to an account yet. `color` is the team colour from in game; `chunks` is how many 16×16 chunks they hold. |
| `screenshots.latest` | Their most recently posted screenshot, or `null`. Use `thumbUrl` in a card — it's a few KB against a few MB. |
| `links.map` | Opens the map centred on their base. Falls back to the map's front page when there's no base. |

**An unknown handle returns `200`, not `404`**, with every field `null`. The
caller asked a reasonable question about a name that may simply not play here,
and "they have nothing on the map" is an answer rather than a failure. A
malformed handle is a `400`.

New fields may be added over time. Don't fail on ones you don't recognise.

---

## `GET /api/v1/players/{handle}/base.png`

A top-down image of the map centred on that player's base, with their claim
outlined in their own team colour and a marker on the point itself.

Always `512 × 512` PNG. Always `200`.

| Query | Default | Meaning |
|---|---|---|
| `blocks` | `512` | How much world the image covers, in blocks. Clamped to 128–8192. |

```html
<!-- Tight on the base -->
<img src="…/base.png?blocks=256">

<!-- The surrounding region -->
<img src="…/base.png?blocks=4096">
```

The map render is 1:1 — one pixel per block — so `blocks=512` is the full
resolution render, and larger spans read from progressively coarser levels of
the tile pyramid rather than downscaling the whole thing.

---

## `GET /api/v1/players/{handle}/embed`

The same image with the player's name, a verified tick where applicable, the
coordinates and a link through to the live map. Self-contained HTML with no
external requests, meant for an `<iframe>`.

```html
<iframe src="https://miladycraftviewer.net/api/v1/players/sin/embed"
        width="320" height="380" frameborder="0"
        title="sin on MiladyCraft"></iframe>
```

Use this when you want the caption and link handled for you; use `base.png`
when you want to lay those out yourself.

---

## Setting a base

Reading is the public API. Writing is done by the player, signed in on the map
itself — there's a **Set my base here** button beside their name. Almost
nothing else should need to call this.

It lives on the API service rather than the site origin:

```
PUT    https://<api>/me/base     { "x": 0, "z": -375, "dimension": "overworld", "label": "home" }
DELETE https://<api>/me/base
```

Both need `Authorization: Bearer <RemiliaNET access token>`. The account comes
from the verified token — the body says *where*, never *who*. Unauthenticated
calls get `401 {"error":"Not signed in"}`.

---

## Concepts

### Handles, not Minecraft names

Everything here keys on a **RemiliaNET handle**. Nothing maps a Minecraft
username to a RemiliaNET account — the directory resolves handles, X, GitHub
and Discord, and no more — so a Minecraft name can never become a profile
link. Guessing would credit whoever happens to hold the matching handle, who
may be a different person entirely. If you have only a Minecraft name, you
cannot look a player up here, and that's deliberate.

### Verified

`verified: true` means the published point lies inside a chunk that account
actually claims in game. It's computed fresh on every read, so a player who
unclaims their base stops being verified as soon as the claim data is next
imported.

An unverified base is still served. Players may legitimately want to point at
somewhere they don't own — a build they contributed to, a shared town — so the
flag reports whether we could corroborate the claim, not whether to trust it.

### Coordinates

`x` and `z`, both in blocks. Minecraft's **Z** is the vertical axis on a
top-down map, not Y. Each dimension is its own coordinate space: overworld
(735, 3980) and end (735, 3980) are unrelated places, and the Nether's 1:8
ratio does not come into it, because nothing here overlays two worlds.

---

## Why images never 404

`base.png` and `embed` answer `200` for an unknown player, a player with no
base, a world with no map, and an upstream failure. A profile embeds these in
an `<img>`, where a 404 renders as a broken-image icon — strictly worse than a
card that says what's going on. If you need to know whether a base exists, ask
the JSON endpoint and check `base !== null`.

---

## Caching

The API sets `max-age=60` on JSON and `max-age=300` on images.

**Cloudflare sits in front and rewrites those**, currently to four hours for
images. A base that moves can therefore show at its old spot for a while. If
that matters, add a cache-busting query parameter — any unknown parameter is
ignored by the API:

```
…/base.png?blocks=512&v=1696291200
```

There are no published rate limits. Please cache rather than fetching per page
view.
