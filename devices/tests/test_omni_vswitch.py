"""The virtual switches and link choice of a switchless base: the rules in
byh_omni/omni_vswitch.h, then the `vsw` command and gpio_status code that uses
them. No hardware needed."""
from pathlib import Path
import subprocess
import tempfile
import unittest

from test_dongle_queue import block, function, run

HEADER = Path(__file__).resolve().parents[1] / "byh_omni" / "omni_vswitch.h"

CODE = r"""
#undef NDEBUG
#include <cassert>
#include <cstring>

int main() {
  assert(vswitchByName("arm") == VSW_ARM && vswitchByName("start") == VSW_START);
  assert(vswitchByName("manual") == VSW_MANUAL);
  assert(!vswitchByName("") && !vswitchByName("ar") && !vswitchByName("arms"));

  VirtualSwitches v;
  const uint32_t phone = 1, laptop = 2;
  // The default password blocks turning on, never turning off.
  assert(strstr(v.set(VSW_ARM, true, phone, false), "password") && !v.state() && !v.owner());
  assert(!v.set(VSW_ARM, false, phone, false));
  assert(v.set(VSW_ARM, true, 0, true));               // no known sender

  assert(!v.set(VSW_ARM, true, phone, true) && v.owner() == phone);
  assert(!v.set(VSW_START, true, phone, true));
  // A second device can't turn anything on, or anything but Arm off.
  assert(v.set(VSW_MANUAL, true, laptop, true) && v.set(VSW_START, false, laptop, true));
  assert(v.set(VSW_ARM, true, laptop, true));
  assert(v.state() == (VSW_ARM | VSW_START) && v.owner() == phone);
  assert(!v.set(VSW_ARM, false, laptop, false) && v.state() == VSW_START && v.owner() == phone);
  // Control is free again once everything is off.
  assert(!v.set(VSW_START, false, phone, true) && v.owner() == 0);
  assert(!v.set(VSW_MANUAL, true, laptop, true) && v.owner() == laptop);

  // Losing the controlling device turns everything off, once.
  assert(v.clear() && !v.state() && !v.owner() && !v.clear());
  assert(!v.set(VSW_ARM, true, VSW_CLIENT_USB, true) && v.owner() == VSW_CLIENT_USB);

  { LateUsbHost h;                                       // nobody joined: switch, once
    assert(!h.update(false, false, 0) && !h.update(false, true, 0));
    assert(!h.update(false, true, 400) && h.update(false, true, 600));
    assert(!h.update(false, true, 5000)); }
  { LateUsbHost h;                                       // must stay mounted
    h.update(false, true, 100); h.update(false, false, 300);
    assert(!h.update(false, true, 700) && !h.update(false, true, 1100)); }
  { LateUsbHost h;                                       // first join is final
    h.update(true, false, 0); h.update(false, true, 100);
    assert(!h.update(false, true, 9000)); }
}
"""

# Enough of ArduinoJson to read back what was sent, as "key" or "outer.key".
STUBS = r"""
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <map>
#include <string>
#include <vector>
#include "omni_vswitch.h"
#define F(x) x
#define RTC_NOINIT_ATTR
#define HOST_INPUT_POLL_MS 10
#define AUX_DEBOUNCE_MS 50
enum { LOW, HIGH };
enum { CMD_HANDLED = 1, CMD_REJECTED = 3, ESP_RST_POWERON = 1, ESP_RST_SW = 3 };
using String = std::string;
using Fields = std::map<String, String>;
struct Value {
  Fields* f; String key;
  void operator=(const char* s) { (*f)[key] = s; }
  void operator=(char* s) { (*f)[key] = s; }
  template <class T> void operator=(T n) { (*f)[key] = std::to_string(n); }
  Value operator[](const char* k) { return {f, key + "." + k}; }
  template <class T> T to() { return {f, key}; }
};
struct JsonObject { Fields* f; String key; Value operator[](const char* k) { return {f, key + "." + k}; } };
struct JsonArray { template <class T> void add(T) {} };
struct JsonDocument {
  Fields f;
  Value operator[](const char* k) { return {&f, k}; }
  JsonArray createNestedArray(const char*) { return {}; }
};
template <int> using StaticJsonDocument = JsonDocument;
std::vector<Fields> sent;
bool usbReading = true;
struct {
  bool usbActive() { return usbReading; }
  size_t println(const String&) { return 1; }
  void write(char) {}
  template <class T> void print(T) {}
  template <class T> void println(T) {}
  void flush() {}
} Host, Serial;
void serializeJson(JsonDocument& d, String& out) { sent.push_back(d.f); out = "x"; }
void serializeJson(JsonDocument& d, decltype(Host)&) { sent.push_back(d.f); }
bool otaWriteJson(JsonDocument&) { return true; }
struct { bool switchlessBase = true, hubMode = true;
         uint8_t armInputIndex = 0, startInputIndex = 1, manualInputIndex = 2; } dcfg;
uint32_t tick = 1000, lastGpioCheckTime;
uint32_t millis() { return tick; }
bool mounted, awaiting, restarted;
int resetReason = ESP_RST_POWERON;
bool tud_mounted() { return mounted; }
void delay(int ms) { tick += ms; }
int esp_reset_reason() { return resetReason; }
void esp_restart() { restarted = true; }
bool otaAwaitingClient() { return awaiting; }
int lastStartStopState = -1, lastArmingState = -1, lastManFireState = -1;
bool otaActive;
uint8_t cmdResult;
uint8_t readHostInputs() { return dcfg.switchlessBase ? 0 : 0x07; }
namespace omni_hub {
uint32_t sender, watched, stations; bool alive = true, builtIn;
uint32_t activeClient() { return sender; }
bool clientAlive(uint32_t, uint32_t ms) { assert(ms == 8000); return alive; }
void watchClient(uint32_t id) { watched = id; }
bool defaultPassword() { return builtIn; }
uint32_t stationCount() { return stations; }
}
"""

