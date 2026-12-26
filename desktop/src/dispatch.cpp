#include "dispatch.h"

#include <gio/gio.h>
#include "../../brp/channel.h"
#include "../panel/channel.h"
#include <glib-unix.h>

namespace {
void work(void *data, void *) {
    const auto job = uintptr_t(data), producer = bl_job_bind(job);
    auto *ctx = reinterpret_cast<void *>(producer);
    BloodletChannel channel{ctx, [](void *p, double offset, uint64_t rev, uint64_t until, const uint8_t *id, size_t n) {
        return bl_job_pulse(uintptr_t(p), offset, rev, until, id, n);
    }};
    BloodletSink sink{ctx, [](void *p, const uint8_t *bytes, size_t n) {
        return bl_job_push(uintptr_t(p), bytes, n);
    }};
    bl_job_run(job, uintptr_t(&sink), uintptr_t(&channel), producer);
    if (blood_last_trap_code()) g_error("Worker trap: %s", blood_last_trap_msg());
}
}

Runtime::Runtime(const char *file, const char *capture, GSourceFunc receive) {
    if (!receive) receive = [](void *r) {
        int result = bl_job_done(uintptr_t(r));
        if (blood_last_trap_code()) g_error("Delivery trap: %s", blood_last_trap_msg());
        return result;
    };
    GSourceFunc timer = [](void *p) { return bl_alarm(uintptr_t(p)); };
    GDestroyNotify release = [](void *p) { bl_alarm_free(uintptr_t(p)); };
    GUnixFDSourceFunc panel = [](int fd, GIOCondition mask, void *p) {
        return bl_panel_input(fd, mask, uintptr_t(p));
    };
    GChildWatchFunc child = [](int pid, int status, void *p) { bl_child_exit(pid, status, uintptr_t(p)); };
    auto changed = +[](GFileMonitor *, GFile *, GFile *, GFileMonitorEvent, void *p) { bl_style_changed(uintptr_t(p)); };
    GUnixFDSourceFunc config = [](int, GIOCondition, void *p) { return bl_style_input(uintptr_t(p)); };
    GAsyncReadyCallback radius = [](GObject *obj, GAsyncResult *r, void *p) {
        g_autofree char *data = nullptr;
        auto *query = G_SUBPROCESS(obj);
        bool ok = g_subprocess_communicate_utf8_finish(query, r, &data, nullptr, nullptr);
        bl_style_radius(uintptr_t(p), uintptr_t(query), data, ok && g_subprocess_get_successful(query));
    };
    bloodlet_Callbacks hooks{uintptr_t(work), uintptr_t(receive), uintptr_t(g_str_hash), uintptr_t(g_str_equal),
        uintptr_t(timer), uintptr_t(release), uintptr_t(panel), uintptr_t(child),
        uintptr_t(changed), uintptr_t(config), uintptr_t(radius)};
    id = bl_runtime_new(&hooks, file, capture);
    if (!id) g_error("Could not initialize Bloodlet");
}

void event(uint64_t owner, unsigned kind, unsigned value, int code, const Text &data, const Text &password, double number) {
    bl_runtime_event(owner, kind, value, code, bytes(data), data.size(), bytes(password), password.size(), number);
    if (blood_last_trap_code()) g_error("Listener trap: %s", blood_last_trap_msg());
}

extern "C" void bl_host_warn(const char *message) { g_warning("%s", message); }
extern "C" uint64_t bl_host_query() {
    auto flags = GSubprocessFlags(G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_SILENCE);
    return uintptr_t(g_subprocess_new(flags, nullptr, "hyprctl", "-j", "getoption", "decoration:rounding", nullptr));
}
extern "C" int bl_host_spawn(int socket, int memory, const char *capture) {
    const char *argv[]{"/proc/self/exe", "--panel", capture, nullptr};
    const int from[]{socket, memory}, to[]{panel::socketFd, panel::dataFd};
    GPid pid = 0;
    return g_spawn_async_with_pipes_and_fds(nullptr, argv, nullptr, G_SPAWN_DO_NOT_REAP_CHILD,
        nullptr, nullptr, -1, -1, -1, from, to, 2, &pid, nullptr, nullptr, nullptr, nullptr) ? pid : 0;
}
