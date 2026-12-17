# MiladyCraft map

A map viewer for a Minecraft world where players submit screenshots that get
pinned at the world coordinates they were taken at. Frontend shows the map and
pins; backend receives uploads.

## Deployment

Railway, one project, three services. Deploys happen on `git push` to `main` —
there is no manual deploy step and no CI config in the repo.

| Service | Root Directory | Notes |
|---|---|---|
| `miladycraftmap` | `/monorepo/frontend` | public site |
| `ravishing-connection` | `/monorepo/backend` | API; name is Railway's default, not meaningful |
| `Postgres` | — | screenshot metadata |

Everything in this repo lives under a `monorepo/` subfolder (repo root itself
just holds `CLAUDE.md`) — that's why the Root Directory paths above have the
extra segment. It's a quirk from how the repo was first scaffolded, not
something to "fix" by moving files, since Railway is already pointed at these
paths.

Railway settings are **not** in this repo. Environment variables, the volume,
and domains are configured in the Railway dashboard only. Changing code cannot
change them, so don't assume a variable exists — check with the user.

Both public origins are live and serve the app directly (the generated one does
not redirect to the custom domain), which matters for anything origin-scoped —
`localStorage`, `sessionStorage`, and OAuth redirect URIs are per-origin, so
each needs handling twice. See *Identity and sign-in*.

## Conventions that differ from defaults

**Never hardcode a port.** Both services must listen on `process.env.PORT` and
bind `0.0.0.0`. Binding to `localhost` produces a service that builds fine and
then returns 502.

**The app shell is served `no-store`; tiles and fonts are cached.**
`index.html`, `app.js`, `style.css` and `config.js` must not outlive a deploy
— when they were cached for an hour like the tiles, a `git push` took up to an
hour to reach anyone who had already loaded the site, and verifying a change
locally needed a hard refresh. Twice during development a "the fix didn't
work" turned out to be a stale cached `app.js`, so if a change appears to have
no effect, check what the browser actually loaded before debugging the code.
The split lives in `frontend/server.js` (`CACHED_DIRS` / `isCacheable`).

**Never inline the database URL.** `DATABASE_URL` is set on Railway as the
reference variable `${{Postgres.DATABASE_URL}}`, which resolves to the private
internal address. The `proxy.rlwy.net` public address exists for connecting
from a laptop with a DB GUI — not for service-to-service traffic.

**A stored upload's extension comes from its validated MIME type, never from
the uploaded filename.** Both are client-controlled, and the extension decides
the `Content-Type` the backend later serves the file with — a file named
`x.html` declared as `image/png` used to be stored as `.html` and served as
`text/html`, which is arbitrary script on the API's origin. The declared type
is then checked against the file's leading bytes (`sniffImageType`), so the
two have to agree. Don't reintroduce `path.extname(file.originalname)`.

**Thumbnails are generated on first request, not at upload** (`GET
/thumbs/:name`, `THUMB_WIDTH`), and written beside the original on the volume.
Lazily because it needs no backfill for screenshots already uploaded, and a
failed generation retries next time rather than leaving a permanent hole. The
route only accepts names matching `STORED_NAME`, since that path segment comes
from the client. Measured on a real 2560x1369 upload: 6.52MB to 8.9KB, so the
six-thumbnail nearby strip went from ~39MB to ~53KB.

**Image files go on the volume, not in the repo or the container.** The volume
is attached to the backend at `/app/uploads`. Read the path from
`RAILWAY_VOLUME_MOUNT_PATH` rather than hardcoding, so a remount doesn't
require a code change.

**The backend cannot scale past one replica** while images live on the volume —
Railway volumes are single-writer. If horizontal scaling ever comes up, that
requires moving to object storage first. Volumes are also not backed up.

## Identity and sign-in

A screenshot is credited to a **RemiliaNET account**, or to nothing. What is
still ruled out is *deriving* a name from anything the client supplies — see
the filename bullets under *Decisions already made*.

A handle reaches a row two ways. Normally the uploader signed in and proved
it, and `remilia_sub` is stored alongside. The exception is `PATCH
/screenshots/:id` (admin-token gated), which backfills the screenshots posted
before sign-in existed from names the owner already knows. Those carry no
`remilia_sub`, because the directory resolves a handle to a profile but not to
a subject id — so if one of those people renames, the stored handle goes on
pointing at whatever account picks the old name up. That's the accepted cost
of attributing the back catalogue; it is not a licence to guess.

Sign-in is OIDC Authorization Code with PKCE against
`https://www.remilia.net/oidc/realms/remilia`, as a **public client**
(`tpa-miladycraft-viewer`, no secret — a static page has nowhere to keep one).
The whole flow is in `frontend/public/auth.js`, loaded before `app.js` the same
way `sfx.js` is. Docs: <https://docs.remilia.net/guide/authentication>.

**Signing in is an upgrade, never a gate.** Anonymous uploads still work and
still get pinned; they just carry no account. Don't turn this into a login
wall without asking.

**Liking is the one exception**, and only because a like has to belong to
someone for "one each" to mean anything — the primary key on `likes` is what
makes a second like a no-op rather than something to detect. The alternatives
for an anonymous visitor (an IP, a cookie) are neither stable nor honest about
what they'd be counting. Signed out, the count still shows, because it isn't
private; the button is disabled rather than offering an action that could only
fail.

**The backend checks `azp`, not `aud`.** Keycloak issues access tokens for a
login client with `aud: "account"`, so verifying `aud` against the client ID
rejects every genuine token. `azp` is the party the token was actually issued
to, which is the thing worth checking — it stops a token minted for some other
RemiliaNET app being replayed here.

**Identity is resolved on the backend, never in the page** — and the reason is
trust, not CORS. A handle the browser reports about itself proves nothing, so
the page sends its bearer token to our own `GET /auth/me`, which verifies the
signature against the realm's JWKS (`jose`) and answers. `POST /submit` reads
the account from the same header and ignores anything the body claims.

Reading *someone else's* public profile is a different problem, and the page
does that directly: `GET /api/v1/users/{username}` needs no token and answers
`access-control-allow-origin: *` (measured, not documented — the docs are
silent on CORS). That's what the hover card uses. Don't collapse the two:
display can come straight from RemiliaNET, identity cannot.

**`redirect_uri` is always `location.origin + "/"`, never hardcoded.** The site
answers on two live origins, and the PKCE verifier lives in `sessionStorage`,
which is per-origin — a flow begun on one origin and returned to the other
finds no verifier and fails. Four URIs are registered verbatim: both public
origins plus `http://localhost:8080/` and `http://localhost:3000/`. The base
URL with its trailing slash, not a `/callback` path, because
`frontend/server.js` has no router and would 404 on one.

**The authorize request asks for `scope=openid` only.** The client's `remilia:`
scopes attach automatically from what the application was registered with.
`directory.read` is registered only because the portal demands at least one
scope — nothing calls it. Don't add scopes speculatively; every one shows up on
the consent screen players see.

**Sign-out is local only.** It forgets this site's tokens and deliberately does
not visit the realm's end-session endpoint: signing out of a map shouldn't sign
you out of RemiliaNET everywhere, and a global logout would need its own
separately-registered post-logout URI.

**Since December 2026 a Minecraft name *is* the RemiliaNET handle.**
RemiliaNET was integrated with the MiladyCraft server, so the name over
someone's head in game is their handle (the user confirmed this). Before that,
nothing mapped one to the other — `POST /directory/resolve` accepts only
`handle`, `x_handle`, `github` and `discord` — and a guess would have credited
whoever happened to hold the matching handle. That history is why filename
name-parsing was removed, and it stays removed: a filename is still
client-supplied text that anyone can rename, so it proves nothing about who
*uploaded*. What the integration does make sound is typing a name you saw in
game to tag someone (see *Tags*), because that handle is checked against the
directory before it's stored.

Profile pages are `https://www.remilia.net/~<handle>` — note the tilde, which
belongs to the URL and is never shown beside a name. Every RemiliaNET URL is
built in one place, the helpers at the bottom of `auth.js`: `profileUrl`,
`profileApiUrl`, and `imageUrl` (which has to handle both, because `pfpUrl`
comes back site-relative on a profile and absolute inside its friends list).

**Hovering a handle raises `#profileCard`** — avatar, display name, beetles
and social credit, from that account's public profile. It is `position: fixed`
at the top level rather than inside `#detail`, whose `overflow: hidden` and
scrolling side column would both clip it; the same `pointer-events: none` rule
as `#pinPreview` applies, or the card takes the hover from the link underneath
and the two flicker forever. Any scroll or resize hides it, since the position
comes from a viewport rect.

Profiles are cached per handle for the session, **misses included** — the API
documents no rate limit, so assume there is one, and an unresolvable handle
would otherwise be re-requested on every hover. The card's colours all derive
from `--h`, set to the account's own `color` (a hue), through the same HSL
formulas as the rest of the site — so it stays one system rather than a second
palette, and falls back to `--theme-h` for a profile without one.

