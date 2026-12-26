#pragma once
#include <stddef.h>
#include <stdint.h>

// Stack-owned by the thread calling bl_control. Neither the context nor
// the borrowed session bytes survive the synchronous callback.
typedef struct {
    void *context;
    uint64_t (*pulse)(void *, double, uint64_t, uint64_t, const uint8_t *, size_t);
} BloodletChannel;

typedef struct {
    void *context;
    uint32_t (*push)(void *, const uint8_t *, size_t);
} BloodletSink;

#ifdef BLOODLET_CHANNEL_IMPL
#ifdef __cplusplus
extern "C"
#endif
uint64_t bl_pulse(uint64_t handle, double offset, uint64_t revision, uint64_t until,
                  const uint8_t *session, size_t length) {
    BloodletChannel *ch = (BloodletChannel *)(uintptr_t)handle;
    return ch->pulse(ch->context, offset, revision, until, session, length);
}
#ifdef __cplusplus
extern "C"
#endif
uint32_t bl_push(uint64_t handle, const uint8_t *data, size_t length) {
    BloodletSink *sink = (BloodletSink *)(uintptr_t)handle;
    return sink->push(sink->context, data, length);
}
#endif
