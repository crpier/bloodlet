# Bloodlet Radio Protocol

BRP/1 lets listeners fetch a short stretch of recorded audio ahead of time
and play it against the station clock. After an interruption they can skip
missed samples and rejoin the current broadcast.

## Receiver library

From `brp/`, run `bin/build` with Blood 0.0.22 and a C17 compiler on Linux.
It builds `build/libbrp.a` and `build/brp.h`, runs the Blood tests and links
and runs [a small C example](example.c). Set `BLOOD` or `CC` to override the
compilers. Link the library with `-lm -lpthread -ldl`.

The [clock](../server/clock.blood) and [receiver](../server/receiver.blood)
are the same sources compiled into the web player. Native builds also include
the [stereo float ring](ring.blood). The library manages timing, cue checks,
buffer placement and retry decisions. The host supplies HTTP, WebSockets,
Opus decoding and an audio output. No credentials or audio files are needed
to build or run the example.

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

The interface is experimental. Use the header generated alongside the library.
For full connections see [web](../server/web/brp.js), [Linux](../desktop/src/stream.cpp)
and [Android](../android/src/main/java/org/bloodlet/radio/Playback.kt).

## Protocol and experiments

The [recorded profile](../server/OPERATIONS.md#browser-playback-and-brp-publication)
uses a per-station URL and authenticated HTTP reads. The [candidate specification](lab/BRP-1.md)
also describes live handoffs and longer reservations explored in the
[research lab](lab/README.md). Its [Python receiver](lab/brp.py) and
[reference Worker](lab/worker.mjs) implement that experimental lab profile.
