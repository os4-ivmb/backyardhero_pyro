"""Run byh_omni/omni_usb_tx.h against a simulated USB port. No hardware needed."""
from pathlib import Path
import subprocess
import tempfile
import unittest

HEADER = Path(__file__).resolve().parents[1] / "byh_omni" / "omni_usb_tx.h"


class UsbLineQueueTests(unittest.TestCase):
    def test_queue(self):
        with tempfile.TemporaryDirectory() as folder:
            binary = Path(folder) / "test"
            subprocess.run(["c++", "-std=c++17", "-Wall", "-Wextra", "-fsanitize=address,undefined",
                            "-x", "c++", "-", "-o", binary],
                           input=f'#include "{HEADER}"\n' + CODE, text=True, check=True)
            subprocess.run([binary], check=True, timeout=20)


CODE = r"""
#include <cassert>
#include <cstdlib>
#include <sstream>
#include <string>

// A 64-byte FIFO that a host may or may not be reading.
struct Usb {
  bool open = true, reading = true;
  uint32_t tick = 0, waits = 0;          // tick is ms; 20 waits make one
  std::string fifo, host;
  void read() { if (open && reading) { host += fifo; fifo.clear(); } }
} usb;

struct Port {
  bool connected() { return usb.open; }
  int space() { return usb.open ? 64 - (int)usb.fifo.size() : 0; }
  size_t send(const uint8_t* p, size_t n) {
    assert(n > 0 && (int)n <= space());   // more than this is what used to hang
    usb.fifo.append((const char*)p, n);
    return n;
  }
  uint32_t now() { return usb.tick; }
  void relax() { if (++usb.waits % 20 == 0) usb.tick++; usb.read(); }
};
struct Queue : UsbLineQueue<Port, 320, 64> {
  uint8_t storage[320];
  Queue() { begin(storage); }
};

size_t put(Queue& q, const std::string& s) { return q.write((const uint8_t*)s.data(), s.size()); }
void run(Queue& q, uint32_t ms) { while (ms--) { usb.tick++; usb.read(); q.service(); } }

void healthy() {
  usb = Usb(); Queue q;
  std::string longLine(1000, 'x');       // longer than the queue
  std::string want = "a\n" + longLine + "\nb\n";
  put(q, "a\n");
  for (char c : longLine) put(q, std::string(1, c));   // byte at a time, like serializeJson
  put(q, "\n"); put(q, "b\n");
  assert(usb.tick <= 2);                 // sent by the write itself, not later passes
  usb.read();
  assert(usb.host == want && q.state() == USB_ACTIVE && q.droppedLines() == 0);
  run(q, 10000);                         // nothing to send is not a stall
  assert(q.state() == USB_ACTIVE);
}

void hostStopsReading() {
  usb = Usb(); Queue q;
  put(q, "first\n"); run(q, 5);
  usb.reading = false;
  uint32_t start = usb.tick;
  for (int i = 0; i < 100; i++) put(q, "status " + std::to_string(i) + " ........................\n");
  assert(usb.tick - start <= Queue::NO_PROGRESS_MS + Queue::LINE_WAIT_MS + 2);   // waits once
  assert(q.droppedLines() > 50);
  run(q, Queue::STALL_MS - 100); assert(q.state() == USB_ACTIVE);
  run(q, 200);                   assert(q.state() == USB_STALLED);
  start = usb.tick;
  assert(put(q, "lost\n") == 0 && q.spaceNow() == 0 && !q.drain(100));
  assert(!q.writeLine("lost", 4) && usb.tick == start);
  usb.reading = true; run(q, 5);
  assert(q.state() == USB_ACTIVE);
  put(q, "back\n"); run(q, 5);
  // The line cut off by the stall is ended, so "back" is its own line.
  assert(usb.host.size() > 6 && usb.host.substr(usb.host.size() - 6) == "\nback\n");
  assert(usb.host.find("lost") == std::string::npos);
}

void acksSurviveBacklog() {
  usb = Usb(); Queue q;
  usb.reading = false;
  for (int i = 0; i < 50; i++) put(q, "{\"timestamp\":123456,\"q\":0}\n");
  uint32_t before = q.droppedLines();
  assert(before > 0);
  assert(put(q, "K 7 1 0\n") == 8 && put(q, "{\"gpio\":\"gpio_status\"}\n") == 23);
  assert(q.droppedLines() == before);
  put(q, "TR x late\n"); assert(q.droppedLines() == before + 1);
  usb.reading = true; run(q, 10);
  assert(usb.host.find("\nK 7 1 0\n{\"gpio\":\"gpio_status\"}\n") != std::string::npos);
}

void closesAndReopens() {
  usb = Usb(); Queue q;
  usb.reading = false;
  put(q, std::string(100, 'o') + "\n" + "half");
  usb.open = false; q.service();
  assert(q.state() == USB_CLOSED && put(q, " gone\nsplit ") == 0 && q.drain(100));
  usb.fifo.clear(); usb.host.clear(); usb.open = usb.reading = true;
  put(q, "tail\n");                      // rest of a line begun while closed
  put(q, "new\n"); run(q, 5);
  assert(usb.host == "\nnew\n" && q.state() == USB_ACTIVE);
}

void closedAtBoot() {
  usb = Usb(); usb.open = false; Queue q;
  uint32_t start = usb.tick;
  assert(q.state() == USB_CLOSED && put(q, "x\n") == 0 && q.spaceNow() == 0 && usb.tick == start);
  usb.open = true;
  assert(put(q, "hello\n") == 6); run(q, 2);
  assert(usb.host == "hello\n");
}

void mirrorNeverWaits() {
  usb = Usb(); Queue q;
  assert(q.writeLine(std::string(200, 'm').data(), 200) && usb.waits == 0);   // was limited to 63
  run(q, 10); assert(usb.host == std::string(200, 'm') + "\n");
  usb.reading = false;
  uint32_t start = usb.tick;
  for (int i = 0; i < 50; i++) q.writeLine("0123456789012345678901234567890123456789", 40);
  assert(!q.writeLine(std::string(300, 'z').data(), 300) && usb.tick == start && usb.waits == 0);
}

void otaSeesBlockedPort() {
  usb = Usb(); Queue q;
  assert(q.spaceNow() == 64);
  assert(put(q, "OA 1 2 3 4\n") == 11 && usb.fifo == "OA 1 2 3 4\n");   // sent at once
  usb.reading = false;
  put(q, std::string(90, 's') + "\n");
  assert(q.spaceNow() == 0);
  usb.read(); usb.reading = true; run(q, 5);
  assert(q.spaceNow() == 64);
}

// Random writes, stalls and reopens: whatever arrives is a whole line that
// was written, or a prefix of one cut short by a stall or a close.
void fuzz() {
  for (unsigned seed = 1; seed <= 300; seed++) {
    srand(seed); usb = Usb(); Queue q;
    bool everCut = false;
    int id = 0;
    for (int step = 0; step < 400; step++) {
      int r = rand() % 100;
      if (r < 4) { usb.reading = !usb.reading; }
      else if (r < 6) {
        // Re-enumerating takes far longer than a loop pass, so service()
        // always sees the port closed before it opens again.
        usb.open = !usb.open; if (usb.open) usb.fifo.clear(); everCut = true;
        q.service();
      }
      else if (r < 60) {
        int n = ++id, len = rand() % 320;
        std::string line = "<" + std::to_string(n) + ":" + std::string(len, 'a' + n % 26) + ">\n";
        uint32_t start = usb.tick;
        if (rand() % 3 == 0) q.writeLine(line.data(), line.size() - 1);
        else for (size_t at = 0; at < line.size();) {
          size_t k = 1 + rand() % 40; if (k > line.size() - at) k = line.size() - at;
          put(q, line.substr(at, k)); at += k;
        }
        assert(usb.tick - start < 200);
      } else run(q, rand() % 100 < 3 ? 3500 : rand() % 20);
    }
    std::istringstream in(usb.host);
    std::string line; int last = 0;
    while (std::getline(in, line)) {
      if (line.empty() || line[0] != '<') { assert(line.empty() || everCut); continue; }
      size_t colon = line.find(':');
      if (colon == std::string::npos) continue;            // cut inside the id
      int n = std::stoi(line.substr(1, colon - 1));
      assert(n > last || everCut); last = n;
      size_t body = line.back() == '>' ? line.size() - 1 : line.size();
      for (size_t i = colon + 1; i < body; i++) assert(line[i] == (char)('a' + n % 26));
    }
  }
}

int main() {
  healthy(); hostStopsReading(); acksSurviveBacklog(); closesAndReopens(); closedAtBoot();
  mirrorNeverWaits(); otaSeesBlockedPort(); fuzz();
}
"""


if __name__ == "__main__":
    unittest.main()
