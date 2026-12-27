#include "radio.h"
#include <jni.h>
#include <string.h>

#define METHOD(ret, name) JNIEXPORT ret JNICALL Java_org_bloodlet_radio_Core_##name
#define ARGS JNIEnv *env, jobject self
#define RING (9 * 48000 * 2)

// JVM-owned direct storage for the shared ring and gesture state.
typedef struct {
    bloodlet_Delivery delivery;
    bloodlet_Writer writer;
    float frames[RING];
} Output;

static void *storage(JNIEnv *env, jobject buf, size_t size) {
    if ((*env)->GetDirectBufferCapacity(env, buf) < (jlong)size) return NULL;
    return (*env)->GetDirectBufferAddress(env, buf);
}

METHOD(jint, size)(ARGS, jint type) {
    if (type == 3) return sizeof(bloodlet_Swipe);
    return sizeof(Output);
}

METHOD(jint, swipe)(ARGS, jobject buf, jint action, jint width, jint slop, jfloat density,
                    jfloat x, jfloat y, jfloat velocity) {
    bloodlet_Swipe *s = storage(env, buf, sizeof(*s));
    return s ? bl_swipe(s, action, width, slop, density, x, y, velocity) : 0;
}

METHOD(jint, fetch)(ARGS, jbyteArray base, jbyteArray station, jbyteArray header,
                    jbyteArray args, jobject result, jobject socket, jbyteArray trace) {
    uint8_t *out = storage(env, result, 16384 + 60000);
    if (!out) return 0;
    return bl_mobile_fetch((uintptr_t)env, (uintptr_t)base, (uintptr_t)station, (uintptr_t)header,
                           (uintptr_t)socket, (uintptr_t)args, (uintptr_t)trace, out, 16384, out + 16384, 60000);
}

METHOD(jboolean, decodeReply)(ARGS, jlong handle, jobject response, jint sizes) {
    uint8_t *p = storage(env, response, 76384);
    return p && bl_mobile_decode(handle, p, 76384, sizes) > 0;
}

METHOD(jint, submit)(ARGS, jlong handle, jobject output, jlong epoch) {
    Output *o = storage(env, output, sizeof(*o));
    if (!o) return -1;
    int result = bl_mobile_submit(handle, &o->delivery, o->frames, RING, epoch);
    return blood_last_trap_code() ? -1 : result;
}

METHOD(jlong, render)(ARGS, jobject output, jfloatArray block, jlong now, jlong age, jlong position) {
    Output *o = storage(env, output, sizeof(*o));
    if (!o || (*env)->GetArrayLength(env, block) != 960) return JNI_FALSE;
    float pcm[960];
    jlong epoch = bl_device_block(&o->writer, &o->delivery, o->frames, RING, pcm, 960, now, age, position);
    if (!epoch || blood_last_trap_code()) return 0;
    (*env)->SetFloatArrayRegion(env, block, 0, 960, pcm);
    return epoch;
}

METHOD(void, ringStats)(ARGS, jobject output, jlongArray stats) {
    Output *o = storage(env, output, sizeof(*o));
    if (!o || (*env)->GetArrayLength(env, stats) < 6) return;
    const jlong values[] = {
        o->delivery.cursor, bl_buffer_depth(&o->delivery), o->writer.missing,
        o->writer.gap, o->writer.gaps, o->writer.sent
    };
    (*env)->SetLongArrayRegion(env, stats, 0, 6, values);
}
