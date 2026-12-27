![Bloodlet showing an offline sample station](share/player.png)

# Bloodlet for Linux

Open **Bloodlet** from the app launcher. Enter your Bloodlet server address
(for example, `radio.example.org`), then choose **Connect**. Bloodlet uses
HTTPS when you omit the scheme. Public
stations open immediately. If the server requires a login, check the address
on the sign-in screen and enter your listener credentials. **Show password**
toggles password visibility. **Back** lets you
change the server. During a manual connection or sign-in, choose **Cancel**
or press Escape to return to the form. Click a station to start listening.

Choose **Servers → Add server** to connect another server. The sidebar lists
all stations in server addition order, preserving each directory’s order.
Matching names include the server address. Use **Servers** to sign in on a
public server, edit a login, retry an unavailable server or remove one.
An unavailable directory retains its last station names marked offline.
From an offline preview, choose **Servers** to retry. The server shows
**Connecting…** until it replies; other stations remain usable.
A saved single-server login carries over automatically.

With a saved login, opening the app automatically rejoins the last station
that played, at its current live position and your last nonzero volume.
If the station is missing or this is your first launch with a saved login,
Bloodlet plays the first available station. Previewing a station leaves
your saved choice alone. Remove a server to forget its saved login.
During automatic sign-in, Bloodlet opens directly on the populated player
or shows **Connecting…** after one second. If station details or artwork
stall, the controls become available after one more second once signed in.
Audio starts as soon as the stream is ready.

While listening, click another station to preview its cover, waveform and
schedule. Press the drop or Space to switch. The red dot in the sidebar
marks the station you're hearing. Click that station to return to it.
Pausing releases the connection. Play rejoins
at the live position, including when you have been browsing another station.
**Up next** and **Recently played** each show up to three tracks with album
art and local start times. A colored vinyl sleeve stands in for missing art.
For Japanese labels, install **Noto Sans CJK JP** or **Noto Sans JP**.
The visible player keeps up to 12 recent station previews and 96 compressed
covers (16 MiB of artwork history) in memory. A preview is reused only while
the song is current, for at most five minutes, as the live feed reconnects.
While audio is playing, Bloodlet loads other stations’ current covers first,
then their schedule thumbnails, one request at a time. This uses the metadata
and artwork endpoints, not extra audio streams. Hiding the window stops
background loading and clears the history. Browsing switches the drop button
instantly; tuning in or out animates it.

| Key | Action |
|---|---|
| Space | Tune in or out of the displayed station |
| ↑ / ↓ | Preview the previous or next station |
| ← / → | Change volume by five percentage points |
| Media Play / Pause | Control the station you were listening to |
| Media Previous / Next | Tune the previous or next station without previewing |
| Ctrl+W | Minimize and keep listening |
| ? / F1 | Show keyboard shortcuts |
| Q / Ctrl+Q | Quit |

The tray icon toggles the window. Middle-click toggles playback and scrolling
adjusts volume on trays supporting those actions. Hiding the window releases
its graphics resources. Playback, volume and the station you're previewing
survive. Reopening starts a fresh window, so unsent form entries, scroll
position and the shortcuts page reset. Launching again also brings back
the player. Closing the window quits. The app follows Omarchy colors
and language, with rounded controls even on square themes. English, Danish
and Arabic are included.

## Architecture

