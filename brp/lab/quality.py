"""Optional, local-only codec screen. Outputs aggregate metrics, no titles or media."""
import argparse
from concurrent.futures import ProcessPoolExecutor
import json
import os
from pathlib import Path
import random
import statistics
import time

for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[name] = "1"

import numpy as np
from visqol import VisqolApi
from media import ffmpeg
from opus import Decoder, Encoder, RATE, SAMPLES, STRIDE, decoder_bytes


def mono(data):
    return np.frombuffer(data, np.int16).reshape(-1, 2).mean(axis=1)/32768


def measure(path):
    raw = ffmpeg("-ss", "30", "-i", str(path), "-t", "10", "-vn", "-ar", "48000",
                 "-ac", "2", "-f", "s16le")
    if len(raw) != 10*RATE*STRIDE:
        return None
    source = mono(raw)
    api = VisqolApi()
    api.create(mode="audio")

    def score(data):
        return float(api.measure_from_arrays(source, mono(data), RATE).moslqo)

    # Pipe output has no Xing trim. Account for the LAME + MP3 decoder delay.
    mp3 = ffmpeg("-f", "s16le", "-ar", "48000", "-ac", "2", "-i", "pipe:0",
                 "-c:a", "libmp3lame", "-b:a", "320k", "-write_xing", "0",
                 "-id3v2_version", "0", "-f", "mp3", data=raw)
    ref = ffmpeg("-f", "mp3", "-i", "pipe:0", "-f", "s16le", data=mp3)
    result = {"mp3_320": score(ref[1105*STRIDE:1105*STRIDE+len(raw)])}
    # 256 and 320 are offline comparisons, outside the BRP/1 wire profile.
    for rate, vbr in [(96, False), (128, False), (128, True), (160, False),
                      (192, False), (256, False), (320, False)]:
        encoder = Encoder(rate, vbr)
        packets = encoder.track(raw)
        start = time.process_time_ns()
        pcm = Decoder().track(packets, encoder.skip, len(raw)//STRIDE)
        elapsed = time.process_time_ns()-start
        result[f"opus_{rate}_{'vbr' if vbr else 'cbr'}"] = score(pcm)
        if vbr:
            result["vbr_kbps"] = sum(map(len, packets))*8/10_000
        if rate == 160 and not vbr:
            result["decode_ms_per_second"] = elapsed/10_000_000
            # Compare a cold seek with this encoding's uninterrupted decoder.
            for warm in [0, 4, 8, 16]:
                errors = []
                for i in range(50, 490, 47):
                    begin = i*SAMPLES-encoder.skip
                    seek = Decoder().track(packets[i-warm:i+10], warm*SAMPLES, 10*SAMPLES)
                    reference = pcm[begin*STRIDE:(begin+10*SAMPLES)*STRIDE]
                    delta = np.frombuffer(seek, np.int16).astype(float)-np.frombuffer(reference, np.int16)
                    errors.append(float(np.sqrt(np.mean(delta**2)))/32768)
                result[f"seek_{warm*20}ms_max_rms"] = max(errors)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--count", type=int, default=8)
    args = parser.parse_args()
    albums = {}
    for path in sorted(args.directory.rglob("*.flac")):
        albums.setdefault(path.parent, []).append(path)
    rng = random.Random(42)
    picked = [rng.choice(album) for album in rng.sample(list(albums.values()), min(args.count, len(albums)))]
    with ProcessPoolExecutor(max_workers=3) as pool:
        rows = [r for r in pool.map(measure, picked) if r]
    if not rows:
        raise SystemExit("No usable FLAC excerpts")
    paired = {}
    for rate in (160, 192, 256, 320):
        diff = [r[f"opus_{rate}_cbr"]-r["mp3_320"] for r in rows]
        paired[rate] = {"higher_than_mp3": sum(d > 0 for d in diff),
                        "median_opus_minus_mp3": round(statistics.median(diff), 5)}
    print(json.dumps({"clips": len(rows), "decoder_state_bytes": decoder_bytes(2),
                      "paired": paired,
                      "paired_mp3_minus_160": [round(r["mp3_320"]-r["opus_160_cbr"], 4) for r in rows],
                      "measurements": {key: [round(f([r[key] for r in rows]), 7)
                                             for f in (min, statistics.median, max)]
                                       for key in rows[0]}}, indent=2))
