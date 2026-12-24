#include "radio.h"
#include <jni.h>
#include <opus.h>
#include <string.h>

#define METHOD(ret, name) JNIEXPORT ret JNICALL Java_org_bloodlet_radio_Core_##name
#define ARGS JNIEnv *env, jobject self
#define RING (6 * 48000 * 2)

// JVM-owned direct storage. No native handles survive a call, and a delayed
// callback cannot dereference a freed decoder. Only the ring crosses threads.
typedef struct {
    bloodlet_Receiver clock;
    float pcm[150 * 960 * 2];
    int samples;
    _Alignas(16) unsigned char codec[];
} Decoder;

typedef struct {
    uint64_t cursor;
    float frames[RING];
} Output;

static void *storage(JNIEnv *env, jobject buf, size_t size) {
    if ((*env)->GetDirectBufferCapacity(env, buf) < (jlong)size) return NULL;
    return (*env)->GetDirectBufferAddress(env, buf);
}

static size_t decoder_size(void) { return sizeof(Decoder) + opus_decoder_get_size(2); }

METHOD(jint, size)(ARGS, jint type) {
    return type == 0 ? sizeof(bloodlet_Listener) : type == 1 ? decoder_size() : sizeof(Output);
}

METHOD(jlong, action)(ARGS, jobject buf, jint kind, jint value) {
    bloodlet_Listener *s = storage(env, buf, sizeof(*s));
    if (!s) return 0;
    if (kind == 6) { bl_listener_init(s, value, 100, 100); return 0; }
    return bl_android_action(s, kind, value);
}

METHOD(jint, retry)(ARGS, jint status, jboolean started, jint attempt, jdouble jitter) {
    return bl_android_retry(status, started, attempt, jitter);
}

METHOD(jint, probe)(ARGS, jobject buf, jlong sent, jlong arrived, jlong replied, jlong local,
                    jlong rev, jlong until) {
    Decoder *d = storage(env, buf, decoder_size());
    if (!d) return 0;
    if (!d->clock.probes) {
        bl_receiver_init(&d->clock);
        if (opus_decoder_init((OpusDecoder *)d->codec, 48000, 2) != OPUS_OK) return 0;
    }
    return bl_probe(&d->clock, sent, arrived, replied, local, rev, until);
}

METHOD(jint, request)(ARGS, jobject buf, jlong local, jlongArray out) {
    Decoder *d = storage(env, buf, decoder_size());
    if (!d || (*env)->GetArrayLength(env, out) != 4) return -1;
    uint64_t v[4] = {0};
    int delay = bl_android_request(&d->clock, local, v, 4);
    if (blood_last_trap_code()) return -1;
    if (!delay) (*env)->SetLongArrayRegion(env, out, 0, 4, (const jlong *)v);
    return delay;
}

METHOD(jboolean, decode)(ARGS, jobject buf, jlongArray cue, jbyteArray raw) {
    Decoder *d = storage(env, buf, decoder_size());
    if (!d || (*env)->GetArrayLength(env, cue) != 7) return JNI_FALSE;
    jlong c[7];
    (*env)->GetLongArrayRegion(env, cue, 0, 7, c);
    int len = (*env)->GetArrayLength(env, raw);
    if (len > 60000 || c[5] < 1 || c[5] > 150) return JNI_FALSE;
    int action = bl_cue(&d->clock, c[0], c[1], c[2], c[3], c[4], c[5], c[6], len);
    if (!action) return JNI_FALSE;
    OpusDecoder *opus = (OpusDecoder *)d->codec;
    if (action == 2) opus_decoder_ctl(opus, OPUS_RESET_STATE);
    jbyte *data = (*env)->GetByteArrayElements(env, raw, NULL);
    if (!data) return JNI_FALSE;
    int i = 0;
    for (; i < c[5]; ++i) {
        if (opus_decode_float(opus, (unsigned char *)data + 400 * i, 400,
                              d->pcm + 1920 * i, 960, 0) != 960) break;
    }
    (*env)->ReleaseByteArrayElements(env, raw, data, JNI_ABORT);
    d->samples = i * 1920;
    return i == c[5];
}

METHOD(jint, submit)(ARGS, jobject buf, jobject output, jlong epoch) {
    Decoder *d = storage(env, buf, decoder_size());
    Output *o = storage(env, output, sizeof(*o));
    if (!d || !o) return -1;
    int result = bl_android_submit(&d->clock, o->frames, RING, d->pcm, d->samples, o->cursor, epoch);
    return blood_last_trap_code() ? -1 : result;
}

METHOD(jboolean, render)(ARGS, jobject output, jfloatArray block) {
    Output *o = storage(env, output, sizeof(*o));
    if (!o || (*env)->GetArrayLength(env, block) != 960) return JNI_FALSE;
    float pcm[960];
    o->cursor = bl_android_render(o->frames, RING, o->cursor, pcm, 960);
    if (blood_last_trap_code()) return JNI_FALSE;
    (*env)->SetFloatArrayRegion(env, block, 0, 960, pcm);
    return JNI_TRUE;
}

METHOD(jboolean, drop)(ARGS, jboolean on, jdouble ms, jdouble from, jdoubleArray out) {
    if ((*env)->GetArrayLength(env, out) != 37) return JNI_FALSE;
    double v[37] = {0};
    int more = bl_drop(on, ms, from, 1, v, 37);
    (*env)->SetDoubleArrayRegion(env, out, 0, 37, v);
    return more;
}

METHOD(jint, wave)(ARGS, jbyteArray levels, jint width, jint height, jlong tick, jlong start,
                   jlong end, jdoubleArray out) {
    jbyte raw[144];
    double bins[144], v[578] = {0};
    if ((*env)->GetArrayLength(env, out) != 578) return 0;
    int n = (*env)->GetArrayLength(env, levels);
    if (n > 144) n = 144;
    (*env)->GetByteArrayRegion(env, levels, 0, n, raw);
    for (int i = 0; i < n; ++i) bins[i] = (unsigned char)raw[i];
    int count = bl_waveform(bins, n, width, height, bl_android_position(tick, start, end), v, 578);
    (*env)->SetDoubleArrayRegion(env, out, 0, 2 + count * 4, v);
    return count;
}
