"""Run Omni boot and input code on simulated GPIOs, without a connected board."""
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

OMNI = Path(__file__).resolve().parents[1] / "byh_omni"


def handler(source, name):
    start = re.search(r"^(?:static )?(?:void|int|uint8_t|const char\*|OmniBoardSense) " + name + r"\(",
                      source, re.M).start()
    return source[start:source.index("\n}", start) + 2]


class OmniPinTests(unittest.TestCase):
    def test_boot_and_inputs(self):
        sketch = (OMNI / "byh_omni.ino").read_text()
        dongle = (OMNI / "omni_dongle.cpp").read_text()
        constants = re.findall(r"^#define (?:SHIFT_\w+|CUE_CHAIN_MAX_BOARDS|LEGACY_BOARD_VERSION|HOST_IN_HUB_INDEX) .+",
                               sketch, re.M)
        roles = sketch[sketch.index("enum OmniRole"):sketch.index("OmniRole omniRole =")]
        functions = ("loadIdentityFromNVS myShiftOut setCueOutputsEnabled setupBoardPins "
                     "readBoardSense setBoardCount selectBootRole latchShiftRegister readInputShiftRegister")
        code = "\n".join([STUBS, *constants, roles, "OmniRole omniRole;",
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
#include "omni_dongle.h"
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
  bool sx;
} pins;
void pinMode(int pin, int mode) {
  assert(pin >= 0 && pin < 48);
  pins.mode[pin] = mode;
  ++pins.calls;
}
void digitalWrite(int pin, int level) {
  assert(pin >= 0 && pin < 48);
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
  const auto sense = readBoardSense();
  assert(sampleCount == 8);
  uint8_t reported = 0xff;
  selectBootRole(sense, reported);
  assert(omniRole == expected);
  bool usesHeader = expected == OMNI_ROLE_DONGLE || expected == OMNI_ROLE_HUB_DONGLE;
  assert(pins.reads == (usesHeader ? 8 : 0));
  assert(reported == (usesHeader ? inputs : 0));
  assert(pins.value[SHIFT_OUT_OE] == (rev >= 8 ? usesHeader : !usesHeader));
  if (expected == OMNI_ROLE_RECEIVER)
    assert((noBoardsDetected ? 0 : NUM_BOARDS) == boards);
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
    checkRole(rev, 65, 65, 0xff, OMNI_ROLE_RECEIVER, 1);
    checkRole(rev, 940, 940, 0xff, OMNI_ROLE_RECEIVER, 1);
    checkRole(rev, 4600, 4600, 0xff, OMNI_ROLE_RECEIVER, 8);
    checkRole(rev, 6999, 6999, 0xff, OMNI_ROLE_RECEIVER, 0);
    checkRole(rev, 7000, 7000, 0, OMNI_ROLE_DONGLE);
    checkRole(rev, 7420, 7420, 8, OMNI_ROLE_HUB_DONGLE);
    checkRole(rev, 8191, 8191, 0, OMNI_ROLE_DONGLE);
  }
}
"""

if __name__ == "__main__":
    unittest.main()
