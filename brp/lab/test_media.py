import unittest

from media import AUDIO, TITLE, HEADER, MAX_PAYLOAD, encode, fragment, frames, records
from media import CUE, MAX_LABEL, sparse, sparse_events


class MediaTest(unittest.TestCase):
    def test_sparse_boundaries(self):
        a = sparse(4, 7, 0, 0, b"one", b"first")
        b = sparse(4, 8, 96000, 50, b"two", b"second")
        for split in range(len(a+b)+1):
            events = list(sparse_events([(a+b)[:split], (a+b)[split:]]))
            second = events.index((TITLE, (4, 8, 96000, 50, b"two")))
            self.assertEqual(events[0], (TITLE, (4, 7, 0, 0, b"one")))
            self.assertEqual(b"".join(p for _, p in events[1:second]), b"first")
            self.assertEqual(b"".join(p for _, p in events[second+1:]), b"second")

    def test_sparse_releases_audio_before_end(self):
        wire = sparse(1, 1, 0, 0, b"", b"abc")
        events = sparse_events([wire[:-1]])
        next(events)
        self.assertEqual(next(events), (AUDIO, b"ab"))
        with self.assertRaisesRegex(ValueError, "truncated"):
            next(events)

    def test_sparse_rejects_bad_cues(self):
        for size, length in [(0, 0), (1, MAX_LABEL+1)]:
            with self.assertRaisesRegex(ValueError, "invalid cue"):
                list(sparse_events([CUE.pack(1, 1, 0, 0, size, length)]))

    def test_fragmentation(self):
        items = [(TITLE, 8, 2, 1 << 35, b"song"), (AUDIO, 8, 2, 1 << 35, b"\x00" * MAX_PAYLOAD)]
        wire = b"".join(encode(*item) for item in items)
        self.assertEqual(list(records(fragment(wire))), items)

    def test_truncation(self):
        wire = encode(TITLE, 2, 1, 0, b"hello")
        for i in range(1, len(wire)):
            with self.assertRaises(ValueError):
                list(records([wire[:i]]))

    def test_reject_invalid_header_without_payload(self):
        for kind, size in [(AUDIO, 0), (TITLE, MAX_PAYLOAD+1), (88, 1)]:
            with self.assertRaisesRegex(ValueError, "invalid header"):
                list(records([HEADER.pack(kind, 1, 1, 0, size)]))

    def test_truncated_frame(self):
        with self.assertRaises(ValueError):
            list(frames(b"\xff\xfb\xe4\x00"))
