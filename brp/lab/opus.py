"""BRP/1 reference codec. libopus owns the codec; the caller owns the buffers."""
import ctypes as c
from ctypes.util import find_library

RATE, SAMPLES, SIZE = 48_000, 960, 400
MUSIC_SIZES = (320, 400, 480)
STRIDE = 4  # signed 16-bit native-endian stereo
lib = c.CDLL(find_library("opus") or "libopus.so.0")
ptr, integer = c.c_void_p, c.c_int


def bind(name, *args):
    func = getattr(lib, "opus_" + name)
    func.argtypes = args
    func.restype = integer
    return func


encoder_bytes = bind("encoder_get_size", integer)
encoder_init = bind("encoder_init", ptr, integer, integer, integer)
ctl = bind("encoder_ctl", ptr, integer)
encode = bind("encode", ptr, ptr, integer, ptr, integer)
decoder_bytes = bind("decoder_get_size", integer)
decoder_init = bind("decoder_init", ptr, integer, integer)
decode = bind("decode", ptr, ptr, integer, ptr, integer, integer)


def check(result):
    if result < 0:
        raise ValueError(f"libopus error {result}")
    return result


class Encoder:
    def __init__(self, kbps=160, vbr=False):
        self.state = c.create_string_buffer(encoder_bytes(2))
        check(encoder_init(self.state, RATE, 2, 2049))  # OPUS_APPLICATION_AUDIO
        check(ctl(self.state, 4002, integer(kbps*1000)))  # SET_BITRATE
        check(ctl(self.state, 4006, integer(int(vbr))))  # SET_VBR
        lookahead = integer()
        check(ctl(self.state, 4027, c.byref(lookahead)))  # GET_LOOKAHEAD
        self.skip = lookahead.value
        self.buffer = c.create_string_buffer(1275)

    def packet(self, pcm):
        if len(pcm) != STRIDE*SAMPLES:
            raise ValueError("one stereo packet required")
        n = check(encode(self.state, pcm, SAMPLES, self.buffer, len(self.buffer)))
        return self.buffer[:n]

    def track(self, pcm):
        if not pcm or len(pcm) % STRIDE:
            raise ValueError("empty or incomplete PCM")
        size = STRIDE*SAMPLES
        pcm += bytes(self.skip*STRIDE)
        pcm += bytes(-len(pcm) % size)
        return [self.packet(pcm[i:i+size]) for i in range(0, len(pcm), size)]


class Decoder:
    def __init__(self):
        self.state = c.create_string_buffer(decoder_bytes(2))
        check(decoder_init(self.state, RATE, 2))
        self.buffer = c.create_string_buffer(STRIDE*SAMPLES)

    def packet(self, data):
        n = check(decode(self.state, data, len(data), self.buffer, SAMPLES, 0))
        if n != SAMPLES:
            raise ValueError("unexpected Opus duration")
        return self.buffer.raw

    def track(self, packets, skip, samples):
        raw = b"".join(self.packet(p) for p in packets)
        if skip < 0 or len(raw) < (skip+samples)*STRIDE:
            raise ValueError("incomplete recording")
        return raw[skip*STRIDE:(skip+samples)*STRIDE]
