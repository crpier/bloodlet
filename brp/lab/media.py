"""Reproducible MP3 seek and application framing experiments. No music files needed."""
import json
import struct
import subprocess
from itertools import cycle


RATE = 48_000
SAMPLES = 1152  # MPEG-1 Layer III
PCM_BYTES = SAMPLES * 2 * 2  # stereo signed 16-bit
HEADER = struct.Struct("!BIIQI")  # kind, revision, track, first sample, payload length
# Sparse alternative: one cue followed by a run of self-framing MP3 bytes.
# Station sample of first encoded frame, samples to skip, byte count, label length.
CUE = struct.Struct("!IIQIIH")  # revision and track precede the timing fields
MAX_LABEL = 1024
AUDIO, TITLE = 1, 2
MAX_PAYLOAD = 64 * 1024
LABEL = b"StreamTitle='Synthetic - Seed 42';"


def ffmpeg(*args, data=b""):
    return subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", *args, "pipe:1"],
        input=data, stdout=subprocess.PIPE, check=True,
    ).stdout


def fixture(encoding):
    """Stereo noise makes a misaligned seek visible in exact decoded PCM comparisons."""
    return ffmpeg(
        "-f", "lavfi", "-i", "anoisesrc=color=pink:seed=42:duration=24:sample_rate=48000",
        "-ac", "2", "-c:a", "libmp3lame", *encoding,
        "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3",
    )


def frames(raw):
    """Only handles the tagless MPEG-1 Layer III 48 kHz fixtures generated above."""
    pos = 0
    sizes = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
    while pos < len(raw):
        header = raw[pos:pos + 4]
        if len(header) < 4 or header[:2] != b"\xff\xfb" or (header[2] >> 2) & 3 != 1:
            raise ValueError(f"unexpected MP3 header at byte {pos}")
        kbps = sizes[header[2] >> 4]
        size = 144_000 * kbps // RATE + ((header[2] >> 1) & 1)
        if not kbps or pos + size > len(raw):
            raise ValueError(f"bad frame at byte {pos}")
        yield raw[pos:pos + size]
        pos += size


def decode(raw):
    return ffmpeg("-f", "mp3", "-i", "pipe:0", "-f", "s16le", "-acodec", "pcm_s16le", data=raw)


def sparse(revision, track, start, skip, label, audio):
    if len(label) > MAX_LABEL or not audio:
        raise ValueError("invalid cue")
    return CUE.pack(revision, track, start, skip, len(audio), len(label)) + label + audio


def sparse_events(chunks):
    """Emit cue and audio slices separately. Never wait for a whole track."""
    pending = bytearray()
    remaining = 0
    for chunk in chunks:
        pending.extend(chunk)
        while pending:
            if remaining:
                n = min(remaining, len(pending))
                yield AUDIO, bytes(pending[:n])
                del pending[:n]
                remaining -= n
                continue
            if len(pending) < CUE.size:
                break
            revision, track, start, skip, size, length = CUE.unpack_from(pending)
            if length > MAX_LABEL or not size:
                raise ValueError("invalid cue")
            end = CUE.size + length
            if len(pending) < end:
                break
            yield TITLE, (revision, track, start, skip, bytes(pending[CUE.size:end]))
            del pending[:end]
            remaining = size
    if remaining or pending:
        raise ValueError("truncated stream")


def seek_results(packets, source):
    # No Xing trim. A seek succeeds only if the first 10 frames match the
    # continuous decoder byte-for-byte, including its initial filter state.
    reference = decode(source)
    if len(reference) != len(packets) * PCM_BYTES:
        raise ValueError("unexpected decoder delay/trim in reference")
    points = range(40, len(packets) - 25, 59)
    exact = {}
    sparse_hits = 0
    for pre in (0, 1, 2, 4, 8):
        hits = 0
        for i in points:
            segment = b"".join(packets[i-pre:i+20])
            actual = decode(segment)[pre*PCM_BYTES:(pre+10)*PCM_BYTES]
            expected = reference[i*PCM_BYTES:(i+10)*PCM_BYTES]
            hits += actual == expected
            if pre == 4:
                # Resume partway through a frame. By the time the decoder is
                # ready, 37 ms have elapsed since the requested position.
                target = i*SAMPLES + 173
                now = target + RATE*37//1000
                wire = sparse(1, 7, (i-pre)*SAMPLES, pre*SAMPLES+173, LABEL, segment)
                events = sparse_events(fragment(wire))
                kind, (rev, track, start, skip, label) = next(events)
                if (kind, rev, track, start+skip, label) != (TITLE, 1, 7, target, LABEL):
                    raise ValueError("incorrect join cue")
                pcm = decode(b"".join(data for tag, data in events if tag == AUDIO))
                discard = max(skip, now-start)
                heard = pcm[discard*4:(discard+10*SAMPLES)*4]
                sparse_hits += heard == reference[now*4:(now+10*SAMPLES)*4]
        exact[pre] = hits
    return {"positions": len(points), "exact_by_preroll_frames": exact,
            "exact_sparse_late_joins": sparse_hits}


