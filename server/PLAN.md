# Bloodlet implementation plan

See the [operator guide](OPERATIONS.md) for configuration, publication,
backup, rollback and endpoints. The recorded profile of BRP/1 candidate 2
shares a timeline with continuous MP3. Keep staging and production Workers,
Durable Objects, credentials and private buckets separate.

## Architecture

```text
Operator's machine                         Cloudflare
Blood configuration + existing MP3s
    -> validate, index, extract artwork, optionally prepare Opus
   -> publish immutable catalog and audio -> private R2
   -> activate verified revision          -> durable station state

VLC or Blood/Wasm web player
   -> HTTPS Worker -> authenticate and authorize
                   -> Blood/Wasm clock: track, position, next boundary
                    -> paced R2 range reads -> continuous audio/mpeg
                    -> BRP clock over WSS, Opus ranges over HTTPS
                   -> HTTP API and SSE -> station metadata
```

1. **Blood core:** compile the same deterministic station clock and catalog
   types for local tests and [Worker Wasm](https://developers.cloudflare.com/workers/runtime-apis/webassembly/).
   Give it a revision, epoch, current time and indexed track durations.
   Return track ID, offset and next transition. Keep it independent of
   sockets, Worker instance lifetime and the number of listeners.
2. **Local publisher:** resolve directories, explicit lists and playlists on
   the operator's machine. Index MP3s once and upload only missing objects.
   For BRP, encode one aligned Opus companion per recording offline.
3. **Worker:** a small TypeScript adapter binds HTTP, streams, timers and
   storage to the Blood core. Pass compact timing and index data to Wasm.
   Keep bulk audio in the response stream. Keep private audio and artwork
   out of the public assets directory.
4. **Storage:** private R2 holds immutable audio, artwork, indexes, catalogs
   and releases. One SQLite Durable Object coordinates admission, disconnects,
   limits and recovery, persists policy and timeline state, and keeps a copy
   of each configured fallback. Test capacity before splitting the coordinator.
5. **Browser:** Blood/Wasm owns layout, listener state, volume, clock sync,
   buffering, retry policy and drawing calculations. A separate `ui.web`
   module projects accessible station and player controls. JavaScript
   applies those decisions through the DOM, Web Audio, WebCodecs and
   native playback, and connects media controls, storage, HTTP and SSE.

## First prototype

The first prototype passed local tests for the clock, CBR/VBR, 44.1 kHz
import, continuous pacing across a rotation, independent readers and
recorded BRP. VLC opened the stream with dummy audio. The current build
also covers protected multi-station playback, rotation changes, listener
limits, live revocation, fallback, rollback, restore and workerd replacement.
Chromium verifies keyboard switching and administrative disconnects.
Station previews retain the existing listening session until Tune in.
`tests/brp.mjs` covers the directory, history, muted startup and switching
between BRP and native MP3. `tests/media-keys.mjs` runs Chromium on an
isolated Linux session bus to exercise Pause, Play and Play/Pause while
viewing another station. Check the actual served build after rollout with
`tests/deployed-player.mjs`, including the authenticated player markup.
`tests/player.test.mjs` exercises the compiled listener and compares the
block scheduler with the prior packet calculations at production-scale
timestamps. Run it after `npm run build` or as part of `npm test`.

The BRP browser regression compares scheduled PCM against a continuous
WebCodecs decode and renders the blocks in an OfflineAudioContext. Flushing
the decoder after each HTTP response reset prediction every 1.16 seconds
in Chromium; playback now waits for frame callbacks without flushing.

Use a silent staging rotation to check authentication, listener limits,
disconnects, Worker replacement, backup, restore and rollback. Verify
waveforms, cover enlargement, clock preservation and mobile layout in
`tests/history.mjs`.

At 160 kbps, BRP delivers 72 MB per listener-hour before headers, decoder
pre-roll and unread portions of the final buffer. At 320 kbps, MP3 requires
144 MB per listener-hour before transport overhead. Monitor real billing,
multi-hour sessions and mobile background playback separately.

| Step | Build | Acceptance check |
| --- | --- | --- |
| 1. MP3 import | Validate audio frames, separate tags and artwork, and index playback times to byte offsets. | Accept an existing MP3 without re-encoding. Reject a renamed non-MP3 and a truncated file. Verify source files are unchanged. |
| 2. Clock | One Blood-defined station with a fixed sequential rotation. Compile the clock to Wasm and load it in the local Worker runtime. | Native tests and Worker calls agree at track starts, mid-track joins, cycle wraparound and after days without listeners. |
| 3. Delivery | Read a private R2 object from an indexed frame. Implement `/{id}` and `/{id}.mp3` with one paced `ReadableStream`. | VLC joins mid-track, crosses two boundaries without reconnecting and releases the reader when stopped. A stalled listener cannot delay another. |
| 4. Player | Serve `/play/{id}`, now playing, SSE and optional ICY metadata. | A browser and VLC join at different times and hear the same program. Check displayed titles against audible transitions, accounting for player buffering. |
| 5. Protection | Enforce HTTPS and Basic Auth for a restricted test station. Use an established Argon2id implementation and benchmark Worker resource use. | Verify missing, incorrect and valid credentials, including same-origin audio and SSE. Keep credentials out of URLs and logs. |
| 6. Staging | Deploy an isolated test Worker with private test objects after authorization. Exercise reconnects and Worker replacement. | Playback resumes at the expected elapsed position. Measure sustained CPU, memory, subrequests, delivery cost and bytes per listener-hour. |

### MP3 compatibility

A 320 kbps constant-rate stream uses 40,000 bytes per second. Variable
bitrate files need a frame index. Use frame sample counts and sample rates for elapsed time
and pacing, including variable bitrate. Test other bitrates and decoder
startup at arbitrary offsets, accounting for MP3's bit reservoir.

Check sample-rate and channel changes in VLC and browsers, plus a continuous
recording split across files. Report incompatible inputs during preparation.
Document any limits found before narrowing the accepted MP3 profile. Do
not silently re-encode or promise gapless transitions on every player.

## V1 verification checklist

1. **Library and publication:** add shared objects, playlists, album order
   and seeded shuffle. Verify each candidate catalog before publishing its
   active revision and effective time atomically. Keep the prior revision
   for rollback. Existing streams check for updates at track boundaries.
   Derive the last 100 station plays from the timeline and prior revisions.
2. **Access and sessions:** add users, groups, roles and directory filtering.
   Gate every protected route, including artwork. Test simultaneous joins
   in different isolates against one limit. Verify active audio stops on
   revocation even when the stream is served by another isolate. Expire
   abandoned sessions after abrupt disconnects. Avoid a database call per
   audio chunk.
3. **Recovery:** use one authoritative decision per station for shared
   skips and fallback. Test broken objects, partial publication, stalled
   streams, restoration and an unaffected second station. A fallback in
   the same bucket cannot cover a complete bucket outage.
4. **Web and API:** finish the directory, keyboard-accessible player,
   admin console, session controls, station health, readiness and basic
   statistics. Check mobile background audio and lock-screen controls.
5. **Release:** document the Worker build, bindings, secrets, account
   bootstrap, offline publication, rollback and manual backup/restore.
   Exercise restoration in an empty environment. Keep development and
   production bindings separate.

## Worker feasibility checks

1. Cloudflare's [HTTP duration and resource limits](https://developers.cloudflare.com/workers/platform/limits/)
   allow a response to stay open while the listener remains connected.
   CPU and subrequest budgets still apply over the whole invocation.
   Stream from one range read per track where possible, honor downstream
   demand and cancel reads promptly. Test long sessions on the target plan.
2. Keep audio queues bounded and inventory Wasm, catalog and password
   verification memory under concurrency. Measure the cost of enforcing
   session limits, revocation and statistics. If the proposed bindings
   cannot enforce immediate revocation, revisit the design before launch.
3. The application builds on Blood 0.0.23. Blood/Wasm runs in local
   workerd and Chromium. The browser builds `ui.web` from the official
   release. Its Wasm projection is tested separately from the native shell.
   Recheck the latest Blood release
   per [development instructions](README.md#development).

## Browser rollout

The private player uses WebCodecs and Web Audio on capable devices.
The first request includes up to eight pre-roll packets; subsequent reads
fetch up to three seconds whenever the queue falls to five seconds. The
browser rejoins the current tick after a stall. Keep the 60-second grant
separate from this eight-second maximum queue. Verify limits, revocation,
timing and automatic MP3 fallback with `tests/brp.mjs` and the private staging
suite. Long mobile sessions, sleeping devices and acoustic skew remain open.

A silent Chromium test scheduled 32 blocks over 70 seconds on one control
socket with no measurable gaps between blocks. Chromium also released the
session on AudioContext suspension and requested a new warm seek on resume.

## Protocol experiments

The [offline codec lab](../brp/lab/CODEC.md) tested two transform
codecs and two whole-song allocation schemes. Stop custom codec work
for this project. Keep fixed-rate Opus 160 as the recorded reference
pending protocol review, and live audio on a real-time encoder. Before
adopting periodic prediction changes, compare fidelity in blind listening
and check joins on the intended decoders. Preserve the 160 ms pre-roll.

Review [BRP/1 candidate 2](../brp/lab/BRP-1.md) alongside the
[local measurements](../brp/lab/README.md). The reference Worker
and two test listeners have exercised mid-track joins, cue timing, clock
offsets, an offline tunnel, an unexpected live cut, late packet discard
and return to automation. The lab now compares live joins with and
without a short burst of scheduled packets, recovers automatically from
socket loss and partial HTTP reads, and bounds speculative music downloads
when the guarantee shrinks. Keep the 400 ms target pending device tests.

Prioritize these remaining protocol risks:

1. Persist the rotation origin, revisions and outstanding promises through
   Durable Object restarts. Test losing the source during a restart.
2. Measure fan-out and slow connections under load. Include many simultaneous
   joins, where the 32-message burst increases peak output bandwidth.
3. Measure actual sound at the DAC on two devices. Include route changes,
   asymmetric paths, device clock drift, suspend and a weak mobile uplink.
   The current software sink and paced socket model cannot establish those
   results.

For [protocol research](DESIGN.md#protocol-research-delivering-audio-and-metadata),
test a native client with persistent audio storage disabled. Repeat a track,
switch stations and reconnect with an empty buffer. Verify that memory use
stays bounded over a long session and no audio accumulates on disk.
Separate transport and codec experiments. First carry identical MP3 frames
and compare overhead. Then compare offline encodings of the same lossless
recording at matched perceived quality, including decode cost on the target
device. Decode directly to playback samples without converting back to MP3.

The candidate specializes in Opus. Before adding generic negotiation,
compare a codec-specific design against one that can carry several codecs. Measure
framing overhead, client code size, peak RAM, CPU, join latency and
recovery after interruption. Check how each handles decoder startup and
timing. Record the trade-offs before choosing the wire format.

Simulate mobile playback with fluctuating throughput, connection changes
and 5, 15, 30 and 60 seconds offline, including an outage across a track
boundary. Compare a fixed buffer with an adaptive one capped by both bytes
and playback time. Include a sudden drop with no warning. Measure stalls,
distance from live, recovery time, wasted downloads on station changes,
metadata drift and peak RAM. Test both a phone and a low-memory client.
Separate buffering gains from any gains due to switching encodings.

The 90-second outage trial used an uninterrupted listener as the reference.
With a nominal 60-second reserve the disconnected listener had about
57.4 seconds of usable audio. After reconnect, stereo samples and titles
matched the reference at every station tick compared. Repeat on actual
devices and measure acoustic skew as well as sample alignment.

For live takeover tests, inject a recognizable cue at the broadcaster and
measure when each client actually plays it. Report capture-to-playback delay
and listener-to-listener skew separately at startup, after a long session
and after a network stall. Trigger an unexpected takeover with a full music
buffer and check that connected clients switch without draining the queue.

For a dual-encoding trial, reuse existing MP3s and prepare the candidate
directly from the retained lossless masters. Start with a small sample.
Verify that both copies use the same recording and edit. Account for
encoder delay and padding when comparing mid-track seeks, track changes
and metadata timing. Measure additional R2 storage, bytes delivered per
hour and client resource use before considering a library-wide upload.

## After v1

See the [post-v1 priorities](DESIGN.md#post-v1-priorities).
Evaluate native hosting only after the Worker release. If pursued, the
existing options are a Linux binary under systemd and an OCI image built
with [bpack](https://github.com/anomalyco/bpack) for rootless Podman.
Neither is a dependency of the Worker or the local publisher.
