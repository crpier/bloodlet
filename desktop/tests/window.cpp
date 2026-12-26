// Stand in for only the graphical event loop. The app still starts and
// reaps real window processes, serving the same requests as the Blood UI.
#include "dispatch.h"
#include <iostream>
#include <poll.h>
#include <unistd.h>

extern "C" int32_t bl_panel_update(uint32_t, uint32_t, uint8_t *, size_t);
extern "C" int32_t bl_panel_window();
extern "C" int32_t bl_panel_cover(const uint8_t *, size_t, uint8_t *, size_t);
extern "C" void bl_panel_account(uint32_t, const uint8_t *, size_t, const uint8_t *, size_t, uint32_t);

extern "C" int32_t bl_panel(const uint8_t *, size_t) {
    if (!freopen("commands", "r", stdin)) return -1;
    std::vector<uint8_t> buffer(1048576);
    auto update = [&](unsigned action = 100, unsigned value = 0) {
        return bl_panel_update(action, value, buffer.data(), buffer.size());
    };
    Text view;
    std::cout << getpid() << std::endl;
    while (true) {
        int size = update();
        if (bl_panel_window() == 3) return 1;
        if (size < 0) return -1;
        if (size > 0) view = text(buffer.data(), size);
        pollfd input{STDIN_FILENO, POLLIN, 0};
        if (poll(&input, 1, 10) <= 0) continue;
        Text cmd;
        if (!std::getline(std::cin, cmd)) return -1;
        if (cmd == "hide") { update(101); continue; }
        if (cmd == "close") return 1;
        if (cmd == "login") {
            const Text user = "guest", password = "test";
            bl_panel_account(2, bytes(user), user.size(), bytes(password), password.size(), 0);
        }
        if (cmd == "volume") update(14, 38);
        if (cmd[0] == '/') {
            std::cout << bl_panel_cover(bytes(cmd), cmd.size(), buffer.data(), buffer.size()) << std::endl;
        } else std::cout << view << std::endl;
    }
}
