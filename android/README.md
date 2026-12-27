# Bloodlet for Android

A native, BRP-only listener for ARM64 phones with Android 9+ and Vulkan 1.1.
The app uses English and the system media volume.

<img src="share/player.png" alt="Bloodlet on Android playing a silent sample station" width="300">
<img src="share/sidebar.png" alt="Station sidebar with cover art, North playing and South previewed" width="300">

1. Enter a Bloodlet server address. The app uses HTTPS by default and
   permits HTTP only on loopback. Private servers prompt for credentials
   after a Basic challenge. On a mixed server, use **Account → Sign in**.
   Leave **Stay signed in** on to play automatically when you reopen the app.
   Turn it off on a shared device to keep this login in memory only.
   While connecting or signing in, tap **Cancel** or use Android Back to
   discard the result without adding a server or changing a saved login.
2. Tap the drop to listen after the first connection. Swipe right across
   the player or tap the station name to open the sidebar. Each BRP station
   shows the current cover, song and artist. A colored vinyl sleeve stands
   in for missing artwork. Swipe left, tap outside, tap **Close stations** or use Back.
3. Selecting another station previews its schedule while the current one
   plays. The highlight follows the preview and the red dot marks the
   audible station. Tap the drop to switch.
4. Open **Account → Add server** to connect another server. The sidebar lists
   all authorized BRP stations in server addition order, then station order.
   Only duplicate station names show the server address. The same preview,
   switch and headset controls work across servers. **Account** shows each
   server's status. Use **Change login** to replace its credentials, **Refresh**
   to retry discovery, or **Sign out** (**Disconnect** for guests) to remove it.
   To replace an address, remove the old server and add the new one.
5. Use notification, lock-screen or headset controls while the app is in
   the background. Pause releases the stream. Play rejoins at the live
   position. With multiple stations, Previous and Next tune the adjacent
   station from the lock screen, notification or headset. Removing an unrelated
   server leaves playback running.

The app remembers each saved server and the last successfully played station. Opening
Bloodlet with a saved login or a previous guest connection starts that station
live. If it is unavailable in the directory, playback starts on the first
authorized BRP station. Returning from Home after pausing resumes playback.
An active stream continues uninterrupted, even during a station preview.
A refresh failure marks previously loaded stations unavailable in memory;
other servers remain usable. Only the audible server owns an audio connection.
Android's lock-screen media controls show the audible track, artist, station
and available cover art, even when previewing another station. This information
can be visible without unlocking the phone. Android's lock-screen settings
control whether the player appears.
The station list and artwork are held in memory. Audio is never saved to disk.

## Debug playback diagnostics

The debug APK (`-diagnostics` version suffix) records by default. The release
build does not initialize the recorder, expose the controls or tag requests.
These builds use the same app ID; they are not side-by-side installations.
Do not uninstall to work around a signature mismatch: that erases local data.

1. Listen normally, including with the screen locked. After a problem, open
   **Account → Diagnostics** (also available from the connection forms).
   **Mark a playback issue** adds the current time and one category, not audio.
   Use it for headphone problems too: Android can report successful output even
   when you hear nothing. A marker is optional, not required for capture.
2. **Export diagnostics** opens the Android share sheet. Choose a trusted
   destination. The read-only ZIP contains `summary.txt` and `events.jsonl`.
   Its in-memory link expires after ten minutes, on clear, on replacement or
   when the process exits. Copies you share are outside the app's control.
3. **Record diagnostics** disables new records without erasing history.
   **Clear history** removes the local records. Storage is private, not backed
   up, and capped at 10 MB. Segments expire after seven days or earlier under
   the size cap. Cleanup runs on initialization, access and hourly while running;
   if the app is stopped, old data may remain until it next runs.

