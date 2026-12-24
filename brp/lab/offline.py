"""Offline Opus bit allocation experiment. No BRP/1 endpoint accepts this layout."""
import argparse
from concurrent.futures import ProcessPoolExecutor
import ctypes as c
import json
import os
from pathlib import Path
import random
import statistics
import time

for name in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[name] = "1"

import numpy as np

from media import ffmpeg
from opus import Decoder, Encoder, RATE, SAMPLES, STRIDE, check, ctl, integer

FRAME = STRIDE*SAMPLES
SPLITS = (0, -8, 8, -16, 16, -32, 32, -64, 64)


def set_rate(enc, bps):
    check(ctl(enc.state, 4002, integer(bps)))  # OPUS_SET_BITRATE


def unpack(data, size):
    """Two 20 ms packets in 2*size bytes. A final unpaired packet stands alone."""
    if size not in (320, 400) or not data or len(data) % size:
        raise ValueError("unexpected recording size")
    for offset in range(0, len(data), 2*size):
        pair = data[offset:offset+2*size]
        if len(pair) == size:
            yield pair
        else:
            delta = pair[0]-128
            if delta not in SPLITS:
                raise ValueError("unknown split")
            split = size+delta
            yield pair[1:split]
            yield pair[split:]


def stereo(pcm):
    return np.frombuffer(pcm, np.int16).reshape(-1, 2).astype(float)/32768


def features(block):
    """Power-compressed FFT magnitudes of L/R, mid and side in overlapping windows."""
    x = stereo(block).T
    ms = np.stack(((x[0]+x[1])/2, (x[0]-x[1])/2))
    channels = np.concatenate((x, ms))
    frames = np.lib.stride_tricks.sliding_window_view(channels, 960, axis=1)[:, ::480]
    return np.abs(np.fft.rfft(frames*WINDOW, axis=-1)[..., 1:301])**0.4


WINDOW = np.hanning(960)


