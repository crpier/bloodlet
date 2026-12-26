#include "channel.h"
#include "dispatch.h"
#include <png.h>
#include <turbojpeg.h>
#include <ctime>
#include <cstdio>
#include <cstring>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#include <signal.h>

extern "C" int32_t bl_panel(const uint8_t *, size_t);

// Keep the direct image bindings in sync with the installed headers.
static_assert(sizeof(png_image) == 104 && offsetof(png_image, version) == 8 && offsetof(png_image, width) == 12 &&
              offsetof(png_image, height) == 16 && offsetof(png_image, format) == 20);
static_assert(PNG_IMAGE_VERSION == 1 && PNG_FORMAT_RGBA == 3 && TJINIT_DECOMPRESS == 1 && TJPF_RGBA == 7);
static_assert(TJPARAM_MAXPIXELS == 24 && TJPARAM_MAXMEMORY == 23 && TJPARAM_JPEGWIDTH == 5 && TJPARAM_JPEGHEIGHT == 6);

namespace panel {
static bloodlet_PanelClient client{};

int render(const char *capture) {
    struct stat info{};
    if (fstat(dataFd, &info) || info.st_size != dataLimit ||
        prctl(PR_SET_PDEATHSIG, SIGTERM) || getppid() == 1) return 1;
    auto *data = static_cast<uint8_t *>(mmap(nullptr, dataLimit, PROT_READ, MAP_SHARED, dataFd, 0));
    close(dataFd);
    if (data == MAP_FAILED) return 1;
    client.data = uintptr_t(data);
    const auto result = bl_panel(reinterpret_cast<const uint8_t *>(capture), strlen(capture));
    munmap(const_cast<uint8_t *>(data), dataLimit);
    if (result == 1) return 0; // Close, Q, or parent shutdown
    fprintf(stderr, "Blood window failed: %d\n", result);
    return 1;
}

extern "C" uint64_t bl_panel_tick() { return std::exchange(client.tick, 0); }

extern "C" uint32_t bl_panel_local_time(uint64_t value) {
    const time_t seconds = value / 48000;
    tm local{};
    return localtime_r(&seconds, &local) ? local.tm_hour * 60 + local.tm_min : 1440;
}

extern "C" int32_t bl_panel_window() { return client.window == 3 ? 3 : std::exchange(client.window, 0); }

extern "C" void bl_panel_account(uint32_t action, const uint8_t *field, size_t length,
                                 const uint8_t *password, size_t size, uint32_t remember) {
    bl_client_account(&client, action, field, length, password, size, remember);
}

extern "C" int32_t bl_panel_cover(const uint8_t *key, size_t length, uint8_t *rgba, size_t capacity) {
    const auto size = bl_client_cover(&client, key, length);
    if (size <= 0) return size;
    return bl_decode_cover(reinterpret_cast<const uint8_t *>(client.data), size, rgba, capacity) ? 1 : -1;
}

extern "C" int32_t bl_panel_update(uint32_t action, uint32_t value, uint8_t *out, size_t capacity) {
    return bl_client_update(&client, action, value, out, capacity);
}
}
