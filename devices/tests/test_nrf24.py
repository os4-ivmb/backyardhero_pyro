"""Run with python3 tests/test_nrf24.py. No Arduino, radio or USB device required."""
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def functions(source, names):
    """Compile the actual sketch handlers with small stand-ins for hardware."""
    result = []
    for name in names.split():
        start = re.search(r"^(?:void|bool|uint8_t\*) " + name + r"\(", source, re.M).start()
        result.append(source[start:source.index("\n}", start) + 2])
    return "\n".join(result)


def run(code):
    with tempfile.TemporaryDirectory() as folder:
        binary = Path(folder) / "test"
        subprocess.run(["c++", "-std=c++17", "-x", "c++", "-", "-o", binary],
                       input="#include <cassert>\n#include <cstdint>\n#include <cstddef>\n" + code,
                       text=True, check=True)
        subprocess.run([binary], check=True, timeout=5)


class FirmwareTests(unittest.TestCase):
    def test_dongles(self):
        for path in ("os4_dongle/os4_dongle.ino", "byh_omni/omni_dongle.cpp"):
            with self.subTest(path=path):
                source = (ROOT / path).read_text()
                run("""
#include <string>
using String = std::string;
enum { SHOW_LOADN, SHOW_LOADN_MAX_CUES=6 };
struct QueuedCommand {
  uint8_t fire_position, repeat_count, messageType, loadn_count;
  uint32_t showload_time_1, showload_time_2;
  uint8_t showload_position_1, showload_position_2;
  struct Cue {uint32_t time; uint8_t position;} loadn_cues[6];
};
""" + functions(source, "nextDecimal parseRepeat parseManualPosition parseShowLoad parseShowLoadN") + """
int main() {
  QueuedCommand q{};
  for (auto bad : {"", "-1", "128", "256", "4294967296", "0x10", "abc", "0 256", "0 1 2"})
    assert(!parseManualPosition(bad, q));
  assert(parseManualPosition("0", q) && !q.fire_position && q.repeat_count == 1);
  assert(parseManualPosition("127 2", q) && q.fire_position == 127 && q.repeat_count == 2);
  assert(parseShowLoad("100 3 200 4", q) && q.showload_position_2 == 4);
  assert(parseShowLoad("100 3 0 0 2", q) && q.repeat_count == 2);
  assert(!parseShowLoad("100 256 0 0 2", q));
  assert(parseShowLoadN("2 1 0 12345 63 2", q) && q.loadn_cues[1].position == 63);
  for (auto bad : {"257 1 0", "1 1 256", "1 1 -1", "2 1 0", "1 4294967296 0", "1 2 0 2 extra"})
    assert(!parseShowLoadN(bad, q));
}
""")

    def test_expiry(self):
        for path in ("os4_dongle/os4_dongle.ino", "byh_omni/omni_dongle.cpp"):
            with self.subTest(path=path):
                source = (ROOT / path).read_text()
                begin = source.index("  uint32_t pruneMs = millis();")
                end = source.index("\n  }", begin) + 4
                run("""
#define F(x) x
struct Console { void print(const char*) {} void println(const char*) {} } Serial, Host;
struct Receiver {uint32_t lastContactMs; const char* ident;} receivers[2];
uint32_t tick, receiverInactivityTimeoutMs = 100;
uint8_t numReceivers = 2;
uint32_t millis() {return tick;}
void prune() {
""" + source[begin:end] + """
}
int main() {
  receivers[0].lastContactMs = UINT32_MAX - 200;
  receivers[1].lastContactMs = UINT32_MAX - 1;
  tick = UINT32_MAX;
  prune();
  assert(numReceivers == 1 && receivers[0].lastContactMs == UINT32_MAX - 1);
  tick = 98; prune(); assert(numReceivers == 1);
  tick = 99; prune(); assert(!numReceivers);
}
""")

    def test_receiver_trace_backpressure(self):
        source = (ROOT / "byh_omni/byh_omni.ino").read_text()
        begin = source.index("static char traceLine")
        end = source.index("\n}", source.index("void receiverTrace(")) + 2
        run("""
#include <cstdio>
#include <cstdarg>
#include <string>
struct {
  int space = 0;
  std::string bytes;
  int availableForWrite() {return space;}
  size_t write(const uint8_t* p, size_t n) {
    assert(n && n <= (size_t)space);
    bytes.append((const char*)p, n);
    return n;
  }
} Serial;
""" + source[begin:end] + """
int main() {
  receiverTrace("first %d", 1);
  receiverTrace("second");
  assert(Serial.bytes.empty() && traceDropped == 1);
  Serial.space = 3;
  drainReceiverTrace(); drainReceiverTrace(); drainReceiverTrace();
  assert(Serial.bytes == "first 1");
  receiverTrace("ok");
  assert(Serial.bytes == "first 1ok");
}
""")

    def test_refresh_rates(self):
        for name in ("byh_omni", "os4_receiver"):
            with self.subTest(name=name):
                source = (ROOT / name / (name + ".ino")).read_text()
                run("""
enum AnimType { ANIM_NONE, ANIM_PULSING_YELLOW, ANIM_FLASHING_PURPLE,
                ANIM_SMOOTH_WAVE, ANIM_SMOOTHER_SWEEP };
AnimType currentAnim;
uint32_t tick, animStartMs, lastAnimStep;
uint32_t millis() {return tick;}
uint32_t micros() {return tick;}
int NUM_LEDS=64, NUM_BOARDS=8, scans;
bool targetFiring[128];
void readInputShiftRegister(uint8_t*, int) {++scans;}
struct {
  int writes=0;
  void show() {++writes;}
  void clear() {}
  void setPixelColor(int, uint32_t) {}
  uint32_t Color(int,int,int) {return 0;}
} strip;
""" + functions(source, "requestAnim updateNonBlockingAnim inputSnapshot") + """
int main() {
  requestAnim(ANIM_FLASHING_PURPLE);
  for (tick=0; tick<=1000; ++tick) updateNonBlockingAnim();
  assert(strip.writes==21 && currentAnim==ANIM_NONE);
  requestAnim(ANIM_SMOOTHER_SWEEP);
  assert(updateNonBlockingAnim());
  tick+=14; assert(!updateNonBlockingAnim());
  ++tick; assert(updateNonBlockingAnim());
  requestAnim(ANIM_SMOOTHER_SWEEP); assert(updateNonBlockingAnim());
  tick=UINT32_MAX-10; inputSnapshot();
  tick+=999; inputSnapshot(); assert(scans==1);
  ++tick; inputSnapshot(); assert(scans==2);
}
""")

    def test_receivers(self):
        for name in ("byh_omni", "os4_receiver"):
            with self.subTest(name=name):
                source = (ROOT / name / (name + ".ino")).read_text()
                limits = "\n".join(re.findall(r"^#define OTA_\w+_MS .+", source, re.M))
                run(limits + """
#define DBG_PRINTLN(...)
#define OTA_LOG(...)
#define OTA_LOGLN(...)
uint32_t tick, fireStartTime[128], targetTimes[128];
uint32_t millis() {return tick;}
uint64_t getSynchronizedTime() {return tick;}
int NUM_BOARDS=1, refreshes=0;
bool noBoardsDetected, targetFiring[128], targetLoaded[128];
bool isPlaying, isPaused, startReady, loadComplete;
uint64_t showStartTime, showPauseTimeAcc, timePaused;
int currentShowId, expectedTargets, beatFlashCount;
void resetSystem() {}
void refreshFiring() {++refreshes;}
enum {GENERIC_PLAY, GENERIC_PAUSE, GENERIC_STOP, GENERIC_RESET};
struct GenericMessage {uint8_t type;};
struct GenericTimedMessage {uint8_t type; uint64_t at;};
enum {OTA_STATE_IDLE, OTA_STATE_PREP_OK, OTA_STATE_RUNNING, OTA_STATE_DONE,
      OTA_ERR_BAD_BEGIN, OTA_ERR_NONE, OTA_ERR_BEGIN_FAILED, OTA_ERR_OVERSIZE, OTA_ERR_WRITE_FAILED};
uint32_t otaStartedMs, otaProgressMs, otaTotalSize, otaTotalChunks, otaCrc32Expected,
         otaPendingDataRate, otaBytesReceived, otaCrc32Running, otaError, otaLastChunk, otaState;
struct OtaBeginMessage {uint32_t totalSize, totalChunks, crc32, dataRate;};
struct OtaDataMessage {uint16_t chunkIdx;};
struct {bool begin(uint32_t) {return true;} size_t write(uint8_t*, size_t n) {return n;}} Update;
void otaTeardown(int) {otaState=OTA_STATE_IDLE;}
uint32_t otaCrc32Update(uint32_t crc, uint8_t*, uint8_t) {return crc;}
""" + functions(source, """validPosition loadOneCue fireTarget handleGeneric receiverIdleForOta
                             otaIsActive otaTimedOut handleOtaBegin handleOtaData""") + """
void command(uint8_t type) {GenericMessage m{type}; handleGeneric(&m,sizeof(m));}
int main() {
  assert(receiverIdleForOta());
  noBoardsDetected=true;
  fireTarget(0); loadOneCue(1,0);
  assert(!targetLoaded[0] && !refreshes);
  noBoardsDetected=false;
  for (NUM_BOARDS=1; NUM_BOARDS<=8; ++NUM_BOARDS) {
    assert(validPosition(NUM_BOARDS*8-1));
    fireTarget(NUM_BOARDS*8); fireTarget(128); fireTarget(255);
    assert(!refreshes);
  }
  NUM_BOARDS=1;
  targetFiring[0]=true; assert(!receiverIdleForOta()); targetFiring[0]=false;
  expectedTargets=1; assert(!receiverIdleForOta()); expectedTargets=0;
  startReady=true; showStartTime=100; tick=125;
  assert(!receiverIdleForOta());
  command(GENERIC_PLAY); command(GENERIC_PAUSE);
  assert(isPaused && !isPlaying && !receiverIdleForOta());
  tick=175; command(GENERIC_PAUSE); command(GENERIC_PLAY);
  assert(isPlaying && showPauseTimeAcc==50);
  command(GENERIC_STOP); command(GENERIC_PAUSE); command(GENERIC_PLAY);
  assert(!isPlaying && !isPaused && !startReady && !showStartTime && !showPauseTimeAcc);
  tick=UINT32_MAX-100;
  OtaBeginMessage begin{10,10,0,1};
  handleOtaBegin(&begin);
  tick+=1000; handleOtaBegin(&begin);
  assert(otaStartedMs==UINT32_MAX-100 && !otaTimedOut(tick));
  uint8_t byte=0;
  OtaDataMessage chunk{0};
  handleOtaData(&chunk,&byte,1);
  tick+=29999; handleOtaData(&chunk,&byte,1);
  chunk.chunkIdx=2; handleOtaData(&chunk,&byte,1);
  handleOtaBegin(&begin);
  assert(otaBytesReceived==1 && !otaTimedOut(tick) && otaTimedOut(tick+1));
  otaProgressMs=otaStartedMs+OTA_MAX_DURATION_MS;
  assert(otaTimedOut(otaProgressMs));
}
""")


if __name__ == "__main__":
    unittest.main()
