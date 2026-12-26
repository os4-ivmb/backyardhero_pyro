"""Dedicated receiver cue outputs on a simulated 74HC595 chain.

Run with python3 tests/test_receiver_outputs.py. No Arduino needed. Set
RECEIVER_INO to check another copy of the sketch.
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

SKETCH = Path(os.environ.get("RECEIVER_INO") or
              Path(__file__).resolve().parents[1] / "os4_receiver/os4_receiver.ino")


def function(source, name):
    m = re.search(rf"^(?:void|bool) {name}\([^;{{]*\) *\{{", source, re.M)
    return source[m.start():source.index("\n}", m.end()) + 2] if m else ""


class ReceiverOutputTests(unittest.TestCase):
    def test_outputs(self):
        s = SKETCH.read_text()
        setup = s[s.index("  pinMode(SHIFT_OUT_OE, OUTPUT);"):s.index("  // CDC's timeout bounds")]
        code = "\n".join([
            STUBS,
            *re.findall(r"^#define (?:SHIFT_OUT_\w+|CUE_CHAIN_\w+) .+", s, re.M),
            *(function(s, n) for n in ("validPosition", "myShiftOut", "setCueOutputsEnabled",
                                       "writeOutputShiftRegister")),
            "void bootPins() {", setup, "}", TEST])
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "test"
            subprocess.run(["c++", "-std=c++17", "-x", "c++", "-", "-o", exe],
                           input=code, text=True, check=True)
            subprocess.run([exe], check=True, timeout=5)


STUBS = r"""
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <initializer_list>
enum { LOW, HIGH, OUTPUT, MSBFIRST, LSBFIRST };
int NUM_BOARDS = 1;
bool noBoardsDetected = false;
bool targetFiring[128];
uint8_t boardVersion = 9;
void pinMode(int, int) {}
void delayMicroseconds(int) {}
void digitalWrite(int pin, int level);
"""

TEST = r"""
// shift[] and latched[] are per board, nearest first. A board only drives its
// outputs while /OE is low.
uint8_t shift[12], latched[12];
int level[64];
bool everDriven;   // any output driven since the last clear
int blinks;        // times the outputs went from enabled to disabled

bool enabled() { return level[SHIFT_OUT_OE] == (boardVersion >= 8 ? HIGH : LOW); }
void observe() {
  if (enabled()) for (uint8_t b : latched) if (b) everDriven = true;
}
void digitalWrite(int pin, int v) {
  bool was = enabled(), rising = !level[pin] && v;
  level[pin] = v;
  if (pin == SHIFT_OUT_CLOCK && rising) {
    int carry = level[SHIFT_OUT_DATA];
    for (uint8_t& b : shift) { int out = b >> 7; b = b << 1 | carry; carry = out; }
  }
  if (pin == SHIFT_OUT_LATCH && rising) memcpy(latched, shift, sizeof(latched));
  if (was && !enabled()) blinks++;
  observe();
}
// A board gets power: both of its registers wake with random bits.
void plugIn(int board) { shift[board] = latched[board] = 0xA5; observe(); }
void write(std::initializer_list<uint8_t> cues) {
  uint8_t t[16]; size_t n = 0;
  for (uint8_t c : cues) t[n++] = c;
  writeOutputShiftRegister(t, n);
}
void boot(int version, int boards) {
  boardVersion = version;
  NUM_BOARDS = boards ? boards : 1;
  noBoardsDetected = !boards;
  memset(level, 0, sizeof(level));
  level[SHIFT_OUT_OE] = version >= 8 ? LOW : HIGH;   // pull-up holds /OE off
  for (int i = 0; i < 12; i++) plugIn(i);
  everDriven = false;
  bootPins();
  assert(!everDriven && !enabled());
  for (uint8_t b : latched) assert(!b);
}
int main() {
  for (int version : {5, 7, 8, 9, 10}) {
    for (int boards = 1; boards <= 8; boards++) {
      boot(version, boards);

      // Hot-plugged while idle: dark now, and cleared by the next fire.
      for (int b = 0; b < 12; b++) plugIn(b);
      assert(!everDriven);
      uint8_t last = boards * 8 - 1;
      write({last});
      assert(enabled());
      for (int b = 0; b < 12; b++) assert(latched[b] == (b == boards - 1 ? 0x80 : 0));

      // A second cue joins, then the first ends. The outputs never blink.
      blinks = 0;
      write({0, last});
      assert(latched[0] & 1 && latched[boards - 1] & 0x80);
      write({0});
      assert(enabled() && !blinks && latched[0] == 1);
      for (int b = 1; b < 12; b++) assert(!latched[b]);

      // The last cue ends: everything off, and dark again for a hot-plug.
      write({});
      assert(!enabled());
      for (uint8_t b : latched) assert(!b);
      everDriven = false;
      plugIn(boards - 1);
      assert(!everDriven);

      // A cue that is not on a detected board never enables the outputs.
      write({(uint8_t)(boards * 8), 127, 255});
      assert(!enabled() && !everDriven);
    }
    // No boards at boot, one plugged in later.
    boot(version, 0);
    plugIn(0);
    write({0});
    assert(!enabled() && !everDriven);
  }
}
"""

if __name__ == "__main__":
    unittest.main()
