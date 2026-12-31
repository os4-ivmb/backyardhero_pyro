#pragma once

#include <stdint.h>

// Virtual Arm / Start / Manual fire switches of a switchless base (v60).
// The base holds them, so every connected device sees the same state in
// gpio_status. No Arduino dependencies: tested in
// devices/tests/test_omni_vswitch.py.
//
// The device that turns the first switch on controls all three until every
// switch is off or its link is lost. Losing it turns them all off. Any other
// device may still turn Arm off.

constexpr uint8_t VSW_ARM    = 1 << 0;
constexpr uint8_t VSW_START  = 1 << 1;
constexpr uint8_t VSW_MANUAL = 1 << 2;

// Client id of the USB host. WebSocket clients count up from 1.
constexpr uint32_t VSW_CLIENT_USB = UINT32_MAX;

class VirtualSwitches {
 public:
  uint8_t  state() const { return on; }
  uint32_t owner() const { return client; }

  // Returns nullptr when accepted, else the reason to show the operator.
  // `mayEnable` is false while the hub still uses the default password.
  const char* set(uint8_t sw, bool value, uint32_t from, bool mayEnable) {
    const bool other = client != 0 && client != from;
    if (!value) {
      if (other && sw != VSW_ARM) return "Another device controls the switches.";
      on &= ~sw;
      if (on == 0) client = 0;
      return nullptr;
    }
    if (from == 0) return "The base connection is not confirmed.";
    if (!mayEnable) return "Change the default Wi-Fi password first.";
    if (other) return "Another device controls the switches.";
    on |= sw;
    client = from;
    return nullptr;
  }

  // The controlling device is gone. True when a switch was on.
  bool clear() {
    const bool changed = on != 0;
    on = 0;
    client = 0;
    return changed;
  }

 private:
  uint8_t  on = 0;
  uint32_t client = 0;
};

// "arm" / "start" / "manual", or 0.
inline uint8_t vswitchByName(const char* s) {
  const char* const names[] = {"arm", "start", "manual"};
  for (uint8_t i = 0; i < 3; i++) {
    const char* a = s;
    const char* b = names[i];
    while (*a && *a == *b) { a++; b++; }
    if (*a == '\0' && *b == '\0') return 1 << i;
  }
  return 0;
}

// A WiFi switchless base becomes a USB base when a computer shows up before
// any device has joined the network. After the first join the choice is final.
class LateUsbHost {
 public:
  // True once, when the base should restart as a USB base.
  bool update(bool joined, bool mounted, uint32_t now) {
    if (joined) locked = true;
    if (locked || !mounted) { since = 0; return false; }
    if (since == 0) { since = now ? now : 1; return false; }
    if (now - since < STABLE_MS) return false;
    locked = true;
    return true;
  }
  static constexpr uint32_t STABLE_MS = 500;

 private:
  bool     locked = false;
  uint32_t since = 0;
};