`connections` on that response carries linked GitHub/Twitter/Discord accounts.
Deliberately not shown: it's irrelevant to a Minecraft map, and it would turn
a casual hover into a cross-platform identity lookup. The profile link is
there for anyone who wants to go and look.

`REMILIA_CLIENT_ID` must be set on **both** services: the frontend starts the
flow with it, the backend checks `azp` against it. Unset fails closed on both —
the sign-in controls stay hidden, and `verifyAccount` returns null for every
token, so nothing is ever credited. `REMILIA_ISSUER` and `REMILIA_API` exist as
overrides but default correctly and should stay unset.

If the token exchange ever fails with `invalid_client`, the client isn't
registered as public. Discovery lists `token_endpoint_auth_methods_supported`
without `none`, which is a Keycloak quirk describing confidential methods — not
evidence that the public flow is unsupported.

## Visual design

The look is ported from the user's other site, **remistats.net** — pastel
periwinkle panels, Remilia display type, tactile buttons. Two rules keep it
coherent:

**One hue drives everything.** `--theme-h` (currently `227`) generates every
surface, border and text colour through the reference site's own formulas.

Two variables are deliberately *not* hue-derived. `--text-muted` is
`#0000008c` — neutral black at alpha, not a tinted grey — because it has to
sit correctly against every hue an account might theme the site to; it was
`#6b7280` (a blue-leaning grey), which looked wrong under a green or red hue
and also failed WCAG AA at 4.11:1 where the neutral passes at 4.59:1.
`--on-accent-text` and the danger colours are fixed for the same reason.
Everything else is a formula —
`--surface-2h: hsl(h, 70%, 89%)`, `--border-light: hsl(h, 50%, 75%)`,
`--accent: hsl(h, 60%, 45%)`, `--text: hsl(h, 35%, 18%)` and so on. Re-theming
the site means changing that one number, so don't reintroduce hardcoded hexes
for anything derivable from it.

**Signing in re-themes the whole site to the account's own hue.** RemiliaNET
profiles carry a `color`, which is a hue, so `applyAccountTheme` in `app.js`
sets `--theme-h` inline on `<html>` and every surface, border, pin and text
tone follows — that being the entire point of generating the palette from one
number. It reads through the hover card's profile cache, so it usually costs
no request. Signing out *removes* the inline property rather than writing the
default back, so the `:root` value is what takes over again; a profile with no
colour set is treated the same way.

**The hue is cached in `localStorage` and restored by an inline script in
`<head>`**, because resolving it properly costs two round trips — `/auth/me`,
then the profile — and a reload would otherwise flash the default blue for
that whole time. The restore has to be in `<head>`: `app.js` and `auth.js` sit
at the end of `<body>`, by which point the page can already have painted. The
async path still runs afterwards and corrects the hue if the profile changed.

Three things there are load-bearing. **The empty check must come first and
test the raw string, not the parsed number**: `Number(null)` is `0`, and `0`
is a real hue — red — that passes every numeric test, so reading a missing key
straight through `Number()` painted the entire site red on every signed-out
load until the async path cleared it. `Number("")` is `0` as well, which is
why the guard is `if (!raw) return` rather than a check on the number. A
stored `"0"` still works, being truthy as a string, so a genuinely red profile
isn't broken by the fix. The value is then range-checked before going into a
CSS property, and the whole thing is wrapped because `localStorage` throws
outright where storage is disabled. And
`applyAccountTheme` **must not clear the theme until sign-in has settled** —
`renderAccount` runs once at startup with no account yet, and clearing there
would throw away the restored hue and flash the default, which is the exact
thing the restore exists to prevent. That's what `authSettled` guards.

**Buttons carry a hard offset edge plus a soft drop:**
`box-shadow: 0 2px 0 0 <border colour>, 0 5px 2.5px 0 rgba(0,0,0,.15)`, and
`:active` translates down 2px while flattening the offset. That's the
signature tactile detail; a plain flat button looks out of place.

Layout is RemiStats' document model rather than a full-bleed map: the map sits
in a bordered `.module` with a `.module-header` strip (title, layer switcher,
coordinate readout).

**Each panel's header carries its own CJK marker** where a shared `◆` used to
be — 寰宇 for the map, 截图 for the viewer, 钉上 for the upload form. They take
`--chinese` (`hsl(h, 65%, 31%)`), the reference site's own colour for CJK
specifically: deeper and more saturated than `--accent`, which is what lets
the marker read as a second colour beside the Latin title rather than as a
highlight on it. It's
`content: attr(data-mark)` off the title element rather than a per-panel CSS
selector, so the character lives beside the title it labels and a new panel
needs no new rule. `#pinPreview` is a `.module` nested *inside* `#mapModule`
and shows no marker at all (`content: none`, and it opts out simply by having
no attribute). RemiliaMincho has no CJK, so these resolve through the system
stack — local faces, so still no external font request.

`#workspace` is a two-column grid — map left, screenshot right, deliberately
equal. `grid-template-columns: 1fr 1fr` rather than flex, because `flex: 1 1 0`
left the halves a couple of pixels apart through subpixel rounding. The right
column holds `#detail` and `#form`, and **exactly one is visible at a time** —
route every change through `showPanel()` rather than setting `.hidden`
directly. `#detail` is the resting state, so the column is never empty and the
split never changes width, which would resize the map and shift the view under
the user. Below 900px the grid collapses to one column and the two stack.

**The upload form is `#formPreview` on top, fields at the bottom.** The
preview block takes `flex: 1` of the column, which settles the fields against
the bottom without pinning them, and holds one of two things: the braille art,
or — once a file is chosen — that file itself, via an object URL off the
`File`. Nothing is uploaded to produce it. `setFormPreview` owns the swap and
revokes the previous URL, since an object URL pins the file in memory until it
is, and the form is used repeatedly without a reload. It deliberately doesn't
use `setImgSrc`: that exists to cover network latency with a skeleton, and a
blob from local disk has none to cover. A file the browser can't decode falls
back to the art rather than leaving an empty frame.

`#detail` is a viewer, not a pop-up: it opens on the most recent submission
and `#shotSteps` — the arrows inside `#shotNav`, under the image — steps
through `shots` in posting order: left is newer, right is older, both disabled
at the ends. `#shotNav` is a three-track grid: `#shotTitle` (caption + Show on
map) left, stepper centred, `#shotActions` (Random location + like) right. Its outer tracks are `minmax(0, 1fr)` rather than `1fr`,
because a grid track's automatic minimum is its content — a long caption would
otherwise widen its own track and push the stepper off centre instead of
truncating, and captions run to 280 characters. The caption ellipsises and
keeps its full text in a `title`.

Both icon buttons are **inline SVG, not unicode symbols** — RemiliaMincho is
the only font and it demonstrably has gaps (see the braille art), so a glyph it
lacked would render as a tofu box mid-row. They stroke `currentColor`, so they
follow whatever the button's text colour does.

The stepper and the row hide independently: with one screenshot the stepper
goes and the row stays, since it still carries the caption and the like
button. `renderShot` has to un-hide the row explicitly on the way out of the
empty state, because nothing else does now.
Clicking a pin jumps to that screenshot; `pinsById` maps a shot id back to its
pin button so the matching pin lights up as you step through.

`renderShot()` only updates the viewer's contents and deliberately does *not*
switch panels — `load()` calls it, and a reload triggered by a successful
upload would otherwise yank the form and its confirmation out from under the
user. Use `showShot()` when something should also bring the viewer forward.
`load()` keeps the viewer on the same screenshot across a reload, falling back
to the same *position* when the current one is gone, so deleting lands on the
next one along rather than jumping to the top.

**Show on map** sits beside the caption in `#shotTitle`, as a crosshair
`.icon-btn`. It centres the map on the current pin and zooms to
`SHOW_ON_MAP_SCALE` if the view is wider than that, because at the fully
zoomed-out end centring alone moves almost nothing. `applyTransform` still
clamps, so an edge pin ends up as close to centre as the map allows.

**Random location** is the shuffle `.icon-btn` left of the like button. It
jumps to a different pin and does both
things at once — opens its screenshot and centres the map on it, sharing
`showOpenShotOnMap()`. It picks from the *pins*, not from world coordinates:
most of an 11360-block map is terrain nobody has photographed, so a random
coordinate would usually land on nothing. The draw is uniform over the other
shots — a range one shorter, stepping over the current index — rather than
re-rolling until it differs, so it can't loop. Hidden below two screenshots,
like `#shotSteps`, since "somewhere else" needs an elsewhere to go.

**Nearby** is the closest `NEARBY_MAX` shots by straight-line block distance,
with no radius cut-off — on a map this size the nearest is worth offering even
when it's far, and the distance label is honest about it. Its images come from
`GET /thumbs/:name` rather than the full-size uploads — they were CSS-scaled
originals until the thumbnail route existed — and are capped at
`NEARBY_MAX` with `loading="lazy"`.

**No dates are shown.** Ordering is by `created_at` — posting order, not
`taken_at` — and the user is holding the taken date back for a later feature,
so don't surface it in the viewer chrome without asking. (The detail panel's
existing "Taken …" line predates that and is fine.)

