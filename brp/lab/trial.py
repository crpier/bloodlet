"""Loopback interoperability trial. No Cloudflare account, speakers or library needed."""
import asyncio
from contextlib import asynccontextmanager
import json
import math
import os
from pathlib import Path
import secrets
import shutil
import struct
import subprocess
import sys
import tempfile
import time

import aiohttp
from brp import Listener, StationClock, LIVE
from opus import Encoder, RATE, SAMPLES, MUSIC_SIZES, STRIDE


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def tone(freq, n):
    return b"".join(struct.pack("=hh", v, v) for v in
                    (int(12000*math.sin(2*math.pi*freq*i/RATE)) for i in range(n)))


def prepare(directory):
    # Uneven lengths exercise pre-skip, end padding and exact transitions.
    catalog = []
    for i, n in enumerate((100017, 116191, 96733)):
        size = MUSIC_SIZES[i]
        encoder = Encoder(size*8//20)
        packets = encoder.track(tone(330+i*110, n))
        require(all(len(p) == size for p in packets), "unexpected encoder profile")
        key = f"tone{i}"
        (directory/key).write_bytes(b"".join(packets))
        catalog.append(dict(id=key, samples=n, skip=encoder.skip, bytes=size, title=f"Tone {i} ♫"))
    (directory/"catalog.json").write_text(json.dumps(catalog))
    env = os.environ.copy()
    blood = shutil.which("blood") or str(Path.home()/".blood/bin/blood")
    if not shutil.which("wasm-ld") and not env.get("BLOOD_WASM_LD"):
        root = subprocess.check_output(["rustc", "--print", "sysroot"], text=True).strip()
        host = next(x.split()[1] for x in subprocess.check_output(
            ["rustc", "-vV"], text=True).splitlines() if x.startswith("host:"))
        env["BLOOD_WASM_LD"] = f"{root}/lib/rustlib/{host}/bin/gcc-ld/wasm-ld"
    subprocess.run([blood, "build", "playout", "--release", "--target", "wasm32-unknown-unknown",
                    "--emit", "cdylib", "-o", str(directory/"clock.wasm")], env=env,
                   check=True, stdout=sys.stderr)


@asynccontextmanager
async def local(horizon_ms=750, initial_ms=6200, replay=True):
    with tempfile.TemporaryDirectory(prefix="brp-") as tmp:
        prepare(Path(tmp))
        token, source = secrets.token_hex(16), secrets.token_hex(16)
        worker = await asyncio.create_subprocess_exec(
            "node", "local.mjs", tmp, env=dict(os.environ, LAB_LISTENER=token, LAB_SOURCE=source,
                                                LAB_HORIZON=str(horizon_ms), LAB_INITIAL=str(initial_ms),
                                                LAB_REPLAY=str(int(replay))),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
        try:
            while line := await asyncio.wait_for(worker.stdout.readline(), 15):
                if line.startswith(b"http://127.0.0.1:"):
                    yield line.decode().strip()+"/brp/1", token, source
                    return
                print(line.decode(), file=sys.stderr)
            raise RuntimeError("local Worker did not start")
        finally:
            worker.stdin.close()
            try:
                await asyncio.wait_for(worker.wait(), 5)
            except TimeoutError:
                worker.kill()
                await worker.wait()


async def wait_until(deadline):
    await asyncio.sleep(max(0, deadline-time.monotonic()))


class Device:
    def __init__(self, listener, delay):
        self.client, self.delay = listener, delay
        self.tasks = []
        self.events = []
        self.holes = []
        self.titles = []
        self.peak = None
        self.second = None
        self.observer = None

    def connect(self):
        self.tasks = [asyncio.create_task(self.client.run())]

    async def disconnect(self):
        for task in self.tasks:
            task.cancel()
        tasks, self.tasks = self.tasks, []
        for result in await asyncio.gather(*tasks, return_exceptions=True):
            if isinstance(result, Exception):
                raise result

    async def sink(self, origin, duration):
        """Pace a software output every 10 ms and detect the decoded live cue."""
        reader = self.client
        deadline = origin+self.delay
        previous = None
        while deadline < origin+duration:
            await wait_until(deadline)
            deadline += .010
            for task in self.tasks:
                if task.done():
                    task.result()
            if reader.clock.offset is None:
                continue
            # Target the device's scheduled output time, not Python wakeup
            # jitter. Never rewind into a packet the decoder has consumed.
            tick = reader.clock.now()+round((deadline-.010-time.monotonic())*RATE)
            if previous is not None:
                tick = previous if abs(tick-previous) < 144 else tick
            previous = tick+480
            data, events = reader.render(tick, 480)
            observed = time.monotonic()-origin
            if self.observer:
                self.observer(observed, tick, data, events)
            if self.events and sum(b-a for a, b, _, _ in events) != 480:
                self.holes.append(observed)
            for a, b, title, rev in events:
                if not self.events or self.events[-1][0] != rev:
                    self.events.append((rev, observed, a))
                if not self.titles or self.titles[-1] != title:
                    self.titles.append(title)
                if rev == 2 and self.second is None:
                    # A callback may also contain the end of the previous song.
                    samples = memoryview(data).cast("h")[(a-tick)*2:(b-tick)*2:2]
                    onset = next((i for i, v in enumerate(samples) if v > 5000), None)
                    if onset is not None and self.peak is None:
                        self.peak = observed+(a-tick+onset)/RATE
                    elif onset is not None and a > reader.state["cut"]+RATE:
                        self.second = observed+(a-tick+onset)/RATE


class DelayedReader(Listener):
    """Impose head-of-line blocking: withhold a run of live packets, then deliver in order."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.held = []
        self.late = 0

    def receive_live(self, raw):
        _, pts = LIVE.unpack_from(raw)
        offset = pts-self.state["cut"]
        if .79*RATE <= offset < 1.49*RATE:
            self.held.append(raw)
            return
        for data in self.held:
            self.late += LIVE.unpack_from(data)[1]+SAMPLES <= self.clock.now()
            super().receive_live(data)
        self.held.clear()
        super().receive_live(raw)


async def cast(session, url, key, origin, clock):
    encoder = Encoder()
    require(encoder.skip == 312, "wrong live lookahead")
    async with session.ws_connect(url+"/cast", headers={"Authorization": f"Bearer {key}"}) as ws:
        state = await ws.receive_json()
        cut = state["cut"]
        when = time.monotonic()+(cut-clock.now())/RATE
        require(when-time.monotonic() >= .4, "insufficient takeover notice")
        async with session.get(url+"/music") as response:
            require(response.status == 401, "anonymous access")
        # Feed one packet every 20 ms. Silence followed by a known onset.
        cue = tone(1000, SAMPLES)
        start = when-.4
        for i in range(90):
            await wait_until(start+(i+1)*.02)
            pkt = encoder.packet(cue if 25 <= i < 35 or 78 <= i < 85 else bytes(STRIDE*SAMPLES))
            await ws.send_bytes(LIVE.pack(2, cut-encoder.skip+i*SAMPLES)+pkt)
    return start+.5-origin, cut


async def experiment(session, url, listener, source, stall=False):
    mobile = DelayedReader if stall else Listener
    devices = [Device(Listener(session, url, listener, StationClock(12000, 70)), 0),
               Device(mobile(session, url, listener, StationClock(85000, -90)), .004)]
    origin = time.monotonic()
    for d in devices:
        d.connect()
    sinks = [asyncio.create_task(d.sink(origin, 11.6)) for d in devices]
    try:
        await wait_until(origin+1.0)
        for task in sinks:
            if task.done():
                task.result()
        # Break both network paths for one listener. It must cross a track
        # boundary in RAM, then learn about a takeover when it comes back.
        await devices[1].disconnect()
        await wait_until(origin+3.6)
        # In the stall trial request a surprise takeover after the long
        # commitment has elapsed. The other trial books it in advance.
        if not stall:
            source_task = asyncio.create_task(cast(session, url, source, origin, devices[0].client.clock))
        await wait_until(origin+4.4)
        devices[1].connect()
        if stall:
            await wait_until(origin+6.35)
            source_task = asyncio.create_task(cast(session, url, source, origin, devices[0].client.clock))
        captured, cut = await source_task
        await wait_until(origin+8.95)
        async with session.get(url+"/music", params=dict(rev=1, at=devices[0].client.clock.now(), count=10, warm=1),
                               headers=devices[0].client.auth) as response:
            require(response.status == 409, f"stale revision: {response.status}")
        # In armed mode an offline listener must fall silent when the grant
        # expires, even with packets still in its queue.
        await wait_until(origin+9.0)
        await devices[1].disconnect()
        await wait_until(origin+10.5)
        devices[1].connect()
        await asyncio.gather(*sinks)
        rows = []
        for i, d in enumerate(devices):
            reader = d.client
            row = dict(first_pcm_ms=round(d.events[0][1]*1000, 1) if d.events else None,
                       first_live_ms=round((d.events[1][2]-cut)/48, 2) if len(d.events)>1 else None,
                       cue_latency_ms=round((d.peak-captured)*1000, 1) if d.peak else None,
                       second_cue_ms=round((d.second-captured-1.06)*1000, 1) if d.second else None,
                       revisions=[r for r, _, _ in d.events], titles=d.titles,
                       short_outage_gaps=sum(1 <= t < 4.4 for t in d.holes),
                       expired_silent_blocks=sum(9 <= t < 10.6 for t in d.holes),
                       live_partial_blocks=sum(captured+.65 <= t <= captured+1.35 for t in d.holes),
                       other_partial_blocks=sum((t < 9 or t >= 10.6) and
                                                not captured+.65 <= t <= captured+1.35 for t in d.holes),
                       peak_audio_bytes=reader.peak, discarded_bytes=reader.discarded,
                       music_bytes=reader.downloaded, live_bytes=reader.live_bytes,
                       clock_control_bytes=reader.control_bytes, cue_bytes=reader.cue_bytes,
                       music_requests=reader.requests)
            rows.append(row)
        print(json.dumps(rows, indent=2))
        for i, row in enumerate(rows):
            require(row["revisions"] == [1, 2, 3], "bad handoff")
            require(row["first_pcm_ms"] < 1000, "slow join")
            require(row["short_outage_gaps"] == 0, "short outage stalled")
            require(row["peak_audio_bytes"] <= 256*1024, "queue budget")
            require(row["discarded_bytes"] <= 3*RATE//SAMPLES*max(MUSIC_SIZES),
                    "excess speculative prefetch")
            require(0 < row["cue_latency_ms"] < 2000, "live delay")
            require(0 < row["second_cue_ms"] < 2000, "second live delay")
            if stall and i == 1:
                require(devices[i].client.late > 10, "missing late frames")
                require(20 <= row["live_partial_blocks"] <= 45, "unexpected interruption")
            else:
                require(row["live_partial_blocks"] == 0, "live interruption")
            require(row["other_partial_blocks"] <= 2, "unexpected holes")
            require((row["expired_silent_blocks"] > 0) == bool(i), "expiry")
        skew = abs(devices[0].peak-devices[1].peak)*1000
        print(f"Live PCM cue skew: {skew:.2f} ms")
        require(skew < 250, "listener skew")
        require(abs(devices[0].second-devices[1].second) < .250, "second cue skew")
    finally:
        for task in sinks:
            task.cancel()
        await asyncio.gather(*sinks, return_exceptions=True)
        for d in devices:
            await d.disconnect()


async def tunnel(session, url, token, source, outage=30):
    """Disconnect through a short tunnel or beyond the entire music reserve."""
    origin = time.monotonic()
    clients = [Device(Listener(session, url, token, StationClock(3000, drift),
                               budget=1_500_000, seconds=60), delay)
               for drift, delay in [(75, 0), (-85, .005)]]
    # Test instrumentation only: compare a short window by absolute station
    # sample, independently of callback phase, clock offset and wakeup jitter.
    traces = [{}, {}]
    def observe(trace):
        def capture(t, tick, data, events):
            if outage+3 < t < outage+3.4:
                pcm = memoryview(data).cast("h")
                for a, b, title, rev in events:
                    for i in range(a, b):
                        j = 2*(i-tick)
                        trace[i] = (title, rev, pcm[j], pcm[j+1])
        return capture
    for d, trace in zip(clients, traces):
        d.observer = observe(trace)
    for d in clients:
        d.connect()
    tasks = [asyncio.create_task(d.sink(origin, outage+4)) for d in clients]
    try:
        await wait_until(origin+2)
        mobile = clients[1]
        await mobile.disconnect()
        start = len(mobile.titles)
        at_cut = mobile.client.downloaded
        await wait_until(origin+outage+2)
        changes = len(mobile.titles)-start
        require(mobile.client.downloaded == at_cut and changes >= 10, "offline playback")
        mobile.connect()
        await asyncio.gather(*tasks)
        require(not clients[0].holes, f"reference gaps: {clients[0].holes[:10]}")
        if outage == 30:
            require(clients[0].titles == mobile.titles, "offline title sequence differs")
            require(not mobile.holes, f"unexpected outage: {mobile.holes[:10]}")
        else:
            require(30 <= len(mobile.holes)/100 <= 36, "wrong expiry point")
            require(abs(mobile.holes[-1]-outage-2) < .25, "slow recovery")
            require(clients[0].titles[-1] == mobile.titles[-1], "resumed the wrong title")
        require(mobile.client.peak <= 1_500_000, "audio queue too large")
        ref, test = traces
        common = ref.keys() & test.keys()
        require(len(common) > .35*RATE, "insufficient matching station time")
        require(all(ref[i][:2] == test[i][:2] for i in common), "metadata mismatch")
        error = math.sqrt(sum((ref[i][ch]-test[i][ch])**2 for i in common for ch in (2, 3))
                          / (2*len(common)))/32768
        require(error < .001, "resumed PCM differs from reference")
        print(json.dumps(dict(offline_seconds=outage, offline_track_changes=changes,
                              silent_blocks=len(mobile.holes), peak_audio_bytes=mobile.client.peak,
                              last_silent_s=mobile.holes[-1] if mobile.holes else None,
                              matched_ticks=len(common), normalized_rms=error,
                              final_title_matches=True, downloaded_before_cut_bytes=at_cut)))
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for d in clients:
            await d.disconnect()


async def main():
    outage = 90 if "--expiry" in sys.argv else 30 if "--tunnel" in sys.argv else 0
    long = bool(outage)
    async with local(60000 if long else 750) as args, aiohttp.ClientSession() as session:
        case = tunnel(session, *args, outage) if long else experiment(session, *args, stall="--stall" in sys.argv)
        await asyncio.wait_for(case, outage+12 if long else 18)


if __name__ == "__main__":
    asyncio.run(main())
