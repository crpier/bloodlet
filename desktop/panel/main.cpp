#include "channel.h"
#include "media.h"
#include <cstdio>

int main(int argc, char **argv) {
    const Text arg = argc > 1 ? argv[1] : "";
    if (arg == "--panel" && argc == 3) return panel::render(argv[2]);
    const bool demo = arg == "--preview", guest = arg == "--server";
    if (argc > 3 || (argc > 1 && !demo && !guest) || (guest && argc != 3)) {
        fputs("Usage: bloodlet [--preview [output.png] | --server ORIGIN]\n", stderr);
        return 2;
    }
    Runtime app(demo || guest ? "" : nullptr, demo && argc == 3 ? argv[2] : "");
    bl_style_start(app.id, demo);
    Media media(app.id, [&](int action) { event(app.id, 21, action); });
    if (!demo && !media.open()) return 0;
    event(app.id, demo ? 20 : guest ? 1 : 0, 0, 0, guest ? argv[2] : "");
    event(app.id, 23);
    for (;;) {
        int result = bl_runtime_next(app.id);
        if (blood_last_trap_code()) return 1;
        if (result >= 0) return result;
        g_main_context_iteration(nullptr, true);
    }
}
