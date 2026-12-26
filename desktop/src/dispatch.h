#pragma once
#include "radio.h"
#include <glib.h>
#include <functional>
#include <string>
#include <vector>
#include <utility>

using Text = std::string;
inline const uint8_t *bytes(const Text &s) { return reinterpret_cast<const uint8_t *>(s.data()); }
inline Text text(const uint8_t *s, size_t n) { return n ? Text(reinterpret_cast<const char *>(s), n) : Text(); }

void event(uint64_t owner, unsigned kind, unsigned value = 0, int code = 0,
           const Text &data = {}, const Text &password = {}, double number = 0);

struct Runtime {
    uint64_t id;
    Runtime(const char *file, const char *capture, GSourceFunc receive = nullptr);
    Runtime(const Runtime &) = delete;
    ~Runtime() { bl_runtime_close(id); }
};