1. CMake copies `clock`, `player`, `receiver`, `wire`, `metadata`, `client`, `engine`,
   `origin`, `listener` and `visuals` from
   the server source tree into `build/core`. Blood compiles those modules and
   [the BRP audio ring](../brp/ring.blood) into a native library. The same listener and receiver
   logic runs as Wasm on the web. Blood interprets login challenges, resolves
   the remembered station, validates directory and schedule data, selects
   metadata subscriptions and decides when to retry or fall back to MP3.
   The [desktop session](core/session.blood) processes account, navigation,
   sleep, playback and metadata events on the GLib main thread.
   [Startup and keyring decisions](core/startup.blood) prevent late
   credential reads from authenticating a different connection. The same
   module returns the preference changes for an accepted directory and
   handles sign-out during a keyring write, MPRIS volume changes,
   tray scrolling and when to rejoin after wake or network recovery.
   [Palette resolution and contrast](core/palette.blood) and [language
   validation and plural forms](core/locale.blood) run in the same native
   library. [Settings](core/settings.blood) reads the theme, language and
   locale registry, selects fallback catalogs and finds the nearest existing
   directories to watch. CMake embeds the JSON catalogs in the Blood
   package. GIO re-arms the monitors after a file or symlink replacement.
   [Preferences](core/preferences.blood) reads the original listener INI
   format and encodes only the six supported keys for atomic replacement.
