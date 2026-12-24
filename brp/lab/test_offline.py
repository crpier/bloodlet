"""Synthetic tests for the two optional offline experiments."""
from importlib.util import find_spec
import unittest


@unittest.skipUnless(find_spec("numpy") and find_spec("scipy"), "install numpy and scipy for codec lab")
class OfflineTest(unittest.TestCase):
    def setUp(self):
        import numpy as np
        self.samples = 4800+117
        self.pcm = np.random.default_rng(42).integers(
            -24000, 24000, (self.samples, 2), dtype=np.int16).tobytes()

    def test_splits_and_terminal_packet(self):
        from offline import search, unpack
        from opus import Decoder
        for rate in (128, 160):
            size = rate*5//2
            for samples in (1, 648, 649, 1800, self.samples):
                blob, delay = search(self.pcm[:samples*4], rate)
                expected = (samples+delay+959)//960
                self.assertEqual(len(blob), expected*size)
                packets = list(unpack(blob, size))
                self.assertEqual(len(packets), expected)
                for i in range(0, expected-1, 2):
                    self.assertEqual(sum(map(len, packets[i:i+2])), 2*size-1)
                if expected % 2:
                    self.assertEqual(len(packets[-1]), size)
                self.assertEqual(len(Decoder().track(packets, delay, samples)), samples*4)

    def test_malformed_split(self):
        from offline import unpack
        for data in (b"", bytes(639), bytes(640), bytes(641)):
            with self.assertRaises(ValueError):
                list(unpack(data, 320))

    def test_seek_index_and_storage_budget(self):
        from song import encode, framed, group_sizes, read_packets, np
        pcm = self.pcm*23
        packets = encode(pcm, np.array([96000, 144000, 112000]))
        data, index = framed(packets)
        self.assertEqual(len(index), 12)
        self.assertEqual(len(data)+len(index), group_sizes(packets).sum())
        for i in [0, 1, 49, 50, 51, 99, 100, len(packets)-1]:
            count = min(len(packets)-i, 18)
            self.assertEqual(list(read_packets(data, index, i, count)), packets[i:i+count])
        for body, offsets in [(data[:-1], index), (data, index[:-1]), (b"\0\0", index)]:
            with self.assertRaises(ValueError):
                list(read_packets(body, offsets, 0, len(packets)))

    def test_rate_allocation_respects_both_limits(self):
        from song import allocate, np
        sizes = np.array([[8000, 8000, 8000], [12000, 12000, 25000]])
        error = np.array([[2., 8., 100.], [1., 1., 1.]])
        self.assertEqual(allocate(error, sizes, 28000).tolist(), [0, 1, 0])
        with self.assertRaises(ValueError):
            allocate(error, sizes, 23999)
        with self.assertRaises(ValueError):
            allocate(error, sizes+24000, 1000000)

    def test_grouped_rates_and_partial_tail(self):
        from song import indexed_seconds, read_seconds, plan_seconds, FRAME, Encoder
        pcm = self.pcm*23
        delay = Encoder().skip
        count = (len(pcm)+delay*4+FRAME-1)//FRAME
        packets, sizes = plan_seconds(pcm, count, delay, count*320)
        body, offsets = indexed_seconds(packets)
        self.assertEqual(len(body)+len(offsets), sizes.sum())
        self.assertLessEqual(sizes.sum(), count*320)
        self.assertEqual(list(read_seconds(body, offsets, 48, 57)), packets[48:105])
        with self.assertRaises(ValueError):
            list(read_seconds(body, offsets, count-1, 2))
        with self.assertRaises(ValueError):
            indexed_seconds([bytes(320), bytes(322)])

    def test_rate_fitting_survives_encoder_rate_cliff(self):
        from unittest.mock import patch
        from song import fit, np
        # A proportional update oscillates past the narrow middle step.
        def stepped(pcm, rates):
            size = 358 if rates[0] >= 116000 else (318 if rates[0] >= 115000 else 278)
            return [bytes(size)]*50

        with patch("song.encode", stepped):
            _, _, sizes = fit(self.pcm, np.array([128000]), 16000)
        self.assertEqual(sizes.sum(), 16004)

    def test_periodic_prediction_remains_stock_opus(self):
        from joins import periodic
        from opus import Decoder
        for period in (0, 1, 4, 8):
            packets, skip = periodic(self.pcm, period)
            self.assertTrue(all(len(p) == 400 for p in packets))
            self.assertEqual(len(Decoder().track(packets, skip, self.samples)), len(self.pcm))

    def test_transform_overlap_without_quantization(self):
        from transform import forward, inverse, N
        import numpy as np
        pcm = np.frombuffer(self.pcm, np.int16).reshape(-1, 2).T.astype(float)
        first = inverse(forward(pcm[:, :2*N]))
        second = inverse(forward(pcm[:, N:3*N]))
        np.testing.assert_allclose(first[:, N:]+second[:, :N], pcm[:, N:2*N], atol=1e-9)

    def test_exact_join_and_trimming(self):
        from transform import encode_track, play, N
        for size in (320, 400):
            encoded = encode_track(self.pcm, size)
            continuous = b"".join(play(encoded, size, 0, self.samples))
            self.assertEqual(len(continuous), len(self.pcm))
            self.assertTrue(any(continuous))
            for at in (0, 1, N-1, N, 2*N+147, self.samples-1):
                hop = at//N
                count = min(self.samples-at, N-at % N)
                # Only the two blocks touching the requested samples are available.
                limited = encoded[hop*size:(hop+2)*size]
                cold = b"".join(play(limited, size, at % N, count))
                self.assertEqual(cold, continuous[4*at:4*(at+count)])

    def test_silence_and_bad_blocks(self):
        from transform import decode_block, encode_track, play
        quiet = bytes(4*960)
        self.assertEqual(b"".join(play(encode_track(quiet), 400, 0, 960)), quiet)
        for block in (bytes(399), bytes([255])+bytes(399), b"\1"+bytes(399), bytes(399)+b"\1"):
            with self.assertRaises(ValueError):
                decode_block(block)
        with self.assertRaises(ValueError):
            list(play(bytes(800), 400, 0, 961))

    def test_sparse_blocks_are_independently_decodable(self):
        from sparse import encode_track, play, encode, decode, N
        for size in (320, 400):
            for pcm in (bytes(len(self.pcm)), self.pcm):
                encoded = encode_track(pcm, size, encode)
                full = b"".join(play(encoded, size, 0, self.samples, decode))
                cold = b"".join(play(encoded[2*size:4*size], size, 0, N, decode))
                self.assertEqual(cold, full[8*N:12*N])
                self.assertEqual(any(full), any(pcm))
        with self.assertRaises(ValueError):
            decode(bytes([141])+bytes(399))
        with self.assertRaises(ValueError):
            decode(bytes([71])+bytes(31)+b"\x80"+bytes(367))
