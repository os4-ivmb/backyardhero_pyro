"""Run Omni boot and input code on simulated GPIOs, without a connected board."""
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

OMNI = Path(__file__).resolve().parents[1] / "byh_omni"


def handler(source, name):
    start = re.search(r"^(?:static )?(?:void|bool|int|uint8_t|const char\*|OmniBoardSense) " + name + r"\(",
                      source, re.M).start()
    return source[start:source.index("\n}", start) + 2]


class OmniPinTests(unittest.TestCase):
    def test_boot_and_inputs(self):
        sketch = (OMNI / "byh_omni.ino").read_text()
        dongle = (OMNI / "omni_dongle.cpp").read_text()
        constants = re.findall(r"^#define (?:SHIFT_\w+|LEGACY_BOARD_VERSION|HOST_IN_HUB_INDEX|RX_CAP_\w+|BOARD_TYPE\w*) .+",
                               sketch, re.M)
        config = sketch[sketch.index("struct ReceiverConfigResponseMessage {"):sketch.index("// v37 OTA_DATA2 (SX1280): firmware bytes")]
        roles = sketch[sketch.index("enum OmniRole"):sketch.index("OmniRole omniRole =")]
        functions = ("isDmxReceiver isReceiverRole loadIdentityFromNVS myShiftOut setCueOutputsEnabled "
                     "validPosition buildConfigResponse writeOutputShiftRegister setupBoardPins "
                     "readBoardSense setBoardCount selectBootRole latchShiftRegister readInputShiftRegister")
        code = "\n".join([STUBS, *constants, roles, "OmniRole omniRole;", config,
                         *(handler(sketch, n) for n in functions.split()),
                         "namespace omni_dongle {", handler(dongle, "readHostInputs"), "}",
                         handler(dongle, "boardSenseHint"),
                         handler(dongle, "addBoardSense"), TEST])
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "Arduino.h").write_text(ARDUINO)
            (Path(tmp) / "Adafruit_NeoPixel.h").write_text("class Adafruit_NeoPixel;\n")
            exe = Path(tmp) / "test"
            subprocess.run(["c++", "-std=c++17", "-I", tmp, "-I", OMNI, OMNI / "omni_hw.cpp",
                            "-x", "c++", "-", "-o", exe], input=code, text=True, check=True)
            subprocess.run([exe], check=True, timeout=5)


ARDUINO = r"""
#pragma once
#include <cstdint>
#include <cstring>
enum { LOW, HIGH, INPUT, OUTPUT, INPUT_PULLUP, MSBFIRST, LSBFIRST };
void pinMode(int, int);
void digitalWrite(int, int);
int digitalRead(int);
inline void delay(int) {}
inline void delayMicroseconds(int) {}
inline unsigned millis() { return 0; }
"""

