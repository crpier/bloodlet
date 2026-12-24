// One local BRP/1 timing exchange, without networking, a codec or an audio device.
#include "brp.h"
#include <assert.h>
#include <stdio.h>

int main(void) {
    bloodlet_Receiver receiver;
    bl_receiver_init(&receiver);

    // The local and station clocks use 48,000 ticks per second. The server
    // clock is 900,000 ticks ahead, with a symmetric 10 ms round trip.
    const uint64_t revision = 1;
    const uint64_t received = 100480;
    unsigned delay = bl_probe(&receiver, 100000, 1000240, 1000240, received,
                              revision, 2000000);
    assert(delay && receiver.offset == 900000);
    const uint64_t now = received + (uint64_t)receiver.offset;
    int count = bl_request(&receiver, now);
    assert(count > 0 && bl_warm(&receiver));

    // A real host obtains these fields from BRP-Cue and the body length
    // from the completed response. Here the track starts at our join tick.
    const uint64_t bytes = 400;
    unsigned cue = bl_cue(&receiver, revision, now, 480000, 312, 0,
                          count, bytes, count * bytes);
    assert(cue == 2);
    // After successfully decoding, ask which interval to send to the device.
    assert(bl_schedule(&receiver, now + 2400, 0.050, 0.020));
    assert(receiver.length > 0 && receiver.from > 0 && receiver.when >= 0.075);
    printf("Request %d packets; deliver %.3f s starting at %.3f s of decoded PCM\n",
           count, receiver.length, receiver.from);
    return 0;
}