**Deleting has no button — it's `Shift+Delete` (or `Shift+Backspace`) while
the viewer is open on a screenshot.** The user is the only one who ever does
this, so a permanent button was more UI weight than the action deserved.
`deleteOpenShot()` and the `keydown` listener in `app.js` are the whole
feature; `button.danger` is still in the stylesheet but unused. The shortcut
is a no-op — not just hidden — whenever `#detail` isn't the visible panel,
`openShot` is unset, or focus is in an `INPUT`/`TEXTAREA`/`SELECT`, so it can't
collide with editing X/Z/caption or typing anywhere else on the page. Same
`DELETE /screenshots/:id` + `ADMIN_TOKEN` flow as before underneath.

**Editing a caption works the same way: `Shift+E`** while the viewer is open
swaps `#detailCaption` for `#captionEdit`. Enter saves through `PATCH
/screenshots/:id` with `{ caption }` and the cached admin token (prompted only
if none is cached, and forgotten on a 401); Escape or clicking away cancels,
so a stray blur never publishes a half-typed caption. An empty caption goes
back to untitled. The PATCH route updates only the fields present in the
body, so a caption fix can't clear an attribution or vice versa.

**UI sounds are synthesised, not sampled** (`frontend/public/sfx.js`, loaded
before `app.js` so `playSound()` is defined). Ported from remistats.net, which
has no audio files either — every sound is oscillators and gain envelopes
through a shared compressor and a procedurally generated convolver reverb, so
there is nothing to host and no asset licensing question. Seven events:
`CLICK`, `HOVER`, `MENU_OPEN`, `MENU_CLOSE`, `SUCCESS`, `ERROR`, `TRANSITION`.
The reference's elaborate ones (camera shutter, harp, ratchet) were
deliberately left out.

**`CLICK` is softened from the reference on purpose.** The original gates two
*square* oscillators on and off with bare `setValueAtTime`: square is buzzy,
and switching a waveform on at full amplitude is a step discontinuity, which
is an audible click on top of the intended one. It uses triangles with a few
ms of attack and an exponential tail instead — same two notes and spacing, so
it still reads as the same sound. Don't "restore" the square version.

`HOVER` walks four notes (`HOVER_STEPS`) so sweeping a row plays a run rather
than one note repeated, resetting to the root after a second of stillness. It
is throttled to 100ms in `THROTTLE_MS`, checked *before* awaiting the context
so a throttled hover costs nothing — without that, one sweep stacks a dozen
voices at once.

The `AudioContext` is built on first `playSound()`, never at load — one
created before any interaction just sits suspended and browsers warn about it.
`playSound` is fire-and-forget and swallows failures: a browser refusing to
play is not worth interrupting the interaction that triggered it.

**There is no mute control, by request** — browsers play nothing before a user
gesture, and a tab can be muted from the tab strip. Pin *hover* is deliberately
silent: pins cluster tightly at low zoom, so sweeping across them would be
noisy even with the throttle. The nearby thumbnails do sound on hover, since
there are at most six of them in a fixed row.

Two textures are ported from the reference site: its **plus tile** on the page
background (`#app::before`, 40px, 5% opacity — on a pseudo-element because a
background layer can't carry its own opacity) and its **4px dot grid** on
`.module` surfaces. The dots' opacity is baked into the SVG's `fill-opacity`
so they can stay a plain background layer.

`::selection` uses `--selection-bg`/`--selection-color`, ported from the
reference site's own formula the same way the textures were. Scrollbars are
themed too — `scrollbar-color`/`scrollbar-width` for Firefox,
`::-webkit-scrollbar` for Chromium/Safari, both keyed off the same surface and
border variables as everything else.

**Images fade in rather than pop, and show a skeleton while loading**, via a
shared `setImgSrc(img, url, onFail?)` in `app.js`. It adds `img.is-loading`
before setting `src` and removes it on `load`/`error`, and no-ops if the
element already shows that exact URL — re-rendering the same shot doesn't
flash. `img.is-loading` is a pulsing opacity animation everywhere (the
thumbnails, the pin preview), sized against each element's own
`background: var(--surface-*)`. `#detailImg` is the one exception: it already
animates opacity for the crossfade itself, so its `.is-loading` rule sets
`animation: none` to stop the global pulse fighting that transition —
specificity alone doesn't settle it, since a *running* animation overrides
the cascade on the property it's animating regardless of which rule is more
specific. The nearby thumbnails' fallback-to-original-on-error path is
routed back through `setImgSrc` too (with `onFail`) rather than a second,
separately-registered error listener, so there's only ever one `onerror`
in play — mixing that property with `addEventListener` on the same element
leaves the firing order underspecified across browsers.

**The viewer image does not use `setImgSrc` — it has its own
`swapDetailImage()`, because a skeleton and a fade want opposite things from
a fast load.** A skeleton that never appears because the image was cached is
correct behaviour; a fade that never appears for the same reason is a broken
fade.

Driving the fade off `load` does not work: hover-preload means `load`
typically fires a frame or two after the class is added, and the fade-out
needs the *full* transition duration to travel from opacity 1 to 0. Removing
the class that early sends opacity back to 1 from about 0.8, which is
invisible. Deferring the removal by a couple of frames — the first attempt at
this — doesn't help either, for the same reason: a rendered frame at 0.8 still
looks instant. **Guaranteeing a frame renders with the class applied is not the
same as guaranteeing the fade is visible**; only elapsed time is.

So `swapDetailImage` fades out, waits for `DETAIL_FADE_MS` *and* the decode of
the incoming image (started immediately, so the two overlap), then swaps `src`
while opacity is still 0 and fades back in. `DETAIL_FADE_MS` must match the
`#detailImg` transition duration in `style.css`. A token guards against a
slower earlier swap landing after a newer one when stepping quickly. Under
`prefers-reduced-motion` it swaps immediately with no wait.

Note this is fade-out-then-in through the panel background, not a true
crossfade between the two images — that would need two stacked `<img>`s, and
the container height already changes per screenshot aspect ratio, so it isn't
a drop-in.

**`RemiliaMincho` is the only font** — body text, wordmark, coordinates and
all — self-hosted in `frontend/public/fonts/` and taken from remistats.net.
`--sans` is the single family variable; there is no `--mono` or `--display`.

It used to be three: `RemiliaWestern` for the wordmark and JetBrains Mono for
figures. The user preferred the look with both off. Dropping the mono font
turned out to be free rather than a trade: **RemiliaMincho's digits are all
exactly the same width** (measured at 6px each at 12px), so the coordinate
readout doesn't jitter as it updates, which was the only reason a mono face
was there. Losing JetBrains Mono also removed the site's only external
requests — there is no longer any call to fonts.googleapis.com.

The one exception is `#formArt`, the braille decoration in `#formPreview`
above the upload fields, which uses a local monospace stack. Block art needs the
same advance for every character or the rows skew, and RemiliaMincho has no
braille glyphs — every one, including the U+2800 blanks the art is padded
with, would otherwise be resolved by a per-glyph fallback at whatever width
that font used. The stack is all system faces, so the site still makes no
external font request.

Form controls need an explicit `font-family`: `<input>` and `<select>` don't
inherit one, and this stylesheet has no `font: inherit` reset, so they'd fall
back to the browser default. `RemiliaWestern-Regular.woff2` is still in
`fonts/` — unreferenced, but there if the wordmark ever wants it back.

**`[hidden]` needs `!important` here.** `#side > .module` sets an explicit
`display: flex`, which outranks the UA stylesheet's `[hidden] { display:
none }` — without the override in `style.css`, the detail and upload panels
are permanently visible even though `app.js` toggles the attribute correctly.

### Clicking pins

`moved` is reset on **every** pointerdown, before the early return for pins.
Left stale from an earlier drag it made a pointerup on a pin look like the end
of a drag, so a press that slipped a pixel off the pin got neither the pin's
own click nor the near-miss fallback and silently did nothing.

Hovering a pin raises a preview card (`#pinPreview`) after
`PREVIEW_DELAY_MS` — the delay stops a sweep across a cluster strobing one
card per pin, and costs nothing visible because `preload` fires on the same
event. It lives in `#stage`, not `#canvas`, so the map transform doesn't scale
it, and is positioned from the pin's screen rect: above by default, flipped
below near the top edge, clamped to the panel because `#stage` clips overflow.

Two things about it are load-bearing. `pointer-events: none` — the card sits
over the cursor's approach path, so without it the pointer leaves the pin the
moment the card appears, hides it, re-enters, and flickers forever. And
`applyTransform` hides it, because the position is derived from a rect that
any pan or zoom invalidates. It's mouse-only: a touch tap fires `pointerenter`
too, and the card would then sit over the map until the next tap.

Near misses are resolved by distance (`nearestPin`, `PIN_SLOP`) on stage
pointerup, **not** by enlarging pins with an invisible halo. A halo works for a
lone pin but covers its neighbours' circles wherever pins cluster, so at low
zoom a pin the cursor was directly over would hand its click to the one next
to it. Distance can't do that — the pin under the cursor is always nearest.

