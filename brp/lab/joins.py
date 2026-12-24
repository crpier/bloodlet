"""Can stock Opus packets support shorter joins? Local lab only."""
import argparse
from concurrent.futures import ProcessPoolExecutor
import json
from pathlib import Path
import statistics

from offline import FRAME, band_levels, excerpt, select_tracks, stereo
from opus import Decoder, Encoder, SAMPLES, STRIDE, check, ctl, integer
from song import cohort, load_pcm, peaq
import numpy as np


def periodic(pcm, period):
    enc = Encoder(160)
    if not period:
        return enc.track(pcm), enc.skip
    packets = []
    for i, pos in enumerate(range(0, len(pcm)+enc.skip*STRIDE, FRAME)):
        # OPUS_SET_PREDICTION_DISABLED is an encoder hint, not a decoder reset.
        check(ctl(enc.state, 4042, integer(int(i % period == 0))))
        packets.append(enc.packet(pcm[pos:pos+FRAME].ljust(FRAME, b"\0")))
    if any(len(p) != 400 for p in packets):
        raise ValueError("unexpected rate change")
    return packets, enc.skip


def measure(job):
    path, full = job
    pcm = load_pcm(path) if full else excerpt(path)
    if not full and len(pcm) != 480000*STRIDE:
        raise ValueError("incomplete excerpt")
    if not full:
        ref = band_levels(pcm)
    rows = {}
    for period in ((0, 4) if full else (0, 1, 2, 4, 8)):
        packets, skip = periodic(pcm, period)
        decoded = Decoder().track(packets, skip, len(pcm)//STRIDE)
        odg, nmr = peaq(pcm, decoded)
        row = dict(odg=odg, nmr=nmr)
        if full:
            positions = np.random.default_rng(len(pcm)).choice(
                np.arange(10, len(packets)-60), size=200, replace=False)
        else:
            row["band"] = float(np.abs(band_levels(decoded)-ref).mean())
            positions = range(10, 490, 3)
        for warm in ((4, 5, 6, 8) if full else sorted({max(period, 1), 4, 8})):
            errors = []
            for i in positions:
                begin = (i*SAMPLES-skip)*STRIDE
                length = 50 if full else 10
                continuous = decoded[begin:begin+length*FRAME]
                cold = Decoder().track(packets[i-warm:i+length], warm*SAMPLES, length*SAMPLES)
                errors.append(float(np.sqrt(np.mean((stereo(cold)-stereo(continuous))**2))))
            row[warm] = errors
        rows[period] = row
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--full", action="store_true")
    args = parser.parse_args()
    tracks = list(cohort(args.directory))[4:16] if args.full else select_tracks(args.directory)
    with ProcessPoolExecutor(max_workers=2) as pool:
        rows = list(pool.map(measure, [(p, args.full) for p in tracks]))
    for period in rows[0]:
        data = [r[period] for r in rows]
        result = {key: round(statistics.median(r[key] for r in data), 5)
                  for key in data[0] if isinstance(key, str)}
        result["paired_odg"] = round(statistics.median(r[period]["odg"]-r[0]["odg"] for r in rows), 5)
        for warm in sorted(k for k in data[0] if isinstance(k, int)):
            errors = [x for r in data for x in r[warm]]
            result[warm*20] = dict(exact=errors.count(0), total=len(errors),
                                  p99=float(np.percentile(errors, 99)), worst=max(errors))
        print(period, json.dumps(result))