def encode(kind, revision, track, sample, payload):
    if kind not in (AUDIO, TITLE) or not 0 < len(payload) <= MAX_PAYLOAD:
        raise ValueError("invalid record")
    return HEADER.pack(kind, revision, track, sample, len(payload)) + payload


def records(chunks):
    """Incremental parser for the trial envelope; inputs are bounded read slices."""
    pending = bytearray()
    for chunk in chunks:
        pending.extend(chunk)
        while len(pending) >= HEADER.size:
            kind, revision, track, sample, size = HEADER.unpack_from(pending)
            if kind not in (AUDIO, TITLE) or not 0 < size <= MAX_PAYLOAD:
                raise ValueError("invalid header")
            end = HEADER.size + size
            if len(pending) < end:
                break
            payload = bytes(pending[HEADER.size:end])
            del pending[:end]
            yield kind, revision, track, sample, payload
    if pending:
        raise ValueError("truncated record")


def fragment(wire):
    pos = 0
    for size in cycle((1, 2, 17, 1031, 7, 4096)):
        if pos == len(wire):
            return
        yield wire[pos:pos+size]
        pos = min(pos + size, len(wire))


def framing(packets, source):
    # Count application bytes only. No HTTP, TCP, TLS or clock handshake.
    title = encode(TITLE, 1, 7, 0, LABEL)
    overhead = {}
    for count in (1, 4, 10, 40):
        wire = title + b"".join(
            encode(AUDIO, 1, 7, i*SAMPLES, b"".join(packets[i:i+count]))
            for i in range(0, len(packets), count)
        )
        parser = records(fragment(wire))
        if next(parser) != (TITLE, 1, 7, 0, LABEL):
            raise ValueError("title mismatch")
        for i in range(0, len(packets), count):
            expected = (AUDIO, 1, 7, i*SAMPLES, b"".join(packets[i:i+count]))
            if next(parser) != expected:
                raise ValueError(f"record mismatch at frame {i}")
        if next(parser, None) is not None:
            raise ValueError("unexpected trailing data")
        overhead[f"{count * SAMPLES * 1000 // RATE}ms"] = len(wire) - len(source)
    # ICY: one length byte per interval, plus first nonempty title padded to 16.
    icy = len(source) // 16384 + ((len(LABEL) + 15) // 16) * 16
    wire = sparse(1, 7, 0, 0, LABEL, source)
    events = sparse_events(fragment(wire))
    if next(events) != (TITLE, (1, 7, 0, 0, LABEL)):
        raise ValueError("sparse title mismatch")
    if b"".join(data for tag, data in events if tag == AUDIO) != source:
        raise ValueError("sparse audio mismatch")
    return {"trial_extra_bytes": overhead, "icy_16KiB_extra_bytes": icy,
            "sparse_extra_bytes": len(wire) - len(source)}


def run():
    cases = {"320k": ["-b:a", "320k"], "128k": ["-b:a", "128k"], "vbr": ["-q:a", "3"]}
    results = {}
    for name, encoding in cases.items():
        raw = fixture(encoding)
        packets = list(frames(raw))
        results[name] = {
            "audio_bytes": len(raw), "frames": len(packets),
            "frame_sizes": sorted({len(p) for p in packets}),
            "reservoir_dependent": sum((p[4] << 1 | p[5] >> 7) != 0 for p in packets),
            **seek_results(packets, raw), **framing(packets, raw),
        }
    return results


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
