# Bloodlet server and web player

Internet radio written in Blood for Cloudflare Workers. Each station has
one timeline shared by MP3 listeners, the web player, recent plays and
now-playing updates. The local demo runs **After Hours** and **Daybreak**
on five original instrumental loops. Both include experimental recorded
[BRP/1](../brp/lab/BRP-1.md) alongside MP3.

Stations can be public, available to signed-in listeners, or restricted
to specific accounts and groups. See the [operator guide](OPERATIONS.md)
for configuration, Cloudflare deployment and recovery.

## Web player

The browser runs [listener state](listener.blood), [BRP timing and buffering](receiver.blood)
and [waveform and drop geometry](visuals.blood) in Blood compiled to Wasm.
[player.blood](player.blood) supplies the layout and [ui.web](interface/view.blood)
projects the accessible controls. [player.js](web/player.js) connects the
player to the DOM, navigation, storage and media keys. [brp.js](web/brp.js)
handles network I/O, WebCodecs and Web Audio. The admin console and artwork
helpers also use JavaScript.

## Run locally

Requires Blood 0.0.22, Node 22.19+ with npm, `wasm-ld` (or Rust's bundled
linker) and FFmpeg with libmp3lame and libopus for the demo. From the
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

The runner binds to loopback, uses local workerd and disposable Miniflare
R2, and needs no Cloudflare account. Stop with Ctrl+C. Set `PORT` to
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
blocks, switch protected stations and exercise the admin console.
On Linux, `node --test tests/media-keys.mjs` also checks Chromium's Play,
Pause and Play/Pause actions with `dbus-daemon` and `busctl` on a private bus.
`npm run package:worker` makes two Wrangler dry-run builds using the
[example bindings](wrangler.example.jsonc). Run build
commands sequentially because Blood shares a compiler store.
The separate `interface` package uses `blood test --engine vm` for the
pure UI state test. Blood 0.0.22's native test compiler rejects inline
assembly in the upstream Linux shell; the actual `ui.web` surface runs
in Wasm in both Node and Chromium tests.
Tests create separate short recordings and ignore the operator's playlist.
