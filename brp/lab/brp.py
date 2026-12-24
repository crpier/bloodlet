"""BRP/1 listener. All times except RTT diagnostics are absolute 48 kHz ticks."""
import asyncio
from collections import deque
from dataclasses import dataclass
import json
import random
from statistics import median
import struct
import time

import aiohttp
from opus import Decoder, RATE, SAMPLES, SIZE, STRIDE, MUSIC_SIZES

LIVE = struct.Struct("!IQ")
TRANSIENT = (aiohttp.ClientConnectionError, aiohttp.ClientPayloadError,
             asyncio.IncompleteReadError, ConnectionError, TimeoutError)


def retry_delay(failures):
    ceiling = min(2, .1 * 2**min(failures, 5))
    return random.uniform(ceiling/2, ceiling)


class StationClock:
    """Keep local monotonic time independent of wall-clock changes."""
    def __init__(self, offset_ms=0, ppm=0):
        self.origin = time.monotonic_ns()
        self.rate = 1 + ppm/1_000_000
        # Leave space for a simulated negative local clock offset.
        self.bias = (1_000_000 + offset_ms) * 48
        self.probes = deque(maxlen=8)
        self.offset = None
        self.anchor = 0
        self.slope = 0

    def local(self):
        return self.bias + round((time.monotonic_ns()-self.origin)*self.rate*RATE/1e9)

    def observe(self, a, b, c, d, fresh=False):
        rtt = (d-a)-(c-b)
        if c < b or d < a or rtt < -96 or rtt > RATE or d-a > RATE:
            return False
        if fresh:
            self.probes.clear()
        self.probes.append((max(0, rtt), round(((b-a)+(c-d))/2), (a+d)//2))
        # Anchor to the fastest path. Estimate oscillator drift from pairs
        # far enough apart to distinguish it from timestamp quantization.
        best, self.offset, self.anchor = min(reversed(self.probes), key=lambda x: x[0])
        good = [(t, off) for cost, off, t in self.probes if cost <= best+96]
        slopes = [(y-x)/(b-a) for a, x in good for b, y in good if b-a >= 10*RATE]
        self.slope = max(-.0002, min(.0002, median(slopes))) if slopes else 0
        return True

    def at(self, local):
        if self.offset is None:
            raise RuntimeError("no clock estimate")
        return local+self.offset+round((local-self.anchor)*self.slope)

    def now(self):
        return self.at(self.local())


@dataclass(slots=True)
class Packet:
    rev: int
    track: int  # station tick of this occurrence, including repeats
    pts: int    # tick of first decoded sample, before trimming
    end: int    # exclusive; may be trimmed by track padding
    title: str
    data: bytes


class Queue:
    """A compressed FIFO plus at most one decoded packet for partial reads."""
    def __init__(self):
        self.items = deque()
        self.payload = 0
        self.decoder = self.pcm = self.expected = None

    def clear(self):
        self.items.clear()
        self.payload = 0
        self.decoder = self.pcm = self.expected = None

    def append(self, item):
        if len(item.data) not in MUSIC_SIZES:
            raise ValueError("invalid Opus packet length")
        if self.items and self.items[-1].rev == item.rev and self.items[-1].track == item.track:
            if item.pts <= self.items[-1].pts:
                raise ValueError("repeated or reordered packet")
        self.items.append(item)
        self.payload += len(item.data)

    def remove(self, last=False):
        p = self.items.pop() if last else self.items.popleft()
        self.payload -= len(p.data)
        return p

    def discard_before(self, rev):
        while self.items and self.items[0].rev < rev:
            self.remove()
            self.pcm = self.decoder = self.expected = None

    def render(self, rev, tick, count):
        # Return exact intervals for a PCM sink. Missing intervals stay silent.
        output = bytearray(count*STRIDE)
        labels = []
        stop = tick + count
        while self.items:
            p = self.items[0]
            if p.rev > rev or p.pts >= stop:
                break
            if p.rev < rev or p.end <= tick-8*SAMPLES:
                self.remove()
                self.pcm = None
                continue
            if self.pcm is None:
                if self.expected != (p.rev, p.track, p.pts):
                    self.decoder = Decoder()
                self.pcm = self.decoder.packet(p.data)
                self.expected = (p.rev, p.track, p.pts+SAMPLES)
            a, b = max(tick, p.track, p.pts), min(stop, p.end)
            if b > a:
                output[(a-tick)*STRIDE:(b-tick)*STRIDE] = self.pcm[(a-p.pts)*STRIDE:(b-p.pts)*STRIDE]
                labels.append((a, b, p.title, rev))
            if p.end > stop:
                break
            self.remove()
            self.pcm = None
        return bytes(output), labels


def intervals(state, tick, count):
    """Split at exact cut/return/expiry ticks, even inside a device callback."""
    cut, back, rev = state["cut"], state["back"], state["rev"]
    end = tick + count
    while tick < end:
        if cut is not None and tick >= cut and (back is None or tick < back):
            stop = min(end, back) if back is not None else end
            yield tick, stop, rev+1, True
        else:
            after = back is not None and tick >= back
            stop = min(end, cut) if cut is not None and not after else min(end, state["until"])
            if stop <= tick:
                return
            yield tick, stop, rev+2 if after else rev, False
        tick = stop


def validate(cue, rev, at, requested, warm):
    for k in ("rev", "start", "samples", "skip", "first", "count", "bytes"):
        if type(cue[k]) is not int or not 0 <= cue[k] < 2**53:
            raise ValueError("bad cue integer")
    start, skip, samples = cue["start"], cue["skip"], cue["samples"]
    if not (cue["rev"] == rev and start <= at < start+samples and
            0 <= skip < SAMPLES and 0 < cue["count"] <= requested and cue["bytes"] in MUSIC_SIZES and
            isinstance(cue["title"], str) and len(cue["title"].encode()) <= 1024):
        raise ValueError("invalid cue")
    wanted = max(0, (at-start+skip)//SAMPLES - (8 if warm else 0))
    last = wanted+cue["count"]-1
    if cue["first"] != wanted or last*SAMPLES >= samples+skip or last < (at-start+skip)//SAMPLES:
        raise ValueError("wrong Opus range")


def validate_state(s):
    def tick(n):
        return type(n) is int and 0 <= n < 2**53
    if not isinstance(s, dict) or s.get("type") != "state" or not all(
            tick(s.get(k)) for k in ("rev", "until", "sent", "received")):
        raise ValueError("invalid station state")
    cut, back = s.get("cut"), s.get("back")
    if not ({"cut", "back", "title", "echo"} <= s.keys() and
            1 <= s["rev"] <= 2**32-3 and s["received"] <= s["sent"]):
        raise ValueError("invalid station envelope")
    if cut is None:
        if back is not None or s["title"] is not None:
            raise ValueError("unexpected live state")
    elif not (tick(cut) and isinstance(s["title"], str) and len(s["title"].encode()) <= 1024
              and (s["until"] == cut if back is None else tick(back) and cut <= back <= s["until"])):
        raise ValueError("invalid live boundary")


class Listener:
    def __init__(self, session, url, token, clock, budget=256*1024, seconds=10):
        self.session, self.url, self.clock = session, url, clock
        self.auth = {"Authorization": f"Bearer {token}"}
        self.cap = min(3000, (budget-32*SIZE)//max(MUSIC_SIZES), int(seconds*50))
        if self.cap < 12:
            raise ValueError("reserve space for warm-up and a live transition")
        self.music, self.live = Queue(), Queue()
        self.state = None
        self.ready = asyncio.Event()
        self.changed = asyncio.Event()
        self.peak = self.discarded = self.downloaded = self.requests = 0
        self.live_bytes = self.control_bytes = self.cue_bytes = 0
        self.probe_period = 0.25
        self.pending = None
        self.ack = asyncio.Event()
        self.urgent = asyncio.Event()
        self.connections = self.read_retries = 0
        self.last_live = None
        self.rendered_until = 0

    def deny(self):
        self.music.clear()
        self.live.clear()
        self.state = None
        self.ready.clear()
        raise PermissionError("station access denied")

    def measure(self):
        self.peak = max(self.peak, self.music.payload+self.live.payload)

    def accepts(self, s):
        validate_state(s)
        old = self.state
        if old:
            if s["rev"] < old["rev"] or s["sent"] < old["sent"]:
                return False
            if s["rev"] == old["rev"]:
                if (s["until"] < old["until"] or
                        old["cut"] is not None and s["cut"] != old["cut"] or
                        old["back"] is not None and s["back"] != old["back"]):
                    return False
        return True

    def update(self, s, received=None):
        if not self.accepts(s):
            return False
        if s["echo"] is not None:
            if received is None or s["echo"] != self.pending:
                return False
            if not self.clock.observe(int(s["echo"]), s["received"], s["sent"], received,
                                      fresh=not self.ready.is_set()):
                raise ConnectionError("unusable clock reply")
            self.pending = None
            self.ack.set()
            self.ready.set()
        if s["cut"] is not None and (not self.state or s["cut"] != self.state["cut"]):
            self.urgent.set()
            while self.music.items and self.music.items[-1].pts >= s["cut"]:
                self.discarded += len(self.music.remove(last=True).data)
            if not self.music.items:
                self.music.clear()
        if self.state and self.state["rev"] != s["rev"]:
            self.live.clear()
            self.last_live = None
            self.music.discard_before(s["rev"])
        self.state = s
        self.changed.set()
        return True

    async def probe(self, ws):
        while True:
            text = str(self.clock.local())
            self.control_bytes += len(text)
            self.pending = text
            self.ack.clear()
            self.urgent.clear()
            async with asyncio.timeout(1.25):
                await ws.send_str(text)
                await self.ack.wait()
            # A stationary rotation needs far fewer clock exchanges. Speed up
            # before the current grant expires, or while a live cut is pending.
            delay = self.probe_period
            if self.state and self.clock.offset is not None and len(self.clock.probes) >= 3:
                remaining = (self.state["until"]-self.clock.now())/RATE
                if self.state["cut"] is None and remaining > 3:
                    delay = min(15, remaining/3)
            try:
                await asyncio.wait_for(self.urgent.wait(), delay)
            except TimeoutError:
                pass

    async def receive(self, ws):
        async for msg in ws:
            if msg.type == aiohttp.WSMsgType.TEXT:
                received = self.clock.local()
                self.control_bytes += len(msg.data.encode())
                s = json.loads(msg.data)
                self.update(s, received)
            elif msg.type == aiohttp.WSMsgType.BINARY:
                if self.ready.is_set():
                    self.receive_live(msg.data)
            else:
                raise ConnectionError("control error")
        if ws.close_code == 4003:
            self.deny()
        raise ConnectionError("control closed")

    async def control(self):
        try:
            async with asyncio.timeout(3):
                socket = await self.session.ws_connect(self.url+"/control", headers=self.auth,
                                                       max_msg_size=8192, compress=0,
                                                       timeout=aiohttp.ClientWSTimeout(ws_close=.25))
        except aiohttp.WSServerHandshakeError as exc:
            if exc.status in (401, 403):
                self.deny()
            if exc.status >= 500 or exc.status == 429:
                raise ConnectionError("control unavailable") from exc
            raise
        async with socket as ws:
            self.connections += 1
            tasks = [asyncio.create_task(fn(ws)) for fn in (self.probe, self.receive)]
            try:
                await asyncio.gather(*tasks)
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    async def run(self):
        """One socket and one music reader per attempt. Keep the output clock running."""
        failures = 0
        while True:
            self.ready.clear()
            self.pending = None
            tasks = [asyncio.create_task(fn()) for fn in (self.control, self.prefetch)]
            try:
                await asyncio.gather(*tasks)
            except TRANSIENT:
                if self.ready.is_set():
                    failures = 0
            finally:
                self.ready.clear()
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
            await asyncio.sleep(retry_delay(failures))
            failures += 1

    def receive_live(self, raw):
        if len(raw) != LIVE.size+SIZE:
            raise ValueError("wrong live packet size")
        self.live_bytes += len(raw)
        rev, pts = LIVE.unpack_from(raw)
        s = self.state
        if not s or s["cut"] is None or rev != s["rev"]+1 or self.clock.offset is None:
            return
        now = self.clock.now()
        origin = s["cut"]-312
        if pts < origin or (pts-origin) % SAMPLES or pts > now+RATE:
            raise ValueError("invalid live timestamp")
        if (s["back"] is not None and pts >= s["back"] or
                self.last_live is not None and pts <= self.last_live or
                pts+SAMPLES <= now-8*SAMPLES):
            return
        # A rejoin burst can overlap both the old socket and the playhead.
        # Keep history only while there is room for the current audio.
        while self.live.items and len(self.live.items) >= 32 and self.live.items[0].end <= now:
            self.live.remove()
            self.live.pcm = None
        if len(self.live.items) >= 32:
            return
        self.last_live = pts
        self.live.append(Packet(rev, s["cut"], pts, pts+SAMPLES, s["title"], raw[LIVE.size:]))
        self.measure()

    def allowed(self, rev, pts):
        s = self.state
        if rev == s["rev"]:
            return s["cut"] is None or pts < s["cut"]
        return s["back"] is not None and rev == s["rev"]+2

    async def fill(self, at, rev, warm, count):
        params = dict(at=at, rev=rev, warm=int(warm), count=count)
        self.requests += 1
        # Scope the idle deadline to this response. A socket-level timer can
        # outlive a paused stream and fire on a later pooled WebSocket upgrade.
        loop = asyncio.get_running_loop()
        async with (asyncio.timeout(3) as deadline,
                    self.session.get(self.url+"/music", params=params, headers=self.auth,
                                     allow_redirects=False, read_bufsize=4096) as response):
            if response.status in (401, 403):
                self.deny()
            if response.status in (409, 416):
                self.urgent.set()
                return False
            if response.status >= 500 or response.status == 429:
                raise ConnectionError("music unavailable")
            response.raise_for_status()
            if response.status != 200 or response.content_type != "application/octet-stream":
                raise ValueError("unexpected music response")
            value = response.headers["BRP-Cue"]
            self.cue_bytes += len(value)
            cue = json.loads(value)
            validate(cue, rev, at, count, warm)
            size = cue["bytes"]
            if response.content_length != cue["count"]*size:
                raise ValueError("wrong body length")
            start = cue["start"]
            for i in range(cue["first"], cue["first"]+cue["count"]):
                deadline.reschedule(loop.time()+2)
                data = await response.content.readexactly(size)
                self.downloaded += size
                pts = start-cue["skip"]+i*SAMPLES
                if not self.state or not self.allowed(rev, pts):
                    self.discarded += size
                    return False
                end = min(start+cue["samples"], pts+SAMPLES)
                self.music.append(Packet(rev, start, pts, end, cue["title"], data))
                self.measure()
        return True

    async def prefetch(self):
        await self.ready.wait()
        failures = 0
        filling = True
        while True:
            self.changed.clear()
            now, s = self.clock.now(), self.state
            tail = self.music.items[-1] if self.music.items else None
            if tail and tail.end <= now:
                self.music.clear()
                tail = None
            # Cover the remaining grant, with a three-second minimum target
            # to avoid tiny music requests while armed. Keep any existing lead.
            target = min(self.cap, max(150, (s["until"]-now+SAMPLES-1)//SAMPLES))
            free = target-len(self.music.items)
            refill = target//3
            if free >= max(10, refill):
                filling = True
            elif free < 10:
                filling = False
            if filling:
                at = max(now, tail.end if tail else now)
                if s["back"] is not None and at >= s["cut"] and (not tail or tail.rev == s["rev"]):
                    # The last old packet can straddle the cut. In particular,
                    # a canceled show may return at the cut itself.
                    at = max(now, s["back"])
                rev = s["rev"] + (2 if s["back"] is not None and at >= s["back"] else 0)
                if self.allowed(rev, at):
                    warm = not tail or tail.end != at or tail.rev != rev
                    try:
                        ok = await self.fill(at, rev, warm, free)
                    except TRANSIENT:
                        self.read_retries += 1
                        await asyncio.sleep(retry_delay(failures))
                        failures += 1
                        continue
                    if ok:
                        failures = 0
                        continue
                    # A conflict needs a new plan before another range.
                    try:
                        await asyncio.wait_for(self.changed.wait(), 1)
                    except TimeoutError:
                        raise ConnectionError("no refreshed state")
                    continue
                filling = False
            try:
                await asyncio.wait_for(self.changed.wait(), 0.05)
            except TimeoutError:
                pass

    def render(self, tick, count):
        out = bytearray(count*STRIDE)
        labels = []
        if self.state is None:
            return bytes(out), labels
        # A backwards clock correction may overlap already delivered samples.
        # Silence that prefix; never repeat it or permanently run ahead.
        first = max(tick, self.rendered_until)
        self.rendered_until = max(first, tick+count)
        for a, b, rev, live in intervals(self.state, first, tick+count-first):
            queue = self.live if live else self.music
            if live:
                self.music.discard_before(rev)
            part, events = queue.render(rev, a, b-a)
            out[(a-tick)*STRIDE:(b-tick)*STRIDE] = part
            labels.extend(events)
        return bytes(out), labels
