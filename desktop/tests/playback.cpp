// A line-oriented driver for desktop.py. Exercise the real event loop,
// request owners and Blood window snapshots without requiring a display.
#include "media.h"
#include <set>
#include <iostream>
#include <sstream>
#include <fstream>
#include <poll.h>
#include <unistd.h>

namespace {
Text line() {
    pollfd input{STDIN_FILENO, POLLIN, 0};
    while (true) {
        const auto until = g_get_monotonic_time() + 4000;
        while (g_main_context_iteration(nullptr, false) && g_get_monotonic_time() < until) {}
        int ready = poll(&input, 1, 5);
        if (ready < 0 && errno == EINTR) continue;
        if (ready != 0) break;
    }
    Text request;
    std::getline(std::cin, request);
    return request;
}

Text result;
int ended = -1;
int receive(void *p) {
    std::vector<uint8_t> body(524288);
    int n = bl_test_receive(uintptr_t(p), body.data(), body.size());
    if (blood_last_trap_code()) std::abort();
    if (n < 0) ended = -n - 1;
    if (n > 0) result += text(body.data(), n);
    return 0;
}

void network(const Text &origin) {
    Runtime app("", "", receive);
    while (true) {
        auto cmd = line();
        if (cmd.empty()) break;
        if (cmd == "status") {
            int64_t v[7];
            bl_test_status(app.id, v, 7);
            std::cout << ended << " " << v[3] << " " << 1+v[4] << " " << result;
        } else if (cmd == "read" || cmd == "next" || cmd == "control")
            std::cout << bl_test_request(app.id, origin.c_str(), cmd.c_str());
        else if (cmd == "events" || cmd == "cancel" || cmd == "art")
            bl_test_request(app.id, origin.c_str(), cmd.c_str());
        else std::cout << result;
        std::cout << std::endl;
    }
}

void audio(const Text &origin, const Text &station, bool brp) {
    Runtime app("", "");
    bl_test_audio(app.id, origin.c_str(), line().c_str(), station.c_str(), brp);
    std::cout << "started" << std::endl;
    while (!line().empty()) {
        int64_t v[9];
        bl_test_status(app.id, v, 9);
        std::cout << "[" << v[0] << "," << v[1] << "," << v[7] << "," << v[8] << "," << v[2] << "]" << std::endl;
    }
}

void player(bool bus) {
    Runtime app("listener.ini", "");
    const auto radio = app.id;
    int window = 0;
    Media media(radio, [&](int request) { window = request; });
    if (bus && !media.open()) std::abort();
    bl_style_start(radio, false);
    std::vector<uint8_t> buffer(1048576);
    while (true) {
        auto input = line();
        if (input.empty()) return;
        std::istringstream args(input);
        Text cmd, value;
        args >> cmd;
        std::getline(args >> std::ws, value);
        if (cmd == "demo") event(radio, 20);
        if (cmd == "origin") {
            int n = bl_test_origin(bytes(value), value.size(), buffer.data(), buffer.size());
            std::cout << text(buffer.data(), n) << std::endl;
            continue;
        }
        if (cmd == "connect") event(radio, 1, 0, 0, value);
        if (cmd == "login" || cmd == "remember") {
            auto pos = value.find(' ');
            event(radio, 2, cmd == "remember", 0, value.substr(0, pos), value.substr(pos + 1));
        }
        if (cmd == "account") event(radio, std::stoi(value));
        if (cmd == "manage") {
            const auto split = value.find(' ');
            const auto origin = split == Text::npos ? Text{} : value.substr(split + 1);
            bl_test_manage(radio, std::stoi(value), bytes(origin), origin.size());
        }
        if (cmd == "restore") event(radio, 0);
        if (cmd == "sleep") event(radio, 12, !std::stoi(value));
        if (cmd == "online") event(radio, 12, 2);
        if (cmd == "volume") event(radio, 11, 0, 0, {}, {}, std::stod(value));
        if (cmd == "scroll") event(radio, 11, 1, 0, {}, {}, std::stod(value));
        if (cmd == "transport") {
            unsigned action = 0, handle = 0;
            std::istringstream(value) >> action >> handle;
            event(radio, 10, action, handle);
        }
        if (cmd == "artwork") event(radio, 13, value == "on");
        if (cmd == "cover") {
            std::cout << bl_test_view(radio, value.c_str(), buffer.data(), buffer.size()) << std::endl;
            continue;
        }
        if (cmd == "image") {
            std::ifstream file(value, std::ios::binary);
            Text data(std::istreambuf_iterator<char>(file), {});
            bool ok = bl_decode_cover(bytes(data), data.size(), buffer.data(), buffer.size());
            std::cout << "[" << ok << "," << int(buffer[0]) << "," << int(buffer[1]) << ","
                      << int(buffer[2]) << "," << int(buffer[3]) << "]" << std::endl;
            continue;
        }
        if (cmd == "forms") {
            std::set<Text> forms{"other"};
            for (int i = 0; i <= 1001; ++i) {
                int n = bl_plural(bytes(value), value.size(), i == 1001 ? 1000000 : i, buffer.data(), buffer.size());
                if (n > 0) forms.insert(text(buffer.data(), n));
            }
            for (auto &form : forms) std::cout << form << ' ';
            std::cout << std::endl;
            continue;
        }
        int64_t v[7];
        bl_test_status(radio, v, 7);
        int n = bl_test_view(radio, "", buffer.data(), buffer.size());
        if (n <= 0 || blood_last_trap_code()) std::abort();
        std::cout << "{\"window\":" << window << ",\"live\":" << v[5] << ",\"brp\":" << v[6]
                  << ",\"view\":" << text(buffer.data(), n) << "}" << std::endl;
    }
}
}

int main(int argc, char **argv) {
    if (argc == 3 && Text(argv[1]) == "network") network(argv[2]);
    else if (argc == 5 && Text(argv[1]) == "audio") audio(argv[2], argv[3], Text(argv[4]) == "brp");
    else player(argc > 1 && Text(argv[1]) == "bus");
}