DRIVER = r"""
// Sends one command and returns the reply. State, when it changed, goes first.
Fields cmd(uint32_t from, const char* args) {
  omni_hub::sender = from; sent.clear(); cmdResult = CMD_HANDLED;
  handleVirtualSwitch(args);
  omni_hub::sender = 0;
  Fields r = sent.back();
  assert(r["type"] == "vsw" && (r["ok"] == "1") == (cmdResult == CMD_HANDLED));
  return r;
}
// arm, start, manual as the host reads them (0 = on).
String levels(Fields& g) { return g["armed"] + g["start_stop"] + g["man_fire"]; }
Fields report() { sent.clear(); tick += 1001; checkGpioStatus(); assert(sent.size() == 1); return sent[0]; }

int main() {
  Fields g = report();
  assert(levels(g) == "111" && g["switchless_base"] == "1" && g["vsw.ok"] == "1" && g["vsw.by"] == "0");

  // Accepted: the new state is reported at once, before the reply.
  Fields r = cmd(7, "arm 1 tok-1");
  assert(sent.size() == 2 && levels(sent[0]) == "011" && sent[0]["vsw.by"] == "7");
  assert(r["ok"] == "1" && r["t"] == "tok-1");
  r = cmd(9, "manual 1 tok-2");
  assert(sent.size() == 1 && r["ok"] == "0" && r["t"] == "tok-2" && r["err"].find("Another") == 0);
  assert(cmd(7, "arm 2 x")["ok"] == "0" && cmd(7, "fire 1 x")["ok"] == "0" && cmd(7, "arm")["ok"] == "0");
  assert(cmd(7, "start 1 a")["ok"] == "1" && cmd(7, "manual 1 b")["ok"] == "1");
  g = report(); assert(levels(g) == "000");

  // The controlling device goes away.
  serviceVirtualSwitches(); assert(omni_hub::watched == 7 && vswitches.state());
  omni_hub::alive = false; serviceVirtualSwitches();
  sent.clear(); checkGpioStatus();
  assert(sent.size() == 1 && levels(sent[0]) == "111" && sent[0]["vsw.by"] == "0");
  omni_hub::alive = true; serviceVirtualSwitches();
  g = report(); assert(levels(g) == "111");            // coming back changes nothing

  // Default password: refused over WiFi, and reported.
  omni_hub::builtIn = true;
  assert(cmd(7, "arm 1 x")["err"].find("password") != String::npos);
  g = report(); assert(g["vsw.ok"] == "0");

  // Wired: no password needed. A host that goes away turns them off.
  dcfg.hubMode = false;
  g = report(); assert(g["vsw.ok"] == "1");
  assert(cmd(0, "arm 1 x")["ok"] == "1");
  serviceVirtualSwitches(); assert(vswitches.state() == VSW_ARM);
  usbReading = false; serviceVirtualSwitches(); assert(!vswitches.state());

  // Real switches are never overridden.
  dcfg.switchlessBase = false;
  assert(cmd(7, "arm 0 x")["ok"] == "0");
  tick += 20; g = report();
  sent.clear(); tick += 11000; checkGpioStatus(); g = sent.back();
  assert(levels(g) == "000" && !g.count("vsw.ok"));

  // Boot: a computer means wired, no computer means WiFi after the wait.
  dcfg.switchlessBase = dcfg.hubMode = true;
  tick = 0; assert(!waitForUsbHost(3500) && tick >= 3500);
  mounted = true; tick = 0; assert(waitForUsbHost(3500) && tick == 0);
  // A computer turning up late restarts it once, straight into the USB role.
  awaiting = true;
  for (int i = 0; i < 100; i++) { tick += 10; serviceLateUsbHost(); }
  assert(!restarted);                                  // unconfirmed update
  awaiting = false;
  for (int i = 0; i < 100 && !restarted; i++) { tick += 10; serviceLateUsbHost(); }
  assert(restarted);
  mounted = false; resetReason = ESP_RST_SW; tick = 0;
  assert(waitForUsbHost(3500) && tick == 0 && !waitForUsbHost(3500));
}
"""


class VirtualSwitchTests(unittest.TestCase):
    def test_rules(self):
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "test"
            subprocess.run(["c++", "-std=c++17", "-Wall", "-Wextra", "-fsanitize=address,undefined",
                            "-x", "c++", "-", "-o", binary],
                           input=f'#include "{HEADER}"\n' + CODE, text=True, check=True)
            subprocess.run([binary], check=True, timeout=20)

    def test_command_and_reports(self):
        s = (HEADER.parent / "omni_dongle.cpp").read_text()
        parts = [STUBS, block(s, "#define WIRED_BOOT_TAG", "wiredBootTag;"),
                 block(s, "static VirtualSwitches vswitches;", "#define VSW_LEASE_MS 8000"),
                 *(function(s, n) for n in (
                     "virtualInputs checkGpioStatus handleVirtualSwitch serviceVirtualSwitches "
                     "waitForUsbHost serviceLateUsbHost").split()), DRIVER]
        run("#undef NDEBUG\n" + "\n".join(parts), f"-I{HEADER.parent}", "-fsanitize=address,undefined")


if __name__ == "__main__":
    unittest.main()
