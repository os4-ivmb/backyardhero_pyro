"""Exercise the v12 bench sketch and its USB logger without a board."""
from contextlib import contextmanager, nullcontext, redirect_stdout
import csv
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "utils"))
import board_ct

ARDUINO = r"""
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <iostream>
#include <string>
using std::min;
using std::max;
enum { LOW, OUTPUT };
static bool disabled, configured;
static int reads, ticks;
void pinMode(int pin, int mode) { assert(pin == 14 && mode == OUTPUT); }
void digitalWrite(int pin, int val) { assert(pin == 14 && val == LOW); disabled = true; }
void analogReadResolution(int bits) { assert(bits == 13); configured = true; }
int analogRead(int pin) {
  assert(disabled && configured && pin == 4 && ticks >= 100);
  ++reads;
  // Startup clips. The first settled window has a single low outlier.
  if (reads <= 8) return 8191;
  return reads == 9 ? 0 : 459;
}
void delay(int ms) { ticks += ms; }
struct { uint64_t getEfuseMac() { return 0x123456abcdef; } } ESP;
struct {
  std::string in;
  void begin(int baud) { assert(baud == 115200); }
  int available() { return in.size(); }
  char read() { char c = in.front(); in.erase(0, 1); return c; }
  template<class T> void print(T t) { std::cout << t; }
  void println(const char* s = "") { std::cout << s << '\n'; }
  template<class... T> void printf(const char* fmt, T... t) { std::printf(fmt, t...); }
} Serial;
"""

DRIVER = r"""
#include "omni_board_ct.ino"
int main() {
  setup();
  assert(reads == 8 && ticks == 116);
  assert(band(0, 32, 64) == 13 && band(64, 7000, 8191) == 0);
  assert(band(450, 459, 470) == 14 && band(6114, 6122, 6140) == 0);
  assert(band(5484, 5493, 5510) == 12 && band(7000, 7000, 7001) == 15);
  for (int i = 0; i < 12; ++i) {
    int x = CUE_ADC_UPPER[i];
    assert(band(x-1, x-1, x-1) == i+1 && band(x, x, x) == (i+2)%13);
  }
  std::string s;
  while (std::getline(std::cin, s)) {
    Serial.in = s + "\r\n";
    loop();
    std::cout.flush();
  }
}
"""


class BoardCtTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = Path(tmp.name)
        (cls.root / "Arduino.h").write_text(ARDUINO)
        cls.exe = cls.root / "monitor"
        subprocess.run(["c++", "-std=c++17", "-I", cls.root, "-I", board_ct.SKETCH,
                        "-x", "c++", "-", "-o", cls.exe], input=DRIVER, text=True, check=True)

    def test_sweep(self):
        commands = ["?", "b", "b", "", "a", "r 4700", "s", "g 1", "p"] + [""] * 16 + ["t"]
        output = subprocess.check_output([self.exe], input="\n".join(commands) + "\n", text=True, timeout=3)
        self.assertEqual(output.count("CT_READY "), len(commands))
        rows = [line[7:] for line in output.splitlines() if line.startswith("CT_ROW ")]
        self.assertEqual(len(rows), 19)
        self.assertIn("cue_1,boot,8,8191,8191.00,8191,8191,8191,0,8,high=1", rows[0])
        self.assertIn("cue_1,settled,256,0,457.21,459,401,459,1,0,unclassified=1|dmx=31", rows[1])
        self.assertIn(",cue_1,settled,", rows[2])
        self.assertEqual([r.split(",")[3] for r in rows[3:]], board_ct.FIXTURES)
        self.assertIn("Sweep complete.", output)
        self.assertIn("\n".join(rows), output)  # t exports every row once, in order

    @contextmanager
    def Serial(self, *args, **kwargs):
        # Reboot between every command, as when powering down to swap modules.
        with subprocess.Popen([self.exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            with proc.stdin, proc.stdout:
                def write(data):
                    proc.stdin.write(data)
                    proc.stdin.flush()
                proc.write = write
                proc.readline = proc.stdout.readline
                yield proc

    def run_console(self, serial, commands):
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, patch.object(board_ct, "SKETCH", Path(tmp)), \
                redirect_stdout(output), patch("builtins.input", side_effect=commands):
            board_ct.console("fake", serial)
            saved = next((Path(tmp) / "captures").glob("*.csv")).read_text()
        self.assertEqual(output.getvalue().count(saved), 1)  # t prints the entire log exactly once
        return list(csv.DictReader(io.StringIO(saved))), output.getvalue()

    def test_logger_across_power_cycles(self):
        rows, output = self.run_console(self, [""] * 16 + ["t", "q"])
        self.assertEqual([r["fixture"] for r in rows], board_ct.FIXTURES)
        self.assertIn("promoter -> open (raw)  OVERLAP", output)
        self.assertIn("cue_11 -> cue_12 (avg8)  OVERLAP", output)
        self.assertNotIn("ohms", rows[0])

    def test_original_firmware_mapping(self):
        old = ["open", "short", "end_cap", "cue_1", "cue_2", "cue_4", "cue_8", "promoter",
               "cue_3", "cue_5", "cue_6", "cue_7", "unterminated", "dmx_module", "resistor"]
        index = 1

        def exchange(usb, cmd):
            nonlocal index
            if cmd == "?":
                lines = ["CT_FIELDS chip,pcb,gpio,fixture,ohms,source,n,raw_min,raw_mean,raw_max,"
                         "avg8_min,avg8_max,zeros,full_scale,boot_votes"]
            elif cmd == "l":
                lines = [f"[{i}/35] {name}" for i, name in enumerate(old, 1)]
            elif cmd.startswith("g "):
                index = int(cmd[2:])
                lines = []
            else:
                self.assertEqual(cmd, "")
                lines = [f"CT_ROW ABC,12,4,{old[index-1]},,settled,256,1,9,22,6,10,0,0,ground=32"]
                index += 1
            return "ABC", index, lines

        serial = Mock()
        serial.Serial.side_effect = lambda *args, **kwargs: nullcontext()
        with patch.object(board_ct, "exchange", exchange):
            rows, output = self.run_console(serial, ["g 8", "", "a", "", "s", "", "", "r 220", "t", "q"])
        self.assertEqual([r["fixture"] for r in rows], ["cue_8", "cue_8", "promoter", "end_cap", "cue_8_open"])
        self.assertNotIn("resistor", output)


if __name__ == "__main__":
    unittest.main()
