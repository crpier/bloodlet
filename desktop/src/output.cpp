#include "radio.h"
#include <pipewire/pipewire.h>
#include <spa/param/audio/format-utils.h>

// Keep versioned PipeWire/SPA structures checked against system headers.
static void process(void *data) {
    auto id = uintptr_t(data);
    auto *stream = reinterpret_cast<pw_stream *>(bl_pipe_stream(id));
    if (!stream) return;
    auto *buf = pw_stream_dequeue_buffer(stream);
    if (!buf) return;
    auto &dst = buf->buffer->datas[0];
    pw_time t{};
    if (pw_stream_get_time_n(stream, &t, sizeof t) != 0) t = {};
    auto frames = bl_pipe_render(id, static_cast<float *>(dst.data), dst.data ? dst.maxsize / sizeof(float) : 0,
                                 buf->requested, t.queued, t.buffered, t.delay, t.rate.num, t.rate.denom);
    dst.chunk->offset = 0;
    dst.chunk->stride = 2 * sizeof(float);
    dst.chunk->size = frames * dst.chunk->stride;
    buf->size = frames;
    if (pw_stream_queue_buffer(stream, buf) < 0 || blood_last_trap_code()) bl_pipe_failed(id);
}

extern "C" uintptr_t bl_host_format(uintptr_t *table) {
    static const bool initialized = [] {
        pw_init(nullptr, nullptr);
        return true;
    }();
    (void)initialized;
    static const pw_stream_events events = [] {
        pw_stream_events e{};
        e.version = PW_VERSION_STREAM_EVENTS;
        e.process = process;
        e.state_changed = [](void *p, pw_stream_state, pw_stream_state state, const char *) {
            if (state == PW_STREAM_STATE_ERROR)
                bl_pipe_failed(uintptr_t(p));
        };
        return e;
    }();
    *table = uintptr_t(&events);
    alignas(8) static uint8_t bytes[1024];
    spa_pod_builder b = SPA_POD_BUILDER_INIT(bytes, sizeof(bytes));
    spa_audio_info_raw info{};
    info.format = SPA_AUDIO_FORMAT_F32;
    info.channels = 2;
    info.rate = 48000;
    info.position[0] = SPA_AUDIO_CHANNEL_FL;
    info.position[1] = SPA_AUDIO_CHANNEL_FR;
    return uintptr_t(spa_format_audio_raw_build(&b, SPA_PARAM_EnumFormat, &info));
}
