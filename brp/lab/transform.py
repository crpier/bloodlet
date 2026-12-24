"""Toy stereo transform codec to test exact mid-song joins. Offline lab only."""
import argparse
from concurrent.futures import ProcessPoolExecutor
import json
from pathlib import Path
import statistics
import time

from offline import band_levels, excerpt, select_tracks, stereo
import numpy as np
from scipy.fft import dct

N = 960  # one 20 ms hop at 48 kHz
WINDOW = np.sin(np.pi*(np.arange(2*N)+.5)/(2*N))
# 25 Hz per line. No encoded content beyond 20 kHz.
EDGES = np.array([0, 4, 8, 12, 16, 24, 32, 44, 60, 80, 108, 144, 192, 256, 352, 512, 800])
WIDTHS = np.diff(EDGES)
LINES = EDGES[-1]
BANDS = 2*len(WIDTHS)
STEPS = 2.0**(np.arange(-54, 16)/3)
SIZES = (320, 400)


def forward(x):
    a, b, c, d = np.split(x*WINDOW, 4, axis=-1)
    folded = np.concatenate((-d[..., ::-1]-c, a-b[..., ::-1]), axis=-1)
    return dct(folded, type=4, norm="ortho")


def inverse(y):
    a, b = np.split(dct(y, type=4, norm="ortho"), 2, axis=-1)
    return WINDOW*np.concatenate((b, -b[..., ::-1], -a, -a[..., ::-1]), axis=-1)


def zigzag(q):
    return np.where(q < 0, -2*q-1, 2*q)


def allocate(x, budget):
    """Evaluate every quantizer; approximate the constrained optimum by bisection."""
    def bands(v):
        return np.add.reduceat(v, EDGES[:-1], axis=-1).reshape(-1, BANDS)

    q = np.rint(x/STEPS[:, None, None]).astype(np.int32)
    rate = bands(2*np.floor(np.log2(1+zigzag(q))).astype(int)+1)
    err = bands((q*STEPS[:, None, None]-x)**2)
    # Index 0 omits the band. The weight is a heuristic, not a masking model.
    energy = bands(x*x)
    err = np.vstack((energy, err))/(energy/np.tile(WIDTHS, 2)+1e-8)**0.65
    rate = np.vstack((np.zeros((1, BANDS), dtype=int), rate))
    columns = np.arange(BANDS)
    best = np.zeros(BANDS, dtype=int)
    lo, hi = -44, 16
    for _ in range(22):
        mid = (lo+hi)/2
        indices = np.argmin(err+2**mid*rate, axis=0)
        if rate[indices, columns].sum() <= budget:
            best, hi = indices, mid
        else:
            lo = mid
    return best


def encode_block(spectrum, size):
    x = spectrum[:, :LINES]
    choice = allocate(x, 8*(size-BANDS))
    widths = np.tile(WIDTHS, 2)
    steps = np.repeat(STEPS[choice-1], widths)
    active = np.repeat(choice > 0, widths)
    values = zigzag(np.rint(x.ravel()[active]/steps[active]).astype(np.int32))
    words = [format(int(v)+1, "b") for v in values]
    bits = "".join("0"*(len(w)-1)+w for w in words)
    bits = bits.ljust(8*(size-BANDS), "0")
    return bytes(choice.tolist())+int(bits, 2).to_bytes(size-BANDS, "big")


def encode_track(pcm, size=400, encode=encode_block):
    if size not in SIZES or not pcm or len(pcm) % 4:
        raise ValueError("invalid input")
    left, right = stereo(pcm).T
    ms = np.stack(((left+right)/2, (left-right)/2))
    padded = np.pad(ms, ((0, 0), (N, N+(-len(left)) % N)))
    windows = np.lib.stride_tricks.sliding_window_view(padded, 2*N, axis=1)
    return b"".join(encode(forward(x), size) for x in windows[:, ::N].transpose(1, 0, 2))


def decode_block(blob):
    if len(blob) not in SIZES:
        raise ValueError("bad block size")
    bits = format(int.from_bytes(blob[BANDS:], "big"), f"0{8*(len(blob)-BANDS)}b")
    pos = 0
    y = np.zeros((2, N))
    for band, index in enumerate(blob[:BANDS]):
        if not index:
            continue
        if index > len(STEPS):
            raise ValueError("unknown step")
        channel, i = divmod(band, len(WIDTHS))
        for line in range(EDGES[i], EDGES[i+1]):
            one = bits.find("1", pos)
            end = 2*one-pos+1
            if one < 0 or one-pos > 26 or end > len(bits):
                raise ValueError("invalid coefficient")
            v = int(bits[one:end], 2)-1
            y[channel, line] = (v//2 if v % 2 == 0 else -(v+1)//2)*STEPS[index-1]
            pos = end
    if "1" in bits[pos:]:
        raise ValueError("nonzero padding")
    return inverse(y)


def play(data, size, start, count, decode=decode_block):
    """Streaming reference: keep the previous overlap and read one block per hop."""
    if size not in SIZES or len(data) % size or start < 0 or count <= 0:
        raise ValueError("invalid playback range")
    if start+count > (len(data)//size-1)*N:
        raise ValueError("truncated recording")
    hop, offset = divmod(start, N)
    pos = hop*size
    tail = decode(data[pos:pos+size])[:, N:]
    while count:
        pos += size
        block = decode(data[pos:pos+size])
        mid, side = tail+block[:, :N]
        tail = block[:, N:]
        take = min(count, N-offset)
        signal = np.column_stack((mid+side, mid-side))[offset:offset+take]
        yield np.clip(np.rint(signal*32768), -32768, 32767).astype(np.int16).tobytes()
        count -= take
        offset = 0


def measure(job):
    path, visqol = job
    pcm = excerpt(path)
    if len(pcm) != 480000*4:
        return None
    start = time.process_time()
    data = encode_track(pcm)
    encoded = time.process_time()
    decoded = b"".join(play(data, 400, 0, 480000))
    finished = time.process_time()
    for hop in range(50, 490, 47):
        at = hop*N+117
        if b"".join(play(data, 400, at, 10*N)) != decoded[4*at:4*(at+10*N)]:
            raise ValueError("cold join diverged")
    row = dict(bytes=len(data), band_mae_db=float(np.abs(band_levels(pcm)-band_levels(decoded)).mean()),
               encode_ms_per_s=(encoded-start)*100, decode_ms_per_s=(finished-encoded)*100)
    if visqol:
        from visqol import VisqolApi
        api = VisqolApi()
        api.create(mode="audio")
        row["mono_visqol"] = float(api.measure_from_arrays(
            stereo(pcm).mean(axis=1), stereo(decoded).mean(axis=1), 48000).moslqo)
    return row


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--visqol", action="store_true")
    args = parser.parse_args()
    picked = select_tracks(args.directory)
    with ProcessPoolExecutor(max_workers=3) as pool:
        rows = [r for r in pool.map(measure, [(p, args.visqol) for p in picked]) if r]
    if not rows:
        raise SystemExit("no usable excerpts")
    print(json.dumps({"clips": len(rows), "exact_seeks": len(rows)*10, "median": {
        k: statistics.median(r[k] for r in rows) for k in rows[0]}}, indent=2))
