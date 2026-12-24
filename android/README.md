# Bloodlet for Android

A native, BRP-only listener for ARM64 phones running Android 9 or later.
The app uses English and the system media volume.

<img src="share/player.png" alt="Bloodlet on Android playing a silent sample station" width="300">
<img src="share/sidebar.png" alt="Station sidebar with cover art, North playing and South previewed" width="300">

1. Enter a Bloodlet server address. The app uses HTTPS by default and
   permits HTTP only on loopback. Private servers prompt for credentials
   after a Basic challenge. On a mixed server, use **••• → Sign in**.
   Leave **Stay signed in** checked to play automatically when you reopen the app.
   Uncheck it on a shared device to keep this login in memory only.
2. Tap the drop to listen after the first connection. Swipe right across
   the player or tap the station name to open the sidebar. Each BRP station
   shows the current cover, song and artist. A colored vinyl sleeve stands
   in for missing artwork. Swipe left, tap outside, tap × or use Back to close.
3. Selecting another station previews its schedule while the current one
   plays. The highlight follows the preview and the red dot marks the
   audible station. Tap the drop to switch.
4. Use notification, lock-screen or headset controls while the app is in
   the background. Pause releases the stream. Play rejoins at the live
   position. **••• → Sign out** stops playback and removes the saved login
   and station choice.

The app remembers the server and last successfully played station. Opening
Bloodlet with a saved login or a previous guest connection starts that station
live. If it is unavailable in the directory, playback starts on the first
authorized BRP station. Returning from Home after pausing resumes playback.
An active stream continues uninterrupted, even during a station preview.
Use **Sign out** or **Disconnect** to forget the connection and stop autoplay.
Track and station names appear in Android media controls.
The station list and artwork are held in memory. Audio is never saved to disk.

## Build

Use Linux x86-64, JDK 17, Android SDK platform 37, build tools 37, NDK
27.1.12297006, Blood 0.0.22, CMake, Ninja, curl and GNU coreutils.
Set `JAVA_HOME`, `ANDROID_HOME` and, if necessary, `BLOOD` (the executable)
and `ANDROID_NDK_HOME`. Run from `android/`:

```sh
./gradlew assembleDebug lintDebug
```

`bin/native` uses the server's `clock`, `listener`, `receiver` and `visuals`
modules and [the shared BRP audio ring](../brp/ring.blood). It stages copies under
`build/core`, runs Blood checks and tests, then builds an Android shared
library and C header. A pinned, checksum-verified libopus 1.5.2 source
archive is built locally. The APK includes the Opus and desktop notices.
No server configuration, login or music library is needed at build time.

The debug APK is `build/outputs/apk/debug/Bloodlet-debug.apk`. Install
with `adb install -r build/outputs/apk/debug/Bloodlet-debug.apk`.
This is a development build. Keep the local debug key private.

## Design

1. `core/android.blood` adapts the shared listener, receiver and six-second
   stereo ring to the phone. Blood chooses the station targeted by media
   keys, estimates the server clock, validates cues, trims late frames and
   pre-roll, schedules playback and computes waveform and drop geometry.
2. `core/bridge.c` connects the Blood ABI and Opus decoder to JVM-owned
   direct buffers. Only the output ring is shared with the audio writer.
   `Playback.kt` serializes WebSocket probes, HTTP blocks and decoding off
   the main thread. A separate AudioTrack writer delivers 48 kHz stereo
   float samples in 10 ms chunks with a minimum 120 ms device buffer.
   Android can accept multiple writes in one burst. Each chunk advances
   the ring cursor exactly once. AudioTrack timestamps map device frames
   to the station clock when scheduling new audio. A stall of 500 ms or
   more discards the connection and rejoins live.
3. `RadioService.kt` owns playback, audio focus, wake lock, MediaSession
   and notification. The Activity hosts native Android controls and draws
   the Blood visuals on Canvas. The UI can be recreated without restarting
   the stream. Autoplay waits for the Activity to be in the foreground and
   the directory to be ready. It respects audio focus and leaves a rejected
   stream stopped. `Network.kt` limits response sizes, disables redirects, and
   accepts only station-specific artwork paths from the selected origin.
4. BRP control authenticates the WebSocket upgrade directly. Audio requests
   carry `BRP-Session`. Transient failures use a bounded BRP retry with a
   fresh clock and ring. Denial, revocation or an unsupported stream stops
   playback. There is no MP3 endpoint request or alternate decoder.
5. After successful sign-in, `SavedLogin.kt` encrypts the Basic authorization
   value with AES-GCM using an app-specific key in Android Keystore. The
   canonical origin (scheme, host and port) is authenticated with the record.
   Private preferences hold one encrypted login and are excluded from backups.
   Restoration checks the anonymous directory first and uses the saved login
   only after a Basic challenge or an explicit offer of optional sign-in.
   A rejected login prompts for new credentials. Network failures preserve
   the saved login so **Connect** can retry.
6. `StationDrawer.kt` handles horizontal gestures, leaving vertical scrolling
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

After a build, run `bin/test-timing` on the build host with a C17 compiler.
It checks two simulated minutes of numbered stereo frames through the Blood
receiver, with burst writes, timestamp jitter, variable network delays and
track changes. The test verifies continuity without playing any sound.

Use a **disposable emulator** supporting `arm64-v8a`. The Android 15 Google
APIs x86-64 system image with ARM translation works. Check with
`adb shell getprop ro.product.cpu.abilist`. The test reinstalls
the APK and clears Bloodlet app data on the selected emulator. Build the
server locally first (`npm ci --ignore-scripts` and `npm run build` in `../server`).
With Node 22+, Python 3 and FFmpeg:

```sh
ANDROID_SERIAL=emulator-5554 bin/test-emulator
ANDROID_SERIAL=emulator-5554 bin/test-emulator --guest
```

The test starts a temporary local Worker with silent tracks and random
credentials. It connects through `adb reverse` on port 19071, tests the
Basic challenge, BRP filtering, sidebar gestures, Back, authenticated pictures,
thumbnail availability before the first swipe, the cache budget while scrolling,
preview and explicit switch, background
delivery over 30 seconds, AudioTrack underruns, media pause/resume and
administrative disconnect. It also force-stops the process to test automatic
sign-in, offline retry, automatic playback of the last station, sign-out and
opting out. It checks that opening a preview again keeps the same stream
and that returning from Home after pausing rejoins live. It writes a
sample player screenshot under `build/`. The `--guest` run checks public
station autoplay and disconnect. No external station is contacted.

Remaining device checks include physical Bluetooth output, audio latency,
network handoff, extended screen-off playback and battery use.
