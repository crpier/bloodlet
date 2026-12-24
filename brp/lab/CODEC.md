# Can offline encoding improve internet radio?

**Recommendation, 2026-12-23: stop custom codec development for Bloodlet.**
Keep fixed-rate Opus 160 kbps as the reference for [BRP/1](BRP-1.md).
The custom codec achieved exact joins at a substantial cost in fidelity.
Neither whole-song search gave evidence for spending 20% fewer bytes at
the same quality. A standard Opus setting gave the strongest practical
result: [better agreement at joins](#full-song-verification-of-the-opus-join-shortcut)
without changing the file layout or decoder.

This is a decision about engineering effort. The tests cannot establish
which rates sound identical to people. Anyone considering a smaller
station profile should audition ordinary Opus 128 against 160 with a
hidden reference before investing in a new encoder. Reopen custom codec
work only if a concrete device or bandwidth requirement rules out
existing options and there is a way to test it with listeners.

Recorded music must arrive in R2 ready to serve. The operator has the
whole master, can try many encodings, and can decode and compare each
one before publication. The listener gets one compressed version and
keeps no persistent audio. Live input still needs a real-time encoder.
Neither experiment changes the Worker, live audio or the MP3 launch scope.

## What makes the radio problem different?

Any music distributor can encode offline. A station also wants cheap
entry at an unpredictable sample, frequent changes of station, predictable
RAM usage and recovery at the current position. A codec that uses earlier
verses as a dictionary would need to send that history when someone joins
halfway through the song. Count those bytes, the startup work and the
working memory against any compression gain.

1. **Quality per byte.** Can we approach the sound of the 160 kbps
   reference at 128 kbps? That would save 14.4 MB per listener-hour,
   before headers and any additional startup traffic. This is a research
   target, not a measured result.
2. **Access cost.** How much earlier audio must a new listener fetch to
   reconstruct the scheduled instant? The existing client fetches 160 ms
   of Opus history. It can download and decode that faster than real time.
3. **Receiver cost.** A viable candidate would also need peak working
   memory, CPU and energy tests on the smallest intended device. None
   advanced to that stage. Desktop Python timings are preliminary.

## Experiment 1: let two Opus packets share a budget

[offline.py](offline.py) tries nine allocations for each 40 ms of music.
At 160 kbps, each pair has 800 bytes. A one-byte header records how to
split the other 799 bytes. For example, the encoder can use 335 bytes
for the first packet and 464 for the second. The pair always costs the
same, so a client can still calculate the location from the clock.

The encoder copies the current libopus encoder and decoder state, encodes
both packets and compares the decoded output with the aligned master.
It minimizes squared differences between power-compressed spectral
magnitudes of left, right, mid and side at 50 Hz through 15 kHz. Only the
winning states advance. An independent decoder then verifies that its
entire output matches the search preview exactly. The client can use the
ordinary Opus decoder, but this framing would require a new music profile.

For comparison:

1. Fixed-rate Opus uses one constant packet size per track, as in BRP/1.
2. Unrestricted Opus VBR can distribute bytes freely. Ten trials adjust
   the rate to match each clip's budget, counting two length bytes per
   packet. No external seek index is charged. The largest mismatch across
   both sets was 0.624%. The previous `quality.py` VBR row uses libopus's
   default constrained mode.

The search is greedy. It can move bytes between two adjacent frames,
but cannot reserve them for a difficult chorus several seconds later.
It does not score noise across the boundary between pairs.

### Measurements

The first set uses the [same 12 excerpts](README.md#codec-choice) as the
codec comparison: one recording per selected folder, seconds 30–40,
48 kHz stereo. The second draw has 36 excerpts, three also in the first
set. No song titles or audio are needed to reproduce the synthetic tests.

| 12 excerpts, medians | Stored bytes / 10 s | Stereo band error ↓ | Mono ViSQOL ↑ |
| --- | ---: | ---: | ---: |
| Fixed Opus 128 | 160,320 | 0.324 dB | 4.544 |
| Pair search 128 | 160,320 | 0.324 dB | 4.552 |
| Unrestricted Opus 128 | 160,384.5 | 0.324 dB | 4.542 |
| Fixed Opus 160 | 200,400 | 0.278 dB | 4.656 |
| Pair search 160 | 200,400 | 0.278 dB | 4.652 |
| Unrestricted Opus 160 | 200,414.5 | 0.279 dB | 4.650 |
| Experimental transform 160 | 200,400 | 0.998 dB | 3.480 |

At 160, the median search cost was 126 ms of CPU per second of music
including verification, versus 7.2 ms for a single fixed encode. The
median paired ViSQOL change was −0.00051. At 128 it was −0.00627 despite
the higher overall median. The median of differences answers a different
question from the difference between medians.

| 36 excerpts | Lower stereo error than fixed | Median change | Lower than unrestricted VBR | Median change |
| --- | ---: | ---: | ---: | ---: |
| Pair search 128 | 31/36 | −0.00436 dB | 22/36 | −0.00203 dB |
| Pair search 160 | 18/36 | +0.00014 dB | 15/36 | +0.00095 dB |

The stereo diagnostic measures mean absolute deviations of band levels,
using 80 ms Hann windows with 50% overlap, approximate third-octave bands
and a fixed power floor. It is related to the search objective and misses
phase errors. ViSQOL uses a mono downmix and [can heavily penalize quiet
high frequencies](README.md#checking-the-listening-comparison). Neither
metric establishes audible superiority. No blind results have been collected.

## Experiment 2: a decoder that can start almost anywhere

[transform.py](transform.py) implements a separate lossy stereo codec.
It converts left and right to mid and side, applies a sine-windowed
modified discrete cosine transform (MDCT) every 960 samples, and codes
16 frequency bands per channel up to 20 kHz. Each band can be omitted
or use one of 70 quantization steps. The encoder counts the actual
signed Exp-Golomb code lengths and searches for a set of steps that fits
the block, weighting error by band energy. Each 400-byte block includes
32 bytes of step indices. The reference decoder has no adaptive tables,
inter-block prediction or dependence on any earlier track.

For output hop `i`, fetch blocks `i` and `i+1` in a single 800-byte read.
Add the overlapping halves, convert back to stereo and trim to the
requested sample. Sequential playback reuses one half and reads one new
block per hop. The catalog must provide the original sample count for
end trimming. A song of exactly ten seconds takes 501 blocks, including
the final overlap.

**120 out of 120 cold joins reproduced the continuous decoder byte for
byte** on the first 12 excerpts. At each position, the test started
117 samples inside a hop and compared the next 200 ms. Exactness here
means agreement with this lossy codec's own continuous playback. The
decoded music still differs from the master.

At 160 kbps the additional history costs 400 bytes, versus 3,200 for
the BRP/1 Opus warm-up. Saving 2,800 bytes once per join is modest
compared with 72 MB of payload per hour. This says nothing about network
round-trip time. The prototype's median stereo band error was 0.998 dB
versus 0.278 dB for fixed Opus. Median mono ViSQOL was 3.480 versus
4.656. Across two runs the Python decoder took about 18–24 ms of
CPU per second of audio, versus roughly 2.4 ms for Python calling
native libopus. A production comparison would need equally optimized
decoders. The prototype also lacks a practical masking model, transient
window switching and sophisticated stereo coding.

## Experiment 3: spending a whole song's byte budget

[song.py](song.py) excludes every folder used for the previous two
excerpt sets. With seed 1501, pick one song per folder, keeping songs
90–360 seconds long. Reserve four complete songs for development and
the following twelve for evaluation. This tests a single music library;
there is no genre balancing. Each source goes through the same FFmpeg
conversion to stereo 48 kHz signed 16-bit samples before encoding.

The target for each song is its actual size as fixed-rate Opus 128,
including the last padded packet. The higher-quality reference is fixed
Opus 160. Compare three ways to spend the lower budget:

1. **Ordinary unrestricted VBR.** Adjust a single libopus bitrate target
   for the whole song to fit the budget. Packet lengths vary freely. Count
   two bytes per packet for length and four bytes per second for an index.
2. **Variable-rate search.** Encode the song seven times at different
   VBR targets. Compare each decoded second with the aligned lossless
   input using mid/side spectral magnitude error. Assign a price per
   additional byte and choose the least expensive combination of error
   and bytes for each second. Vary that price to fit the song. Re-encode
   continuously, correct bitrate drift and verify the actual output stays
   under 24,000 bytes per aligned second. Charge the same framing as VBR.
3. **Fixed rate within each second.** Measure eight packet sizes between
   200 and 478 bytes. This search estimates noise relative to local
   signal energy and nearby frequency bands in the left and right
   channels. Choose a rate for each second by the same pricing scheme.
   The index stores an offset and a packet size code: five bytes per
   second, with no length bytes between packets. A continuous final
   encode preserves state across rate changes.

Both searches estimate costs on single-rate passes. The search does
not model every possible transition, and a discrete price search may
leave a small unused budget. All reported measurements use the final
continuous decodes. Each indexed layout is serialized and read back.
The benchmark checks 20 cold seeks per track per method, including
the eight warm-up packets. This tests byte addressing and decoding
locally. A deployment would also pay for index access, unneeded bytes
before the first packet of a VBR read, and discarded prefetch.

### Independent check

The first search improved its own spectral objective on all four
development tracks while scoring worse on all four in the independent
stereo evaluation. This motivated the second search. Neither search uses
the evaluation tool to select frames.

[GstPEAQ](https://github.com/HSU-ANT/gstpeaq/tree/7397e49f5ede2f2429fb78f6663784e548401fec)
basic mode compares aligned stereo waveforms. Higher objective difference
grade (ODG) and lower total noise-to-mask ratio (NMR) are preferable.
These outputs share one model. Its authors explicitly report deviations
from the ITU-R BS.1387-1 conformance tolerances. Treat small score
differences cautiously. As a calibration check, ODG improved monotonically
at 32, 64, 96, 128, 160 and 192 kbps on both listening-room excerpts.
The 80 ms stereo band-level diagnostic provides a separate check, including
the 95th percentile of per-second errors within each recording.

### Results on twelve held-out songs

The evaluation covers 2,991 seconds of stereo audio. Values below are
medians across songs except the final column, which is the largest
stored size of any 60 consecutive aligned one-second groups. Fixed rates
include their final padding. Each variable layout matched its track's
fixed 128 budget within 0.32%, including the index and length fields.

| Method | kbps | ODG ↑ | NMR (dB) ↓ | Band error (dB) ↓ | Worst 60 s (bytes) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fixed 128 | 128.01 | −0.155 | −13.07 | 0.362 | 960,000 |
| Unrestricted VBR | 128.05 | −0.144 | −12.75 | 0.356 | 1,020,126 |
| Variable-rate search | 128.00 | −0.177 | −12.43 | 0.367 | 1,242,894 |
| Fixed within each second | 128.01 | −0.171 | −12.92 | 0.366 | 1,133,300 |
| Fixed 160 | 160.01 | −0.045 | −15.17 | 0.308 | 1,200,000 |

Both searches scored below ordinary VBR and fixed 160 on ODG on all
twelve songs. Relative to unrestricted VBR, the paired median ODG
changes were −0.0435 and −0.0195 respectively. Descriptive 95% bootstrap
intervals from 10,000 resamples of the twelve songs were [−0.0575,
−0.0225] and [−0.0255, −0.0115]. These quantify track variation within
this sample; they say nothing about listener preferences or bias in the
metric. The two searches reduced average stereo band error versus
unrestricted VBR on only one and three songs respectively.

The first search improved its own spectral objective versus ordinary
VBR on 11 of 12 songs. This is a useful warning about optimizing one
score. The second search did slightly better than ordinary VBR on NMR
on seven songs, but lost to fixed 128 on NMR on all twelve. Neither
approach justified a new framing scheme. Median offline CPU per second
of music was 18.5 ms to fit ordinary VBR, 97.8 ms for the first search
and 111.1 ms for the second. The first search's worst minute also used
more storage than fixed 160 despite its smaller whole-song average.

### Alternative approaches

[sparse.py](sparse.py) revises the experimental transform codec. A band
can store its coefficients in order or encode the gaps between nonzero
values. The encoder counts both representations and chooses the cheaper
one. Spare index values describe the level of deterministic noise for
omitted bands above 4.8 kHz. This can restore high-frequency energy,
but cannot recover the original tonal detail. The decoder still needs
only the two blocks touching the requested output.

[joins.py](joins.py) tests a way of shortening joins using stock
[Opus encoder controls](https://opus-codec.org/docs/opus_api-1.5/group__opus__encoderctls.html).
On one packet in every 1, 2, 4 or 8, disable prediction. This limits
dependence on earlier packets. The control does not guarantee independent
decoding. At 160 positions in each of the original 12 ten-second excerpts,
compare 200 ms of cold playback with the same encoding decoded from
the beginning. Exact agreement means both channels match at every sample.

On the twelve excerpts the revised custom codec retained all 120 exact
seeks, but its median band error rose from 0.998 to 1.041 dB. Median
stereo ODG went from −3.554 to −3.617. Ordinary Opus 160 scored −0.044
on the same passages. The additional sparse coding and synthetic high
frequencies did not close the gap.

The Opus controls were more promising. With 80 ms of warm-up, disabling
prediction every fourth packet gave 1,901 exact joins out of 1,920,
versus 54 for ordinary Opus. Disabling prediction every packet gave
1,920 exact joins but increased median band error from 0.278 to 0.295 dB.
Every fourth packet was a compromise at 0.285 dB. The control affects
encoding only. It keeps standard 400-byte Opus packets and needs no
extra decoder state, index or protocol feature.

### Full-song verification of the Opus join shortcut

On the twelve evaluation tracks, sample 200 distinct packet positions
per song, comparing **one full second** of stereo signed 16-bit samples
after each cold start against an uninterrupted decode of that encoding.
Positions are identical for the two encoders. RMS is the root mean square
sample difference divided by 32,768; smaller is better.

| Warm-up | Ordinary exact / 2,400 | Every fourth exact / 2,400 | Worst ordinary RMS | Worst every fourth RMS |
| ---: | ---: | ---: | ---: | ---: |
| 80 ms | 42 | 2,367 | 0.009469 | 0.00002261 |
| 100 ms | 50 | 2,384 | 0.008649 | 0.00001282 |
| 120 ms | 63 | 2,393 | 0.004434 | 0.00000692 |
| 160 ms | 92 | 2,400 | 0.001165 | 0 |

Even a single one-unit rounding difference counts as a miss. These are
results for the local libopus build and sampled positions, never a
bitstream guarantee. Agreement with the continuous decoder is separate
from fidelity to the source. The paired median ODG change was −0.007.
No listeners have tested that trade-off.

Keeping BRP/1's current 160 ms pre-roll gives the strongest measured
agreement without changing the client. A shorter 80 ms pre-roll would
save 1,600 bytes per cold join on known, specially encoded tracks.
It would require a reliable way of distinguishing those tracks from
ordinary Opus. At 1 Mbps the transfer difference is about 13 ms before
network overhead. There is no steady-state bandwidth saving.

### Prior work

1. [Xiph's encoder manual](https://opus-codec.org/docs/opus-tools/opusenc.html)
   distinguishes hard CBR, constrained VBR and unrestricted VBR. The
   [encoder API](https://opus-codec.org/docs/opus_api-1.5/group__opus__encoder.html)
   documents copying state and changing bitrate. [RFC 6716 §3.2](https://www.rfc-editor.org/rfc/rfc6716#section-3.2)
   already describes packing multiple frame lengths. The experiment tests
   a fixed total budget and offline selection, not a claim of novel framing.
2. [Valin et al., music coding in Opus](https://arxiv.org/abs/1602.04845)
   explain its time-frequency choices and vector quantization.
   [RFC 7845 §4.6](https://www.rfc-editor.org/rfc/rfc7845#section-4.6)
   covers seek pre-roll. BRP's 160 ms comes from its own measurements.
3. [Kim, Jeong and Bosi](https://arxiv.org/abs/2610.17459) report benefits
   from including entropy coding in band allocation. Their adaptive state
   would need an explicit restart strategy for arbitrary radio joins.
4. [TQCodec](https://arxiv.org/html/2603.01592v1#S3.SS1.SSS1) devotes
   more compute to the encoder, reporting a 6.31 GMAC decoder and separate
   processing per channel. [LyCodec](https://arxiv.org/abs/2612.08872)
   reports a smaller computation count for a 124 kbps **mono** model.
   Neither establishes an advantage over stereo Opus on our target device.
5. [ITU-R BS.1116](https://www.itu.int/rec/R-REC-BS.1116-3-201502-I/en)
   covers subjective tests for small impairments using a hidden reference.

### Reproduce locally

From `brp/lab`, with FFmpeg, `flac`, libopus 1.6.1 and `uv`. The
scripts keep the audio in memory, print measurements and never publish it.
The benchmark harness retains entire recordings. Its memory use is
separate from the decoder's playback state.

```sh
uv run --no-project --with scipy --with aiohttp==3.14.5 python -B -m unittest -v
uv run --no-project --with visqol-python==3.8.0 python -B offline.py "/path/to/masters" --workers 4 --visqol
uv run --no-project --with numpy python -B offline.py "/path/to/masters" --count 36 --seed 307 --workers 2
uv run --no-project --with scipy --with visqol-python==3.8.0 python -B transform.py "/path/to/masters" --visqol
```

The remaining experiments also require Linux, `gst-launch-1.0` and the
GstPEAQ plugin linked above. Set `GST_PLUGIN_PATH` to the directory
containing `libgstpeaq.so` if it is outside GStreamer's normal search path.
The lab uses anonymous memory files to feed stereo PCM to the plugin.
Use fewer workers on machines with limited free memory.

```sh
gst-inspect-1.0 peaq
uv run --no-project --with numpy python -B song.py "/path/to/masters" --development
uv run --no-project --with numpy python -B song.py "/path/to/masters"
uv run --no-project --with numpy python -B joins.py "/path/to/masters"
uv run --no-project --with numpy python -B joins.py "/path/to/masters" --full
uv run --no-project --with scipy python -B sparse.py "/path/to/masters"
```

One FLAC had extra ID3 tags. The trailing tag caused a decoder warning
after all declared samples. Validating the untagged stream in memory
with `flac -t` succeeded. FFmpeg produced identical samples with and
without the tags. No source file was rewritten.