STUBS = r"""
#include "omni_hw.h"
#include "control_cues.h"
ControlCues controlCues;
#include "omni_dongle.h"
#include "omni_proto_ext.h"
#include "omni_version.h"
#include <cassert>
#include <initializer_list>
#include <map>
#include <string>
#include <variant>

OmniDongleConfig dcfg{};
using JsonDocument = std::map<std::string, std::variant<int, bool, const char*>>;

uint8_t boardVersion, radioOverride;
uint16_t NODE_ID;
char RECEIVER_IDENT[16];
bool isProvisioned, radioProbeRan, radioProbeFound;
OmniRadioKind radioKind;
bool isSx() { return radioKind == OMNI_RADIO_SX1280; }
int NUM_BOARDS = 1, NUM_LEDS = 8;
bool targetFiring[128];
uint8_t detectedBoards;
constexpr int RECEIVER_CONFIG_RESPONSE = 19;
int rfChannel, rfSystemId, fireDurationMs;
namespace omni_sx { int effectiveChannel(int ch) { return ch; } }
int txPowerAppliedDbm() { return 0; }
int rfRxGainNow() { return 0; }
bool noBoardsDetected = false;
constexpr int RECEIVER_USES_V1_CUES = 0;
#define DBG_PRINTLN(x) ((void)0)
enum { IDENTITY_NS, IDENTITY_KEY_ID16, IDENTITY_KEY_ID, CONFIG_KEY_BOARD_VERSION,
       IDENTITY_KEY_IDENT };
struct {
  int board, node;
  void begin(int, bool) {}
  void end() {}
  int getUShort(int, int) { return node; }
  int getUChar(int key, int) { return key == CONFIG_KEY_BOARD_VERSION ? board : 0; }
  int getString(int, char*, size_t) { return 0; }
} identityPrefs;

struct Gpio {
  int mode[48], writes[48], value[48], calls, misoBit, inputPin, reads, led;
  int clocks, latched;
  uint8_t chain[12];
  bool sx;
} pins;
void pinMode(int pin, int mode) {
  assert(pin >= 0 && pin < 48);
  pins.mode[pin] = mode;
  ++pins.calls;
}
void digitalWrite(int pin, int level) {
  assert(pin >= 0 && pin < 48);
  if (pin == SHIFT_OUT_CLOCK && level && !pins.value[pin]) {
    ++pins.clocks;
    for (int i = 11; i > 0; --i)
      pins.chain[i] = (pins.chain[i] << 1) | (pins.chain[i-1] >> 7);
    pins.chain[0] = (pins.chain[0] << 1) | pins.value[SHIFT_OUT_DATA];
  }
  if (pin == SHIFT_OUT_LATCH && level) pins.latched = pins.clocks;
  ++pins.writes[pin];
  pins.value[pin] = level;
  ++pins.calls;
}
uint8_t inputByte = 0xa5;
int digitalRead(int pin) {
  if (pin == 38) return LOW;  // legacy BUSY
  if (pin == 36) {
    // Four command bytes, then the SX version or a pulled-up MISO.
    int bit = pins.misoBit++;
    return pins.sx ? ("....SX1280  "[bit / 8] >> (7 - bit % 8)) & 1 : HIGH;
  }
  assert(pin == pins.inputPin && pins.mode[pin] == INPUT);
  return (inputByte >> (7 - pins.reads++ % 8)) & 1;
}
int sample = -1, sampleCount = 0, firstSample = -1;
int analogRead(int pin) {
  assert(pin == BOARD_CT_PIN);
  ++sampleCount;
  if (sampleCount == 1 && firstSample >= 0) return firstSample;
  return sample < 0 ? pin * 100 : sample;
}
struct { void setPin(int pin) { pins.led = pin; } } statusStrip;
"""

