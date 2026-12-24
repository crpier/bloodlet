# Bloodlet

Internet radio with a shared station clock. Run a station on Cloudflare
Workers and listen on the web, Linux or Android. Everyone joins the current
track in progress, even after the station has had no listeners for a while.

**v0.1.0** · [Run locally](#run-locally) · [Operate a server](server/OPERATIONS.md) · [BRP receiver library](brp/) · [MIT](LICENSE)

![Bloodlet desktop player with example stations](desktop/share/player.png)

## What’s here

| Component | What it does |
| --- | --- |
| [Server and web player](server/) | Blood publisher, Wasm station engine, Cloudflare Worker, private R2 storage and a browser player. |
| [Linux desktop](desktop/) | Native Qt Quick player with PipeWire, media keys, system tray and keyring integration. |
| [Android](android/) | ARM64 player for Android 9+ with background playback, saved logins and a swipe-out station list. |
| [BRP](brp/) | The shared receiver, native audio ring, C library build, example and [protocol specification](brp/lab/BRP-1.md). |
| [Protocol lab](brp/lab/) | Reference implementations and experiments with clock drift, interruptions and live handoffs. |

The web and Linux players choose BRP/1 when available and support continuous
MP3. Android requires BRP. Standard MP3 players can open a station stream or
M3U playlist directly.

<img src="android/share/player.png" width="270" alt="Android player with a sample track">
<img src="android/share/sidebar.png" width="270" alt="Android station list with a preview and the currently playing station">

## Run locally

Install [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22),
Node.js 22.19+ with npm, `wasm-ld` or Rust’s bundled linker, and FFmpeg
with libmp3lame and libopus. From the repository root:

```sh
cd server
npm ci --ignore-scripts
npm run dev
```

Open [127.0.0.1:8787](http://127.0.0.1:8787/) and select a station. The
demo uses local Cloudflare bindings and example stations. It needs no cloud
account. Stop it with Ctrl+C.

While listening, choose another station to preview its cover and schedule.
Press the drop to switch. Pausing releases the listener slot; playing again
rejoins the live position.

## How playback works

The publisher prepares MP3 indexes and optional Opus companions offline.
The station engine maps the current time to a recording and sample position.
BRP clients use WebSocket clock probes and short HTTP reads to fetch audio
ahead of playback. They schedule it against that same clock and skip missed
samples after interruptions. The [receiver example](brp/example.c) shows
the timing calculation without a running server.

This release supports recorded stations. Live DJ takeover remains experimental.
The [design notes](server/DESIGN.md) explain the tradeoffs.

## Build and operate

Each component builds from this checkout. See the [server](server/README.md),
[desktop](desktop/README.md), [Android](android/README.md) and
[BRP](brp/README.md) guides for dependencies and tests.

For deployment, follow the [operator guide](server/OPERATIONS.md) in a
private working copy. Keep station configuration, recordings, artwork,
credentials, Cloudflare bindings and backups outside public Git history.
Use only recordings you have permission to broadcast.

Bloodlet is [MIT licensed](LICENSE). The [desktop license](desktop/LICENSE)
includes the original template attribution. Third-party dependencies retain
their own licenses.