**Pins within `CLUSTER_PX` (22) screen pixels fold into a numbered bubble**
(`updateClusters` in `app.js`), so a pile no longer offers only its topmost
pin. It matters most on the ball's small manor map, where many photos come
from one ballroom. Groups merge by weighted centre until no two centres are
within reach; seeding a group from one pin instead left bubbles overlapping
each other, the very thing this exists to stop. Distance is in screen pixels,
so it re-runs from `applyTransform` whenever the **scale** changes (not on
pan). Folded pins stay in the DOM with `.in-cluster` (`display: none`), so
`pinsById` and the viewer's highlight keep working; `markOpenCluster` lights
the bubble that holds the open shot. `nearestPin` walks the pin layer's
children so bubbles catch near misses too.

Clicking a bubble opens **`#clusterList`**, every screenshot in it with a
thumbnail, rather than only zooming: photos taken from the same spot share
coordinates and no zoom ever separates them. Its **Zoom in** fits the
members and hides when they share one spot or the map is at `MAX_SCALE`. It
sits in `#stage` like `#pinPreview` but takes clicks, so `pointerdown`
and `pointerup` on the stage both skip it, and its `wheel` stops propagation
so scrolling a long list doesn't zoom the map. Any transform, a press
elsewhere on the map, or Escape closes it.

## Coordinate math

The map render is 1:1 — one pixel per block. Converting a screenshot's world
coordinates to a position on the map is therefore pure subtraction, with no
projection involved:

```
mapPixelX = (worldX - MAP_ORIGIN_X) / MAP_SCALE
mapPixelY = (worldZ - MAP_ORIGIN_Z) / MAP_SCALE
```

`MAP_ORIGIN_X` / `MAP_ORIGIN_Z` are the world coordinates of the **top-left
pixel** of the map image. `MAP_SCALE` is blocks per map pixel — 1 for the full
resolution tiles, higher only if the render gets downscaled.

**The view is clamped so the panel's background is never visible behind the
map.** `minScale()` is the covering scale (`max` of the two stage/map ratios,
not `min`), and `clampView()` in `applyTransform` bounds pan to the overhang —
zoom alone isn't enough, since you could otherwise drag an edge inward. The
deliberate trade-off: in a panel that isn't square you can no longer see the
whole map at once, because fitting it would have to letterbox. A
`ResizeObserver` on `#stage` re-clamps, since resizing changes what covering
means.

Note the axes: Minecraft's **Z** is the vertical axis on a top-down map, not Y.
Getting these confused transposes every pin.

If all pins are offset by the same amount, the origin values are wrong. If the
offset grows with distance from one corner, `MAP_SCALE` is wrong.

## Map tiles

Each source render is 11–12k pixels square (~150–200MB PNG), too large to
display as a single image — a browser needs roughly 490MB of RAM to decode
one. Each is sliced into a 256x256 WebP pyramid instead, 7 levels, generated
by `make-tiles.py`. Four are committed:

| Layer | Source | Tiles | Origin |
|---|---|---|---|
| `default`, `night` | 12288 x 12288 | 3074 | `-6144 / -6144` |
| `nether` | 11360 x 11360 | 2748 | `-5680 / -5680` |
| `end` | 11328 x 11328 | 2748 | `-5664 / -5664` |
| `ball` (manor) | 464 x 576 | 13 | `-256 / -448` |

**The overworld's bounds changed once already**, which is the thing to
remember before assuming any number here is fixed. It was 11360 at
`-5680` until the October 2026 re-render. Nothing broke, because every
coordinate conversion reads the origin for the dimension it's drawing and the
pyramid's own manifest for its size — but a hardcoded 11360 or -5680 anywhere
would have silently misplaced every pin.

12288 is also 48 tiles exactly, where 11360 was 44.375 and left a ragged
part-tile edge at every level.

Level 0 is full resolution; each level above halves it. At level `z` one tile
covers `256 * 2^z` map pixels. The viewer picks the level where a tile pixel is
about one screen pixel (`z = round(log2(1/scale))`) and loads only the tiles
intersecting the viewport.

**Level `BACKDROP_LEVEL` (4) is the underlay**, all 9 tiles of it, so a tile
that hasn't arrived shows a coarser version of the right place instead of a
gap. It used to be the single level-6 tile — 16KB, but only 177px for the
entire world, so coarse that any gap looked like the map had vanished rather
than gone soft. Level 4 is 9 tiles / 240KB and holds the whole map at 710px.

It is `display: none` whenever the current level covers the viewport
(`viewportCovered`), and only painted during transitions. Left visible it is 9
images CSS-upscaled to 4096px each — 32768px apiece at full zoom — under
everything, which was heavy enough to make the compositor thrash. Coverage is
re-checked in `scheduleTiles` on every transform change, not just when tiles
settle, so a zoom-out that opens a gap gets the underlay in the same frame.

**`#canvas` must not have `will-change: transform`.** It pins the map into a
permanently promoted compositing layer; at the map's extent that layer is
large enough that the browser starts discarding and re-rasterising it, which
showed up as the whole map blinking out when a drag started and even unrelated
images (the screenshot panel) flickering. For the same reason the three layers
inside it are left unsized — every child is absolutely positioned, so sizing
the containers to 11360px changed nothing visually but stretched the paint
bounds to the whole map at every zoom.

`manifest.json` is generated, not hand-written. Regenerate it by rerunning the
script rather than editing it.

**Tiles are WebP, and there is no progressive/interlaced option.** Only PNG
(Adam7) and JPEG have one; WebP and AVIF decode in a single pass, so a tile
either shows or doesn't. The low-res-to-high-res effect comes from the pyramid
plus the resident underlay, not from the image format — that *is* the
mechanism, so don't go looking for an encoder flag. Re-encoding to AVIF q60
measured ~52% smaller than the current WebP q90 — 99MB → ~47MB, measured
across the two overworld pyramids when those were the only ones — if bandwidth
ever matters more than the Safari <16.4 cutoff. There are four now.

**The offscreen prune must use the same margin as `needed`.** `needed` covers
the viewport plus `TILE_MARGIN` tiles of prefetch, so pruning the current
level against the bare viewport deleted every margin tile on the same pass
that created it — a ring of tiles requested and thrown away on every pan
frame, visible as flickering around the edges, and it also kept the viewport
from ever counting as covered. `needed` is the authority for the current
level; other levels use the same margin.

Whether the outgoing level may be dropped is derived from the images
(`img.complete`), never accumulated in a counter, and is always measured
against `renderedLevel` rather than the live `scale`. Both parts caused real
bugs: comparing against the live scale deleted the tiles physically on screen
whenever one finished loading mid-zoom (an intermittent flicker to the bare
backdrop), and a counter leaked upward whenever a tile was removed while still
in flight, since an aborted request fires neither `load` nor `error`.

Tile *loading* is intentionally lazier than tile *drawing*, but **only when
zooming in**. Because the CSS transform rescales whatever is already on
screen, zooming in can wait `TILE_SETTLE_MS` and then fetch just the level it
landed on — the coarser tiles already up still cover the whole viewport
meanwhile, so nothing is missing, and it avoids downloading every level swept
through (a 30-step wheel zoom fetched 58 tiles to display 16).

Zooming **out** must not be deferred. The finer tiles on screen only ever
covered the smaller viewport, so zooming out exposes map they never reached;
deferring there left real gaps and was what made chunks appear to flicker in
and out during a fast zoom. Panning is likewise immediate, just coalesced to
one update per frame. Outgoing tiles are kept until the incoming level has
finished loading, so a zoom never drops to the underlay unnecessarily.

### Layers and dimensions

Each layer is a separate pyramid under `frontend/public/tiles/<layer>/`, all
committed — four of them now, 2748 tiles each. Every entry in `LAYERS` (top of
`app.js`) declares a `dimension`. `default` (day) and `night` are two
renderings of the **overworld**; the Nether and the End are a single layer
each, since neither has a day/night cycle. (A topographical layer was
considered and dropped in favour of the End.)

**Layers sharing a dimension must be rendered from the same world bounds at
the same resolution** — they're the same place drawn differently, which is
what lets Day/Night keep the pan/zoom and the pins. A layer rendered from
different bounds would silently misplace every pin on that layer only.

**Different dimensions are different worlds** and share nothing:

- Each has its own origin, served per-dimension by `config.js` from
  `MAP_ORIGIN_X/Z` (overworld), `NETHER_ORIGIN_X/Z` and `END_ORIGIN_X/Z`.
  `applyOrigin()` swaps them on every layer change; every coordinate
  conversion depends on it.
- Pins are filtered by `dimension` (`applyDimensionFilter`). Coordinates
  aren't comparable across worlds — overworld (735, 3980) and end (735, 3980)
  are unrelated places — so `shots` holds only the current world's, and the
  viewer, nearby and random all inherit that scoping.
