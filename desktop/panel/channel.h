#pragma once
#include <cstddef>
#include <cstdint>

// Private to two invocations of the same executable. Commands travel as
// indivisible Unix socket packets. Only the window requests data, one item
// at a time; the backend may reuse the mapping on the next request.
namespace panel {
constexpr int socketFd = 3, dataFd = 4;
constexpr size_t snapshotLimit = 1 << 20, dataLimit = 2 << 20;
int render(const char *capture);
}
