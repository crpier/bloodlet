# Bloodlet server and web player

Internet radio written in Blood for Cloudflare Workers. Each station has
one timeline shared by MP3 listeners, the web player, recent plays and
now-playing updates. The local demo runs **After Hours** and **Daybreak**
on five original instrumental loops. Both include experimental recorded
[BRP/1](../brp/lab/BRP-1.md) alongside MP3.

Stations can be public, available to signed-in listeners, or restricted
to specific accounts and groups. See the [operator guide](OPERATIONS.md)
for configuration, Cloudflare deployment and recovery.

## Where the code runs

1. **Operator machine.** The [native publisher](publisher.blood) validates
   `radio()` and [resolves each source once](imports.blood) across stations
   and fallbacks. Blood indexes MPEG frames, [reads ffprobe tags](tags.blood)
   and selects covers. For BRP, [FFmpeg](companion.blood) decodes indexed
   frames for the 144-bin waveform and encodes aligned Opus packets.
   Blood generates salts, [derives Argon2id verifiers and assembles catalogs](assembly.blood).
   The [operator](operator.blood) hashes objects, transfers them via Blood HTTP and
   manages activation, status, rollback, backup and restore. See the
   [standalone build](OPERATIONS.md#build-and-publish).
2. **Worker.** The publisher and `station.wasm` share [catalog checks](catalog.blood).
   Blood checks [request policy](gateway.blood), the [release and saved accounts](activation.blood)
   and the [object inventory](inventory.blood). It compiles
   [station programs](program.blood), drives [MP3 and ICY delivery](pump.blood),
   plans [MP3 retries](continuous.blood) and
   [BRP reads](channel.blood), and [checks delivery](delivery.blood)
   after storage I/O. The [Durable Object](worker/index.ts)
   checks private R2 objects, switches revisions in SQLite, and owns sockets,
   session tokens and cancellation. Each coordinator has its own [Blood ledger](ledger.blood).
   It holds compiled stations, active streams and counters. [Site policy](serving.blood)
   resolves [grants](policy.blood), routes requests and rechecks listeners
   after account or station changes. The same ledger handles [stream admission
   and ticket expiry](sessions.blood), [account edits](management.blood),
   [health](health.blood) and [traffic reports](accounting.blood).
3. **Listeners.** The browser, Linux and Android compile the same
   [metadata parser](metadata.blood), [BRP message parser](wire.blood),
   [recovery rules](client.blood) and [listener engine](engine.blood).
   The same event handler processes previews, tuning, media keys and
   pauses. Blood compares the displayed and audible stations with the open
   subscriptions. Linux and Android also use the resulting directory of
   authorized stations to restore the saved choice. Both use the same
   [cover download queue](../native/cache.blood), [BRP decoder](../native/attempt.blood),
   [WebSocket client](../brp/network.blood) and
   [HTTP and SSE reader](../brp/exchange.blood). Native builds copy regular source files from
   this checkout into their own Blood packages. Make shared edits in
   `server/` and rebuild all affected clients.

## Web player

The browser runs [listener state](listener.blood), [BRP timing and buffering](receiver.blood)
and [waveform and drop geometry](visuals.blood) in Blood compiled to Wasm.
[Blood renders separate listener and administration pages](pages.blood)
from [shared fragments](player.blood). [ui.web](interface/view.blood)
projects the accessible controls. [browser.blood](browser.blood) builds
navigation targets, chooses playback from browser capabilities, validates
WebCodecs output and generates the drop's SVG updates. It decides when to
update the deck, media session and waveform. [Document state](document.blood)
reads the authorized directory, checks direct links and coordinates subscriptions.
[The grid](grid.blood) schedules station refreshes. [Deck updates](dom.blood)
describe DOM changes and audio commands. The waveform reads the displayed
station's schedule directly in Wasm and reuses the same drawing buffer.
[WebRadio](radio.blood) owns grants, block reservations and reconnect decisions.
[player.js](web/player.js) connects the
player to the DOM, navigation, storage and media keys. [brp.js](web/brp.js)
handles network I/O, WebCodecs and Web Audio. [console.blood](console.blood)
prepares dashboard rows. [The editor](editor.blood) coordinates refreshes
and validates login edits using the same
[login rules](identity.blood) as the Worker. [print.blood](print.blood)
selects cover colors and generates the demo artwork geometry and grain.
JavaScript binds forms and rasterizes the drawing commands with Canvas.

[The build](tools/build.mjs) stages an explicit list of browser modules
for `player.bin`, served as `/player.wasm`. The Worker keeps `station.wasm`
private. `directory.bin` is the separate `ui.web` build. The initial HTML
includes the Blood layout and [station cards](directory.blood), so the page
can display them while Wasm loads. Keep older receiver exports available
when updating assets: an open tab can fetch a newer module.

## Run locally

Requires Blood 0.0.23, Node 22.19+ with npm, `wasm-ld` (or Rust's bundled
linker), ffprobe and FFmpeg with libmp3lame, libopus and libsoxr. From the
`server/` directory:

```sh
npm ci --ignore-scripts
npm run dev
```

1. [Choose a station](http://127.0.0.1:8787/) to start listening.
   While listening, open another station to preview its schedule. Press
   the drop to switch. Keyboard Pause disconnects; Play rejoins live.
   The browser remembers the volume and mute setting across reloads.
   The player automatically chooses BRP/1 (160 kbps stereo Opus) when
   available and falls back to native MP3 when needed.
2. Open `http://127.0.0.1:8787/after-hours.mp3` in VLC or download the
   [playlist](http://127.0.0.1:8787/after-hours.mp3.m3u).
3. Inspect [now playing](http://127.0.0.1:8787/api/stations/after-hours/now),
   [history](http://127.0.0.1:8787/api/stations/after-hours/history?limit=5)
   or the SSE feed at `/api/stations/after-hours/events`.

The runner binds to loopback and uses the native publisher against local
workerd and disposable Miniflare R2. It needs no Cloudflare account.
Stop with Ctrl+C. Set `PORT` to
choose another local port. Builds and generated music stay in `.local/`.
Set `BLOODLET_STATE` to a private directory to retain R2 and SQLite between
runs. Set `BLOODLET_ADMIN_PASSWORD` to enable the `admin` account at
[/admin](http://127.0.0.1:8787/admin) locally. This account can monitor
and disconnect sessions. It has no automatic listening permission.
The [operator guide](OPERATIONS.md) covers publication, API access, recovery
and the separate staging and production bindings. Deployment is manual.

## Try your own MP3s

In a private working copy, replace the demo entries in [station.blood](station.blood) with the
[private station example](OPERATIONS.md#configuration). Choose one of
`files`, `directory` or `playlist` per station. The defaults are restricted,
listed and sequential. Set password variables outside the project. During
local development, `BLOODLET_PASSWORD` provisions a temporary `listener`
when no ordinary users are configured, and makes all stations restricted.
Restart `npm run dev` after editing Blood configuration, or publish a
revision to a running instance as described in the operator guide.

Import accepts MPEG-1 Layer III CBR and VBR at 32, 44.1 or 48 kHz. Use
one sample rate and channel count per station. The publisher validates
frame structure, removes file tags and seek headers from the stream,
extracts common metadata and supported embedded covers, and leaves source
files untouched. MP3 import alone does not decode every frame. Set
`brp: true` to prepare aligned Opus copies offline using FFmpeg with
libopus and libsoxr. Live DJ takeover
remains in the [research lab](../brp/lab/README.md).

## Project notes

1. [Workers implementation plan](PLAN.md)
2. [Initial scope](DESIGN.md#v1-scope) and [first prototype](DESIGN.md#first-prototype)
3. [Future priorities](DESIGN.md#post-v1-priorities)
4. [Design decisions and open questions](DESIGN.md)
5. [Radio terminology](GLOSSARY.md)

## Development

Use the latest [official Blood release](https://github.com/anomalyco/blood/releases/latest).
Before starting development, compare `blood -V` in the project directory
with the published version. After a toolchain upgrade, run:

```sh
blood check
blood test
blood test --release
```

`npm test` checks the TypeScript adapter, builds native Blood and Wasm,
and exercises local Worker, R2, MP3, metadata, access and BRP behavior.
`npm run test:browser` uses Chromium (`CHROMIUM` or `/usr/bin/chromium`)
to compare BRP samples with an uninterrupted decode, render the scheduled
blocks, check live recovery after a delayed first read, switch protected
stations and exercise the admin console.
On Linux, `node --test tests/media-keys.mjs` also checks Chromium's Play,
Pause, Play/Pause, Previous and Next actions with `dbus-daemon` and `busctl` on a private bus.
`npm run package:worker` makes two Wrangler dry-run builds using the
[example bindings](wrangler.example.jsonc). Run build
commands sequentially because Blood shares a compiler store.
The separate `interface` package uses `blood test --engine vm` for the
pure UI state test. Blood's native test compiler rejects inline
assembly in the upstream Linux shell; the actual `ui.web` surface runs
in Wasm in both Node and Chromium tests.
Tests create separate short recordings and ignore the operator's playlist.