- Switching dimension re-fits the view instead of preserving it, and resets
  the viewer, because the coordinates underneath now mean something else.
- Pyramids in different dimensions may be different sizes; the tile code
  already reads `width`/`height` from each layer's own manifest.

The switcher is two rows, world then style, each hidden when it has nothing to
offer. With all three worlds built the dimension row always shows; the style
row appears in the overworld only, the other two having one layer each.

`screenshots.dimension` is `NOT NULL DEFAULT 'overworld'`, which backfilled the
rows written before it. The mod's filename carries **no** dimension and it
can't be inferred, so the upload form asks; the field is hidden while only one
world has a map. The backend falls back to `overworld` for anything not in its
`DIMENSIONS` set, since an unknown dimension has no map to draw the pin on.

Dimension buttons follow first appearance in `LAYERS`, so that array's order
is the UI order: Overworld, Nether, End. Neither the Nether nor the End has a
day/night cycle, so each is a single layer and shows no style row.

**The Nether's 1:8 ratio with the overworld does not apply here.** Each
dimension is its own coordinate space, and a Nether screenshot pins on the
Nether map at its own Nether coordinates — no conversion. The ratio would only
matter if the two were ever overlaid, which they aren't.

**All three dimensions are different sizes**, and that is fine, because
geometry is read per layer from its own manifest: the overworld is
12288 x 12288, the Nether 11360, the End 11328. Origins are set on the
**frontend** service as `MAP_ORIGIN_X/Z` (overworld), `NETHER_ORIGIN_X/Z` and
`END_ORIGIN_X/Z`.

The End's origin was derived, not guessed: that render is centred on world
(0, 0), so its top-left is half its width out, `11328 / 2 = 5664`. Every
origin here is chunk-aligned — `-6144/16 = -384`, `-5680/16 = -355`,
`-5664/16 = -354` — which is a useful sanity check, since an origin that
isn't a multiple of 16 is usually a misread and offsets every pin in that
world.

### Instances

An **instance** is a whole separate map — a different server or event —
one level above dimensions. `INSTANCES` at the top of `app.js` lists them and
every `LAYERS` entry names its `instance`. Two exist: `smp` (Overworld, Nether,
End) and `ball`, the **Remilia Grand Ball**, held in December 2026 on a
separate manor map. They're shown as browser-style tabs along the top of the
map panel (`#instanceTabs`) with arrows on the stage's left and right edges
(`#instPrev`/`#instNext`); switching slides the map out in the direction of
travel and the next one in from the other side.

- **An instance is just a set of dimensions**, so pins, origins and the upload
  form all keep working per dimension. The ball's world is `manor` in the
  database, the backend's `DIMENSIONS` and the frontend's `ORIGINS`, so a ball
  photo can never land on an SMP world. `dimensionsInUse()` is scoped to the
  current instance, which is what keeps the switcher rows and the upload
  form's world picker from offering another instance's worlds.
- **Tabs remember their state** like browser tabs: `instanceViews` keeps each
  instance's layer, zoom and pan, and coming back restores them instead of
  re-fitting.
- **The slide animates `#stage`, never `#canvas`.** Animating the canvas
  promotes it to a compositing layer at full map extent (the same failure as
  `will-change: transform` above) and visibly blanked rows of tiles mid-slide.
  The arrows are siblings of `#stage` so they stay put, and
  `#mapModule > .module-body` clips the slide.
- The manor render comes from **`render-ftbchunks.py`**, not JourneyMap: it
  stitches the FTB Chunks client cache (`.minecraft/local/ftbchunks/data/
  <server>/miladycraft_manor/`) into one PNG, cropped to the manor grounds
  with its box argument (`-256 -448 208 128`, framed by the user: pond to the
  bottom of the road loop). Unexplored corners inside the box fill with snow. Block colours are an
  approximation from block names, since the game's textures aren't available
  offline. Its origin has a code default in `frontend/server.js`
  (`MANOR_ORIGIN_X/Z` override it), which must match that box.

Adding another instance: render it, `make-tiles.py` it into
`tiles/<layer>/`, add an `INSTANCES` entry and its `LAYERS` with a new
dimension, then that dimension to `DIMENSION_LABELS`, the backend's
`DIMENSIONS`, `ORIGINS` and `LAYER_FOR_DIMENSION` in `frontend/api.js`.

### Regenerating from a JourneyMap export

The overworld render now comes from JourneyMap's own export (in game: a full
map export, which writes `screenshots/journeymap_export_<server>_<date>/`)
rather than a single rendered PNG. `stitch-journeymap.py` turns that into the
one image `make-tiles.py` slices:

```
python stitch-journeymap.py "<export>/overworld" day night
python make-tiles.py frontend/public/MAP.png      frontend/public/tiles/default
python make-tiles.py frontend/public/MAPNIGHT.png frontend/public/tiles/night
python make-ccmap.py  frontend/public/MAP.png     frontend/public/ccmap
python make-button.py
```

Three things that export forces, none of them optional:

**The bounds are region-aligned, so they are not yours to choose.** JourneyMap
writes whole 512-block regions, so the stitched image always starts on a
multiple of 512 — which is why the overworld moved from `-5680` to `-6144`.
The script prints the origin to set; set it, or every pin in that world is
offset by the difference.

**Styles must share one set of bounds.** Day and night are two renderings of
the same place and the viewer keeps the pan, zoom and pins across a switch, so
the script computes bounds across every style asked for at once rather than
per style. Re-rendering day without night also leaves the two showing
different *world states* — nothing breaks, but buildings appear and vanish as
you flip.

**Unexplored area arrives transparent**, including whole missing regions (the
four corners here were never visited). The view is clamped so the panel
background is never visible behind the map, so that transparency would show
the page through the world. Everything is composited onto an opaque near-black
backdrop, deliberately not ocean blue — unexplored is not water, and
pretending otherwise misleads.

`make-ccmap.py` needs **numpy**, which `make-tiles.py` and
`stitch-journeymap.py` don't.

### Archived snapshots

`frontend/public/tiles/archive/<capturedAt>/<layer>/` holds past renders for a
future timeline feature, indexed by `tiles/archive/index.json`. Each carries
its **own origin and size**, and they are not interchangeable — drawing the
2026-07-30 snapshot with today's origin would put every pin 464 blocks out.

Archives drop **level 0**, which is roughly three quarters of a pyramid's
bytes (48MB of 65MB), so a snapshot stops at 2 blocks per pixel. `minLevel` in
its manifest says so.

Note git already preserves every replaced tile in history, so archiving is
about being able to *serve* an old snapshot, not about keeping it.

Adding a further dimension: run `make-tiles.py` into
`frontend/public/tiles/<id>/`, add a `LAYERS` entry with its `dimension`, add
that dimension to `DIMENSION_LABELS` and to the backend's `DIMENSIONS` set,
and set its origin variables. Source PNGs stay out of git (`.gitignore` has
`frontend/public/MAP*.png`) — only the tiles are committed.

## Claimed chunks

Claims are drawn from **data**, never baked into the map render. A painted
overlay can't say who owns the pixel under the cursor, claims change without
anyone re-rendering an 11360px PNG, and rendering from data lets each team's
colour come from a hue like every other surface on the site.

`frontend/public/claims.json` is generated by `make-claims.js` and holds, per
team, chunk rectangles per dimension. Coordinates are **chunk** coordinates
(block / 16); a chunk is 16 map pixels at 1:1 and every origin is
chunk-aligned, so claims land exactly on the grid.

**Where the data comes from, because it is not obvious.** The server runs FTB
Chunks, which pushes claims to each client over its own protocol and **never
writes them to disk** — the client cache under `local/ftbchunks` holds map
bookkeeping only (one entry per explored chunk, a constant and a timestamp),
and JourneyMap stores LOD tiles. The one readable channel is JourneyMap's web
map: enable it in game (J → Options → Web Map) and
`http://localhost:8080/polygons` serves the claim overlay as chunk-aligned
boundary rings with each team's colour. Its own web UI renders blank in 6.0.2;
the data endpoints work anyway. Captures live in `claims-source/`.

That capture answers **for the dimension the player is standing in**, so each
world has to be captured from inside it. Only the overworld exists so far
(295 polygons, 91 teams, 12906 chunks).

**The capture has no names**, of teams or players — only geometry and colour,
and JourneyMap's web map exposes no marker, text or label endpoint that would
carry them (its polygons have a `fontColor`, so the label exists in the mod's
overlay object; the web serialiser just drops it). They have to be read off
the in-game map by hand.

`claims-source/owners.tsv` is where that goes: one row per claim with its
colour, size and a coordinate inside it, and an owner column. A leading `~`
marks a RemiliaNET handle — the same tilde the profile URLs use, and it stays
out of anything displayed. `make-claims.js` reads it and keys on **colour**,
not the generated `Claim NN` label, since colour is the only identity FTB
gives that survives claims being added, dropped or resized while the
numbering is just size order.

**That file is the authority, and an empty owner cell means "nobody"** — not
"no opinion". It used to be skipped, which meant clearing a cell fell through
to whatever `claims.json` already said and silently restored the name you had
just deleted. Only a colour the file never mentions at all falls back to an
edit made straight into `claims.json`.

