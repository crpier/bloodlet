# Bloodlet protocol research

**[BRP/1 candidate 2](BRP-1.md) · 2026-12-24.** Recorded
music uses HTTP range reads from a private bucket. Control and live
packets travel separately over a WebSocket. Both paths use the same
48 kHz clock and Opus decoder. A listener can download the future and
still play at the present. The station commits to a deadline before
which a DJ cannot displace the advertised music.

The Worker, listener and source here are experimental implementations.
The [local Bloodlet app](../../server/README.md#run-locally) now exercises the
recorded profile alongside conventional MP3.

## What does BRP add to Opus over HTTP?

Consider two players with eight seconds of audio in memory. Both can use
the same 20 ms Opus packets. A player reading a continuous stream sent at
real time has built its reserve by listening eight seconds behind the
station. A BRP player can fetch the **next** eight seconds of recorded
music faster than real time. Each response places the audio and title on
the station clock. The player can tell which samples to play, skip or hold.

Suppose delivery stalls for ten seconds as a new song starts. Both players
have two seconds of silence. If the connection survives and the backlog
arrives at once, an in-order player starts the song from the beginning.
BRP resumes ten seconds into it. A conventional player could also discard
its backlog or reconnect. BRP specifies how to find the current position
and check whether the downloaded music still belongs on air.

The cost is a scheduling constraint. If the station promised a disconnected
listener another minute of music, a surprise DJ has to wait. Before a live
show, the station can shorten future promises, trading offline coverage for
a quicker takeover. Live speech itself cannot be prefetched. These are
player and station policies; HTTP supports both designs.

## What ran

[Blood](wire.blood) compiled to Wasm inside [a local Worker](worker.mjs).
Miniflare started workerd, a Durable Object and a disposable R2 bucket.
The [driver](trial.py) created synthetic stereo tones of three uneven
lengths at three rates. Two [listeners](brp.py) on separate HTTP and
WebSocket connections decoded them through [libopus](opus.py). One
listener's clock ran 70 ppm fast, the other's 90 ppm slow. They started
with different offsets and 10 ms output callbacks staggered by 4 ms.

The driver measured threshold crossings in decoded PCM at a software
sink. The live encoder was fed 20 ms of PCM at a time, in real time.
The cue source used a synchronized monitor clock, a 400 ms target and
two identifiable tone bursts. These results include local socket,
encode, scheduling and decoder work. They exclude microphone and speaker
hardware, public networks and Cloudflare's deployed edge.

| Test | Observed on this machine |
| --- | --- |
| Scheduled handoff | First PCM in 10.9 / 15.1 ms. Both reached live on the cut tick. Cue delays 399.7 / 401.1 ms. Both returned to music without a silent callback. |
| Surprise takeover while armed | Two runs discarded 23,920–36,720 bytes of future music per listener, down from 136,480 each in the earlier trial. The first live cues arrived 0.12–0.16 ms apart. |
| 700 ms live delivery stall | One listener held 35 packets and released them in order. 33 callbacks contained silence. The second cue was 400.6 ms after capture on both clients. Missed speech was skipped. |
| Tunnel | Both paths were closed for 30 s on one client. It crossed 14 track boundaries with matching titles and zero missing output blocks. Peak compressed audio: 1,194,720 bytes. Both channels matched over 18,970 common ticks in the comparison window. |
| Reserve exhausted | In 90 s offline, the listener crossed 26 track boundaries, then had 3,256 silent 10 ms blocks. It returned at the current position. Audio and titles matched the connected client over all 18,986 common ticks checked after reconnect. Peak compressed audio: 1,196,800 bytes. |
| Armed mode expiry | A 1.5 s disconnect with a 750 ms rolling deadline produced about 0.85 s of silence despite available music. The client rejoined the current program. |
| Clock stress | One simulated hour at +100 / −90 ppm with opposing asymmetric paths and 15 s probes kept the two estimates within 80 ms. Path asymmetry still produced over 50 ms of error between listeners. |

These are individual local runs, not service guarantees. Timing varies.
The stall is injected at the receive boundary. It models ordered late
delivery of audio; the control replies in this case remain available.
The tunnel closes the real local connections. On abrupt client
disconnects workerd occasionally logs a broken pipe. The tests check
the other listener, the reconnect and the resumed samples.

The tunnel tests start the outage two seconds after joining. For 400 ms
starting one second after reconnection, the harness compares both PCM
channels, title and revision at matching station ticks. This checks the
resumed position independently of the two devices' callback phases.
The disconnected client had about 57.4 seconds of usable music at the
start of the longer outage. The station kept advancing through silence.

During development a backward clock correction produced an interruption
on the connected reference. A fast probe can remain selected for up to
eight exchanges; a fixed offset becomes stale as clocks drift. The
[clock filter](BRP-1.md#2-clock-and-state) now estimates drift from
low-delay probe pairs. The reference had no missing blocks in the repeat
90-second trial. Asymmetric routes still limit clock accuracy.

The 64 KiB, 256 KiB and 1.5 MB budgets cap queued **compressed audio**. They do
not cover the Python interpreter, transport, metadata, device buffers
or decoder. libopus 1.6.1 reported 163,596 bytes per stereo decoder.
The worst transition can require two decoders. No persistent audio store
is used by the listeners. Durable recovery of the station authority, full
access control, production backpressure and listener scale remain unproven.

### Joining a show already in progress

[recovery.py](recovery.py) starts a listener 450 ms into an ongoing
live tone. It measures the first decoded tone crossing the threshold,
closes the socket 850 ms after joining and lets the listener reconnect
itself. At the return to automation, the test interrupts a music read
halfway through its first packet. Each run opened two control sockets
and needed one HTTP retry. Each stayed inside 65,536 queued audio bytes.

| Listener path | First live PCM without burst | With burst | Interrupted 10 ms blocks on reconnect, without → with |
| --- | ---: | ---: | ---: |
| Loopback | 406.8 ms | 11.2 ms | 7 → 0 |
| Paced WebSocket | 509.2 ms | 190.5 ms | 19 → 0 |

The paced case adds 70 ms to the upgrade, 35 ms each way for probes
and responses, and a 1 Mbps downstream limit on WebSocket message
payloads including live audio. The uplink from the DJ and HTTP music
remain local. The model omits packet loss, TLS and congestion control.
The listener is informed of the socket closure; a silent network failure
can also incur the probe interval and timeout.

The burst contains only recent Opus decoder history and audio already
scheduled by the DJ. The station retains up to 13,184 live message bytes
for all listeners together. Each join can cost that much extra transfer.
The faster start measures time from joining to hearing the show. The
microphone sample still has a 400 ms path to the scheduled output.

The listener also adapts the music target to the remaining guarantee.
When armed, it aims for three seconds so a takeover wastes less music.
When automated, it fills across short recordings until it approaches the
full time or byte limit. Previously it stopped once about two thirds of
the reserve was full, even on a fast connection. This explains the higher
peak for the tunnel trial. A nominal minute includes warm-up, track
padding and the time since the last refill.

## Codec choice

The [offline codec lab](CODEC.md) compares whole-song encoding searches,
ordinary variable-rate Opus and two versions of an independent transform
codec. A standard Opus encoder setting also improved the agreement
between a cold join and uninterrupted playback in [full-track trials](CODEC.md#full-song-verification-of-the-opus-join-shortcut).
These experiments apply to recorded music only.

The optional [quality screen](quality.py) ran locally on 12 ten-second
FLAC excerpts from different folders. Selection was seeded, starting at
30 s in each file. No music, file names or credentials were published.
Each encoder received the same 48 kHz stereo samples from the original.
The script aligned encoder delay and compared downmixed mono output with
the downmixed master using `visqol-python` 3.8.0 in audio mode. Higher
MOS-LQO indicates a closer objective match. No human listening panel
was involved, and downmixing cannot assess stereo imaging.

| Encoding | Payload MB/h | Lowest | Median | Highest |
| --- | ---: | ---: | ---: | ---: |
| MP3 320 | 144 | 4.447 | 4.677 | 4.727 |
| Opus 96 CBR | 43.2 | 3.797 | 4.488 | 4.672 |
| Opus 128 CBR | 57.6 | 3.775 | 4.544 | 4.720 |
| Opus 128 VBR | ~58.0 | 3.767 | 4.551 | 4.718 |
| **Opus 160 CBR** | **72** | **3.808** | **4.656** | **4.729** |
| Opus 192 CBR | 86.4 | 4.410 | 4.697 | 4.730 |
| Opus 256 CBR (experiment) | 115.2 | 4.435 | 4.709 | 4.731 |
| Opus 320 CBR (experiment) | 144 | 4.438 | 4.711 | 4.732 |

Start at 160 kbps. In one excerpt MP3 scored 0.896 higher. A follow-up
test traced most of this gap to very quiet high frequencies. Use blind
listening before deciding to raise the bitrate on the strength of a score.
The profile keeps one packet size per track so this choice requires no
extra rendition or codec negotiation. Keeping a full 160 kbps library
beside MP3 320 adds approximately 50% storage, excluding indexes and tags.

### Checking the listening comparison

In Chromium, an AudioWorklet sampled both channels after the player's
master gain. After each switch settled, about 200 ms of output matched
the selected decoded buffer at the current playhead, scaled by the volume
setting, in all 30 cases (two clips, five formats, normal, blind and
revealed). This checks the browser mix up to the device output.

For the outlier, the strongest ViSQOL penalties were in bands centered
at 15.7, 18.1 and 20.8 kHz. In the mono reference used for scoring, the
energy at 15 kHz and up was about 50 dB below the full passage. To isolate
the effect, take the real FFT of each aligned ten-second Opus decode,
swap the complex bins from 150,000 upward, invert and score again:

| Below 15 kHz | At and above 15 kHz | ViSQOL |
| --- | --- | ---: |
| 160 | 160 | 3.808 |
| 160 | 192 | 4.683 |
| 192 | 160 | 3.818 |
| 192 | 192 | 4.697 |

The score tracked the high band almost entirely. This diagnostic says
which part of the signal drove the metric. It does not establish that
listeners can distinguish the versions or that 192 is audibly better.

### Higher-quality stations

The candidate already accepts 192 kbps recordings. Music packets grow
from 400 to 480 bytes and cover the same 20 ms. An operator can encode
every track at 192 or select it per recording. A fixed byte budget holds
about 17% less music at 192 than at 160. The station clock, metadata,
cutovers and 160 kbps live profile are unchanged.

For comparison, 192 scored higher than MP3 320 on 4 of 12 paired clips,
despite having a higher overall median. At 256 and 320, Opus scored
higher on 8 of 12. The median of the **paired differences** was only
+0.008 at 256 and +0.018 at 320. These scores do not establish audible
superiority. Audition 256 before extending the protocol. It would require
640-byte music packets, updated byte budgets, cue validation and a way
to keep those recordings off endpoints for older clients. Existing
BRP/1 endpoints still accept only 320, 400 or 480 bytes per music packet.

A cold seek used
the first 200 ms of decoded stereo output to measure RMS deviation
from the continuous decoder, normalized to full scale. Worst case
over 120 positions: 0.1124 without pre-roll, 0.01247 at 80 ms, 0.000756
at 160 ms and 0.0000061 at 320 ms. The candidate uses eight packets
(160 ms, 3,200 bytes) for a cold join. The warm-up is decoded silently.

### Wire cost

The 72 MB/h figure is the recorded audio payload. A 160 kbps live
packet adds 12 bytes for revision and time, or 2.16 MB/h at 50 packets/s.
Music uses a single cue per range. The scheduled handoff run's first
listener received 250,560 music bytes, 37,080 live message bytes,
1,434 bytes of cues and exchanged 6,511 bytes of clock/control data in
11.6 seconds. It discarded no complete prefetched music packets at the cut.
This short trace stresses takeovers, with two-second songs and a partly
full queue at exit. Extrapolating its transfer rate to an hour would
misrepresent steady playback. HTTP, WebSocket framing, TLS and network
overhead are excluded. Compare total traffic and quality on target
devices before promising savings to listeners.

## Reproduce

From `brp/lab`, a separate Blood package. Requires Blood 0.0.23,
`wasm-ld` (or Rust's bundled linker), Node, npm, uv and libopus.
The Worker uses local bindings only. The optional quality test also
requires FFmpeg with libmp3lame and a local FLAC library.

```sh
blood check
blood test
blood test --release
blood run --release
npm ci --ignore-scripts --no-audit --no-fund
uv run --no-project --with aiohttp==3.14.5 --with scipy python -B -m unittest -v
uv run --no-project --with aiohttp==3.14.5 python -B trial.py
uv run --no-project --with aiohttp==3.14.5 python -B trial.py --stall
uv run --no-project --with aiohttp==3.14.5 python -B trial.py --tunnel
uv run --no-project --with aiohttp==3.14.5 python -B trial.py --expiry
uv run --no-project --with aiohttp==3.14.5 python -B recovery.py
uv run --no-project --with aiohttp==3.14.5 python -B recovery.py --paced
uv run --no-project --with visqol-python==3.8.0 python -B quality.py "/path/to/masters" --count 12
python -B media.py
```

The original trials used Blood 0.0.20, Node 26.13.1, Miniflare 4.20260730.0, Python
3.14/3.15 and FFmpeg n9.1 with libmp3lame. Each trial builds a fresh
Wasm module, binds an ephemeral loopback port and removes its generated
fixtures. Only the optional quality and codec screens read the supplied library.

## Earlier baseline experiments

The Blood simulator emits CSV. `media.py` generates its own MP3 fixtures,
invokes FFmpeg and prints JSON. It uses whole recordings in memory to
compare outputs. Its memory use says nothing about a small client's RAM.
FFmpeg is a lab dependency. The experiments need no credentials or R2 data.

## 1. When can a disconnected listener trust the schedule?

[playout.blood](playout.blood) advances the station clock by 100 ms per
step, including during silence. A client starts with an empty buffer on
a 1,600 kbps link and loses connectivity after 60 seconds. The default
reserve is capped at 60 seconds and 2,400,000 compressed bytes. A tick of
playback follows each refill, leaving 59.9 seconds at disconnection.

At 320 kbps with a **30-second outage**, compare an unchanged rotation to a
DJ replacing the music five seconds into the outage. The client can hear
from the station again 200 ms after the link returns. A validity limit
expires relative to the last schedule confirmation.

| Policy | Silence if unchanged | Superseded music if DJ starts | Silence if DJ starts |
| --- | ---: | ---: | ---: |
| Use all buffered music | 0 s | 25.2 s | 0 s |
| Trust for 10 s | 20.2 s | 5 s | 20.2 s |
| Trust for 2 s | 28.2 s | 0 s | 28.2 s |
| Respect a start time known in advance | 0 s if no show scheduled | 0 s | 25.2 s |

The two-second limit happens to expire before this DJ starts. A takeover
at the instant of disconnection still allows two seconds of wrong music.
No client can learn of an unexpected change while offline. For a known
show, the client can stop prefetching at the exact boundary. It still
cannot hear the live feed until it reconnects.

In the connected case, the simulated client discarded 2,396,000 queued
bytes and switched after 200 ms. **That delay is an input.** The model
assumes a separate control path, timely schedule confirmations, a perfect
clock and an immediately decodable live feed once notified. It excludes
network contention, clock error, capture, decoding and device output delay.
The simulator counts compressed bytes; it does not allocate the audio.

Other results:

1. A fixed 15-second target left 15.3 seconds of silence in the same
   30-second tunnel. Raising the target when the link fell to 640 kbps for
   the preceding 30 seconds built 44.9 seconds of reserve. A sudden outage
   provided no such warning.
2. With 256 KiB for compressed audio, the reserve was 6.4 seconds at
   320 kbps and 16.2 seconds at 128 kbps. This compares rates only.
3. A 90-second outage exhausted the large reserve and caused 30.3 seconds
   of silence. Playback resumed at the current position. There is no
   delayed playback of the missed interval.

**Candidate to test:** announce a deadline through which the station
commits to a rotation. Cap prefetch at known live boundaries. Shorten the
deadline when an unscheduled DJ may take over. A longer commitment can
delay a surprise takeover if strict synchronization includes offline
listeners. A cooperative player can discard music on expiry; a server
cannot recall bytes it already delivered.

## 2. Can a client join at exactly the intended sample?

[media.py](media.py) encodes 24 seconds of seeded pink noise as stereo
48 kHz MPEG-1 Layer III. Each fixture has 1,001 frames, including padding.
The continuous reference decoder and the fresh decoder both use FFmpeg
with signed 16-bit stereo output. At 16 positions per encoding, compare
the first ten output frames (240 ms) byte for byte after dropping the
specified number of warm-up frames.

| Encoding | 0 frames | 1 frame | 2 frames | 4 frames | 8 frames |
| --- | ---: | ---: | ---: | ---: | ---: |
| 320 kbps | 0/16 | 0/16 | 16/16 | 16/16 | 16/16 |
| 128 kbps | 0/16 | 0/16 | 0/16 | 16/16 | 16/16 |
| VBR, LAME quality 3 | 0/16 | 0/16 | 0/16 | 16/16 | 16/16 |

In each fixture 1,000 frames referenced earlier data. A frame boundary
alone does not restore decoder history. With four earlier frames (96 ms),
the second trial requested playback 173 samples into a frame, then
advanced the playhead another 37 ms to simulate startup. Decoding the
earlier bytes and trimming to the updated playhead matched the continuous
reference at all 48 positions. The warm-up audio need never be audible.

This establishes a test method. Four frames are not a universal bound.
Other encoders, sample rates, gapless trim, actual music, device decoders
and output clocks remain untested. A byte difference need not be audible.

## 3. Where should timestamps go?

Compare one 34-byte title and identical MP3 bytes. The table counts extra
application bytes per fixture. ICY is calculated at a 16 KiB interval,
including empty length bytes and a padded first title. Both experimental
formats were serialized, fragmented, parsed and checked for byte equality.

| Method | 320 kbps | 128 kbps | VBR |
| --- | ---: | ---: | ---: |
| ICY | 106 | 71 | 66 |
| One record per 24 ms | 21,076 | 21,076 | 21,076 |
| One record per 96 ms | 5,326 | 5,326 | 5,326 |
| One record per 240 ms | 2,176 | 2,176 | 2,176 |
| One record per 960 ms | 601 | 601 | 601 |
| One cue followed by MP3 frames | 60 | 60 | 60 |

1. The repeated record uses a 21-byte header: kind, revision, track,
   sample position and payload length. A receiver can find a timestamp
   in every record. Waiting for a complete large record could delay live
   playback.
2. The single cue uses a 26-byte header: revision, track, first sample,
   initial samples to discard, audio byte length and title length. It
   precedes the title and a known run of self-framing MP3 bytes. Audio
   can flow as soon as the first bytes arrive. A receiver can count
   decoded samples to advance time. A live feed of unknown length or a
   surprise interruption needs additional signaling.

The single cue saved just 46 bytes over ICY for 960,960 audio bytes at
320 kbps. Clock exchanges, takeover notifications, transport headers,
artwork and retransmission are excluded. A new protocol needs to earn its
place through timing, recovery or a better encoding. The framing result
alone gives little reason to replace conventional MP3.

## Prior work and next tests

1. [RTP/RTCP](https://www.rfc-editor.org/rfc/rfc3550#section-6.4.1)
   maps sample time to a reference clock. [Snapcast](https://github.com/badaix/snapcast/blob/develop/doc/binary_protocol.md)
   exchanges clock information and timestamps audio chunks. Try two
   clients with different clock offsets, drift, asymmetric paths and output
   latency. Compare the sound they produce against a common cue.
2. [RTSP clock ranges](https://www.rfc-editor.org/rfc/rfc7826#section-4.4.3)
   express absolute playback time. [HTTP byte ranges](https://www.rfc-editor.org/rfc/rfc9110#section-14.1.2)
   locate bytes within a representation. Test translating the same time
   to an indexed range after a reconnect, including a track transition.
3. [RFC 5219](https://www.rfc-editor.org/rfc/rfc5219) explains MP3's bit
   reservoir. [Ogg Opus seeking](https://www.rfc-editor.org/rfc/rfc7845#section-4.6)
   recommends at least 80 ms of pre-roll. Repeat the seek trial with
   alternative encodings prepared from the same lossless music. Compare
   listening quality, decoder resources and total bytes per hour.
4. [Media over QUIC](https://datatracker.ietf.org/doc/draft-ietf-moq-transport/)
   explores subscriptions and priorities. Compare an interruptible control
   channel with in-band signals behind a full queue. Start with HTTP
   [Worker streams](https://developers.cloudflare.com/workers/runtime-apis/streams/)
   and a separate control response. Test backpressure and late data from
   a previous revision. Check platform support before selecting a transport.

Provisional targets for connected clients: under 250 ms between listeners,
under two seconds from live capture to audible output, station changes in
under one second and no accumulating lag. These need device measurements.
See the [remaining experiments](../../server/PLAN.md#protocol-experiments) and
[accepted constraints](../../server/DESIGN.md#protocol-research-delivering-audio-and-metadata).