The app does not upload reports. While recording, a random `X-Bloodlet-Trace`
label accompanies each BRP attempt (control and music only). After disabling or
clearing, subsequent requests omit the old label; correlation resumes on the
next new attempt with recording enabled. An already-open control socket may
still generate a server close event. The server independently opts in and
retains its own limited records. See [server operations](../server/OPERATIONS.md#optional-brp-playback-diagnostics)
for access, deletion and matching `attempt` to `trace`. Clearing the phone does
not delete server history. Treat reports as private: they contain activity
times, build information and connection history, but no credentials, addresses,
device names, station or song metadata, location or audio.

### Reading a report

1. `wall_ms` is Unix time; `elapsed_ms` is time since boot, including sleep.
   `gap` is emitted at recovery or when a starved ring is retired. `kind=1`
   measures missing queued frames after playback begins, not sample volume.
   Holes resolving within one 250 ms sample interval are summed; only totals
   ≥100 ms appear as gaps. `kind=2` estimates time from connection retirement
   to first observed rendering on the replacement. `kind=3` includes estimated
   stalled writer time when the cursor had stopped for ≥500 ms. These are not
   exact speaker timings. An unrecovered disconnect has no recovery duration;
   check `failure`, `retry` and `terminal` events. Pause and station changes
   cancel reconnect tracking. Focus changes are separate `focus` events.
2. `health` samples every two seconds and on sustained starvation transitions.
   Frame counters use 48 frames/ms. `depth_ms` counts only contiguous playable
   frames; `underrun` measures Android device underruns separately. `output`
   uses AudioDeviceInfo type numbers. `power.flags` bits 1/2/4/8 mean interactive,
   power saver, idle and wake lock held. `transport.flags` bits 1/2/4/8 mean
   Wi-Fi, cellular, VPN and validated; 16/32 mean Ethernet and suspended.
   Flags can combine.
3. Compare `request.duration_ms` and decoder `queue_ms` with `grant.offset_ticks`,
   retries and server processing time. Status zero means no usable HTTP status.
   `marker.kind` values 1–5 mean stopped, skipped, stuttered, distorted or other.
   Dropped records indicate the bounded queue or storage could not keep up.

## Build

Use Linux x86-64, JDK 17, Android SDK platform 37, build tools 37, NDK
27.1.12297006, Blood 0.0.23, CMake, Ninja, curl and GNU coreutils.
Set `JAVA_HOME`, `ANDROID_HOME` and, if necessary, `BLOOD` (the executable)
and `ANDROID_NDK_HOME`. Run from `android/`:

```sh
./gradlew assembleDebug testDebugUnitTest lintDebug
```

`bin/native` uses the server's `clock`, `listener`, `client`, `engine`, `metadata`,
`origin`, `wire`, `receiver` and `visuals` modules with the native BRP
[transport](../brp/network.blood), [decoder](../brp/opus.blood) and
[audio ring](../brp/ring.blood). It fetches the locked Blood packages and
stages the pinned upstream JNI source as a local workspace member for raw
JNI access. Host checks run in `build/core`. The separate `build/arm`
workspace links the Android shared library against a pinned, checksum-verified
libopus 1.5.2 built locally. The APK includes the Blood, Opus and desktop notices.
No server configuration, login or music library is needed at build time.

For disposable emulators, use `adb install -r build/outputs/apk/debug/Bloodlet-debug.apk`.

## Updating an existing debug installation

Android requires a matching signing identity for in-place updates. Keep the
original debug keystore backed up securely outside Git. Set these environment
variables locally, not in the repository:

1. `BLOODLET_UPDATE_STORE`: absolute path to the original Android debug keystore
   (standard debug alias and passwords). Ordinary builds without this variable
   use the Android plugin's default debug keystore.
2. `BLOODLET_UPDATE_SHA256`: 64 hexadecimal digits from the signer certificate
   SHA-256 digest shown by `apksigner verify --print-certs previous.apk` on a
   **trusted, previously installed APK**, not the candidate update.

Run `bin/phone-update` to build and print the verified APK path on stdout.
`bin/phone-update verify APK` checks an existing file using only the fingerprint
and Android build tools. Both check the APK signature, single expected signer
and application ID. Neither installs or transfers files. If verification fails,
recover the original key rather than changing the pin or uninstalling the app.
Android's version downgrade checks still apply.

## Blood player

The player requires Vulkan 1.1.

`bin/panel` stages the locked Blood 0.0.23 Android host, Java `BloodView`
and native headers in `build/panel`. The [mobile scene](panel/mobile.blood)
shares the [drop, waveform, artwork and track lists](../native/player.blood)
with Linux. [Blood](panel/screens.blood) also renders the account screens,
station picker and sidebar. The Activity binds the Android text editor,
drawer gestures and lifecycle. Its service keeps playing when the surface closes.
The view receives public schedule fields, clock ticks and up to seven
384 × 384 artwork textures. The [upload queue](core/upload.blood) keeps one
event in flight and replaces pending schedules with the newest one.
Each [acknowledgment](core/jvm/callbacks.blood) identifies its view generation.
[Blood](core/jvm/bitmap.blood) checks BitmapFactory bounds, samples and crops
images, then writes RGBA pixels directly into the JVM event payload.
The password editor clears on submission. The app never
saves its contents in a UI snapshot. Host-side tests cover stale taps, empty
schedule updates, editor revisions, login and account controls on a narrow
screen, and scrolled station selection.

## Design

1. `core/android.blood` adapts the shared listener, receiver and nine-second
   stereo ring to the phone. Blood chooses the station targeted by media
   keys, selects station feeds, rejects obsolete connection callbacks,
   estimates the server clock, checks AudioTrack timestamps, validates cues,
   trims late frames and pre-roll, schedules playback and computes waveform
   and drop geometry.
2. `core/bridge.c` connects the Blood ABI to JVM-owned
   direct buffers. Only the output ring is shared with the audio writer.
   `Playback.kt` schedules clock updates, HTTP blocks and decoding on a
   handler thread. Its [Blood decoder](core/jvm/playback.blood) owns the
   [shared BRP attempt](../native/attempt.blood), libopus state and reusable PCM.
   If the music socket fails while control is still connected and PCM is
   buffered, the decoder releases the pending read and
   replans once on a fresh socket under the same grant and deadline. It keeps
   the committed queue and codec position.
   On control transport loss with buffered audio, `resync` records the
   remaining depth. The writer drains only previously scheduled PCM (already
   clipped to the grant). A new control attempt fences off old GETs and timers,
   then resumes from the committed position only after a fresh grant for the
   same revision. Two successful refills with playable audio are required
   before another in-place rejoin. A denial, revision change, stop or failed
   recovery retires the output.
   A separate [AudioTrack writer](core/jvm/track.blood) delivers 48 kHz stereo
   float samples in 10 ms chunks with a minimum 120 ms device buffer.
   Android can accept multiple writes in one burst. Each chunk advances
   the ring cursor exactly once. The writer finishes any partial write
   outside the ring lock. `bl_device_block` checks the previous write,
   updates the clock mapping and renders the next chunk under the ring lock.
   AudioTrack timestamps map device frames
   to the station clock when scheduling new audio. A stall of 500 ms or
   more discards the connection and rejoins live.
3. `RadioService.kt` retains the Android objects and handles callbacks.
   Blood uses JNI to [request focus and manage wake locks](core/jvm/devices.blood)
   and [publish media state, metadata and notification actions](core/jvm/media.blood).
   The [service state](core/service.blood) decides whether to
   retain audio focus, when to open a replacement stream, which playback
   state to publish and whether the foreground notification is needed.
   Blood remembers a transient focus loss across station previews. An
   explicit pause cancels automatic resume.
   It grants a two-minute wake lock renewed every minute during playback
   and buffering. Switching stations keeps the foreground service running.
   Pause releases the stream and lock immediately but keeps Play available for
   three minutes. Stop, disconnect and terminal errors dismiss the controls.
   The [shared listener](../server/engine.blood) processes station selection,
   pause, headset resume and reopening. The UI can be recreated without restarting
   the stream. Autoplay waits for the Activity to be in the foreground and
   the directory to be ready. It respects audio focus and leaves a rejected
   stream stopped. [Blood](../brp/listener_http.blood) limits response sizes and
   accepts only station-specific artwork paths from the selected origin.
4. BRP control authenticates the WebSocket upgrade directly. Audio requests
   carry `BRP-Session`. If a same-session retry is unavailable or fails,
   transient failures use a bounded BRP retry with a fresh clock and ring.
   When Android changes the default network during
   playback, the service replaces the old audio and metadata sockets without
   waiting for a read timeout. It keeps focus and rejoins the same live station.
   A transport change on the same default network (such as a VPN moving
   from Wi-Fi to cellular) refreshes metadata without tearing down healthy
   audio. Transport and validation changes trigger a one-shot check for
   stalled downloads, allowing for the buffered audio between requests.
   Recovery hints also wake ordinary pending retries without waiting for
   backoff. If the old connection still occupies a listener slot, the player retries
   a capacity response for up to 36 seconds (the server expires idle control
   sockets after 35 seconds). Denial, revocation or an unsupported stream stops
   playback. There is no MP3 endpoint request or alternate decoder.
   Blood runs the [WebSocket](../brp/network.blood) and [HTTP reads](../brp/exchange.blood)
   on independent workers. The same reader handles discovery, snapshots,
   artwork and SSE without following redirects. [SocketIO](src/main/java/org/bloodlet/radio/SocketIO.kt)
   provides IPv4 and IPv6 sockets, Android system trust and HTTPS hostname
   verification through [JNI](core/jvm/binding.blood). Closing the socket interrupts
   pending I/O. Only the newest complete event waits for the UI thread.
5. After successful sign-in, `SavedLogin.kt` encrypts the Basic authorization
   value with AES-GCM using an app-specific key in Android Keystore. The
   [canonical origin](core/address.blood) (scheme, host and port) is authenticated
   with the record. [Activity state](core/activity.blood) rejects stale login
   replies and waits for a foreground Activity before requesting autoplay.
   [Private preferences](src/main/java/org/bloodlet/radio/Servers.kt) migrate
   the legacy login and last station without decrypting them on the main thread.
   They hold one ordered list of origins, guest markers, encrypted logins and
   station choices, excluded from backups. Sign-out commits deletion before
   disconnecting.
   Restoration checks the anonymous directory first and uses the saved login
   only after a Basic challenge or an explicit offer of optional sign-in.
   [Discovery](core/jvm/api.blood) runs independently for each server and
   returns only validated BRP listings. The service discards stale completions
   and [rebases station handles](core/library.blood) when directories arrive
   out of order. Feed and artwork keys are scoped to the endpoint session;
   only the original station ID and artwork path go on the wire. An empty
   directory cannot save a new login. Network errors preserve the saved login.
6. [Gesture handling](core/swipe.blood) classifies swipes and decides where the
   drawer settles. The release position accounts for missed motion events
   on slow frames. Android's `VelocityTracker` supplies recent release velocity
   so a flick can reverse a drag. A tap or vertical scroll during settling
   stays with the child. On Android 14+ the drawer follows system Back
   progress when animations are enabled. The [sidebar planner](core/sidebar.blood) limits decoded
   image sizes and schedules metadata and cover requests. The [drawer](core/drawer.blood)
   retains the row metadata, bounds each cached title and
   artist to 512 UTF-8 bytes and promotes prefetched images by path. Each
   completion frees a slot before Blood chooses the next job. The window
   plan cancels work outside the visible range, gives
   the selected station's player feed priority and computes the next wake
   time across all rows. `StationDrawer.kt` animates the drawer and leaves vertical scrolling
   to the player and station list. While the app is visible, `StationList.kt`
   preloads covers for a window of up to 12 stations at the current scroll
   position. It reads `/now?schedule=1` and starts fetching the next cover
   five seconds before the track ends. The selected station uses the player
   feed. A separate queue allows two concurrent sidebar requests, independent
   of BRP. Browsing opens no audio sessions.
7. The sidebar retains at most two 144 × 144 thumbnails per station. It
   checks each bitmap's allocation against its share of a 2 MiB cache budget.
   This covers cached thumbnail pixels; transient decoder buffers and the
   player's larger covers are separate. Scrolling drops rows outside the
   window. Hiding the app cancels downloads and releases the cache after
   30 seconds. Leaving the player clears it immediately. No disk cache is used.

## Device test

After a build, run `bin/test-timing` on the build host with a C17 compiler
and the host libopus development package.
It checks two simulated minutes of numbered stereo frames through the Blood
receiver, with burst writes, timestamp jitter, variable network delays (including
a four-second interruption) and track changes. The test verifies continuity
without playing any sound.

Use a **disposable emulator** supporting `arm64-v8a`. The Android 15 Google
APIs x86-64 system image with ARM translation works. Check with
`adb shell getprop ro.product.cpu.abilist`. The test reinstalls
the APK and clears Bloodlet app data on the selected emulator. Build the
server locally first (`npm ci --ignore-scripts` and `npm run build` in `../server`).
With Node 22+, Python 3 and FFmpeg:

```sh
ANDROID_SERIAL=emulator-5554 bin/test-emulator
ANDROID_SERIAL=emulator-5554 bin/test-emulator --servers
ANDROID_SERIAL=emulator-5554 bin/test-emulator --guest
ANDROID_SERIAL=emulator-5554 bin/test-emulator --media
ANDROID_SERIAL=emulator-5554 bin/test-emulator --handoff
ANDROID_SERIAL=emulator-5554 bin/test-emulator --diagnostics
ANDROID_SERIAL=emulator-5554 bin/test-emulator --jitter
ANDROID_SERIAL=emulator-5554 bin/test-emulator --motion
ANDROID_SERIAL=emulator-5554 bin/test-emulator --rotate
ANDROID_SERIAL=emulator-5554 bin/test-emulator --opt-out
```

The test starts a temporary local Worker with silent tracks and random
credentials. It connects through `adb reverse` on port 19071, tests the
Basic challenge, BRP filtering, sidebar gestures, Back, authenticated pictures,
thumbnail availability before the first swipe, the cache budget while scrolling,
preview and explicit switch, screen-off
delivery over 70 seconds, foreground service and wake-lock ownership, AudioTrack underruns, media pause/resume and
administrative disconnect. It also force-stops the process to test automatic
sign-in, offline retry, automatic playback of the last station, sign-out and
opting out. It checks that opening a preview again keeps the same stream
and that returning from Home after pausing rejoins live. It writes a
sample player screenshot under `build/`. The `--servers` run uses two private fixtures with identical station IDs and
different credentials to exercise preview, switching, restore, headset skips,
offline refresh and sign-out. The `--guest` run checks public
station autoplay and disconnect. `--motion` exercises station gestures and
checks that the accessibility tree exposes only the active panel, that the
playing row is selected, and that Back restores the player without restarting
the stream. Use gesture navigation on Android 14+ for the edge Back path.
`--media` removes the Android task, checks
that the same stream survives 70 seconds of screen-off playback, captures
`build/lock-screen.png`, and exercises pause and resume without the Activity.
`--jitter` delays individual music responses by 2.4 and 2.7 seconds, then
closes one music socket before delivery. It checks the debug recorder for
playback gaps and verifies that the same stream keeps delivering audio.
It then cuts control, delays the new handshake by 2.5 seconds, requires
continued delivery without missing frames while waiting for a fresh grant,
and verifies that an explicit server disconnect stops playback.
`--diagnostics` runs against a disposable, opt-in local server. It interrupts
HTTP delivery, checks that the recovery gap and both client/server attempts
match, then exercises marker, disable, clear, re-enable and the share sheet.
It does not send the ZIP. `--handoff` requires working emulator Wi-Fi and mobile data. It toggles Wi-Fi
with the screen off and verifies a fresh stream on each default route, then
checks that a paused player stays paused. The local fixture runs over `adb
reverse`, so timings measure the app response, not carrier latency.
`--opt-out` checks password visibility
and verifies that declining storage brings back Connect on restart.
On a portrait phone emulator, `--rotate`
also checks landscape scrolling, restored controls and uninterrupted
playback across Activity recreation. No external station is contacted.

Remaining device checks include physical Bluetooth output, audio latency,
network handoff, extended screen-off playback and battery use.