`handle` is deliberately a RemiliaNET handle rather than a Minecraft name, for
the reason under *Identity and sign-in*: nothing maps one to the other, so a
guess would credit whoever happens to hold the matching handle. A claim with
one raises that account's profile card; the rest carry their name in a
`title`.

**Claims keep their FTB colour and are not re-themed to the owner's account
hue**, even though signing in re-themes the rest of the site from exactly
that. These colours are what players see on the in-game map, and a claim
reading as a different colour here than in game is worse than one that
doesn't match the site palette. It would also cost a profile request per team
on every load.

The polygons are boundary rings, so `make-claims.js` rasterises them to chunk
cells — even-odd scanline sampling each chunk's centre, with hole rings thrown
into the same edge list so even-odd excludes them for free — then merges cells
into rectangles: runs along x, then identical runs merged down z. That matters
for the DOM: 12906 chunks become **854 rectangles**. `renderClaims` in
`app.js` merges the same way, so a hand-authored claim and an imported one
come out identical.

**The fill and the outline are drawn separately, and that is not an
optimisation — it's the only way to avoid interior seams.** Bordering the
merged rectangles draws every join between them, which reads as lines running
through the middle of a claim, and no amount of extra merging removes them:
an irregular claim has rows of different widths, so it *must* split into
rectangles somewhere. `outlineSegments()` instead keeps the chunk edges with
nothing claimed on the far side, and merges the runs along their own axis. A
solid rectangular claim therefore yields exactly 4 segments however many fill
rectangles it split into; a 525-chunk irregular one yields 172 rather than
4 × 60. `.claim-edge` is `pointer-events: none` so an edge never steals the
hover from the fill under it — the same flicker `#pinPreview` avoids.

**`#claims` must carry its own `z-index`.** `#tiles` has one, so a claim layer
at the default `auto` is painted over by the terrain — the elements are there,
hover works, the styles apply, and nothing is visible. It sits at 2, between
the tiles and the pins, and `#pins` moved to 3. Claims stay *under* the pins
deliberately: a claim covers many chunks and would otherwise swallow every pin
click inside it. Verify a change here with `elementFromPoint` over a claim's
centre rather than by reading computed styles, which look correct either way.

**Every claim raises `#profileCard`, and none carries a `title`.** The two
differ only in where the contents come from: a linked claim goes through
`attachProfileCard`/`showProfileCard` and fetches the RemiliaNET profile, an
unlinked one through `attachClaimCard`/`showClaimCard`, which fills the same
element locally — `miladycraft.png` as the avatar, the claim's name, and
`miladycrafter · N chunks` where the beetles line goes. Its hue is
`--theme-h` rather than the claim's own colour, so it stays in one palette and
follows a signed-in visitor's theme like every other surface.

`showClaimCard` still bumps `profileToken`, even though it fetches nothing: a
RemiliaNET request from an earlier hover may be in flight, and without
invalidating it that response lands on top of the local card a moment later.

No `title` on either, because the native tooltip appears *after* the card, on
top of it, saying strictly less — and it can be neither styled nor positioned
out of the way.

Note the card can't be captured in a screenshot: `hideProfileCard` is bound to
`resize`, which a capture triggers. Verify it through the DOM instead.

## Link-back buttons

`frontend/public/button/` holds an 88x31 button and a 468x60 banner — the
00s webring kind — for other sites to link back with. Both are generated by
`make-button.py` from the level-4 day tiles and `miladycraft.png`, so rerun it
after a re-render rather than editing the GIFs. The 88x31 text is a hand-drawn
5x7 bitmap font in the script: any antialiased face is mush at that size.
Frames store only changed pixels (the rest transparent), which took the banner
from ~520KB to ~110KB. `button` is in `CACHED_DIRS` because it's hotlinked.

## Public API (for remibooru profiles)

**`API.md` at the repo root is the consumer-facing reference** — that's what
goes to whoever is building the remibooru side. Keep it in step with any
change to a response shape; it documents the contract, this section documents
why the contract is what it is.

Three endpoints so another site can show where a player's base is:

```
GET /api/v1/players/:handle            JSON
GET /api/v1/players/:handle/base.png   an image, for a bare <img> tag
GET /api/v1/players/:handle/embed      a card, for an <iframe>
```

All three are public, unauthenticated and `Access-Control-Allow-Origin: *`.
They expose a base point the player chose to publish, their claim and some
counts — nothing the map doesn't already show anyone who opens it.

**They live on the *frontend* service** (`frontend/api.js`), even though the
data is the backend's, because the two halves of an answer are here:
`claims.json` and the tile pyramid. The frontend fetches the player from the
backend and merges. That also gives consumers one public origin — the custom
domain — instead of needing to know about two services. `ORIGINS` in
`frontend/server.js` is read once at module level and shared with the API, so
the map and a cropped image can't disagree about where a world starts.

**The player picks their own base point; it is not derived from their claim.**
Several people hold chunks scattered right across the map — `goul` has 746 of
them spread over 9200x10480 blocks — so the centre of what someone owns is
frequently open ocean. `PUT /me/base` takes `{x, z, dimension, label}` from a
signed-in account; the body says *where*, never *who*, which comes from the
verified token.

`verified` means the point sits inside a chunk that account actually claims.
It is **computed on read, never stored**, so re-importing claims can't leave a
stale `true` behind — someone who unclaims their base stops being verified at
the next import. An unverified point is still served: free rein was the
point, the flag just says whether we could corroborate it.

The backend decides that from **`backend/claims.json`**, a copy
`make-claims.js` writes alongside the frontend's. Both come from the one
script so they can't drift. It's a committed copy rather than an HTTP fetch
because the two deploy from separate roots and a fetch would make this
service's startup depend on the other being up mid-deploy. Missing is not
fatal: every base then reports unverified, which is the honest answer when it
can't be checked.

**The image endpoints answer 200 with a card, never 404.** A profile embeds
these in an `<img>`, and a 404 renders as a broken image; "no base set" is a
real answer to a real question. Same for an upstream failure. That card uses
`no-base.gif`, composited rather than embedded in the SVG — SVG can't
reference a local file, and inlining 56KB of base64 on every miss is wasteful
when sharp can overlay it. It's decoded once and kept.

**Text in a generated image must go through sharp's `text` input with an
explicit `fontfile`, never `<text>` in the SVG.** The container has no fonts
installed, so an SVG asking for any family at all draws a row of tofu boxes —
and it looks perfect in development, because the development machine has
fonts. `frontend/fonts/RemiliaMincho-Regular.ttf` is the site's own face
converted from the woff2 the page loads (Pango reads TTF/OTF, not woff2), kept
outside `public/` since only the server uses it. Two traps inside that:
Pango's `foreground` wants `#rrggbb` and throws on an `hsl()` string, and
sharp shrink-wraps the text image to the text, so `align` does nothing and
centring has to come from the measured width.

**Setting a base is `#baseBtn`, in the account box**, so it appears only when
signed in and disappears on sign-out along with the marker — a base belongs to
an account, and leaving the last person's on screen would be wrong. It arms
the same map-click pick the upload form uses, which is why `setPicking` now
takes a **purpose**: two flows wait for a map click, and without it the click
lands in whichever was written first. `#baseMarker` shows where it is, only in
the world it's in, sized in map pixels so it scales with the terrain like a
pin, and `pointer-events: none` since it marks a point rather than offering
anything to click.

`verified` on the button ("Base set ✓") is reported from the response, never
guessed from the click — the backend owns the claim data, so it owns that
answer. There is no UI for `DELETE /me/base`; moving the base is the common
case and removing it isn't.

`?blocks=` sets how much world is covered (128–8192, default 512); the output
is always 512px. The pyramid level is chosen from that span, so asking for
4096 blocks reads level 3 rather than stitching 256 full-res tiles and
discarding seven eighths of each. Tiles are stitched, cropped, then resized —
`extract` has to run on a fresh `sharp` pipeline, since sharp fixes its order
of operations and an extract in the same chain would pre-date the composite.
Resizing uses `nearest` so blocks stay crisp.

The claim is drawn **fill without stroke, plus a separate outline** from
`outlineSegments()`, the same split and for the same reason as the live map:
stroking each merged rectangle draws every seam between them. The two
implementations are deliberate duplicates — one runs in the browser, one on
the server — so a change to either should be made to both.

`sharp` is now a frontend dependency as well as a backend one.

## In-game map (ComputerCraft)

The Minecraft server runs a CC:Tweaked program that draws this same map on
a monitor, with the pins on it and live player positions the website
cannot show. It lives in `frontend/public/cc/` and is served as static
files, so a computer in game installs one with
`wget <site>/cc/map.lua map`. `startup.lua` relaunches it, because a
computer reboots when its chunk reloads and runs only `startup`.

**The backend now has a consumer that is not a browser.** That is the
thing to know before changing an endpoint. A CC computer parses these,
and a change that a browser shrugs off will silently break the map in
game — nothing throws, the pins just stop appearing:

