import asyncio
import unittest

from brp import Listener, Packet, Queue, StationClock, intervals, validate, LIVE
from opus import Decoder, Encoder, SAMPLES, SIZE, STRIDE
from trial import tone


def snapshot(rev=1, until=48000, cut=None, back=None, sent=0, echo=None):
    return dict(type="state", rev=rev, until=until, cut=cut, back=back,
                title="DJ" if cut is not None else None, sent=sent, received=sent, echo=echo)


class WireTests(unittest.TestCase):
    def test_exact_trim_across_mixed_rates(self):
        samples = [960*8+23, 960*7-1, 960*9+631]
        q, reference = Queue(), bytearray()
        start = 98654321000000
        tick = start
        for n, rate in zip(samples, [128, 192, 160]):
            enc = Encoder(rate)
            packets = enc.track(tone(440, n))
            reference.extend(Decoder().track(packets, enc.skip, n))
            for i, data in enumerate(packets):
                pts = tick-enc.skip+i*SAMPLES
                q.append(Packet(1, tick, pts, min(pts+SAMPLES, tick+n), str(rate), data))
            tick += n
        blocks = []
        marks = {}
        for i in range(0, sum(samples), 313):
            part, events = q.render(1, start+i, min(313, sum(samples)-i))
            blocks.append(part)
            for a, b, title, _ in events:
                marks.setdefault(title, a-start)
        self.assertEqual(b"".join(blocks), reference)
        self.assertEqual(marks, {"128": 0, "192": samples[0], "160": sum(samples[:2])})
        self.assertEqual(q.payload, 0)

    def test_clock_drift_and_asymmetric_network(self):
        # 1 h, independent oscillator errors and opposite path asymmetry.
        pair = [StationClock(), StationClock()]
        worst = 0
        for seconds in range(0, 3600, 15):
            guesses = []
            for clock, ppm, up, down in zip(pair, [100, -90], [18, 83], [71, 16]):
                t = seconds*48000
                def local(stamp):
                    return round(stamp*(1+ppm/1e6)) + ppm*1000
                clock.observe(local(t), t+up*48, t+up*48, local(t+(up+down)*48))
                guesses.append(clock.at(local(t+14*48000)))
            worst = max(worst, abs(guesses[0]-guesses[1]))
        self.assertLess(worst/48, 80)
        self.assertGreater(worst/48, 50)

    def test_fast_old_probe_does_not_accumulate_clock_drift(self):
        clock = StationClock()
        def local(t):
            return t + round(t*.0001)
        for i in range(8):
            t = i*15*48000
            # The first probe stays the fastest throughout the window.
            delay = 24 if not i else 48
            clock.observe(local(t), t+delay, t+delay, local(t+2*delay))
            future = t+14*48000
            if i:
                self.assertLessEqual(abs(clock.at(local(future))-future), 2)
        self.assertAlmostEqual(clock.slope, -.0001, places=7)
        clock.observe(100, 550, 550, 200, fresh=True)
        self.assertEqual(clock.slope, 0)

    def test_timing_boundaries(self):
        s = dict(rev=7, until=250, cut=100, back=200)
        self.assertEqual(list(intervals(s, 99, 200)),
                         [(99, 100, 7, False), (100, 200, 8, True), (200, 250, 9, False)])
        self.assertEqual(list(intervals(s, 250, 10)), [])
        s.update(cut=None, back=None)
        self.assertEqual(list(intervals(s, 249, 5)), [(249, 250, 7, False)])

    def test_join_vetoes_inconsistent_cue(self):
        cue = dict(rev=1, start=0, samples=96000, skip=312, count=10,
                   title="x", first=42, bytes=400)
        validate(cue, 1, 48000, 10, True)
        for key, value in (("rev", 0), ("count", 11), ("count", 8), ("first", 43), ("title", "é"*513),
                           ("skip", -1), ("bytes", 450), ("samples", 48000)):
            with self.assertRaises(ValueError):
                validate({**cue, key: value}, 1, 48000, 10, True)

    def test_old_audio_and_titles_do_not_survive_revision_change(self):
        r = Listener(None, "", "", StationClock())
        r.update(snapshot(until=4800))
        for pts in range(0, 10*SAMPLES, SAMPLES):
            r.music.append(Packet(1, 0, pts, pts+SAMPLES, "old", bytes(SIZE)))
        r.update(snapshot(until=4800, cut=4800))
        self.assertFalse(r.allowed(1, 4800))
        self.assertEqual(r.discarded, 5*SIZE)
        self.assertEqual(r.render(4800, 480), (bytes(480*STRIDE), []))
        self.assertEqual(r.music.payload, 0)

    def test_burst_after_stall_does_not_replay_missed_live_audio(self):
        clock = StationClock()
        clock.offset = 0
        clock.now = lambda: 60*SAMPLES
        r = Listener(None, "", "", clock)
        r.update(snapshot(until=312, cut=312))
        pkt = Encoder().packet(tone(880, SAMPLES))
        for i in range(100):
            r.receive_live(LIVE.pack(2, i*SAMPLES)+pkt)
        self.assertEqual(r.live.items[0].pts, 60*SAMPLES)
        self.assertEqual(len(r.live.items), 32)
        self.assertEqual(r.render(clock.now(), 480)[1], [(clock.now(), clock.now()+480, "DJ", 2)])
        with self.assertRaises(ValueError):
            r.receive_live(b"bad")

    def test_budget_and_warmup(self):
        with self.assertRaises(ValueError):
            Listener(None, "", "", StationClock(), budget=16384)
        listener = Listener(None, "", "", StationClock(), budget=65536)
        self.assertLessEqual(listener.cap*480 + 32*SIZE, 65536)

    def test_denial_flushes_both_queues(self):
        r = Listener(None, "", "", StationClock())
        r.update(snapshot())
        for q in (r.live, r.music):
            q.append(Packet(1, 0, 0, 960, "old", bytes(SIZE)))
        with self.assertRaises(PermissionError):
            r.deny()
        self.assertEqual(r.live.payload + r.music.payload, 0)
        self.assertEqual(r.render(0, 480), (bytes(480*STRIDE), []))

    def test_control_cannot_undo_a_grant_cut_or_return(self):
        r = Listener(None, "", "", StationClock())
        self.assertTrue(r.update(snapshot(sent=10)))
        self.assertFalse(r.update(snapshot(sent=11, cut=47999, until=47999)))
        self.assertTrue(r.update(snapshot(sent=11, cut=48000)))
        self.assertFalse(r.update(snapshot(sent=12, until=96000)))
        self.assertTrue(r.update(snapshot(sent=13, cut=48000, back=65000, until=96000)))
        self.assertFalse(r.update(snapshot(sent=14, cut=48000, back=66000, until=96000)))
        self.assertFalse(r.update(snapshot(sent=12, rev=3)))
        self.assertEqual(r.state["back"], 65000)
        for bad in (dict(rev=True), dict(sent=2**53), dict(cut=-1), dict(back=100),
                    dict(title="DJ"), dict(received=10), dict(rev=2**32)):
            with self.assertRaises(ValueError):
                r.update({**snapshot(), **bad})

    def test_reconnect_discards_previous_route_clock_only_on_fresh_reply(self):
        c = StationClock()
        c.observe(0, 1, 1, 2)
        r = Listener(None, "", "", c)
        r.pending = "100"
        self.assertFalse(r.update(snapshot(sent=540, echo="99"), 180))
        self.assertFalse(r.ready.is_set())
        self.assertTrue(r.update(snapshot(sent=540, echo="100"), 180))
        self.assertTrue(r.ready.is_set())
        self.assertEqual(c.offset, 400)
        self.assertFalse(r.update(snapshot(sent=640, echo="100"), 190))
        r.pending = "200"
        with self.assertRaises(ConnectionError):
            r.update(snapshot(sent=650, echo="200", until=90000), 50000)
        self.assertEqual(r.state["until"], 48000)

    def test_backward_clock_step_silences_only_the_overlap(self):
        r = Listener(None, "", "", StationClock())
        r.update(snapshot())
        pkt = Encoder().packet(tone(880, SAMPLES))
        r.music.append(Packet(1, 0, 0, 960, "now", pkt))
        r.render(0, 480)
        self.assertEqual(r.render(120, 120), (bytes(120*STRIDE), []))
        pcm, labels = r.render(400, 480)
        self.assertEqual(pcm[:80*STRIDE], bytes(80*STRIDE))
        self.assertEqual(labels, [(480, 880, "now", 1)])

    def test_canceled_show_preserves_music_on_both_sides_of_cut(self):
        r = Listener(None, "", "", StationClock())
        r.update(snapshot(cut=480, back=480))
        pkt = Encoder().packet(tone(880, SAMPLES))
        for rev in (1, 3):
            r.music.append(Packet(rev, 0, 0, 960, str(rev), pkt))
        self.assertEqual(r.render(400, 160)[1], [(400, 480, "1", 1), (480, 560, "3", 3)])

    def test_live_join_overlap_uses_history_without_replaying_it(self):
        clock = StationClock()
        clock.offset = 0
        clock.now = lambda: 8*SAMPLES+100
        r = Listener(None, "", "", clock)
        r.update(snapshot(until=312, cut=312))
        packets = Encoder().track(tone(610, 12*SAMPLES))
        for start, stop in ((0, 10), (0, 12)):
            for i in range(start, stop):
                r.receive_live(LIVE.pack(2, i*SAMPLES)+packets[i])
        self.assertEqual(len(r.live.items), 12)
        pcm, labels = r.render(clock.now(), 480)
        self.assertEqual(pcm, Decoder().track(packets, clock.now(), 480))
        self.assertEqual(labels, [(clock.now(), clock.now()+480, "DJ", 2)])
        with self.assertRaises(ValueError):
            r.receive_live(LIVE.pack(2, 12*SAMPLES+1)+packets[0])

    def test_published_vectors(self):
        cut = 84_000_000_000_000
        self.assertEqual(LIVE.pack(2, cut-312).hex(), "0000000200004c65c6293ec8")
        cue = dict(rev=1, start=cut, samples=8640000, skip=312, count=500,
                   title="Music", id="track42", first=242, bytes=400)
        validate(cue, 1, cut+240000, 500, True)
        self.assertEqual(cut+(cue["first"]+cue["count"])*SAMPLES-312, 84000000712008)


class RecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_explicit_denial_cancels_the_other_path_and_never_retries(self):
        r = Listener(None, "", "", StationClock())
        started = asyncio.Event()
        stopped = asyncio.Event()

        async def read():
            started.set()
            try:
                await asyncio.Future()
            finally:
                stopped.set()

        async def control():
            await started.wait()
            r.deny()

        r.control, r.prefetch = control, read
        with self.assertRaises(PermissionError):
            await asyncio.wait_for(r.run(), 1)
        self.assertTrue(stopped.is_set())
