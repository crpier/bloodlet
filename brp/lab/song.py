"""Whole-song rate allocation, using unmodified Opus at the receiver. Linux lab."""
import argparse
from concurrent.futures import ProcessPoolExecutor
from contextlib import ExitStack
import json
import math
import os
from pathlib import Path
import re
import statistics
import struct
import subprocess
import time

from offline import FRAME, select_tracks, set_rate, stereo, band_levels
from media import ffmpeg
from opus import Decoder, Encoder, RATE, SAMPLES, STRIDE, check, ctl, integer
import numpy as np

SECOND = RATE*STRIDE
GROUP = RATE//SAMPLES
CAP = 24000  # maximum stored bytes per aligned second for the search
RATES = np.array([80000, 96000, 112000, 128000, 144000, 160000, 192000])


def cohort(root):
    """Keep the original two excerpt sets' entire album folders out of this trial."""
    excluded = {p.parent for p in select_tracks(root)+select_tracks(root, 36, 307)}
    for path in select_tracks(root, 1000000, 1501):
        if path.parent in excluded:
            continue
        duration = float(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "csv=p=0", str(path)]))
        if 90 <= duration <= 360:
            yield path


def load_pcm(path):
    args = ("-vn", "-ar", "48000", "-ac", "2", "-f", "s16le")
    # One master has an ID3v1 trailer which FFmpeg interprets as an extra
    # invalid frame. Validate the untagged FLAC in memory before using it.
    with path.open("rb") as f:
        f.seek(-128, 2)
        if f.read(3) == b"TAG":
            raw = path.read_bytes()[:-128]
            audio = raw[raw.index(b"fLaC"):]
            subprocess.run(["flac", "-t", "-s", "-"], input=audio, check=True)
            return ffmpeg("-xerror", "-i", "pipe:0", *args, data=audio)
    return ffmpeg("-xerror", "-i", str(path), *args)


def framed(packets):
    """Build the private music object and a separate per-second offset table."""
    out, index = bytearray(), bytearray()
    for i, p in enumerate(packets):
        if i % GROUP == 0:
            index.extend(struct.pack(">I", len(out)))
        out.extend(struct.pack(">H", len(p)))
        out.extend(p)
    return bytes(out), bytes(index)