- `GET /screenshots` — read for `id`, `filename`, `x`, `z`, `caption`,
  `dimension`, `remilia_handle` and `likes`. Renaming or nesting any of
  those breaks it.
- `GET /config.js` — parsed with a *string match* on
  `window.CONFIG={...};` for `apiUrl` and `origins.overworld`. It reads
  that rather than taking a second address to configure, so the map
  origin can only ever be set in one place. The literal
  `window.CONFIG=` prefix and trailing semicolon are load-bearing.
- `GET /cct/:name` — see below.

**CC has no image decoder**, so the WebP pyramid is unusable in game and
the terrain is re-encoded by `make-ccmap.py` into
`frontend/public/ccmap/` — a third consumer of the same `MAP.png` that
`make-tiles.py` slices, not a consumer of its output. 310 tiles, 6.2 MB,
committed like the WebP ones. Overworld day only.

What a CC monitor draws is a character grid: 164x81 cells at most (an 8x6
advanced monitor at text scale 0.5), each cell carrying 2x3 subpixels
through the block glyphs at codepoints 128-159, but only **two colours
across all six**. So the encoder works per cell — pick the best two
palette entries for those six subpixels and the bit pattern separating
them — and precomputes `term.blit`'s three arguments, because the server
runs `computer_threads = 1` with a 5 ms budget and the client should do
no conversion at all.

Sixteen palette entries, of which **three are reserved** (chrome, pin,
player). Without that an overlay has no colour guaranteed to contrast and
pins vanish over matching ground.

**The two encoders deliberately fit their palettes differently.** Terrain
uses frequency-weighted k-means over distinct colours; screenshots use
frequency-weighted median cut over raw pixels. Measured, not assumed: on
terrain the distinct-colour fit scored 21.6 mean error against 27.6 for
PIL's median cut and was the only one that kept the badlands, but on a
screenshot the same idea scored 23.0 against 12.5 and crushed the sky to
white. A map is flat colour-coding where rare biomes matter; a photo is
smooth gradients where dominant tones do.

`GET /cct/:name` re-encodes an upload the same way, at whatever character
grid the monitor asks for, so touching a pin opens the screenshot on the
monitor. It follows `/thumbs/` exactly — `STORED_NAME` validation,
in-flight dedup, generated on first request, cached on the volume beside
the original as `<name>-cc-<cols>x<rows>.cct`. Each screenshot carries its
own sixteen colours, so opening one swaps the monitor palette and closing
it swaps back; the map palette is fitted to terrain and renders a sunset
as mud.

`ccmap` and `cc` are **not** in `CACHED_DIRS`, so both are served
`no-store` and a regenerated tile or an edited program is live as soon as
the deploy is. There is nothing to gain by adding them: CC's `http` API
does no HTTP caching and no browser requests them.

Two things about CC that cost real time to find, so don't rediscover
them. **Advanced Peripherals registers snake_case type names** —
`player_detector`, `chat_box`, `me_bridge`, `geo_scanner` — where the docs
and older versions say camelCase, and `peripheral.find` with a wrong name
returns nil silently rather than erroring. Every program tries both
spellings and then falls back to identifying a peripheral by the methods
it exposes, which is also how the Mekanism reactor adapter is found since
Mekanism builds its type name from the tile at runtime. And **a monitor
that re-forms after a chunk reload comes back on CC's stock palette and
default text scale**, not ours — `monitor_resize` has to restore all
three or the map redraws through the wrong sixteen colours.

Worse, that monitor can also come back with the *client* stuck on the
frame it last rendered while the server-side terminal is perfectly up to
date. Writing to it then changes nothing anybody can see, and the program
cannot tell from inside: `getSize` answers, `blit` succeeds, every refresh
marks the terminal dirty, and the picture never moves.

**That one is an upstream bug and cannot be fixed from Lua.** It is worth
knowing which of the three well-known workarounds apply here, because two
of them do not:

