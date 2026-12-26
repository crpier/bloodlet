#include <gio/gio.h>
#include "media.h"

Media::Media(uint64_t radio, std::function<void(int)> window) : radio(radio), window(std::move(window)) {}
Media::~Media() {
    bl_runtime_bus(radio, 0, 0);
    bl_bus_close(&bus);
}

// Keep C callback signatures checked against the installed GLib headers.
// Blood owns registration, dispatch, properties and change notifications.
bool Media::open() {
    static const GDBusInterfaceVTable table{
        [](GDBusConnection *, const char *, const char *, const char *, const char *name,
           GVariant *args, GDBusMethodInvocation *call, void *ctx) {
            auto &m = *static_cast<Media *>(ctx);
            const auto code = bl_bus_action(name);
            if ((code >= 1 && code <= 3) || code == 16 || code == 17)
                event(m.radio, 10, code);
            else if (code >= 4 && code <= 6)
                m.window(code - 3);
            else if (code == 7) {
                int delta;
                g_variant_get_child(args, 0, "i", &delta);
                event(m.radio, 11, 1, 0, {}, {}, delta);
            }
            g_dbus_method_invocation_return_value(call, nullptr);
        },
        [](GDBusConnection *, const char *, const char *, const char *, const char *key, GError **, void *ctx) {
            return reinterpret_cast<GVariant *>(bl_bus_property(&static_cast<Media *>(ctx)->bus, key));
        },
        [](GDBusConnection *, const char *, const char *, const char *, const char *, GVariant *v, GError **, void *ctx) {
            event(static_cast<Media *>(ctx)->radio, 11, 0, 0, {}, {}, g_variant_get_double(v));
            return 1;
        }, {}};
    GBusNameAppearedCallback announce = [](GDBusConnection *, const char *, const char *, void *ctx) {
        bl_announce(&static_cast<Media *>(ctx)->bus);
    };
    GDBusSignalCallback sleep = [](GDBusConnection *, const char *, const char *, const char *, const char *,
                                   GVariant *args, void *ctx) {
        gboolean asleep;
        g_variant_get(args, "(b)", &asleep);
        event(static_cast<Media *>(ctx)->radio, 12, asleep ? 0 : 1);
    };
    auto network = +[](GNetworkMonitor *, gboolean available, void *ctx) {
        if (available)
            event(static_cast<Media *>(ctx)->radio, 12, 2);
    };
    if (!bl_bus_open(&bus, uintptr_t(this), uintptr_t(&table), uintptr_t(announce), uintptr_t(sleep), uintptr_t(network)))
        return false;
    bl_runtime_bus(radio, uintptr_t(&bus), canRaise());
    return true;
}

extern "C" void bl_host_update(bloodlet_DesktopBus *bus, unsigned state, unsigned volume, unsigned skip,
                               const char *title, const char *artist, const char *station) {
    bl_bus_update(bus, state, volume, skip, title, artist, station);
}