def read_packets(data, index, first, count):
    if first < 0 or count < 1 or len(index) % 4 or first//GROUP >= len(index)//4:
        raise ValueError("invalid range")
    offset, = struct.unpack_from(">I", index, 4*(first//GROUP))
    for i in range(first % GROUP+count):
        if offset+2 > len(data):
            raise ValueError("short packet header")
        n, = struct.unpack_from(">H", data, offset)
        offset += 2
        if not 1 <= n <= 1275 or offset+n > len(data):
            raise ValueError("invalid packet")
        if i >= first % GROUP:
            yield data[offset:offset+n]
        offset += n


def group_sizes(packets):
    lengths = np.fromiter((len(p)+2 for p in packets), dtype=np.int64)
    return np.add.reduceat(lengths, np.arange(0, len(lengths), GROUP))+4


def encode(pcm, rates):
    enc = Encoder(128, True)
    check(ctl(enc.state, 4020, integer(0)))  # unrestricted VBR
    packets = []
    end = len(pcm)+enc.skip*STRIDE
    for i, pos in enumerate(range(0, end, SECOND)):
        set_rate(enc, int(rates[i]))
        for at in range(pos, min(pos+SECOND, end), FRAME):
            packets.append(enc.packet(pcm[at:at+FRAME].ljust(FRAME, b"\0")))
    return packets


def fit(pcm, rates, budget, cap=False):
    """Re-encode the entire continuous track; correct measured VBR drift."""
    rates = rates.astype(float)
    best = None
    low, high = 48000, 240000
    for iteration in range(13):
        packets = encode(pcm, np.rint(rates))
        sizes = group_sizes(packets)
        error = abs(sizes.sum()/budget-1)
        over = sizes > CAP if cap else np.zeros(len(sizes), dtype=bool)
        if not over.any() and (best is None or error < best[0]):
            best = (error, packets, rates.copy(), sizes)
            if error < .0008:
                break
        if not cap:
            if sizes.sum() > budget:
                high = min(high, int(round(rates[0]))-1)
            else:
                low = max(low, int(round(rates[0]))+1)
            if low > high:
                break
            if iteration >= 5:
                rates.fill((low+high)//2)
                continue
        rates *= budget/sizes.sum()
        rates[over] *= .97*CAP/sizes[over]
        rates = np.clip(rates, 48000, 240000)
    if best is None or best[0] > .015:
        raise ValueError("failed to match track budget or local cap")
    return best[1:]


def allocate(cost, sizes, budget):
    """Minimize summed distortion under a whole-song byte budget by pricing bytes."""
    if cost.shape != sizes.shape or not np.isfinite(cost).all():
        raise ValueError("invalid observations")
    cost = np.where(sizes <= CAP, cost, np.inf)
    if not np.isfinite(cost).any(axis=0).all():
        raise ValueError("no option below local cap")
    cols = np.arange(cost.shape[1])
    lo, hi = 0., 1.+cost[np.isfinite(cost)].max()
    best = None
    for _ in range(60):
        price = (lo+hi)/2
        choice = np.argmin(cost+price*sizes, axis=0)
        if sizes[choice, cols].sum() <= budget:
            hi, best = price, choice
        else:
            lo = price
    if best is None:
        raise ValueError("budget below minimum rate")
    return best


def spectrum(block):
    """Independent 20 ms frames, mid and side, 50 Hz through 15 kHz."""
    l, r = stereo(block).T
    x = np.stack(((l+r)*.5, (l-r)*.5)).reshape(2, -1, SAMPLES)
    return np.abs(np.fft.rfft(x*np.hanning(SAMPLES), axis=-1)[..., 1:301])**.4


def loss(pcm, packets, skip):
    """Score every second at a trial rate. Align with the decoder timeline."""
    decoder = Decoder()
    costs = []
    for i in range(0, len(packets), GROUP):
        decoded = b"".join(decoder.packet(p) for p in packets[i:i+GROUP])
        pos = (i*SAMPLES-skip)*STRIDE
        ref = (bytes(max(0, -pos))+pcm[max(0, pos):pos+len(decoded)]).ljust(len(decoded), b"\0")
        costs.append(np.sum((spectrum(ref)-spectrum(decoded))**2))
    return np.array(costs)


def relative_loss(pcm, decoded):
    """Local noise relative to the energy of nearby frequencies; separate from PEAQ."""
    def power(x):
        windows = stereo(x).T.reshape(2, -1, SAMPLES)
        return np.fft.rfft(windows*np.hanning(SAMPLES), axis=-1)/240
    src, test = power(pcm), power(decoded)
    edges = [2, 4, 6, 8, 10, 13, 16, 20, 25, 32, 40, 50, 64, 80, 100, 128, 160, 200, 250, 300]
    def bands(y):
        return np.add.reduceat(np.abs(y)**2, edges, axis=-1)[..., :-1]
    energy, error = bands(src), bands(src-test)
    mask = energy+1e-7
    mask[..., 1:] += .1*energy[..., :-1]
    mask[..., :-1] += .02*energy[..., 1:]
    return np.log1p(30*error/mask).sum()


def seconds(pcm, byte_rates, delay):
    """An alternative with one packet length per second, including a partial tail."""
    enc, dec = Encoder(128), Decoder()
    packets, costs, sizes = [], [], []
    end = len(pcm)+delay*STRIDE
    for i, pos in enumerate(range(0, end, SECOND)):
        size = int(byte_rates[i])
        set_rate(enc, size*400)
        group = [enc.packet(pcm[p:p+FRAME].ljust(FRAME, b"\0"))
                 for p in range(pos, min(pos+SECOND, end), FRAME)]
        if any(len(p) != size for p in group):
            raise ValueError("unexpected packet size")
        rendered = b"".join(dec.packet(p) for p in group)
        at = pos-delay*STRIDE
        ref = (bytes(max(0, -at))+pcm[max(0, at):at+len(rendered)]).ljust(len(rendered), b"\0")
        costs.append(relative_loss(ref, rendered))
        sizes.append(5+len(group)*size)  # uint32 offset, uint8 packet-size code
        packets.extend(group)
    return packets, np.array(costs), np.array(sizes)


def plan_seconds(pcm, count, delay, budget):
    # One byte records a multiple of two, starting at 128 bytes.
    options = np.array([200, 240, 280, 320, 360, 400, 440, 478])
    units = (count+GROUP-1)//GROUP
    observations = [seconds(pcm, np.full(units, n), delay)[1:] for n in options]
    costs, sizes = map(np.stack, zip(*observations))
    choice = allocate(costs, sizes, budget)
    # The discrete search typically leaves less than a single rate step free.
    rates = options[choice].copy()
    cols = np.arange(units)
    extra = budget-sizes[choice, cols].sum()
    for i in np.argsort(-costs[choice, cols]):
        n = min(GROUP, count-i*GROUP)
        added = min(478-rates[i], 2*(extra//(2*n)))
        rates[i] += added
        extra -= added*n
    packets, _, actual = seconds(pcm, rates, delay)
    if actual.sum() > budget or actual.max() > CAP:
        raise ValueError("per-second budget exceeded")
    return packets, actual


def indexed_seconds(packets):
    index = bytearray()
    offset = 0
    for i in range(0, len(packets), GROUP):
        group = packets[i:i+GROUP]
        size = len(group[0])
        if not 200 <= size <= 478 or size % 2 or any(len(p) != size for p in group):
            raise ValueError("malformed group")
        index.extend(struct.pack(">IB", offset, (size-128)//2))
        offset += size*len(group)
    return b"".join(packets), bytes(index)


def read_seconds(data, index, first, count):
    if first < 0 or count < 1 or len(index) % 5:
        raise ValueError("invalid request")
    for k in range(first, first+count):
        group, within = divmod(k, GROUP)
        if 5*(group+1) > len(index):
            raise ValueError("missing group")
        offset, code = struct.unpack_from(">IB", index, 5*group)
        size = 128+2*code
        start = offset+within*size
        if not 200 <= size <= 478 or start+size > len(data):
            raise ValueError("malformed group")
        yield data[start:start+size]


def peaq(pcm, decoded):
    """GstPEAQ basic stereo, using anonymous memory files passed to the subprocess."""
    if len(pcm) != len(decoded):
        raise ValueError("duration mismatch")
    cmd = ["gst-launch-1.0", "-q", "peaq", "name=p", "console-output=true"]
    fds = []
    with ExitStack() as stack:
        for data, pad in ((pcm, "p.ref"), (decoded, "p.test")):
            f = stack.enter_context(os.fdopen(os.memfd_create("pcm"), "w+b"))
            fds.append(f.fileno())
            for off in range(0, len(data), 10*SECOND):
                samples = np.frombuffer(data[off:off+10*SECOND], "<i2")
                f.write((samples.astype("<f4")/32768).tobytes())
            f.seek(0)
            cmd += ["filesrc", f"location=/proc/self/fd/{f.fileno()}", "blocksize=16384",
                    "!", "audio/x-raw,format=F32LE,channels=2,rate=48000,layout=interleaved",
                    "!", pad]
        # Some gst-launch runs stall at end-of-stream. Retry in a fresh process;
        # filesrc reopens the anonymous files at offset zero on every attempt.
        for attempt in range(3):
            try:
                text = subprocess.check_output(cmd, pass_fds=fds, text=True,
                                               timeout=5+len(pcm)/SECOND/10,
                                               env={**os.environ, "LC_ALL": "C"})
                break
            except subprocess.TimeoutExpired:
                if attempt == 2:
                    raise
    def field(name):
        value = float(re.search(name+r":\s*(\S+)", text).group(1))
        if not math.isfinite(value):
            raise ValueError("invalid PEAQ result")
        return value
    return field("Objective Difference Grade"), field("Total NMRB")


def diagnose(pcm, packets, delay, variable, grouped=None):
    sizes = group_sizes(packets)
    if grouped is not None:
        sizes = grouped
        data, index = indexed_seconds(packets)
        reader = read_seconds
        assert len(data)+len(index) == sizes.sum()
        assert list(reader(data, index, 0, len(packets))) == packets
    elif variable:
        data, index = framed(packets)
        reader = read_packets
        assert len(data)+len(index) == sizes.sum()
        assert list(read_packets(data, index, 0, len(packets))) == packets
    else:
        sizes = np.minimum(GROUP, len(packets)-np.arange(0, len(packets), GROUP))*len(packets[0])
    start = time.process_time()
    decoded = Decoder().track(packets, delay, len(pcm)//STRIDE)
    cpu = time.process_time()-start
    odg, nmr = peaq(pcm, decoded)
    band = []
    for at in range(0, len(pcm)-SECOND+1, SECOND):
        ref = band_levels(pcm[at:at+SECOND])
        band.append(np.abs(ref-band_levels(decoded[at:at+SECOND])).mean())
    seek = []
    for i in np.linspace(20, len(packets)-20, 20, dtype=int):
        ps = list(reader(data, index, i-8, 18)) if variable else packets[i-8:i+10]
        assert ps == packets[i-8:i+10]
        after = Decoder().track(ps, 8*SAMPLES, 10*SAMPLES)
        begin = (i*SAMPLES-delay)*STRIDE
        seek.append(np.sqrt(np.mean((stereo(after)-stereo(decoded[begin:begin+10*FRAME]))**2)))
    return dict(kbps=sizes.sum()*8*SECOND/len(pcm)/1000,
                cpu_ms=cpu*1000*SECOND/len(pcm), odg=odg, nmr=nmr,
                band=np.mean(band), p95=np.percentile(band, 95),
                proxy=loss(pcm, packets, delay).sum()*SECOND/len(pcm),
                max_second=int(max(sizes)), max_60s=int(np.convolve(sizes, np.ones(60), "valid").max()),
                worst_seek=max(seek))


def measure(path):
    pcm = load_pcm(path)
    delay = Encoder().skip
    count = (len(pcm)+delay*STRIDE+FRAME-1)//FRAME
    budget = count*320
    units = (count+GROUP-1)//GROUP
    result = {"seconds": len(pcm)/SECOND}
    for kbps in (128, 160):
        packets = Encoder(kbps).track(pcm)
        result[str(kbps)] = diagnose(pcm, packets, delay, False)
    start = time.process_time()
    native, _, _ = fit(pcm, np.full(units, 128000), budget)
    result["vbr_cpu"] = time.process_time()-start
    result["vbr"] = diagnose(pcm, native, delay, True)
    start = time.process_time()
    costs, sizes = [], []
    for bps in RATES:
        packets = encode(pcm, np.full(units, bps))
        costs.append(loss(pcm, packets, delay))
        sizes.append(group_sizes(packets))
    costs, sizes = np.array(costs), np.array(sizes)
    choice = allocate(costs, sizes, budget)
    song, rates, actual = fit(pcm, RATES[choice], budget, cap=True)
    result["song_cpu"] = time.process_time()-start
    result["song"] = diagnose(pcm, song, delay, True)
    start = time.process_time()
    grouped, actual_sizes = plan_seconds(pcm, count, delay, budget)
    result["grouped_cpu"] = time.process_time()-start
    result["grouped"] = diagnose(pcm, grouped, delay, True, actual_sizes)
    result["predicted"] = costs[choice, np.arange(units)].sum()/result["seconds"]
    result["range"] = np.percentile(actual[:-1]*8/1000, [10, 90]).tolist()
    return result


def summarize(rows):
    med = statistics.median
    resamples = np.random.default_rng(42).integers(0, len(rows), (10000, len(rows)))
    out = dict(tracks=len(rows), seconds=round(sum(r["seconds"] for r in rows)))
    for name in ("128", "160", "vbr", "song", "grouped"):
        out[name] = {key: round(float(med(r[name][key] for r in rows)), 7) for key in rows[0][name]}
        out[name]["worst_60s"] = max(r[name]["max_60s"] for r in rows)
    for name in ("vbr", "song", "grouped"):
        out[name]["encoder_ms_per_s"] = round(med(1000*r[name+"_cpu"]/r["seconds"] for r in rows), 1)
        out[name]["max_error_percent"] = round(100*max(abs(r[name]["kbps"]/128-1) for r in rows), 3)
    for name in ("song", "grouped"):
        for base in ("128", "160", "vbr"):
            paired = out[name+"_minus_"+base] = {}
            for key in ("odg", "nmr", "band", "p95", "proxy"):
                diff = [r[name][key]-r[base][key] for r in rows]
                paired[key] = [round(float(med(diff)), 6),
                               sum(int(d > 0 if key == "odg" else d < 0) for d in diff)]
                if key == "odg":
                    draws = np.median(np.asarray(diff)[resamples], axis=1)
                    paired["odg_interval"] = np.percentile(draws, [2.5, 97.5]).round(5).tolist()
    out["odg_by_track"] = [[r[name]["odg"] for name in ("128", "vbr", "song", "grouped", "160")]
                           for r in rows]
    out["predicted"] = round(float(med(r["predicted"] for r in rows)), 4)
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("--development", action="store_true")
    parser.add_argument("--workers", type=int, default=3)
    args = parser.parse_args()
    paths = list(cohort(args.directory))
    picked = paths[:4] if args.development else paths[4:16]
    if len(picked) != (4 if args.development else 12):
        raise SystemExit("not enough usable tracks")
    with ProcessPoolExecutor(max_workers=args.workers) as pool:
        rows = []
        for i, row in enumerate(pool.map(measure, picked)):
            print(json.dumps({"id": i, "row": row}), flush=True)
            rows.append(row)
    print(json.dumps(summarize(rows), indent=2))