- *"Use a chunk loader"* is the usual answer online, and it is aimed at
  [#1146](https://github.com/cc-tweaked/CC-Tweaked/issues/1146) — monitors
  going blank after a chunk unload. That was **fixed in CC:Tweaked 1.110**
  and the server runs 1.120.0, so it is already handled. Force-loading is
  still worth doing so the computer never has to reboot at all, but it is
  not the cure for a frozen picture.
- *"Redraw in a loop every second"*
  ([#1737](https://github.com/cc-tweaked/CC-Tweaked/issues/1737)) fixes the
  usual shape of CC program — draw once at boot, then idle — which sends
  nothing at all after a reload. `map.lua` already redraws every two
  seconds, and `Terminal.blit` calls `setChanged()` unconditionally with no
  comparison against what is already there, so the updates are being sent
  regardless. Same symptom, different failure.
- *"Break and replace the monitor block"* does work, and #1146 is precise
  about which one: it has to be the block the computer is actually
  connected to. That is the recovery when it happens, not a prevention.

The real suspect is the **TBO renderer**.
[#1560](https://github.com/cc-tweaked/CC-Tweaked/issues/1560) is this
symptom exactly — server only, freeze on logout or teleport near the
monitor, program running normally — and is open as *cannot reproduce*; its
reporter ran Rubidium + Oculus, where this pack runs their successors
Embeddium + Iris.
[#1140](https://github.com/cc-tweaked/CC-Tweaked/issues/1140) is the same
pairing, closed *wontfix*, traced into `MonitorTextureBufferShader.java`.
`monitor_renderer` defaults to `BEST`, whose fallback is a **GPU
capability check only** — there is no mod detection in
`MonitorBlockEntityRenderer`, so TBO is chosen even with a Sodium-family
mod installed that breaks it. Setting `monitor_renderer = "VBO"` in
`computercraft-client.toml` is the fix the
[CC wiki](https://github.com/cc-tweaked/CC-Tweaked/wiki/Monitor-renderers)
and shaderLABS both point at; VBO is slower and compatible with
everything. It is a **per-client** setting, so it belongs in the packwiz
overrides rather than one person's instance.

`forceRefresh` in `map.lua` is still worth keeping and does what it says —
`ServerMonitor.rebuild()` is what makes CC re-send a terminal in full,
`setTextScale` is the only thing reaching it from Lua, and it returns
early when the value is unchanged, so re-applying 0.5 over 0.5 does
nothing and the scale has to be bounced to 1 and back (rate limited,
since each bounce fires its own `monitor_resize`). That covers a stale
*server* terminal. It cannot do anything about a client that has stopped
reading the terminal, so don't reach for another Lua change when the
picture freezes — check `F3`+`A` and the renderer setting first.

The other programs in that folder (`shop.lua`, `reactor.lua`,
`pinfeed.lua`, `survey.lua`) are server toys and touch nothing here except
`pinfeed.lua`, which polls `/screenshots` the same way.

## Tags

People in a screenshot are tagged by RemiliaNET handle (`screenshot_tags`,
one row per person per screenshot, unique on `lower(handle)`). `GET
/screenshots` carries them as `tags: [{handle, by}]` — via a subquery, since a
second join alongside likes would multiply rows and inflate the like count.

- **Anyone signed in can tag anyone**, by the name they saw in game. That is
  tolerable only because `POST /screenshots/:id/tags` checks the handle
  against RemiliaNET (`resolveHandle`, cached, misses included) and stores the
  directory's own spelling, and every row records the verified account that
  added it. Tagging yourself skips the lookup — the token already proved it.
- **Removing** is open to the person tagged, whoever tagged them, the
  screenshot's uploader, and the admin token (`canRemoveTag`, decided from the
  verified token and stored subs, never from the request). The page shows the
  × by the same rule, compared by handle, purely so it doesn't offer a button
  that would fail.
- Tagging needs an account, like liking, for the same reason: a tag has to
  belong to someone to be traceable. Signed out, tags still show, and the row
  hides entirely when there are none.
- Capped at `MAX_TAGS` per screenshot.
- **Tags can also be added while uploading**, in `#formTags` on the upload
  form (signed in only). They're collected as a list first, each name looked
  up on the public profile API as it's added so a typo is caught at the form,
  then posted one by one through the same `POST /screenshots/:id/tags` once
  `/submit` answers with the new id — so the checks, cap and removal rules
  are exactly the viewer's. `/submit` itself takes no tags on purpose. A tag
  that fails after the upload is reported in the form message, never a reason
  to fail an upload that already succeeded. `MAX_FORM_TAGS` in `app.js`
  mirrors the backend's `MAX_TAGS`.
- **"Find a person"** is a tab beside Nearby under the screenshot
  (`#sideTabs`, styled like the instance tabs; the user asked for it there,
  "like chrome tabs"). It lists every photo on the current map a handle is
  tagged in *or* posted, as Nearby-style thumbnails. It **searches, it
  doesn't filter**: `shots`, the pins and the viewer's stepper stay whole,
  and a result opens like a nearby thumbnail. Substring match through
  `cleanHandle`, suggestions from the handles on this map. The query is kept
  in the URL as `?who=` (`history.replaceState`), and a link carrying it
  opens on that tab, so "all my ball photos" is shareable. The `#nearby`
  section therefore stays visible with a single screenshot. Frontend only:
  `GET /screenshots` already sends every tag.

## 777.network hub

The site is listed on the remilia.net hub at sevensevenseven.net
(777.network; docs at `/dev/docs`, the application and its key at
`/dev/apps`). The hub shows, beside someone's name in other remilia.net games,
which games and sites they're on right now — and for that it needs our
*server* to report who is here, with a key.

- **"Here" means a signed-in visitor with the page visible.** The page pings
  `POST /presence` every 45s while visible; the backend keeps the handles it
  saw in the last 90s and posts them to the hub's `/api/presence` every 60s.
  The handle comes from the verified token, never the body, and an anonymous
  ping is a no-op. Players on the Minecraft server itself are *not* reported:
  nothing here can prove who is in game, and the user doesn't run the server.
- **`HUB_KEY` lives on the backend service only.** Unset turns all of this off
  and the page hides the switch (`GET /me/hub` answers `enabled: false`). The
  hub's rules: keep the key on the server, send handles only, report only
  signed-in players, offer a hide switch, render tags as text.
- **The hide switch is `#hubBtn` in the account box**, through `GET`/`PUT
  /me/hub`, which proxy the hub's `/api/hidden` and `/api/hide` for the
  caller's own handle only. A 409 from the hub means they hid on the hub
  itself and can only show again there.
- The hub's front-page picture is `button/miladycraft-480x300.png`, made by
  `make-button.py` with the other link-back images.

## Decisions already made

- `DATABASE_URL` is set on the **frontend** service as well as the backend. The
  frontend doesn't currently use it — it reads everything through the backend's
  `/screenshots`. The user is aware and chose to keep it. Don't re-raise this.
- The frontend is plain HTML/CSS/JS served by a small Express server, not a
  framework. This was chosen to keep the stack the same on both sides.
- Tiles are committed to git rather than uploaded to the volume, so deploys stay
  a single `git push`.
- `MAP_ORIGIN_X` / `MAP_ORIGIN_Z` are `-6144` / `-6144` — the world coordinates
  of the top-left pixel of the overworld render. Set on the **frontend**
  service in the Railway dashboard, not in code. They were `-5680` until the
  October 2026 re-render moved the bounds; `stitch-journeymap.py` prints the
  value to use, so don't read it off F3 any more.
- Deleting a screenshot requires a shared `ADMIN_TOKEN`, checked against the
  `x-admin-token` header on `DELETE /screenshots/:id` (`backend/server.js`).
  There's no user-account system, so this is deliberately just a shared
  secret, not per-user auth. The frontend prompts for it and caches it in
  `localStorage`. Unset `ADMIN_TOKEN` disables deleting entirely (fails
  closed) — it must be set on the **backend** service in Railway.
- Players are asked to set the
  [ScreenshotSettings](https://modrinth.com/mod/screenshotsettings) mod's
  naming scheme to `<player>_<datetime>_<x>_<y>_<z>`. The upload form parses
  the **last three underscore-separated integers** in the chosen filename as
  x, y, z and auto-fills X/Z (`coordsFromFilename` in `app.js`) — it doesn't
  assume a fixed segment count, since Minecraft's own `<datetime>` format
  (e.g. `2026-07-30_14.11.05`) contains an underscore too. Only the
  coordinates and the datetime are read; the `<player>` segment is ignored.
- **No name is read out of a filename.** `playerFromFilename` used to parse the
  `<player>` segment by anchoring on the datetime; it is gone, along with the
  `player` form field. A filename is client-supplied text that anyone can
  rename, so it proves nothing — and once signing in could prove an identity,
  an unverified name beside a verified one was just a second, weaker answer to
  the same question. Don't reintroduce it.
- The credit therefore renders in exactly two ways, both in `renderCredit` in
  `app.js`: the linked handle when the row has one, or
  `DEFAULT_PLAYER` ("milady") when they weren't. The tilde is part of the
  profile URL only and is never shown beside a name. The viewer shows
  `Taken <date> by <name>`, or just `by <name>` when no date could be read.
- `screenshots.remilia_sub` / `remilia_handle` hold the account that posted a
  screenshot, both NULL for an anonymous upload. `sub` is the key that lasts —
  a handle can be renamed, `sub` can't — and the handle is a denormalised
  snapshot kept only so drawing the map needs no API call per pin. That makes
  it eventually stale after a rename, which is the deliberate trade against a
  request to RemiliaNET for every pin on the page.
- `likes` is one row per account per screenshot — `PRIMARY KEY (screenshot_id,
  remilia_sub)`, `ON DELETE CASCADE` so deleting a screenshot takes its likes
  rather than leaving rows pointing at nothing. Keyed on `sub` for the same
  reason screenshots are: a rename mustn't detach anyone's likes. Both routes
  (`POST`/`DELETE /screenshots/:id/like`) are idempotent and answer with the
  resulting `{ likes, liked }`, so the page never predicts a count and has
  nothing to unwind when a request fails. A foreign key violation (23503)
  means the screenshot was deleted mid-session and becomes a 404.
- `GET /screenshots` takes **optional** auth. Anonymous callers get every
  count — they aren't private — and `liked: false` throughout. Both "nobody
  liked this" and "nobody is asking" collapse to false through the same
  `COALESCE(bool_or(...), false)`, since comparing against a NULL sub is NULL
  for every row.
- `screenshots.player` still exists as a **legacy column**, no longer written
  or read. Kept rather than dropped because the rows written while it was in
  use still hold real values, and `DROP COLUMN` would throw them away for no
  gain.
- `DEFAULT_CAPTION` ("Untitled") works the same way for a missing caption —
  stored NULL, substituted at display, and rendered muted (`.is-untitled`) so
  a screenshot someone genuinely captioned "Untitled" still looks different
  from one that has no caption. The image's `alt` keeps the coordinates rather
  than the placeholder, which tells a screen reader something real.
- `screenshots.taken_at` is when the shot was taken, parsed out of the
  filename (`takenAtFromFilename`); `created_at` is when it was uploaded.
  The two parsers are independent on purpose — a stock, unconfigured
  `2026-07-30_14.11.05.png` yields a date but no coordinates, which is the
  common case, and the mod scheme yields both.
- `taken_at` is `TIMESTAMP`, **not** `TIMESTAMPTZ`. Minecraft writes the
  player's wall clock with no zone, so none is inferred; the user decided
  precision here doesn't matter. The driver's `timestamp` parser is
  overridden in `backend/server.js` to return the raw string, because the
  default builds a `Date` using the container's zone and would shift it.
  Nothing is stored per-upload beyond that, so don't present it as an
  absolute instant or compare it across players' zones.
- An unparseable `taken_at` is stored as NULL rather than rejecting the
  upload — it's derived from a filename the site doesn't control, so it must
  never be the reason a submission fails. Any future sort wants
  `COALESCE(taken_at, created_at)`, since old rows and unnamed files have none.

## Working with the user

New to git, GitHub, and Railway — this is their first deployed project. Explain
what a command does before suggesting it, and prefer showing the actual command
over describing it. They're on Windows; the repo is at `F:\monorepo`.

## Open

- A collaborator has repo access for the **remibooru.com** side. The things to
  hand them are the three `/api/v1/players/...` endpoints and the note above
  about `/screenshots` and `/config.js` having an in-game consumer, since
  neither is obvious from the frontend.
- An **isometric** base render is feasible without any server access, which is
  worth knowing because BlueMap isn't an option — it needs installing by
  whoever runs the server, and the user doesn't. FTB Chunks' client cache
  stores per-block terrain height in the **R channel of each region's
  `data.png`** (values 1–103, mean neighbour delta 0.09 — smooth, which is
  what a heightmap looks like and little else does), with `blocks.png` for
  colour and `grass`/`foliage`/`water.png` for biome tint, across all 572
  explored regions. Enough to render the chunky isometric view the user asked
  about, offline, from files already on their machine. Coverage is whatever
  that client has explored, and it's a snapshot rather than live.
- No submission moderation beyond deletion. Anyone who can reach `POST
  /submit` can still add a pin — deleting is now possible (admin-token
  gated), and RemiliaNET sign-in exists but deliberately doesn't gate posting,
  so neither one stops spam arriving in the first place. Worth a rate limit or
  an upload review step before sharing the URL widely. Requiring an account to
  post is now *possible*, and would be a real change in what the site is, so
  it's the user's call rather than a quiet fix.
- Claim owners are still partly unknown: 50 of 91 named, 16 linked to an
  account. The rest are `Claim NN` placeholders in `claims-source/owners.tsv`,
  and the tail is mostly single-chunk claims.
- Likes have no feed, sort or leaderboard. `GET /screenshots` returns a count
  and a `liked` flag per row and nothing reads them anywhere but the viewer,
  so "most liked" would be a frontend sort today and a query change if the
  list ever grows past what's sensible to send whole.
