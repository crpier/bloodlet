"""Loopback A/B test for live joins, dropped sockets and a partial music read."""
import asyncio
from contextlib import asynccontextmanager
import json
import sys
import time

import aiohttp
from brp import LIVE, Listener, StationClock
from opus import Encoder, RATE, SAMPLES
from trial import Device, local, require, tone, wait_until


class PacedSocket:
    """Inject propagation and serialization delay without serializing propagation."""
    def __init__(self, socket):
        self.socket = socket
        self.inbox = asyncio.Queue(maxsize=64)

    async def __aenter__(self):
        self.pump = asyncio.create_task(self.forward())
        return self

    async def __aexit__(self, *exc):
        self.pump.cancel()
        await asyncio.gather(self.pump, return_exceptions=True)
        await self.socket.close()

    async def forward(self):
        free = time.monotonic()
        async for message in self.socket:
            length = len(message.data) if isinstance(message.data, (bytes, str)) else 0
            free = max(free, time.monotonic()) + length*8/1_000_000
            await self.inbox.put((free+.035, message))
        await self.inbox.put((0, None))

    async def __aiter__(self):
        while True:
            due, message = await self.inbox.get()
            if message is None:
                return
            await wait_until(due)
            yield message

    @property
    def close_code(self):
        return self.socket.close_code

    async def send_str(self, text):
        await asyncio.sleep(.035)
        await self.socket.send_str(text)


class InterruptedLink:
    """Keep the real Worker and transports; interrupt one response at the client."""
    def __init__(self, session, paced):
        self.session = session
        self.paced = paced
        self.ws = None
        self.interrupted = False

    async def ws_connect(self, *args, **kwargs):
        if self.paced:
            await asyncio.sleep(.070)
        self.ws = await self.session.ws_connect(*args, **kwargs)
        return PacedSocket(self.ws) if self.paced else self.ws

    @asynccontextmanager
    async def get(self, *args, **kwargs):
        async with self.session.get(*args, **kwargs) as response:
            if not self.interrupted and response.status == 200:
                self.interrupted = True
                size = json.loads(response.headers["BRP-Cue"])["bytes"]
                partial = await response.content.readexactly(size//2)
                raise asyncio.IncompleteReadError(partial, size)
            yield response


async def broadcast(ws, start, cut):
    enc = Encoder()
    pcm = tone(1000, SAMPLES)
    for i in range(150):
        await wait_until(start+(i+1)*.02)
        await ws.send_bytes(LIVE.pack(2, cut-enc.skip+i*SAMPLES)+enc.packet(pcm))
    await ws.close()


async def compare(session, url, token, source, replay, paced):
    clock = StationClock()
    monitor = Device(Listener(session, url, token, clock), 0)
    link = InterruptedLink(session, paced)
    reader = Listener(link, url, token, StationClock(), budget=65536)
    joining = Device(reader, 0)
    monitor.connect()
    tasks = []
    try:
        await monitor.client.ready.wait()
        async with session.ws_connect(url+"/cast", headers={"Authorization": f"Bearer {source}"}) as ws:
            cut = (await ws.receive_json())["cut"]
            when = time.monotonic()+(cut-clock.now())/RATE
            tasks.append(asyncio.create_task(broadcast(ws, when-.4, cut)))
            await wait_until(when+.45)
            origin = time.monotonic()
            joining.connect()
            tasks.append(asyncio.create_task(joining.sink(origin, 3.45)))
            await wait_until(origin+.85)
            require(reader.connections == 1 and reader.ready.is_set(), "initial connection")
            await link.ws.close()
            await asyncio.gather(*tasks)

        require([rev for rev, _, _ in joining.events] == [2, 3], "wrong program")
        require(joining.peak is not None, "no live PCM")
        require(reader.connections == 2 and reader.read_retries == 1, "unexpected retry count")
        require(reader.peak <= 65536, "exceeded queue budget")
        gaps = sum(.85 <= t < 2.4 for t in joining.holes)
        initial = joining.peak*1000
        result = dict(burst=replay, paced=paced, first_live_pcm_ms=round(initial, 1),
                      interrupted_live_blocks=gaps, music_retries=reader.read_retries,
                      sockets=reader.connections, peak_audio_bytes=reader.peak,
                      live_bytes=reader.live_bytes)
        print(json.dumps(result), flush=True)
        if replay:
            require(initial < (300 if paced else 150) and gaps == 0, "live recovery missed its deadline")
        else:
            require(initial > 250 and gaps > 0, "baseline did not expose the missing audio")
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await joining.disconnect()
        await monitor.disconnect()


async def main():
    for replay in (False, True):
        async with local(initial_ms=750, replay=replay) as args, aiohttp.ClientSession() as session:
            await asyncio.wait_for(compare(session, *args, replay, "--paced" in sys.argv), 10)


if __name__ == "__main__":
    asyncio.run(main())
