"""Second transform experiment: sparse coefficients and bounded high-band noise."""
from concurrent.futures import ProcessPoolExecutor
import json
from pathlib import Path
import statistics
import sys
import time
import zlib

from transform import (BANDS, EDGES, LINES, N, STEPS, WIDTHS, encode_track, inverse,
                       play, zigzag)
from offline import band_levels, excerpt, select_tracks
from song import peaq
import numpy as np

WIDTH = np.tile(WIDTHS, 2)
START = np.cumsum(WIDTH)-WIDTH
BOUND = np.repeat(START, WIDTH)
NOISE = 10.**(np.arange(-108, 7)/20)


def choose(x, budget):
    """Cost both the original dense code and a run-length representation."""
    def bands(a):
        return np.add.reduceat(a, START, axis=-1)

    q = np.rint(x/STEPS[:, None]).astype(np.int32)
    bits = 2*np.floor(np.log2(1+zigzag(q))).astype(int)+1
    dense = bands(bits)
    idx = np.arange(len(x))
    after = np.maximum.accumulate(np.where(q != 0, idx+1, 0), axis=1)
    prev = np.maximum(np.roll(after, 1, axis=1), BOUND)
    prev[:, 0] = 0
    run = 2*np.floor(np.log2(idx-prev+1)).astype(int)+1
    sparse = 1+bands(np.where(q != 0, 1+run+bits, 0))
    cost = np.vstack((np.zeros(BANDS, dtype=int), np.minimum(dense, sparse)))
    energy = bands(x*x)
    error = np.vstack((energy, bands((q*STEPS[:, None]-x)**2)))
    error /= (energy/WIDTH+1e-8)**.65
    cols = np.arange(BANDS)
    best = np.zeros(BANDS, dtype=int)
    lo, hi = -44, 16
    for _ in range(22):
        mid = (lo+hi)/2
        choice = np.argmin(error+2**mid*cost, axis=0)
        if cost[choice, cols].sum() <= budget:
            best, hi = choice, mid
        else:
            lo = mid
    codes = best+70*((best > 0) & (sparse[best-1, cols] < dense[best-1, cols]))
    # Spare byte codes carry 1 dB RMS levels for omitted high bands.
    level = np.rint(10*np.log10(energy/WIDTH+1e-15)).astype(int)
    fill = (best == 0) & (np.tile(EDGES[:-1], 2) >= 192) & (level >= -108)
    codes[fill] = 141+np.clip(level[fill]+108, 0, len(NOISE)-1)
    return codes, zigzag(q[best.repeat(WIDTH)-1, np.arange(len(x))])


def word(v):
    body = format(int(v)+1, "b")
    return "0"*(len(body)-1)+body


def encode(spectrum, size):
    budget = 8*(size-BANDS)
    codes, values = choose(spectrum[:, :LINES].ravel(), budget)
    chunks = []
    for offset, width, code in zip(START, WIDTH, codes):
        if code == 0 or code > 140:
            continue
        band = values[offset:offset+width]
        if code <= 70:
            chunks.extend(map(word, band))
        else:
            at = 0
            for i in np.flatnonzero(band):
                chunks.extend(("1", word(i-at), word(band[i])))
                at = i+1
            chunks.append("0")
    bits = "".join(chunks)
    if len(bits) > budget:
        raise ValueError("budget exceeded")
    return bytes(codes.tolist())+int(bits.ljust(budget, "0"), 2).to_bytes(size-BANDS, "big")


def decode(blob):
    if len(blob) not in (320, 400):
        raise ValueError("wrong block size")
    bits = format(int.from_bytes(blob[BANDS:], "big"), f"0{8*(len(blob)-BANDS)}b")
    pos = 0

    def read():
        nonlocal pos
        one = bits.find("1", pos)
        end = 2*one-pos+1
        if one < 0 or one-pos > 26 or end > len(bits):
            raise ValueError("bad integer")
        pos = end
        return int(bits[one:end], 2)-1

    y = np.zeros((2, N))
    rng = None
    for band, code in enumerate(blob[:BANDS]):
        if not code:
            continue
        channel, i = divmod(band, len(WIDTHS))
        start, stop = EDGES[i:i+2]
        if code > 140:
            if start < 192:
                raise ValueError("invalid noise band")
            if rng is None:
                rng = np.random.default_rng(zlib.crc32(blob))
            y[channel, start:stop] = rng.standard_normal(stop-start)*NOISE[code-141]
            continue
        step = STEPS[(code-1) % 70]
        at = start
        while True:
            if code > 70:
                if pos >= len(bits):
                    raise ValueError("missing terminator")
                pos += 1
                if bits[pos-1] == "0":
                    break
                at += read()
                if at >= stop:
                    raise ValueError("run outside band")
            elif at == stop:
                break
            v = read()
            y[channel, at] = (v//2 if v % 2 == 0 else -(v+1)//2)*step
            at += 1
    if "1" in bits[pos:]:
        raise ValueError("nonzero padding")
    return inverse(y)


def compare(path):
    pcm = excerpt(path)
    ref = band_levels(pcm)
    result = {}
    for name in ("original", "sparse"):
        if name == "sparse":
            data = encode_track(pcm, encode=encode)
            opts = {"decode": decode}
        else:
            data = encode_track(pcm)
            opts = {}
        start = time.process_time()
        rendered = b"".join(play(data, 400, 0, 480000, **opts))
        elapsed = time.process_time()-start
        for hop in range(50, 490, 47):
            at = hop*N+117
            if b"".join(play(data, 400, at, 10*N, **opts)) != rendered[at*4:(at+10*N)*4]:
                raise ValueError("seek mismatch")
        odg, nmr = peaq(pcm, rendered)
        result[name] = dict(odg=odg, nmr=nmr, band=float(np.abs(band_levels(rendered)-ref).mean()),
                            decode_ms_per_s=elapsed*100)
    return result


if __name__ == "__main__":
    with ProcessPoolExecutor(max_workers=2) as pool:
        rows = list(pool.map(compare, select_tracks(Path(sys.argv[1]))))
    for name in rows[0]:
        print(name, json.dumps({k: statistics.median(r[name][k] for r in rows) for k in rows[0][name]}))
