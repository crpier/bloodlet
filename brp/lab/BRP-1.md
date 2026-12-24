# Bloodlet Radio Protocol 1

**Candidate 2, 2026-12-24.** This is an implementable experimental profile
for one station per base URL. The [lab](README.md) contains a Worker, a
publisher of synthetic live audio and a reference listener. The deployed
[recorded browser profile](../../server/OPERATIONS.md#browser-playback-and-brp-publication)
uses a per-station base URL, a single-use WebSocket upgrade ticket, a
`BRP-Session` header for reads, and 160 kbps Opus. It limits reads to 150
packets with a six-second lookahead on the starting tick. The broader
buffering experiments and live transitions below remain in the lab.

The central rule is **download ahead, play by the station clock**. The
station separately tells clients how far ahead they can trust the schedule.
This separates three quantities that a radio player often conflates:

1. **Reserve:** how many seconds of compressed music the device has in RAM.
2. **Commitment:** how long the station guarantees that music will still be
   on air. It can be shorter than the reserve.
3. **Live delay:** how much time a microphone sample has to reach the output.
   The initial target is 400 ms. A minute of prefetched music adds zero
seconds to this target.

This revision adds a bounded live join burst, specifies automatic
recovery and tightens clock and grant handling. The message layouts and
codec profile are unchanged. [Local trials](README.md#joining-a-show-already-in-progress)
compare startup and recovery with and without the burst.

## 1. Transport and profile

Use the station's HTTPS base URL ending in `/brp/1`. Open **one WebSocket**
on its WSS equivalent at `/control` for the clock, transitions and live
packets. Fetch recorded music through independent `GET /music` responses.
The source opens `/cast` on WSS. A live cue never has to wait for the rest
of a music response. The network link can still be congested. Cancel
obsolete downloads and prioritize control and live traffic.

This design uses ordinary HTTP flow control and the WebSocket APIs available
in Workers. It needs no continuously running encoder for recorded music,
playlist polling, HLS, per-listener transcoding, public bucket or client
disk cache. Every music request and socket upgrade requires station
authorization. The lab uses separate, ephemeral bearer credentials for
listeners and the source over loopback. A deployment must use TLS, enforce
the station's access rules, check browser origins, prevent credential
logging and disable caching. Authentication is external to the media format.

The `/1` profile fixes **stereo Opus, 48,000 sample frames/s, 20 ms per
packet**. Each packet decodes to 960 stereo sample frames. One sample
frame (one left/right pair) is one tick. For music, select a single
constant rate for each recording at publication:

| kbps | Bytes per packet | MB per listening hour, payload | Purpose |
| ---: | ---: | ---: | --- |
| 128 | 320 | 57.6 | Optional smaller library |
| 160 | 400 | 72.0 | Recommended starting point and fixed live rate |
| 192 | 480 | 86.4 | Difficult material or higher quality preference |

Encode once from the lossless source. An operator can publish one rate for
all music. No client negotiation or alternate Opus copies are required.
Two successive songs may have different packet lengths. Each object is
the concatenation of the encoder's packets **without** an Ogg wrapper.
Keep the original sample count and encoder lookahead in the catalog.
Pad only the final encoder input as needed to cover the source plus
lookahead. An independent MP3 endpoint can use the same timeline; align
the edits and trims at publication. BRP never converts through MP3.

## 2. Clock and state

Use **integer ticks since the Unix epoch**. Intervals are `[start,end)`.
Use wide integer arithmetic; JSON numbers must be safe integers below
2^53. Revisions are positive unsigned 32-bit integers; never reuse an
active revision for different content. Retire a station incarnation before
counter exhaustion. A station's rotation advances through silence, live
shows and periods without listeners.

The listener receives a UTF-8 JSON state on upgrade and on every change.
It sends a clock probe as 1–16 decimal digits containing its local
monotonic send tick `a`. A reply echoes those digits verbatim:

```json
{"type":"state","echo":"1200048","received":84000000000000,"sent":84000000000048,"rev":1,"until":84000002880048,"cut":null,"back":null,"title":null}
```

`received=b` and `sent=c` are station ticks. Unsolicited states use
`echo:null`. At receipt `d` on the same local clock, compute:

```text
round_trip = (d - a) - (c - b)
offset     = round(((b - a) + (c - d)) / 2)
midpoint   = floor((a + d) / 2)
station_at_output = local_now + offset + round((local_now - midpoint) * drift) + queued_device_ticks
```

Select the smallest round trip of the last eight usable samples, preferring
the newest tie. Discard invalid, implausibly old or unmatched replies. The
lab allows 2 ms of timestamp quantization and rejects RTTs over 1 s. Start
with fast probes, then probe at most 15 s apart and well before expiry.
Use 250 ms intervals when armed. Renew the estimate after network changes
or sleep. An uncertain clock must not extend a guarantee. A device with
significant uncertainty should stop early by its error bound. Round-trip
measurement cannot determine one-way path asymmetry.

Use the selected probe's offset and midpoint as the anchor. To account
for oscillator drift, the listener takes probes within 96 ticks of the
best round trip. For pairs of these at least ten seconds apart, estimate
`(offset2 - offset1) / (midpoint2 - midpoint1)`. Use the median slope
clamped to ±200 parts per million, or zero without a usable pair. This
corrects the clock estimate only. A persistent change in network path can
look like drift, so reset both the sample window and slope on reconnect.

Keep at most one probe outstanding. The first matching, usable echo on
each new connection starts a fresh set of clock samples. Until then,
the previous estimate may finish already scheduled audio within its
grant. Do not start a new fetch or admit live packets on that connection
before synchronization. A cut notification wakes a sleeping probe loop.
The lab rejects a probe whose entire exchange exceeds one second and
reconnects if an acknowledgment is missing after 1.25 seconds.

At output, keep a cursor just past the last interval submitted to the
device. A forward clock correction skips intervening samples. A backward
correction silences the overlap until the corrected clock reaches the
cursor. The lab sink ignores differences smaller than 3 ms to avoid
reacting to callback jitter. Never repeat a sample or its title event.

### The station's promise

| State | What may be heard at tick `t` |
| --- | --- |
| `cut=null, back=null` | Rotation `rev` while `t < until`. Silence once expired. |
| `cut=C, back=null` | Rotation `rev` before `C`. Live `rev+1` from `C`. |
| `cut=C, back=B` | As above until `B`. Rotation `rev+2` for `B ≤ t < until`. |

`title` is the live title if `cut` is set. After `B`, a new snapshot
can fold the transition into `rev += 2` with null `cut` and `back`.
No earlier snapshot or old response may undo an accepted transition.
Within one revision, `until` can only increase or stay unchanged. Once
set, `cut` and `back` are immutable until the revision advances. Reject
regressions in `sent`, contradictory snapshots and unmatched echoes
before updating the clock or schedule. `back=cut` describes a canceled
show. Preserve the two adjacent music intervals, even when both use
part of the same encoded packet.
Treat a newer unknown revision as a discontinuity: discard obsolete data
and request the current position. Never substitute old music for missing
live audio. A client with no current authorization or timing state is silent.

**The station cannot move a promised cut earlier.** Its earliest possible
takeover is the greatest `until` it has issued for the current rotation.
The authority serializes grants and cuts. It stops extending the grant
when a cut is booked, publishes `until=cut=C`, and rejects conflicting
sources. A deployment must preserve outstanding commitments, revision
numbers and the rotation origin across restarts. The lab uses one active
Durable Object for the duration of a run.

Only a state issued to a listener can extend the outstanding commitment.
Internal lookups for music and requests to book a source must not
silently grant another minute. For unscheduled entry the lab uses
`cut = max(last_promised_until, station_now + 36000)` so that even a
station with no outstanding commitments gives 750 ms of notice.

1. **Automated:** roll a 60-second guarantee forward. A phone can play
   through a tunnel, even across tracks. On a sudden request for airtime
   the DJ may have to wait up to the outstanding commitment **before
   starting to speak**. Do not record that wait and play it later.
2. **Armed:** when live entry is likely, stop extending the long guarantee
   in advance. Once it expires, use a rolling 750 ms guarantee. A DJ can
   now enter quickly. An offline phone may have to go silent almost
   immediately. Extra reserve cannot fix an expired guarantee.
3. **Scheduled:** cap every grant at the known cut. Announce it in
   advance and avoid downloading beyond it.

This gives a precise answer to the tunnel problem. Simultaneous surprise
takeover, guaranteed long offline playback and strict synchronization
cannot all hold for a disconnected client.

## 3. Music reads

`GET /music?rev=1&at=84000000240000&count=500&warm=1`

`at` is an absolute **audible** tick. `count` is the maximum number of
packets including decoder history, 1–3,000. Use `warm=1` for a fresh
decoder, `0` for contiguous reads. A cold request requires `count ≥ 9`.
Even a shortened response must include the packet covering `at`.
The server selects the occurrence covering `at` on the
requested rotation. Each response ends within that recording. The same
endpoint can retrieve the next recording before playback reaches it.

Success is HTTP 200, `Content-Type: application/octet-stream`,
`Cache-Control: private, no-store, no-transform`, exact `Content-Length`
and an ASCII `BRP-Cue` header containing one compact JSON object. Escape
non-ASCII text as JSON Unicode escapes. Bound the encoded header to 8 KiB
and the decoded UTF-8 title to 1,024 bytes.

```json
{"rev":1,"id":"track42","start":84000000000000,"samples":8640000,"skip":312,"first":242,"count":500,"bytes":400,"title":"Music"}
```

`start` identifies the occurrence. `id` is the opaque catalog track ID,
not a downloadable URL. `samples` excludes encoder padding and delay.
`skip` is 0–959 in this profile. `first` is a zero-based packet index.
The returned count may be shorter at an end or booked cut. The body
contains exactly `count × bytes` raw packet bytes. Parse incrementally,
irrespective of TCP, HTTP or stream read boundaries.

```text
packet    = floor((at - start + skip) / 960)
first     = max(0, packet - (warm ? 8 : 0))
end       = min(first + count, ceil((audible_stop - start + skip) / 960))
R2 offset = first * bytes
R2 length = (end - first) * bytes
PTS(i)    = start + i * 960 - skip
```

Here `audible_stop` is the earlier of the track end and a known cut.
For the example, the server reads 200,000 bytes starting at byte 96,800.
The first decoded sample is 7,992 ticks before `at`. Discard at least
those samples and any additional elapsed time. The next contiguous read
starts at `84000000712008`. These numbers form an interoperability vector.

On playback intersect each decoded interval with the track bounds, the
current revision, the grant and the device callback interval. Decode the
warm-up silently. Reset on a new occurrence or a discontinuity. A partial
final packet contributes only its valid samples. Advance metadata at the
same output tick as the samples, even if the cue arrived a minute earlier.
Only one next title needs to be visible; use the protected metadata API
for optional artwork and richer fields. An interrupted read can resume
after the last complete packet if the decoder and timeline still agree.

## 4. Live socket

On `/cast` admission, the source and listeners receive the same cut
notice. A broadcaster needs a synchronized clock before capture. The
lab source shares a synchronized local clock with a station monitor.
Capture begins at `cut - 19,200` (400 ms). Send one binary WebSocket
message per 20 ms immediately after encoding. The server checks source
ownership, framing, revision and packet order, then forwards it unchanged
to `/control` subscribers. No music body shares this socket.

| Byte offset | Encoding | Meaning |
| ---: | --- | --- |
| 0 | uint32, big-endian | Live revision |
| 4 | uint64, big-endian | First decoded sample tick |
| 12 | 400 bytes | One stereo Opus packet |

The live encoder uses 312 samples of lookahead. Packet zero is timestamped
`cut - 312`, then increment by 960. For revision 2 and cut
`84000000000000`, the first 12 bytes are `0000000200004c65c6293ec8`.
Trim until `cut`. An implementation using another encoder must compensate
for its delay to satisfy this mapping.

Deliver by deadline. Skip packets wholly in the past, trim late prefixes,
and fill missing intervals with silence. Do not stretch playback or queue
missed speech. A live join starts at the current output tick. On clean
source closure schedule `back` at the end of the last accepted packet,
giving listeners time to fetch the current music position. On failure
stop waiting for the source after a bounded timeout (lab: 1.5 s), announce
the return and join at the current position. Late packets cannot cross
that boundary.

### Joining a show already in progress

The DJ sends packets before they are due. Forwarding only new packets
leaves a new listener waiting through nearly the entire live delay.
The station keeps the last **32 accepted messages** in a shared RAM
queue for the current live revision. This costs up to 13,184 message
bytes per station, excluding runtime overhead. Reset it on revision
change. Retain the final packets through the scheduled return.

1. Send the initial state, then wait for the first clock probe. Send
   the matching state reply **before** any binary messages.
2. At reply time `sent`, select stored packets with `PTS + 960 >
   sent - 7680`. This includes the packet in progress, up to 160 ms of
   decoder history and audio already scheduled for later. Send them
   oldest first with the original headers. Start forwarding new packets
   in the same serialized operation. Later probes do not repeat the burst.
3. Keep the receiver's 32-packet cap. Ignore duplicates across sockets
   using revision and PTS, and ignore earlier revisions. Check the
   960-tick grid relative to `cut - 312`. Evict expired history before
   dropping current audio. Decode history silently, trim to the current
   output tick and obey `back` even if a packet crosses it.

For example, if the tick following the last packet is `sent + 18*960`,
and 32 messages are stored, send 26 messages: eight for history and 18
for scheduled audio. No seek into past speech is exposed. With an empty
queue or a station that omits the burst, wait for the next usable packet.
The burst costs bandwidth at each join. It leaves capture delay and
steady live traffic unchanged.

## 5. Lifecycle, resources and failure handling

1. Apply independent time and byte limits to the compressed queue. The
   listener reserves 32 live packets, limits the music queue by the largest
   permitted packet size, and keeps at most one partially consumed PCM packet
   per queue. Decoder, TLS, transport and object overhead require separate
   memory. A smaller reserve reduces outage protection. Do not persist audio.
   The lab targets the remaining commitment with a three-second minimum,
   subject to the time and byte limits. Refill in batches once roughly a
   third of that target is free. Continue across short track boundaries.
   A shorter grant reduces new speculative downloads; it does not extend
   playback permission to the end of the buffer.
2. Authenticate before serving bytes. Reject wrong roles or revoked access
   on HTTP and close active sockets with code 4003. On explicit denial clients must stop,
   cancel reads and flush audio immediately. Disconnects without a denial
   may use the remaining guarantee. Previously issued bytes cannot be
   withdrawn; a guarantee is a scheduling constraint, never an access token.
3. On link loss retain only the usable future interval. Reconnect control
   first, synchronize clocks, validate revisions, then fill missing ranges.
   Rejoin at the current tick after underrun. On station change discard all
   queues, decoder history, timing samples and titles.
4. HTTP 400: invalid query. 401/403: stop for authorization. 409: refresh
   state. 416: resynchronize time and retry within the permitted window
   (lab: 2 s behind through 60 s ahead). 5xx or truncated body: use
   bounded backoff and the same deadline rules. Never trust a client-supplied
   object key, packet count, or stale response as a station grant.
5. Disable WebSocket compression for Opus. Reject unsupported sizes,
   impossible timestamps, malformed cues and out-of-order live data.
   Bound network backlogs; close and resynchronize lagging sockets when
   old traffic prevents a timely update. An ordered WebSocket can stall
   behind retransmission. The deadline rule bounds playback lag, not silence.

The reference client cancels the HTTP reader on control loss and retries
the socket automatically. An interrupted HTTP read alone keeps the
socket and completed packets. A partial packet is discarded. The next
request continues from the buffered tail or seeks with history at the
current tick after an underrun. Retry transient errors with jitter:
start at 50–100 ms, double the window per failure and cap it at 1–2 s.
The lab allows three seconds to connect or get music headers and two
seconds per complete packet. A 409 or 416 prompts a clock probe before
another read. These are client policies, not new wire fields.

## 6. Why this design

[RTP sender reports](https://www.rfc-editor.org/rfc/rfc3550#section-6.4.1)
and [Snapcast](https://github.com/badaix/snapcast/blob/develop/doc/binary_protocol.md)
inform the clock mapping. [Opus over RTP](https://www.rfc-editor.org/rfc/rfc7587)
uses a 48 kHz timebase. [Ogg Opus](https://www.rfc-editor.org/rfc/rfc7845#section-4.6)
distinguishes pre-skip from seek pre-roll. The lab doubled its 80 ms
minimum after measuring decoder convergence. The resulting profile is
specific to Opus. Variable packet lengths could improve coding efficiency
but require framing and a seek index. Fixed packet lengths allow one
arithmetic R2 range per read with no per-packet overhead for music.

WebSockets and HTTP run on the chosen Worker platform. WebRTC and
[Media over QUIC](https://datatracker.ietf.org/doc/draft-ietf-moq-transport/)
remain useful comparisons if ordered transport causes too many live
dropouts. Conventional MP3 stays available for existing players. The
protocol's value is timed joining, bounded recovery and lower delivery
bitrate; the format alone saves very little over ICY.
