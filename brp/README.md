# Bloodlet Radio Protocol

BRP/1 lets listeners fetch a short stretch of recorded audio ahead of time
and play it against the station clock. After an interruption they can skip
missed samples and rejoin the current broadcast.

## Receiver library

From `brp/`, run `bin/build` with Blood 0.0.23 and a C17 compiler on Linux.
It builds `build/libbrp.a` and `build/brp.h`, runs the Blood tests and links
and runs [a small C example](example.c). Set `BLOOD` or `CC` to override the
compilers. Link the library with `-lm -lpthread -ldl`.

The build copies the [clock](../server/clock.blood), [receiver](../server/receiver.blood)
and [wire parser](../server/wire.blood) into `build/core` from the same
sources compiled into the web player. Native builds also include
the [stereo float ring](ring.blood). The library manages timing, cue checks,
buffer placement and retry decisions. The host supplies HTTP, WebSockets,
Opus decoding and an audio output. No credentials or audio files are needed
to build or run the example.

The [allocation test](ring_tests.blood) sets a zero-heap budget around
queueing, clock correction, rendering and delivery accounting with
caller-owned buffers. It runs in the standalone, Linux and Android host
test suites. The budget excludes the device drivers and external codecs.
The same file simulates 2.4 s and 2.7 s reads, a failed GET and recovery
on a virtual clock. It checks continuous frame coverage after startup
and alignment to station time. Run it with `bin/build`.

The first read still requests 58 packets. Start playing immediately when
scheduled; don't wait to fill the queue. Refill at five seconds remaining,
one second inside the server's future request limit. A full 150-packet
read adds up to three seconds. **Size native rings for nine seconds**
(`9 * 48000 * 2` floats) to fit eight seconds plus device timing slack.
A six-second ring can now reject a valid submission.

1. Initialize a `bloodlet_Receiver` with `bl_receiver_init`. Open the station's
   `/brp/1/{id}/control` WebSocket. Native clients authenticate the upgrade
   directly. Browsers first request a single-use ticket at `/brp/1/{id}/join`.
   Use the same monotonic local clock for all probes, converted to 48,000
   ticks per second.
2. Call `bl_probe` with local send, server receive, server reply and local
   receive ticks, revision and grant deadline. The result is the delay in
   milliseconds until the next probe. Zero rejects the sample.
3. Pass the estimated station tick to `bl_request`. A positive count requests
   packets at `receiver.at`, using `bl_warm` and the current revision. Zero
   means the queue is full. A negative result means the grant expired.
   Send the control session ID in the `BRP-Session` header for the HTTP
   request to `/brp/1/{id}/music?at=…&rev=…&count=…&warm=…`.
4. Validate numeric fields and response size before passing the cue and
   actual payload length to `bl_cue`. Zero rejects the block, one continues
   the decoder, and two requires resetting it. Decode 400-byte Opus packets
   into 960 stereo frames each. Only commit a fully decoded block.
5. `bl_schedule` takes station ticks, device time in seconds and output latency
   in seconds. A zero result skips a late block. Otherwise `when`, `from` and
   `length` are in seconds. Serialize producer and consumer access if using
   `bl_enqueue` and `bl_render`. Clear queued audio when access ends.

For a host receiving JSON directly, the library also provides these helpers:

1. `bl_state` takes the control message, outstanding probe tick and local
   receive tick. A negative result requests reconnection, zero ignores an
   unrelated message, and a positive result schedules the next probe in
   milliseconds. `bl_session` copies the bound session ID into a byte buffer.
2. `bl_read_plan` accepts a local tick. Zero fills four 64-bit words with
   `at`, `rev`, `count` and `warm`. Positive results are milliseconds to
   wait before calling again. A negative result requires a fresh clock.
3. `bl_cue_header` validates the raw cue JSON against the received byte
   length and returns the same decoder action as `bl_cue`. Use
   `bl_first_packet` to read the accepted packet index.

Hosts driving their own sockets use `bl_ping` and `bl_pong` to keep one outstanding probe
per receiver. `bl_ping` returns the timeout in milliseconds; send its tick
as the echo. `bl_pong` matches replies and returns the same delay convention
as `bl_state`. `bl_music` writes a NUL-terminated query into a 64-byte buffer
on zero, returns a positive wait in milliseconds or requests reconnection
on a negative result. A host supplying its own decoder calls `bl_begin_block`
with the actual cue and payload length, then `bl_finish_block` with the
decoded stereo sample count and the three scheduling arguments. A second
read cannot begin during decode. To abandon a failed transfer via the C
API, start a fresh receiver or use `bl_sync` and get a new grant. Retain
queued audio across a transient disconnect only for the same station and
revision. Discard it on revocation, rotation or a station change.

In shared Blood code, `retry_read` releases only an outstanding GET before
decode, leaving the queue and clock intact. Use it for bounded retries on
a transient transport failure while the control session is still valid.
Retire the old operation first so no late reply can be submitted. Replan
using current time rather than replaying a stale query. Never retry a
denial, malformed cue or decoder error this way.

The [browser receiver](../server/radio.blood) uses the same block checks
through `bl_radio_block` and `bl_radio_finish`. `bl_web_frame` verifies each
WebCodecs callback and returns its offset in each channel. A fully decoded
block can still be too late to play. In that case the receiver skips it and
the next read catches up to the station clock.

The native apps additionally compile [network.blood](network.blood),
[exchange.blood](exchange.blood), [listener_http.blood](listener_http.blood)
and [opus.blood](opus.blood). The host supplies cancellable byte streams
with platform TLS. `bl_control` runs a WebSocket on its own thread;
`bl_grant` applies a clock update on the receiver thread. `bl_fetch_music`
returns the cue length in the high 16 bits and the audio length in the low
16 bits, zero on transport failure or a negative HTTP status. `bl_resource`
reads bounded listener responses. `bl_stream` delivers complete SSE events
or continuous MP3 bytes to a [sink](channel.h) until completion, error or cancellation.
`bl_decode`
validates the block and calls libopus. `bl_native_submit` schedules a
complete decode into the device ring. These bindings stay outside the
standalone library so its users can choose their own networking and codec.

The interface is experimental. Rebuild consumers with the header generated
alongside the library whenever the receiver layout changes.
For full connections see [web](../server/web/brp.js), [Linux](../desktop/core/playback.blood)
and [Android](../android/core/jvm/playback.blood). The two native players
share the [grant, decode and submission sequence](../native/attempt.blood).

## Protocol and experiments

The [recorded profile](../server/OPERATIONS.md#browser-playback-and-brp-publication)
uses a per-station URL and authenticated HTTP reads. The [candidate specification](lab/BRP-1.md)
also describes live handoffs and longer reservations explored in the
[research lab](lab/README.md). Its [Python receiver](lab/brp.py) and
[reference Worker](lab/worker.mjs) implement that experimental lab profile.