2. The [Blood window](#blood-window)
   runs its own native event loop and renders with Vulkan. Blood calls
   [GDBus](core/bus.blood) for single-instance activation, MPRIS, the tray
   and sleep notifications. It also calls [PipeWire and mpg123](core/audio.blood)
   directly. C++ supplies typed callbacks and the versioned SPA structures.
   The [Blood runtime](core/runtime.blood) services timers, file monitors,
   bus messages and [worker completions](core/jobs.blood) on one GLib main
   context. Resource, Secret Service, subscription and BRP workers use
   separate pools. Each subscription can queue four unread chunks.
   Retiring a request cancels blocking I/O and suppresses queued callbacks.
   The [renderer controller](core/host.blood) manages window requests and
   child process lifetime independently of audio.
3. Discovery always starts with an anonymous `GET /api/stations`, including
   when restoring a saved login. A `401` with a Basic challenge enables
   the password form or a keyring lookup for that exact server. For public
   directories, `/api/me` can advertise optional sign-in with `login: true`.
   In that case the user decides when to sign in. The client follows the displayed and
   audible stations' event streams and requests artwork from the same
   origin. A feed retains its schedule during a transient outage. Leaving
   that station retires the scheduled retry and its cached metadata together.
   Blood schedules up to three cover downloads at a time and drops them
   when they leave the schedule. Hiding cancels those requests and releases
   cached images. Reopening fetches the latest schedule's covers while the
   window starts. A missing image waits for the next feed
   update while the remaining pictures load. Only HTTPS origins
   are accepted, with HTTP allowed on `127.0.0.1` and `[::1]` for development.
   Redirects are disabled.
4. BRP/1 uses an authenticated WebSocket, server clock probes and bounded
   HTTP audio blocks. [Playback](core/playback.blood) drives both BRP and
   MP3. The [shared BRP decoder](../native/attempt.blood) serializes grants,
   reads and delivery. Opus decoding runs outside the audio lock.
   The receiver requests up to three seconds whenever
   five seconds or less remain. A fixed nine-second stereo float ring
   (3,456,000 bytes) is scheduled against `CLOCK_BOOTTIME` with PipeWire
   latency compensation. The consumer clears each frame after reading it.
   [Blood binds libopus](../brp/opus.blood) directly. [Speaker](core/speaker.blood)
   owns the ring, gain, latency estimate and interruption flags. It tracks
   which device frames contain station audio, including digital silence.
   The PipeWire thread-loop lock serializes producer and callback access.
   The app never saves audio to disk.
5. During brief BRP outages the client plays only audio already scheduled
   within the grant. It retries interrupted reads with bounded jitter. On
   control loss it cancels reads, reconnects and checks the new grant and
   timeline before refilling. After an underrun it requests live audio.
   Network recovery can shorten reconnect backoff. Sleep, pause and station
   changes discard queued audio and pending retries. For technical
   BRP failures it can use continuous MP3, which lacks BRP's precise timing.
   An access denial, listener limit or administrative disconnect stops playback.
6. `~/.config/bloodlet/listener.ini` holds ordered servers, usernames, remember
   flags, cached station listings, last server and station ID, and volume preferences. **Remember in system keyring** stores the
   password through [libsecret](core/keyring.blood) and Secret Service. Removing a server requests
   deletion of its remembered password and clears its station choice.
   Track titles and artists are visible to local MPRIS clients.

## Blood networking

The [BRP WebSocket](../brp/network.blood) and [HTTP reader](../brp/exchange.blood)
run in Blood for every origin. The reader handles discovery, artwork,
BRP audio, SSE and continuous MP3. [GIO sockets](core/socket.blood) provide
IPv4, IPv6, cancellation and TLS with hostname and system trust checks.
Switching stations cancels blocked reads. A subscription may queue at most
four chunks for the event loop. The same socket module reads Hyprland
reload events from a local Unix socket. Separate worker pools limit BRP
operations to four, resource requests to eight, subscriptions to six
and keyring operations to two. At capacity, a request fails immediately.

The build fetches pinned Blood HTTP and TLS dependencies. For a local
playback test, first build `../server` and have Node, FFmpeg, PipeWire and
`dbus-run-session` available. Configure with `-DTEST_LOOPBACK=ON` and run
CTest. The test starts the shared silent fixture on a temporary port, follows a
track change and checks administrative disconnect, denial, listener limits
and fallback. It also plays continuous MP3 across a track boundary.

`python tests/transport_tls.py build/core` verifies TLS with a temporary
loopback server and a test CA loaded only by the probe's GIO TLS backend.
It requires Python 3, OpenSSL and a C compiler. The test checks denied and successful
WebSocket upgrades, clock refreshes, revocation, music reads and directory
discovery with Basic sign-in. It verifies TLS 1.2 and 1.3, and rejection
of untrusted certificates and mismatched hostnames.

## Blood window

One executable runs as a [listener](panel/main.cpp) and, while visible,
as a [renderer](panel/render.cpp). Only the renderer initializes Vulkan.
The [Blood channel](core/channel.blood) passes it a private Unix socket and a 2 MiB anonymous memory
mapping, sealed against resizing and new writes. Each request uses the
mapping for one JSON snapshot (up to 1 MiB) or one encoded image. The
renderer reads it before requesting the next item. Changed notifications
are coalesced, and the renderer asks for a clock update twice per second.
Password submissions use the socket only. The listener keeps authorization,
audio, timers, the tray and media controls throughout.

Ctrl+W and tray hide close the socket. The listener waits asynchronously
for the renderer to exit, enforcing a two-second deadline. A show request
during teardown starts a new renderer once the old one exits. Ctrl+W
requires session bus activation so that the window can be restored.
The [lifecycle test](tests/window.cpp) substitutes a scripted input loop
and exercises the normal process, login, cover and tray paths.

The renderer uses Blood's
`ui.Window` and `ui.Scene` directly. The [station buttons](../server/interface/controls.blood)
also supply the web player's accessible controls. Blood draws the waveform
and animated transport, edits login fields, manages up to seven artwork
textures and routes actions to the listener.
It follows Omarchy colors, rounding and language changes. Press **F1**
or **?** for shortcuts, **Escape** to return and **Ctrl+W** to hide the
window in the tray. The [Blood presentation code](core/presentation.blood)
assembles a snapshot only when something changes. The window retains
artwork textures by path. [Blood bindings](core/image.blood) decode
one JPEG, PNG or WebP at a time. The [renderer](core/renderer.blood)
center-crops and scales each image into a reusable
384 × 384 RGBA buffer. Sources are limited to 2 MiB compressed, 4,096 pixels
on either axis and 4,194,304 pixels total. The
[Android player](../android/#blood-player) uses the same [Blood drawing
code](../native/player.blood). The Linux Blood host currently lacks AT-SPI,
Wayland input methods and automatic right-to-left layout mirroring.

In addition to the build dependencies below, use Clang 19+, Wayland, XCB
with RandR, xkbcommon, FreeType, HarfBuzz, Fontconfig, a Vulkan driver and
[wgpu-native v29](https://github.com/gfx-rs/wgpu-native/releases/tag/v29.0.1.1).
Extract the Linux release so `WGPU_ROOT` contains `include/webgpu/` and
`lib/libwgpu_native.so`. From `desktop/`:

```sh
cmake -S . -B build -DWGPU_ROOT="$PWD/.local/wgpu-29"
cmake --build build -j
ctest --test-dir build --output-on-failure
build/bloodlet --preview
```

An installed binary needs `libwgpu_native.so` on the system library path.
For a personal install under `~/.local` with the extracted library above,
you can point the installed player at that directory before running `bin/test`:

```sh
cmake -S . -B build -DCMAKE_INSTALL_RPATH="$PWD/.local/wgpu-29/lib"
```

Keep the extracted directory in place. Use a system library for a shared
installation.

`--preview output.png` renders a single offline fixture without a display.
`--server ORIGIN` uses temporary preferences and disables login storage.
Running without arguments uses the installed player's settings and
remembered login. Close any running instance before testing `--server`.

On headless Weston with Mesa lavapipe, FIFO presentation stalled after a
few frames. For that setup run with `MESA_VK_WSI_PRESENT_MODE=mailbox`.
The headless screenshot test does not exercise a Wayland swapchain.
For NVIDIA hardware tests, use Weston's headless backend with
`--renderer=vulkan`. The pixman renderer used for the software test
did not expose a compatible NVIDIA presentation surface here.

## Build and test

Use CMake 3.21+, a C++17 compiler, pkg-config, Blood 0.0.23, GIO 2.72+
with a TLS backend, libsecret, Opus, mpg123, PipeWire, libpng 1.6+,
libturbojpeg 3.1+, libwebp and the [window dependencies](#blood-window).
The player and tests have no Qt or browser dependency. Tests use Python
3.9+, `dbus-run-session` and `busctl`. The process handoff requires
`/proc/self/exe` and Linux 5.1+ for `F_SEAL_FUTURE_WRITE`.
Use `-DBUILD_TESTING=OFF` for an application-only
build. Saving a password requires a running Secret Service. From `desktop/`, CMake
uses the adjacent `server/` and `brp/` sources automatically:

```sh
bin/test
cmake --install build --prefix "$HOME/.local"
```

`bin/test` runs Blood scene, Vulkan and backend tests. When the OpenSSL CLI
is available, a local TLS test checks certificate and hostname validation
with a temporary CA trusted only by the test process. To include the
server's silent `preflight()` fixture, set `BLOODLET_STAGING_ORIGIN` to your
staging HTTPS origin without a trailing slash and `STAGING_LISTENER` to the
test listener password. Then
run `cmake -S . -B build -DTEST_STAGING=ON`, then `bin/test -V`. This
requires a working PipeWire output, `dbus-run-session` and `busctl`.
Reset the CMake option to `OFF` for offline tests. The staging suite uses
an isolated session bus and zero gain. It exercises sign-in, track changes,
MPRIS and simulated suspend/resume, and counts decoded frames delivered to
PipeWire on both protocols. Use `TEST_LOOPBACK` for fallback and denial tests.

## Linux playback measurements

All release builds used the Blood/Vulkan window. The earliest build still
linked Qt Core and Gui. Each played **North** from the [silent BRP
fixture](../android/bin/fixture.mjs) with `--ephemeral --guest`: 17 stations
in the directory, PNG covers and 12-second tracks. Each player ran in a
private 900 × 600 Weston session with a fresh home and cache. After starting
playback, the test set MPRIS volume to 37%, hid the window via the tray,
switched to a light theme and Danish while hidden, then showed it again.
The fixture's session ID and increasing byte counts verified continuity.

Each row covers 20 seconds, except the latest NVIDIA split build (17 seconds).
System memory is the mean of one sample per
second from the player's `/proc/PID/smaps_rollup`, in MiB. RSS counts shared
libraries in full; PSS divides shared pages among the processes using them.
CPU is the change in process CPU time as a percentage of one core. For
the split build the table sums both processes while visible, so shared pages
can count twice in RSS. All runs exclude the server and compositor.

### Hardware rendering

Weston 15.0.1 and the player both used Vulkan on a GeForce RTX 4070 SUPER
with driver 620.85.02. The test selected the NVIDIA Vulkan driver alone,
checked the player's graphics context by PID with `nvidia-smi` and verified
the rendered, hidden and restored frames with Weston captures. GPU memory
is the driver's per-process reading at the end of each interval. It is
reported separately from system memory.

| Build | Window | RSS | PSS | Private dirty | GPU MiB | CPU |
|---|---|---:|---:|---:|---:|---:|
| With Qt | Visible | 223.7 | 122.1 | 64.7 | 212 | 0.50% |
| Single process | Visible | 210.8 | 113.5 | 65.1 | 212 | 0.30% |
| Split | Visible | 224.3 | 126.3 | 67.8 | 212 | 0.71% |
| With Qt | Hidden | 225.5 | 123.9 | 65.0 | 212 | 0.10% |
| Single process | Hidden | 212.7 | 115.5 | 65.4 | 212 | 0.20% |
| Split | Hidden | 24.5 | 12.1 | 7.7 | 0 | 0.29% |
| With Qt | Visible again | 225.3 | 123.7 | 65.1 | 212 | 0.25% |
| Single process | Visible again | 212.5 | 115.2 | 65.5 | 212 | 0.40% |
| Split | Visible again | 224.8 | 126.5 | 69.1 | 212 | 0.47% |

The split build met the 30 MB goal in the tray in this test. Only the
listener remained, with no GPU context. Visible PSS was 12.8 MiB higher
than the earlier single-process build. Five additional reopens included a forced renderer
exit, a rapid tray toggle and a second launch. The listener kept the same
BRP session throughout and used 24.7 MiB RSS after the final hide.

Removing Qt saved about 13 MiB RSS on this system. Private dirty memory
changed by less than 1 MiB. Hiding the single-process player kept its graphics context
and memory resident. Two separate probes helped isolate that cost:

1. The [backend test driver](tests/playback.cpp) played the same station
   with MPRIS, metadata and artwork requests, without opening a window.
   Over 20 seconds it averaged 23.2 MiB RSS, 11.3 MiB PSS and 8.2 MiB
   private dirty. This measures a test process, not a player mode.
2. A standalone probe linked only the staged Linux window host and its
   dependencies. After presenting an empty 900 × 600 window it used
   181.2 MiB RSS and 212 MiB GPU memory. Hiding preserved both. Closing
   released the GPU context, but the process still held 159.3 MiB RSS
   about 400 ms later.

The visible player exceeds the 30 MB goal. These short runs
use a headless compositor. Other drivers, physical media keys and multi-hour
playback still need testing.

### Software rendering

Before the split, Mesa lavapipe rendered Vulkan with mailbox presentation on Weston pixman.

| Build | Window | RSS | PSS | Private dirty | CPU |
|---|---|---:|---:|---:|---:|
| With Qt | Visible | 243.8 | 162.1 | 89.1 | 5.14% |
| Single process | Visible | 219.6 | 148.5 | 82.7 | 4.84% |
| With Qt | Hidden | 243.8 | 162.3 | 89.1 | 0.20% |
| Single process | Hidden | 219.7 | 148.0 | 82.7 | 0.20% |
| With Qt | Visible again | 243.8 | 161.9 | 89.1 | 5.04% |
| Single process | Visible again | 219.7 | 146.7 | 82.7 | 4.79% |

Removing Qt saved about 24 MiB RSS and 6 MiB private dirty in this run.
The Qt-free process mapped about 49 MiB resident from LLVM and 30 MiB
from the NVIDIA GPU compiler even with software rendering.
