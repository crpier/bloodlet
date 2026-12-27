#include "test.h"
#include <assert.h>
#include <stdio.h>

enum { RATE = 48000, RING = 9 * RATE * 2, CHUNK = 480, DURATION = 120 * RATE };
static float ring[RING], pcm[150 * 1920];

int main(void) {
    // Arbitrary local uptime and a production-scale clock offset. Tracks
    // deliberately end in the middle of an Opus packet and a write.
    const uint64_t epoch = 720000000, station = 84000000000000, length = 11 * RATE + 371;
    bloodlet_Receiver r;
    bloodlet_Delivery q = {0};
    bloodlet_Writer writer = {0};
    bl_receiver_init(&r);
    uint64_t cursor = 0, request = 0, reply = 0, probe = 0, previous = 0, checked = 0;
    uint64_t p[4];
    unsigned packets = 0, delayed = 0;
    uint64_t peak = 0;
    for (unsigned burst = 0; cursor < DURATION; ++burst) {
        uint64_t now = epoch + (cursor > 5760 ? cursor - 5760 : 0);
        if (now >= probe) {
            double server = station + (now - epoch);
            unsigned delay = bl_probe(&r, now, server, server, now, 1, server + 60 * RATE);
            assert(delay);
            probe = now + delay * 48;
        }
        if (reply && now >= reply) {
            uint64_t at = p[0], start = station + (at - station) / length * length;
            uint64_t first = bl_opus_first(at - start, 312, p[3]);
            uint64_t count = (length + 312 + 959) / 960 - first;
            if (count > p[2]) count = p[2];
            assert(bl_cue(&r, 1, start, length, 312, first, count, 400, count * 400));
            for (unsigned i = 0; i < count * 960; ++i) {
                float marker = (float)(start - station + 1000 + first * 960 + i - 312);
                pcm[2*i] = marker;
                pcm[2*i+1] = -marker;
            }
            // Hardware timestamp noise must not create holes between blocks.
            int jitter = (int)(burst * 31 % 481) - 240;
            r.block_samples = count * 1920;
            assert(bl_native_submit(&r, &q, ring, RING, pcm, count * 1920, cursor, epoch + jitter, 0) >= 0);
            uint64_t depth = bl_buffer_depth(&q);
            if (depth > peak) peak = depth;
            reply = 0;
            packets += count;
        }
        if (!reply && now >= request) {
            int delay = bl_read_plan(&r, now, p, 4);
            assert(delay >= 0);
            if (delay) request = now + delay * 48;
            else if (!delayed && cursor >= 45 * RATE) {
                // A failed 3.5 s GET followed by a 500 ms fresh-socket read.
                reply = now + 4 * RATE;
                delayed = 1;
            } else reply = now + (20 + burst * 37 % 230) * 48;
        }
        for (unsigned n = 0; n < 1 + burst % 8 && cursor < DURATION; ++n) {
            float out[CHUNK * 2];
            uint64_t position = cursor % 12000 == 0 ? now - epoch : 0;
            assert(bl_device_block(&writer, &q, ring, RING, out, CHUNK * 2, now, 0, position) == epoch);
            assert(q.cursor == cursor + CHUNK);
            cursor = q.cursor;
            for (unsigned i = 0; i < CHUNK; ++i) {
                if (!previous && out[i*2] == 0) continue;
                assert(out[i*2] == -out[i*2+1]);
                assert(!previous || out[i*2] == previous + 1);
                previous = out[i*2];
                checked++;
            }
        }
    }
    assert(delayed && peak > 6 * RATE && peak <= 8 * RATE);
    assert(checked > DURATION - RATE);
    assert(writer.sent == checked && !writer.missing && !writer.gaps);
    printf("%llu consecutive stereo frames across %u packets, no skips or repeats\n",
           (unsigned long long)checked, packets);
    return 0;
}
