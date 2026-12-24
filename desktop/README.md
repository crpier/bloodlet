![Bloodlet showing an offline sample station](share/player.png)

# Bloodlet for Linux

Open **Bloodlet** from the app launcher. Enter your Bloodlet server address
(for example, `https://radio.example.org`), then choose **Connect**. Public
stations open immediately. If the server requires a login, check the address
on the sign-in screen and enter your listener credentials. Use the eye
button to show or hide your password. **Back** lets you
change the server. On a server with both public and restricted stations,
choose **Sign in** in the sidebar to see the stations your account can access.
Click a station to start listening.

With a saved login, opening the app automatically rejoins the last station
that played, at its current live position and your last nonzero volume.
If the station is missing or this is your first launch with a saved login,
Bloodlet plays the first available station. Previewing a station leaves
your saved choice alone. Sign out to stop automatic playback on launch.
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

| Key | Action |
|---|---|
| Space | Tune in or out of the displayed station |
| ↑ / ↓ | Preview the previous or next station |
| ← / → | Change volume by five percentage points |
| Media Play / Pause | Control the station you were listening to |
| Ctrl+W | Minimize and keep listening |
| ? / F1 | Show keyboard shortcuts |
| Q / Ctrl+Q | Quit |

The tray icon toggles the window. Middle-click toggles playback and scrolling
adjusts volume on trays supporting those actions. Launching again raises the
existing window. Closing the window quits. The app follows Omarchy colors
and language, with rounded controls even on square themes. English, Danish
and Arabic are included.

## Architecture

1. CMake copies `clock`, `player`, `receiver`, `listener` and `visuals` from
   the server source tree into `build/core`. Blood compiles those modules and
   [the BRP audio ring](../brp/ring.blood) into a native library. The same listener and receiver
   logic runs as Wasm on the web. The desktop has no browser dependency.
2. Qt Quick provides the Linux UI. The Blood 0.0.22 Linux UI dependency
   currently fails compilation with GNU inline assembly disabled. C++ binds
   the native library to Qt Network, libsoup 3, Opus, mpg123, PipeWire and
   D-Bus. Platform integrations live in `src/`.
3. Discovery always starts with an anonymous `GET /api/stations`, including
   when restoring a saved login. A `401` with a Basic challenge enables
   the password form or a keyring lookup for that exact server. For public
   directories, `/api/me` can advertise optional sign-in with `login: true`.
   In that case the user decides when to sign in. The client follows the displayed and
   audible stations' event streams and requests artwork from the same
   origin. Cover downloads are shared across the visible tracks and dropped
   when they leave the schedule. Only HTTPS origins
   are accepted, with HTTP allowed on `127.0.0.1` and `[::1]` for development.
   Redirects are disabled.
4. BRP/1 uses an authenticated WebSocket, server clock probes and bounded
   HTTP audio blocks. The receiver requests up to three seconds whenever
   two seconds or less remain. A fixed six-second stereo float ring
   (2,304,000 bytes) is scheduled against `CLOCK_BOOTTIME` with PipeWire
   latency compensation. The consumer clears each frame after reading it.
   The app never saves audio to disk.
5. After a lost connection, the client tries to rejoin live. It responds
   to login1 sleep events and Qt network reachability changes. For technical
   BRP failures it can use continuous MP3, which lacks BRP's precise timing.
   An access denial, listener limit or administrative disconnect stops playback.
6. `~/.config/bloodlet/listener.ini` holds the server, username, remember
   flag, last station ID and volume preferences. **Remember in system keyring** stores the
   password through `secret-tool` and Secret Service. Sign out requests
   removal of the remembered password and clears the station choice.
   Track titles and artists are visible to local MPRIS clients.

## Build and test

Use CMake 3.21+, a C++17 compiler, pkg-config, Blood 0.0.22, Qt 6 (Core,
Gui, Quick, QML, Quick Controls, Network, DBus, Test, SVG, WebP and a
platform plugin), libsoup 3, Opus, mpg123 and PipeWire. Saving a password
requires libsecret and a running Secret Service. From `desktop/`, CMake
uses the adjacent `server/` and `brp/` sources automatically:

```sh
bin/test
cmake --install build --prefix "$HOME/.local"
```

`bin/test` runs native Blood and offscreen Qt tests. To include the
server's silent `preflight()` fixture, set `BLOODLET_STAGING_ORIGIN` to your
staging HTTPS origin without a trailing slash and `STAGING_LISTENER` to the
test listener password. Then
run `cmake -S . -B build -DTEST_STAGING=ON`, then `bin/test -V`. This
requires a working PipeWire output, `dbus-run-session` and `busctl`.
Reset the CMake option to `OFF` for offline tests. The staging suite uses
an isolated session bus and zero gain. It exercises sign-in, track changes,
MPRIS, simulated suspend/resume, fallback and denial handling, and counts
decoded frames delivered to PipeWire on both protocols.

## Initial measurements

On Linux with Qt 6, the release test process running the
real window offscreen on silent staging BRP used about **0.30% of one
core visible** and **0.25% hidden** in separate eight-second samples.
Resident memory was about **152 MiB**, including shared libraries, with
about **45 MiB private dirty**. This exceeds the 30 MB goal. These are
short test-process measurements. A real desktop session with changing
artwork, physical media keys and multi-hour playback still needs evaluation.