def search(pcm, kbps):
    if kbps not in (128, 160) or not pcm or len(pcm) % STRIDE:
        raise ValueError("expected 128/160 kbps and complete stereo samples")
    enc, dec = Encoder(kbps), Decoder()
    trial, sink = Encoder(kbps), Decoder()
    size = kbps*5//2
    padded = pcm+bytes(enc.skip*STRIDE)
    padded += bytes(-len(padded) % FRAME)
    reference = bytes(enc.skip*STRIDE)+pcm
    reference += bytes(len(padded)-len(reference))
    out = bytearray()
    preview = bytearray()
    for off in range(0, len(padded), 2*FRAME):
        a = padded[off:off+FRAME]
        b = padded[off+FRAME:off+2*FRAME]
        if not b:
            set_rate(enc, kbps*1000)
            last = enc.packet(a)
            out.extend(last)
            preview.extend(dec.packet(last))
            break
        ref = features(reference[off:off+2*FRAME])
        best = float("inf")
        for delta in SPLITS:
            # libopus explicitly permits bytewise copies of the contiguous states.
            c.memmove(trial.state, enc.state, len(enc.state))
            c.memmove(sink.state, dec.state, len(dec.state))
            first = size-1+delta
            set_rate(trial, first*400)
            p = trial.packet(a)
            set_rate(trial, (size-delta)*400)
            q = trial.packet(b)
            if len(p) != first or len(q) != size-delta:
                raise ValueError("encoder did not respect fixed packet length")
            rendered = sink.packet(p)+sink.packet(q)
            cost = np.sum((features(rendered)-ref)**2)
            if cost < best:
                best = cost
                winner = (bytes([128+delta])+p+q, rendered, trial.state.raw, sink.state.raw)
        pair, rendered, enc.state.raw, dec.state.raw = winner
        out.extend(pair)
        preview.extend(rendered)
    blob = bytes(out)
    packets = list(unpack(blob, size))
    # Check every byte of the winning decode with an independent, ordinary decoder.
    if Decoder().track(packets, 0, len(preview)//STRIDE) != preview:
        raise ValueError("replay diverged from search")
    return blob, enc.skip


def vbr(pcm, kbps, budget):
    """Tune unrestricted VBR to the same file budget including 16-bit lengths."""
    lo, hi = 32000, kbps*2000
    best = None
    for _ in range(10):
        bps = (lo+hi)//2
        enc = Encoder(kbps, True)
        check(ctl(enc.state, 4020, integer(0)))  # OPUS_SET_VBR_CONSTRAINT
        set_rate(enc, bps)
        packets = enc.track(pcm)
        used = sum(len(p)+2 for p in packets)
        if best is None or abs(used-budget) < abs(best[1]-budget):
            best = packets, used, enc.skip
        if used < budget:
            lo = bps+1
        else:
            hi = bps-1
    return best


def band_levels(pcm):
    # Separate diagnostic: 80 ms windows, one-third octave bands, stereo channels.
    x = stereo(pcm).T
    windows = np.lib.stride_tricks.sliding_window_view(x, 3840, axis=1)[:, ::1920]
    power = np.abs(np.fft.rfft(windows*np.hanning(3840), axis=-1)/1920)**2
    edges = np.unique(np.round(4*2**(np.arange(26)/3)).astype(int))
    bands = np.add.reduceat(power, edges, axis=-1)[..., :-1]
    return 10*np.log10(1e-8+bands)


def select_tracks(directory, count=12, seed=42):
    albums = {}
    for path in sorted(directory.rglob("*.flac")):
        albums.setdefault(path.parent, []).append(path)
    rng = random.Random(seed)
    return [rng.choice(album) for album in rng.sample(list(albums.values()), min(count, len(albums)))]


def excerpt(path):
    return ffmpeg("-ss", "30", "-i", str(path), "-t", "10", "-vn",
                  "-ar", "48000", "-ac", "2", "-f", "s16le")


def measure(job):
    path, kbps, visqol = job
    pcm = excerpt(path)
    if len(pcm) != 10*RATE*STRIDE:
        return None
    if visqol:
        from visqol import VisqolApi
        api = VisqolApi()
        api.create(mode="audio")
    ref = band_levels(pcm)
    result = {}
    start = time.process_time()
    enc = Encoder(kbps)
    fixed = enc.track(pcm)
    fixed_time = time.process_time()-start
    budget = sum(map(len, fixed))
    start = time.process_time()
    blob, skip = search(pcm, kbps)
    search_time = time.process_time()-start
    assert len(blob) == budget
    pairs = list(unpack(blob, kbps*5//2))
    variable = vbr(pcm, kbps, budget)
    for name, (packets, used, delay) in {
        "fixed": (fixed, budget, enc.skip), "pair": (pairs, len(blob), skip), "vbr": variable
    }.items():
        start = time.process_time()
        decoded = Decoder().track(packets, delay, len(pcm)//STRIDE)
        elapsed = time.process_time()-start
        diff = band_levels(decoded)-ref
        seek = []
        for i in range(50, 490, 47):
            start = (i*SAMPLES-delay)*STRIDE
            segment = decoded[start:start+10*FRAME]
            cold = Decoder().track(packets[i-8:i+10], 8*SAMPLES, 10*SAMPLES)
            seek.append(float(np.sqrt(np.mean((stereo(cold)-stereo(segment))**2))))
        row = dict(bytes=used, max_packet=max(map(len, packets)),
                   band_mae_db=float(np.abs(diff).mean()), seek_worst_rms=max(seek),
                   decode_ms_per_s=elapsed*100)
        if visqol:
            row["mono_visqol"] = float(api.measure_from_arrays(
                stereo(pcm).mean(axis=1), stereo(decoded).mean(axis=1), RATE).moslqo)
        result[name] = row
    result["encode_ms_per_s"] = dict(fixed=fixed_time*100, pair=search_time*100)
    return result


def summarize(rows):
    if not rows:
        raise ValueError("no usable excerpts")
    out = {"clips": len(rows)}
    for name in rows[0]:
        out[name] = {key: round(statistics.median(r[name][key] for r in rows), 7)
                     for key in rows[0][name]}
    out["largest_vbr_budget_error_pct"] = round(max(
        abs(r["vbr"]["bytes"]/r["fixed"]["bytes"]-1)*100 for r in rows), 3)
    out["largest_packet"] = {name: max(r[name]["max_packet"] for r in rows)
                             for name in ("fixed", "pair", "vbr")}
    for base in ("fixed", "vbr"):
        for key in ("band_mae_db", "mono_visqol"):
            if key not in rows[0][base]:
                continue
            delta = [r["pair"][key]-r[base][key] for r in rows]
            out[f"pair_minus_{base}_{key}"] = dict(
                median=round(statistics.median(delta), 6),
                improved=sum(x < 0 if key == "band_mae_db" else x > 0 for x in delta))
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--count", type=int, default=12)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--visqol", action="store_true")
    args = parser.parse_args()
    picked = select_tracks(args.directory, args.count, args.seed)
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        for kbps in (128, 160):
            jobs = [(p, kbps, args.visqol) for p in picked]
            rows = [r for r in pool.map(measure, jobs) if r]
            print(json.dumps({kbps: summarize(rows)}, indent=2), flush=True)
