#include "output.h"
#include "radio.h"
#include <pipewire/pipewire.h>
#include <spa/param/audio/format-utils.h>
#include <cmath>
#include <ctime>

quint64 Output::ticks() {
    timespec t{};
    clock_gettime(CLOCK_BOOTTIME, &t);
    return quint64(t.tv_sec) * 48000 + t.tv_nsec * 48000ULL / 1000000000;
}

Output::Output() : ring(6 * 48000 * 2) {}

bool Output::open() {
    static const bool initialized = [] {
        pw_init(nullptr, nullptr);
        return true;
    }();
    Q_UNUSED(initialized);
    loop = pw_thread_loop_new("bloodlet", nullptr);
    if (!loop)
        return false;
    static const pw_stream_events events = [] {
        pw_stream_events e{};
        e.version = PW_VERSION_STREAM_EVENTS;
        e.process = [](void *p) { static_cast<Output *>(p)->write(); };
        e.state_changed = [](void *p, pw_stream_state, pw_stream_state state, const char *) {
            if (state == PW_STREAM_STATE_ERROR)
                emit static_cast<Output *>(p)->failed();
        };
        return e;
    }();
    stream = pw_stream_new_simple(pw_thread_loop_get_loop(loop), "Bloodlet",
                                  pw_properties_new(PW_KEY_MEDIA_TYPE, "Audio", PW_KEY_MEDIA_CATEGORY,
                                                    "Playback", PW_KEY_MEDIA_ROLE, "Music", PW_KEY_APP_NAME,
                                                    "Bloodlet", PW_KEY_NODE_LATENCY, "512/48000", nullptr),
                                  &events, this);
    if (!stream)
        return false;
    uint8_t bytes[1024];
    spa_pod_builder b = SPA_POD_BUILDER_INIT(bytes, sizeof(bytes));
    spa_audio_info_raw info{};
    info.format = SPA_AUDIO_FORMAT_F32;
    info.channels = 2;
    info.rate = 48000;
    info.position[0] = SPA_AUDIO_CHANNEL_FL;
    info.position[1] = SPA_AUDIO_CHANNEL_FR;
    const spa_pod *params[] = {spa_format_audio_raw_build(&b, SPA_PARAM_EnumFormat, &info)};
    // The loop lock serializes producer and process; do not use RT_PROCESS.
    if (pw_stream_connect(stream, PW_DIRECTION_OUTPUT, PW_ID_ANY,
                          pw_stream_flags(PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS), params,
                          1) < 0)
        return false;
    running = pw_thread_loop_start(loop) == 0;
    return running;
}

Output::~Output() {
    if (running)
        pw_thread_loop_stop(loop);
    if (stream)
        pw_stream_destroy(stream);
    if (loop)
        pw_thread_loop_destroy(loop);
}

bool Output::enqueue(quint64 at, const float *samples, int frames) {
    pw_thread_loop_lock(loop);
    auto played = end ? end : ticks();
    bool ok = bl_enqueue(ring.data(), ring.size(), played, at, samples, 2 * frames);
    if (ok) {
        if (spans && filled[spans - 1].end >= at)
            filled[spans - 1].end = std::max(filled[spans - 1].end, at + frames);
        else if (spans < filled.size())
            filled[spans++] = {std::max(played, at), at + frames};
    }
    pw_thread_loop_unlock(loop);
    return ok;
}

void Output::write() {
    auto *buf = pw_stream_dequeue_buffer(stream);
    if (!buf)
        return;
    auto &data = buf->buffer->datas[0];
    const auto now = ticks();
    const quint64 at = bl_device(end, now);
    if (bl_realign(ring.data(), ring.size(), end, at)) {
        spans = 0;
        emit interrupted();
    }
    pw_time timing{};
    if (pw_stream_get_time_n(stream, &timing, sizeof timing) == 0 && timing.rate.denom)
        latency = std::clamp((timing.queued + timing.buffered) / 48000.0 +
                                 double(timing.delay) * timing.rate.num / timing.rate.denom,
                             0.0, 1.0);
    constexpr int stride = sizeof(float) * 2;
    auto frames = std::min<quint64>(data.maxsize / stride, buf->requested ? buf->requested : 512);
    if (!data.data)
        frames = 0;
    if (frames)
        bl_render(ring.data(), ring.size(), at, gain.load(), static_cast<float *>(data.data), 2 * frames);
    data.chunk->offset = 0;
    data.chunk->stride = stride;
    data.chunk->size = frames * stride;
    buf->size = frames;
    end = at + frames;
    if (pw_stream_queue_buffer(stream, buf) < 0) {
        emit failed();
        return;
    }
    rendered += frames;
    while (spans && filled[0].begin < end) {
        auto first = std::max(filled[0].begin, at);
        auto last = std::min(filled[0].end, end);
        if (last > first)
            delivered += last - first;
        if (filled[0].end > end) {
            filled[0].begin = end;
            break;
        }
        std::move(filled.begin() + 1, filled.begin() + spans, filled.begin());
        --spans;
    }
}