TEST = r"""
void boot(int board, int override, bool sx = false, int node = 0) {
  omniRole = OMNI_ROLE_RECEIVER;
  pins = {};
  pins.sx = sx;
  identityPrefs = {board, node};
  radioOverride = override;
  loadIdentityFromNVS();
  setupBoardPins();
}
void checkInputs(int pin) {
  pins.inputPin = pin;
  uint8_t data = 0;
  readInputShiftRegister(&data, 1);
  assert(data == 0xa5 && pins.reads == 8);
  assert(omni_dongle::readHostInputs() == 0xa5 && pins.reads == 16);

  // Same boot decision even as the diagnostic reading changes. No extra
  // switch reads or writes, and no second ADC conversion to derive the hint.
  dcfg.boardCountAdcBoot = 7420;
  int calls = pins.calls;
  for (const auto& [raw, hint] : std::map<int, const char*>{
         {0, "grounded"}, {64, "grounded"}, {65, "unknown"}, {6999, "unknown"},
         {7000, "open_or_promoter"}, {7420, "open_or_promoter"},
         {8191, "open_or_promoter"}, {8192, "unknown"}}) {
    sample = raw;
    sampleCount = 0;
    JsonDocument doc;
    addBoardSense(doc);
    assert(sampleCount == 1 && pins.calls == calls && pins.reads == 16);
    assert(std::get<int>(doc.at("bcadc_boot")) == 7420);
    assert(std::get<int>(doc.at("bcadc")) == raw);
    assert(!std::get<bool>(doc.at("switchless_base")));
    assert(!strcmp(std::get<const char*>(doc.at("board_sense_hint")), hint));
  }
  sample = -1;
}

void checkRole(int rev, int raw, int first, uint8_t inputs, OmniRole expected, int boards = -1) {
  boot(rev, 1);
  inputByte = inputs;
  pins.inputPin = SHIFT_IN_DATA;
  sample = raw;
  firstSample = first;
  sampleCount = 0;
  dcfg = {};
  memset(pins.chain, 0xff, sizeof(pins.chain));
  assert(!pins.clocks);
  const auto sense = readBoardSense();
  assert(sampleCount == 8);
  uint8_t reported = 0xff;
  selectBootRole(sense, reported);
  assert(omniRole == expected);
  bool usesHeader = expected == OMNI_ROLE_DONGLE || expected == OMNI_ROLE_HUB_DONGLE;
  assert(pins.reads == (usesHeader ? 8 : 0));
  assert(reported == (usesHeader ? inputs : 0));
  assert(pins.value[SHIFT_OUT_OE] == (rev >= 8 ? usesHeader : !usesHeader));
  assert(isReceiverRole() == (expected == OMNI_ROLE_RECEIVER || expected == OMNI_ROLE_DMX_RECEIVER));
  ReceiverConfigResponseMessage cfg{};
  buildConfigResponse(&cfg);
  assert(sizeof(cfg) == 17 && cfg.numBoards == (boards > 0 ? boards : 0));
  assert(cfg.cuesAvailable == (boards > 8 ? 64 : boards > 0 ? 8 * boards : 0));
  assert(cfg.noBoardsDetected == (boards <= 0));
  if (expected == OMNI_ROLE_DMX_RECEIVER) {
    assert(noBoardsDetected && !detectedBoards && !pins.clocks && pins.value[SHIFT_OUT_CLOCK] == LOW);
    uint8_t inputs[3] = {1, 2, 3};
    int calls = pins.calls;
    setCueOutputsEnabled(true);
    writeOutputShiftRegister(inputs, 3);
    readInputShiftRegister(inputs, 3);
    assert(!inputs[0] && !inputs[1] && !inputs[2]);
    assert(calls == pins.calls && !pins.reads);
    setCueOutputsEnabled(false);
    assert(pins.calls == calls + 1 && pins.value[SHIFT_OUT_OE] == (rev < 8));
  }
  if (expected == OMNI_ROLE_RECEIVER) {
    const int usable = boards > 8 ? 8 : boards;
    assert(detectedBoards == boards);
    assert((noBoardsDetected ? 0 : NUM_BOARDS) == usable);
    assert(NUM_LEDS == (usable ? 8 * usable : 8));
    for (int pos = 0; pos < 128; ++pos) assert(validPosition(pos) == (pos < usable * 8));
  }
  if (usesHeader || boards > 0) {
    assert(pins.latched == 96);
    for (auto b : pins.chain) assert(!b);
  } else assert(!pins.clocks);
  if (expected == OMNI_ROLE_SWITCHLESS_BASE) {
    dcfg.switchlessBase = true;
    dcfg.boardCountAdcBoot = sense.average;
    int calls = pins.calls;
    assert(omni_dongle::readHostInputs() == 0 && pins.calls == calls && !pins.reads);
    sample = 8191; // unplug after boot, never switch modes from telemetry
    JsonDocument doc;
    addBoardSense(doc);
    assert(std::get<bool>(doc.at("switchless_base")));
    assert(std::get<int>(doc.at("bcadc_boot")) == sense.average);
    assert(!strcmp(std::get<const char*>(doc.at("board_sense_hint")), "open_or_promoter"));
  }
}
int main() {
  assert(SHIFT_IN_LATCH == 5 && SHIFT_IN_CLOCK == 6 && SHIFT_OUT_DATA == 7);
  assert(SHIFT_OUT_LATCH == 9 && SHIFT_OUT_CLOCK == 10 && LED_PIN == 11);
  for (int override : {0, 1, 2}) {
    boot(12, override);
    assert(omniPins == &OMNI_PINS_V12 && boardVersion == 12 && isSx() && !radioProbeRan);
    assert(omniPins->busy == 40 && omniPins->dio1 == 39 && omniPins->ceOrReset == 21);
    assert(omniPins->cs == 33 && omniPins->sck == 34 && omniPins->mosi == 35 && omniPins->miso == 36);
    assert(omniPins->rxen == 1 && omniPins->txen == 2);
    assert(readBoardSense().average == 400 && BATT_VOLTAGE_PIN == 3 && pins.led == 12);
    assert(pins.mode[14] == OUTPUT && pins.writes[14] == 1 && pins.value[14] == LOW);
    assert(omniPins->oeSense == 17 && !pins.mode[18] && !pins.writes[18]);
    for (int pin : {8, 13, 17, 37, 38}) assert(pins.mode[pin] == INPUT && !pins.writes[pin]);
    checkInputs(13);
    for (int unknown : {0, 13, 255}) {
      boot(unknown, override);
      assert(!omniPins && !radioProbeRan && !pins.calls && !pins.led);
    }
  }

  for (int override : {0, 2}) {
    boot(11, override);
    assert(omniPins == &OMNI_PINS_V11 && boardVersion == 11 && isSx() && !radioProbeRan);
    assert(omniPins->busy == 38 && omniPins->dio1 == 37);
    assert(readBoardSense().average == 300 && BATT_VOLTAGE_PIN == 4 && pins.led == 17);
    assert(pins.mode[13] == OUTPUT && pins.value[13] == LOW && omniPins->oeSense == OMNI_PIN_NONE);
    checkInputs(12);
  }
  // Preserve both outcomes of the legacy probe on units with an existing ID.
  boot(0, 0, true, 23);
  assert(radioProbeRan && radioProbeFound && boardVersion == 11 && omniPins == &OMNI_PINS_V11);
  boot(0, 0, false, 23);
  assert(radioProbeRan && !radioProbeFound && boardVersion == 10 && omniPins == &OMNI_PINS_V6_V10);
  for (int rev : {1, 5, 6, 7, 8, 10}) {
    boot(rev, 0);
    assert(omniPins == (rev < 6 ? &OMNI_PINS_PRE_V6 : &OMNI_PINS_V6_V10));
    assert(!isSx() && readBoardSense().average == 200 && BATT_VOLTAGE_PIN == 3);
    assert(pins.led == 17 && omniPins->oeSense == OMNI_PIN_NONE);
    assert(pins.mode[13] == OUTPUT && pins.value[13] == (rev < 8 ? HIGH : LOW));
    checkInputs(12);
  }
  for (int rev : {5, 7, 10, 11, 12}) {
    checkRole(rev, 0, 0, 0xff, OMNI_ROLE_SWITCHLESS_BASE);
    checkRole(rev, 64, 0, 0xff, OMNI_ROLE_SWITCHLESS_BASE);
    checkRole(rev, 0, 65, 0xff, OMNI_ROLE_RECEIVER, 0);
    checkRole(rev, 8191, 0, 0xff, OMNI_ROLE_RECEIVER, 0);
    for (int x : {65, 224, 349, 576, 699, 5590, 6122, 6503, 6999})
      checkRole(rev, x, x, 0xff, OMNI_ROLE_RECEIVER, 0);
    for (int x : {350, 450, 459, 470, 575})
      checkRole(rev, x, 459, 0xff, OMNI_ROLE_DMX_RECEIVER);
    for (int x : {64, 349, 576, 920, 8191})
      checkRole(rev, 459, x, 0xff, OMNI_ROLE_RECEIVER, 0);
    checkRole(rev, 920, 459, 0xff, OMNI_ROLE_RECEIVER, 0);
    checkRole(rev, 8191, 459, 0xff, OMNI_ROLE_RECEIVER, 0);
    checkRole(rev, 5493, 8191, 0xff, OMNI_ROLE_RECEIVER, 0);
    const int means[] = {919,1683,2326,2883,3370,3792,4167,4498,4787,5047,5281,5493};
    const int lower[] = {700,1301,2004,2605,3126,3581,3980,4332,4642,4917,5164,5387,5590};
    for (int i = 0; i < 12; ++i) {
      for (int x : {lower[i], means[i], lower[i+1]-1})
        checkRole(rev, x, x, 0xff, OMNI_ROLE_RECEIVER, i+1);
      if (i < 7) continue;
      // Repeated frames must not move previous data into physical boards 9-12.
      uint8_t targets[] = {0, 63, 64, 72, 95, 96, 127, 255};
      writeOutputShiftRegister(targets, sizeof(targets));
      assert(pins.latched == 192 && pins.chain[0] == 1 && pins.chain[7] == 128);
      for (int j = 8; j < 12; ++j) assert(!pins.chain[j]);
      writeOutputShiftRegister(targets + 2, sizeof(targets) - 2);
      assert(pins.latched == 288 && pins.value[SHIFT_OUT_OE] == (rev < 8));
      for (auto b : pins.chain) assert(!b);
    }
    checkRole(rev, 7000, 7000, 0, OMNI_ROLE_DONGLE);
    checkRole(rev, 7420, 7420, 8, OMNI_ROLE_HUB_DONGLE);
    checkRole(rev, 8191, 8191, 0, OMNI_ROLE_DONGLE);
  }
}
"""

if __name__ == "__main__":
    unittest.main()
