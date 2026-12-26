#include <jni.h>
#include <stdint.h>
#include <time.h>
#include "radio.h"

uint32_t bl_panel_local_time(uint64_t tick) {
    time_t when = (time_t)(tick / 48000);
    struct tm local;
    if (!localtime_r(&when, &local)) return 1440;
    return (uint32_t)(local.tm_hour * 60 + local.tm_min);
}

extern int32_t blood_android_register_view(uint64_t);
static JavaVM *vm;
static bloodlet_PanelMethods methods;

int32_t bl_panel_register(uint64_t address) {
    vm = (JavaVM *)(uintptr_t)address;
    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK)
        return JNI_ERR;
    if (!bl_bind_panel((uintptr_t)env, &methods)) return JNI_ERR;
    return blood_android_register_view(address);
}

// Called only on BloodView's Java-owned render thread.
void bl_panel_action(int32_t generation, int32_t code, int32_t value,
                     const uint8_t *field, uint64_t size, const uint8_t *password, uint64_t n) {
    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK)
        bl_notify_panel((uintptr_t)env, &methods, generation, code, value, field, size, password, n);
}
