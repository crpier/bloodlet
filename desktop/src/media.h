#pragma once
#include "dispatch.h"
#include <functional>

class Media final {
  public:
    Media(uint64_t radio, std::function<void(int)> window);
    ~Media();
    bool open();
    bool canRaise() const { return bus.owned && bus.root; }
  private:
    bloodlet_DesktopBus bus{};
    uint64_t radio;
    std::function<void(int)> window;
};
