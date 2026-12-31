"""Control cues on standalone and Omni hardware, against a simulated radio and
cue board. Run with python3 tests/test_control_cues.py. No Arduino needed.

The lines come from the daemon's own encoder and go through the dongle's line
handler and queue, then the receiver's frame dispatch and main loop steps. All
of it is the code in the sketches, with stand-ins for the hardware only.
"""
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

DEVICES = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEVICES.parent / "host/pythings/pc_daemon"))
from control_compile import compile_event, load_lines  # noqa: E402
from protocol_handler.sync_test import BLANK_CUE_MS, SHOW_ID as BLANK_SHOW_ID  # noqa: E402

DONGLE = (DEVICES / "os4_dongle/os4_dongle.ino").read_text()
RECEIVER = (DEVICES / "os4_receiver/os4_receiver.ino").read_text()


def block(source, start, end, keep_end=True):
    i = source.index(start)
    j = source.index(end, i)
    return source[i:j + len(end) if keep_end else j]


def functions(source, names):
    out = []
    for name in names.split():
        m = re.search(r"^(?:static )?(?:inline )?(?:void|bool|int|uint8_t|uint16_t|uint64_t|uint8_t\*|"
                      r"ReceiverInfo\*) " + name + r"\([^;{]*\) *\{", source, re.M)
        line_end = source.index("\n", m.end())
        one_line = source[m.end():line_end].rstrip().endswith("}")
        out.append(source[m.start():line_end if one_line else source.index("\n}", m.end()) + 2])
    return "\n".join(out)


def defines(source, names):
    return "\n".join(re.search(rf"^#define {n}\b.*", source, re.M).group() for n in names.split())


def show(name, show_id, cues, events):
    """C++ data: the lines that load a show with these control events."""
    begin, data = load_lines("RX5", show_id, cues, events)
    lines = ", ".join(f'"{line}"' for line in [begin, *data])
    return f"const std::vector<const char*> {name} = {{{lines}}};"


SUSTAINED = {"mode": "sustained"}
FAST = {"mode": "intermittent", "hz": 30, "duty": 30}

SHOWS = "\n".join([
    show("RELAY", 7, 0, [compile_event(1, 2, 4, SUSTAINED)]),                      # cue 4 = position 3
    show("STROBE", 7, 0, [compile_event(1, 9.9, 1, FAST)]),
    show("MIXED", 7, 2, [compile_event(1, 5, 4, SUSTAINED), compile_event(2, 1, 9, FAST),
                         compile_event(8, 1, 4, SUSTAINED)]),
    show("FIRE_AND_FAST", 7, 1, [compile_event(0, 3, c, FAST) for c in range(2, 65)]),
    show("BACK_TO_BACK", 7, 0, [compile_event(1, 1, 4, SUSTAINED), compile_event(2, 1, 4, FAST)]),
    show("OVERLAP", 7, 0, [(1000, 2000, 3, 1000, 0), (2000, 2000, 3, 1000, 0)]),
    show("UNORDERED", 7, 0, [(2000, 100, 3, 1000, 0), (1000, 100, 4, 1000, 0)]),
    show("NO_SUCH_CUE", 7, 0, [(1000, 100, 64, 1000, 0)]),
    show("SHORT_PHASE", 7, 0, [(1000, 100, 3, 9, 20)]),
    show("TOO_LATE", 7, 0, [(0xFFFFFFFF, 10, 3, 1000, 0)]),
    show("FULL", 7, 0, [(i * 100, 50, i % 64, 1000, 0) for i in range(255)]),
])

STUBS = r"""
#include <cassert>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <utility>
#include <vector>
#include "control_cues.h"

#define F(x) x
#define DBG_PRINT(...)
#define DBG_PRINTLN(...)
#define constrain(v, lo, hi) ((v) < (lo) ? (lo) : (v) > (hi) ? (hi) : (v))
enum { LOW, HIGH };

uint32_t tick;
uint32_t millis() { return tick; }
uint32_t micros() { return tick * 1000; }

struct String : std::string {
  using std::string::string;
  String() {}
  String(const std::string& s) : std::string(s) {}
  int length() const { return (int)size(); }
  int indexOf(char c, int from = 0) const { size_t i = find(c, from); return i == npos ? -1 : (int)i; }
  int lastIndexOf(char c) const { size_t i = rfind(c); return i == npos ? -1 : (int)i; }
  String substring(int a, int b = -1) const { return substr(a, b < 0 ? npos : b - a); }
  long toInt() const { return atol(c_str()); }
  char charAt(int i) const { return (*this)[i]; }
  bool startsWith(const char* s) const { return rfind(s, 0) == 0; }
  void trim() { while (size() && isspace(back())) pop_back(); while (size() && isspace(front())) erase(0, 1); }
};

// The air: dongle -> receiver, one frame at a time.
bool radioDead = false;
int framesSent = 0;
void deliver(const uint8_t* frame, uint8_t len);
"""

DONGLE_STUBS = r"""
std::string console;
struct {
  void print(const char* s) { console += s; }
  void print(const String& s) { console += s; }
  void print(long long v) { console += std::to_string(v); }
  template <class T> void println(T v) { print(v); console += "\n"; }
  template <class... A> void printf(A...) {}
} Serial;
std::vector<std::pair<int, int>> results;     // (seq, result)
void emitCmdResult(uint16_t seq, uint8_t r) { if (seq) results.push_back({seq, r}); }

struct ReceiverInfo { uint16_t nodeID; char ident[10]; uint8_t caps, caps2; uint16_t showId;
                      uint8_t pollMisses, skipRounds; uint32_t followUpDueMs, lastContactMs;
                      uint64_t lastMessageTime; bool configValid, configQueryPending;
                      uint8_t fwVersion, boardVersion, boardType, rxRfChannel, rxRfSystemId, rxRxGain,
                              numBoards, noBoardsDetected, cuesAvailable;
                      int8_t rxTxPowerDbm; uint16_t fireDurationMs; };
ReceiverInfo receivers[2] = {{5, "RX5"}, {6, "RX6"}};
uint8_t numReceivers = 2;
ReceiverInfo* getReceiverByNodeID(uint16_t n) { return n == 5 ? &receivers[0] : n == 6 ? &receivers[1] : nullptr; }
ReceiverInfo* getReceiverByIdent(const String& ident, bool) {
  for (auto& r : receivers) if (ident == r.ident) return &r;
  return nullptr;
}
void emitRxCfg(ReceiverInfo*) {}

bool otaActive = false;
int debugMode = 0, traceLevelG = 0;
uint64_t tsOffset = 0;
uint8_t clockEpoch = 0;
uint16_t pendingSeq = 0;
uint8_t cmdResult = 0;
int broadcasts = 0;
bool sendBroadcastControl(uint8_t, uint16_t, uint64_t) { broadcasts++; return true; }
#define STUB(name) template <class... A> void name(A...) {}
STUB(parseLedJSON) STUB(runRadioScan) STUB(handleFlashEnd) STUB(handleFlashAbort) STUB(handleFlashPing)
STUB(handleReboot) STUB(handleFlashBegin) STUB(handleFlashData) STUB(handleFlashRecover)
STUB(sendBinaryString) STUB(setTraceLevel)
bool isValidMessage(const String&) { return false; }
String parseBinaryString(const String&) { return ""; }
int parseRepetitions(const String&) { return 0; }
bool removeReceiverByIdent(const String&) { return true; }
bool sendCommandFrame(uint16_t node, const void* msg, uint8_t len, uint64_t) {
  framesSent++;
  assert(len <= 32);
  if (radioDead) return false;
  if (node == 5) deliver((const uint8_t*)msg, len);
  return true;
}
template <class... A> bool sendConfigQuery(A...) { return true; }
"""

RECEIVER_STUBS = r"""
#define STATUS_LED_COUNT 3
#define RECEIVER_USES_V1_CUES false
enum { SHIFT_IN_LATCH, SHIFT_IN_CLOCK, SHIFT_IN_DATA };
int NUM_BOARDS = 8, NUM_LEDS = 64;
bool noBoardsDetected = false;
uint8_t boardVersion = 9, rfChannel = 85, rfSystemId = 0;
uint16_t NODE_ID = 5;
char RECEIVER_IDENT[16] = "RX5";
uint16_t fireDurationMs = 250;
bool targetFiring[128], targetFired[128];
uint32_t fireStartTime[128], lastAnimStep;
enum AnimType { ANIM_NONE, ANIM_PULSING_YELLOW };
void requestAnim(AnimType) {}
void handleClockSync(ClockSyncMessage*, uint8_t) {}
int64_t clock_offset = 1766400000000LL;
uint64_t getSynchronizedTime() { return (uint64_t)tick + clock_offset; }
uint8_t calculateBatteryLevel() { return 200; }
struct {
  uint32_t px[64] = {};
  int shows = 0;
  uint32_t Color(uint8_t r, uint8_t g, uint8_t b) { return (uint32_t)r << 16 | g << 8 | b; }
  uint32_t getPixelColor(int i) { return px[i]; }
  void setPixelColor(int i, uint32_t c) { px[i] = c; }
  void show() { shows++; }
} strip;

// The cue board. An output that is on pulls its own sense line low, and the
// line takes a few ms to recover.
bool out[128], connected[128];
uint32_t lowUntil[128];
int writes = 0, senseIndex = 0;
uint32_t lastWriteAt = 0;
int fastestWrites = 1000000;
void writeOutputShiftRegister(uint8_t* targets, size_t n) {
  for (int p = 0; p < 128; p++) if (out[p]) lowUntil[p] = tick + 4;
  memset(out, 0, sizeof(out));
  for (size_t i = 0; i < n; i++) out[targets[i]] = true;
  if (writes++ && (int)(tick - lastWriteAt) < fastestWrites) fastestWrites = tick - lastWriteAt;
  lastWriteAt = tick;
}
void latchShiftRegister() { senseIndex = 0; }
void delayMicroseconds(int) {}
void digitalWrite(int pin, int level) { if (pin == SHIFT_IN_CLOCK && level == HIGH) senseIndex++; }
int digitalRead(int) {
  int p = senseIndex / 8 * 8 + 7 - senseIndex % 8;
  return connected[p] && !out[p] && (int32_t)(tick - lowUntil[p]) >= 0;
}
"""


def dongle_code():
    s = DONGLE
    return "\n".join([
        "namespace dongle {",
        block(s, "enum MessageType {", 'static_assert(sizeof(ReceiverConfigExt) == 8, "config extension layout changed");'),
        block(s, "struct QueuedCommand {", "int cmdQueueCount = 0;"),
        defines(s, "CMD_NOT_DELIVERED CMD_HANDLED CMD_DROPPED CMD_REJECTED TYPE_BIT CONFIG_FOLLOWUP_MS "
                   "FOLLOWUP_MS POLL_BACKOFF_AFTER_MISSES POLL_BACKOFF_MAX_ROUNDS RF_RXG_BOOST RF_RXG_GAIN_MASK"),
        DONGLE_STUBS,
        functions(s, "isQueueFull isQueueEmpty enqueueCommand isPriorityType evictNewestNonPriority "
                     "enqueuePriorityCommand enqueueControlSet dequeueCommand scrubQueueForNodeTypes "
                     "ingestConfigResponse nextDecimal parseRepeat parseManualPosition parseShowLoad "
                     "parseShowLoadN hexNyb parseCtrlBegin parseCtrlData parseCtrlSet "
                     "sendManualFire sendClockSync sendStartLoad sendShowLoad sendShowLoadN sendShowStart "
                     "sendBeatFlash sendGeneric sendGenericTimed armsFollowUp dispatchOneCommand "
                     "processSerialCommandBody processSerialCommand"),
        "}",
    ])


OMNI = DEVICES / "byh_omni"

OMNI_BASE_STUBS = r"""
using ::CtrlSet;
auto& Host = Serial;
bool isSx() { return sx; }
struct { bool switchlessBase; uint8_t radio; } dcfg;
bool rfSwitchActive, txIsRetryRound;
uint8_t rfArcCmd = 8, rfArcPoll = 2;
uint32_t esp_random() { return 10; }
void delayMicroseconds(int) {}
void sendBroadcastFrame(const BroadcastControlMessage&) { broadcasts++; }
void rf433Cancel() {}
bool rf433Parse(const char*, uint64_t*, uint8_t*) { return false; }
bool startRfSwitch(int,int,int,int) { return false; }
namespace omni_hub { void wifiReset() {} }
namespace omni_sx { enum { PROFILE_COUNT = 4 }; }
STUB(reportWifiConfig) STUB(handleWifiSet) STUB(reportHostInputs) STUB(queueDmxCommand)
STUB(rf433Enqueue) STUB(emitRfSwitch) STUB(handleVirtualSwitch)
"""


def omni_base_code():
    s = (OMNI / "omni_dongle.cpp").read_text()
    stubs = DONGLE_STUBS.replace("int8_t rxTxPowerDbm;", """
        uint8_t stateFlags, radio, rxProfile, rxRfGen, rxRfPendingGen, rxBackupCh;
        bool extValid;
        int8_t rxPowerCapDbm, rxTxPowerDbm;""")
    stubs = re.sub(r"^bool sendBroadcastControl.*$", "", stubs, flags=re.M)
    return "\n".join([
        '#include "omni_dmx_parse.h"',
        "#define SX_MAX_PAYLOAD 122",
        "namespace dongle {",
        block(s, "enum MessageType {", 'static_assert(sizeof(ReceiverConfigResponseMessage) == 17, "config response wire layout changed");'),
        block(s, "struct QueuedCommand {", "int cmdQueueCount = 0;"),
        block(s, "enum QueueRank", "\n};"),
        block(s, "constexpr uint8_t DMX_LOAD_SLOTS", '"DMX frame size");'),
        block(s, "#define SCRUB_ALL_TYPES", "TYPE_BIT(DMX_RDM))"),
        block(s, "#define BCAST_BURST_COUNT", "static uint32_t bcastRepeatDueMs = 0;"),
        defines(s, "CMD_NOT_DELIVERED CMD_HANDLED CMD_DROPPED CMD_REJECTED CONFIG_FOLLOWUP_MS "
                   "FOLLOWUP_MS POLL_BACKOFF_MAX_ROUNDS"),
        defines(DONGLE, "RF_RXG_BOOST RF_RXG_GAIN_MASK"),
        stubs, OMNI_BASE_STUBS,
        *re.findall(r"^#define DONGLE_CAPS_.*", s, re.M),
        "int baseCaps() { struct { int caps; int& operator[](const char*) { return caps; } } doc;",
        block(s, 'doc["caps"] =', ";"), "return doc.caps; }",
        functions(s, "releaseDmxSlot isQueueFull isQueueEmpty enqueueCommand isPriorityType "
                     "evictNewestNonPriority queueRank insertCommandAt queueInsertPos enqueuePriorityCommand "
                     "requeueForRetry nodeHasQueuedPriority dequeueCommand scrubQueueForNodeTypes "
                     "takeQueuedLoadN isRoundRobinType dmxCommandType sendBroadcastControl ingestConfigResponse "
                     "parseRepeat parseManualPosition parseShowLoad parseShowLoadN hexNyb parseCtrlBegin "
                     "parseCtrlData parseCtrlSet sendManualFire sendClockSync sendStartLoad sendShowLoad "
                     "sendShowLoadN sendShowStart sendBeatFlash sendGeneric sendGenericTimed armsFollowUp "
                     "dispatchOneCommand processSerialCommandBody processSerialCommand"),
        "}",
    ])


OMNI_RECEIVER_STUBS = r"""
using ::ReceiverConfigExt;
uint32_t rxMs;
void handleClockSync(ClockSyncMessage*, uint8_t, uint32_t) {}
bool dmx, updating;
bool isDmxReceiver() { return dmx; }
bool otaIsActive() { return updating; }
bool isSx() { return sx; }
uint8_t detectedBoards = 8, radioKind, sxProfile = 0xff, rfGen, rfPendingGen = 0xff;
int8_t sxPowerCapDbm = 127;
uint8_t rfRxGainNow() { return 0; }
int txPowerAppliedDbm() { return 0; }
struct { uint32_t buildMaxUs; } rft;
namespace omni_sx {
  uint8_t effectiveChannel(uint8_t ch) { return ch; }
  uint8_t backupChannel() { return 0xff; }
}
namespace omni_dmx {
  void reset() {} void stop() {} void cancelRdm() {}
  DmxStatus status() { return {}; }
}
void syncDmxShow(bool) {}
"""


def receiver_code(omni=False):
    s = (OMNI / 'byh_omni.ino').read_text() if omni else RECEIVER
    end = ('static_assert(sizeof(ReceiverConfigResponseMessage) == 17, "config response wire layout changed");'
           if omni else "#define RECEIVER_CONFIG_RESPONSE_EXT_LEN (RECEIVER_CONFIG_RESPONSE_LEN + 8)")
    return "\n".join([
        '#include "omni_proto_ext.h"' if omni else "",
        "namespace rx {",
        block(s, "enum MessageType {", "\n};"),
        block(s, "struct ManualFireMessage {", end),
        ("#define BOARD_TYPE 1\n#include \"omni_version.h\"" if omni else
         "#undef BOARD_TYPE\n#define BOARD_TYPE 0\n#undef FW_VERSION\n#define FW_VERSION 40"),
        defines(s, "SHIFT_IN_DELAY_US SHIFT_IN_LATCH_DELAY_US BCAST_DEDUP_WINDOW_MS"),
        RECEIVER_STUBS, OMNI_RECEIVER_STUBS if omni else "",
        *re.findall(r"^uint32_t COLOR_(?:CONT|FIR|CTRL)\w+ = .+", s, re.M),
        block(s, "uint32_t targetTimes[257];", "bool fireChanged = false;"),
        block(s, "ControlCues controlCues;", "uint32_t lastOutputWriteUs = 0;"),
        block(s, "#define BEAT_FLASH_LEDS", "bool     beatFlashLit = false;"),
        block(s, "uint8_t lastBroadcastSeq = 0;", "uint32_t lastBroadcastMs = 0;"),
        "void resetSystem(); void refreshFiring(); void fireTarget(uint8_t);\n"
        "void handleGeneric(GenericMessage*, uint8_t); void handleShowStart(ShowStartMessage*);",
        functions(s, "zeroTargets handleManualFire handleStartLoad validPosition loadOneCue recheckLoadComplete "
                     "handleShowLoad handleShowLoadN showPosition positionCount updateControlCues "
                     "writeControlCues handleCtrlLoad handleCtrlSet handleBeatFlash beatFlashDue "
                     "handleBroadcast handleShowStart resetSystem "
                     "fireTarget handleGeneric receiverIdleForOta currentStateFlags readInputShiftRegister "
                     "inputSnapshot buildStatus buildConfigResponse buildConfigExt runPlayLoop "
                     "inputPinToBitPosition bitPositionToInputPin displayInputStates refreshFiring"),
        "void dispatch(uint8_t* buf, uint8_t msgSize) {\n  switch (buf[0]) {",
        block(s, "      case CTRL_LOAD:\n" if omni else "      case MANUAL_FIRE:\n", "      case OTA_BEGIN:", keep_end=False),
        "  }\n}",
        "void loopSteps() {",
        block(s, "    updateControlCues();\n    runPlayLoop();", "    writeControlCues();") if omni else
        block(s, "  updateControlCues();\n  runPlayLoop();", "  writeControlCues();\n"),
        block(s, "  bool doRefresh = false;", "  if (doRefresh) refreshFiring();"),
        "}",
        "}",
    ])


TEST = r"""
void deliver(const uint8_t* frame, uint8_t len) {
  uint8_t buf[32];
  memcpy(buf, frame, len);
  rx::dispatch(buf, len);
}

const uint32_t PURPLE = 0x6E00B4, CYAN = 0x009696, PINK = 0xFF286E;
int seq = 0;
// Give the dongle a line and return its result once the queue is empty.
int say(const std::string& line) {
  int mine = ++seq;
  dongle::processSerialCommand(String("#" + std::to_string(mine) + " " + line));
  while (!dongle::isQueueEmpty()) dongle::dispatchOneCommand(0);
  for (auto& r : dongle::results) if (r.first == mine) return r.second;
  assert(!"no K line");
  return -1;
}
void queue(const std::string& line) {
  dongle::processSerialCommand(String("#" + std::to_string(++seq) + " " + line));
}
void load(const std::vector<const char*>& lines) { for (auto line : lines) assert(say(line) == 1); }
void start(int inMs = 0) {
  assert(say("showstart RX5 " + std::to_string(rx::getSynchronizedTime() + inMs) + " 0 7 1") == 1);
  assert(say("play RX5 0 1") == 1);
}
void step() { ++tick; rx::loopSteps(); }
void run(int ms) { while (ms--) step(); }
bool allOff() { for (bool o : rx::out) if (o) return false; return true; }
rx::ReceiverStatusMessage status() { rx::ReceiverStatusMessage m; rx::buildStatus(&m); return m; }
bool ctrlFlag() { return status().stateFlags & 0x40; }
uint32_t led(int p) { rx::displayInputStates(rx::inputSnapshot()); return rx::strip.px[p]; }
void fresh() {
  radioDead = false;
  say("reset RX5 1");
  dongle::console.clear();
  memset(rx::connected, 0, sizeof(rx::connected));
  run(20);
  assert(allOff() && !ctrlFlag() && !rx::loadComplete);
}
const char* HEX26 = "00000000000000000000000000";

void testCapabilities() {
#if OMNI_BASE
  assert(dongle::baseCaps() & 0x400);
  dongle::dcfg.switchlessBase = true;
  assert(dongle::baseCaps() & 0x400);
  dongle::dcfg.switchlessBase = false;
#endif
  // Before the receiver has said that it can.
  assert(say("ctrlset RX5 3 1000 0 5000") == 3 && dongle::console == "CV NOCTRL RX5\n" && !framesSent);
  uint8_t buf[RECEIVER_CONFIG_RESPONSE_EXT_LEN];
  rx::buildConfigResponse((rx::ReceiverConfigResponseMessage*)buf);
  rx::buildConfigExt((rx::ReceiverConfigExt*)(buf + RECEIVER_CONFIG_RESPONSE_LEN));
  assert(sizeof(buf) == 25);
  // The layout that byh_omni dongles read.
  const omni::ReceiverConfigExt* o = (const omni::ReceiverConfigExt*)(buf + 17);
  assert((buf[12] & 0x80) && o->ver == 1 && o->powerCapDbm == 127 && o->profile == 0xFF &&
         o->backupChannel == 0xFF && o->rfPendingGen == 0xFF && o->reserved[0] == 2);
  assert(dongle::ingestConfigResponse(buf, 17, 0) && dongle::receivers[0].caps2 == 0);   // cut short
  assert(dongle::ingestConfigResponse(buf, sizeof(buf), 0) && dongle::receivers[0].caps2 == 2);
  assert(dongle::receivers[0].cuesAvailable == 64 && dongle::receivers[0].rxRfChannel == 85);
  // An older receiver has no extension.
#if OMNI_BASE
  queue("ctrlset RX5 3 1000 0 5000");
  assert(!dongle::isQueueEmpty());
#endif
  buf[12] &= 0x7F;
  assert(dongle::ingestConfigResponse(buf, 17, 0) && dongle::receivers[0].caps2 == 0);
  assert(dongle::isQueueEmpty());
  dongle::receivers[0].caps2 = dongle::receivers[1].caps2 = 2;
#if OMNI_BASE
  dongle::receivers[0].stateFlags = STATE_FLAG_DMX;
  assert(say("ctrlset RX5 3 1000 0 5000") == 3 && !framesSent);
  dongle::receivers[0].stateFlags = 0;
#endif
#if OMNI_RECEIVER
  rx::dmx = true;
  rx::ReceiverConfigExt ext;
  rx::buildConfigExt(&ext);
  assert(!(ext.reserved[0] & RX_CAP2_CONTROL));
  CtrlSet frame = {rx::CTRL_SET, 3, 1000, 0, 5000};
  rx::dispatch((uint8_t*)&frame, sizeof(frame));
  assert(!rx::controlCues.anyActive());
  rx::dmx = false;
  rx::updating = true;
  rx::dispatch((uint8_t*)&frame, sizeof(frame));
  assert(!rx::controlCues.anyActive());
  rx::updating = false;
#endif
}

void testLines() {
  fresh();
  int before = framesSent;
  for (auto bad : {"ctrlbegin RX5 7 0 0 1", "ctrlbegin RX5 7 0 256 1", "ctrlbegin RX5 65536 0 1 1",
                   "ctrlbegin RX5 7 129 1 1", "ctrlbegin RX5 7 0 1", "ctrlbegin RX5 7 0 1 4294967296",
                   "ctrlbegin RX5 7 0 1 1 1", "ctrldata RX5 1 0", "ctrldata RX5 1 0 00",
                   "ctrldata RX5 256 0 00000000000000000000000000", "ctrldata RX5 1 255 00000000000000000000000000",
                   "ctrldata RX5 1 0 0000000000000000000000000g", "ctrldata RX5 1 0 000000000000000000000000000000",
                   "ctrldata RX5 1 254 0000000000000000000000000000000000000000000000000000",
                   "ctrlset RX5 128 0 0 0", "ctrlset RX5 255 100 0 5000", "ctrlset RX5 3 9 0 5000",
                   "ctrlset RX5 3 10 9 5000", "ctrlset RX5 3 10 0 0", "ctrlset RX5 3 10 0", "ctrlset RX5 -1 0 0 0",
                   "ctrlset RX5 3 65536 0 5000", "ctrlset RX5 3 10 0 5000 1"}) {
    dongle::console.clear();
    assert(say(bad) == 3);
    assert(dongle::console == "CV " + std::string(bad, strchr(bad, ' ')) + "\n");
  }
  assert(framesSent == before);
  radioDead = true;
  assert(say("ctrlset RX5 3 1000 0 5000") == 0 && framesSent == before + 2);   // tried twice
  radioDead = false;
}

void testQueue() {
  fresh();
  using namespace dongle;
  // Behind the commands that jump the queue, ahead of the rest, in order.
  queue("sync RX5 0"); queue("showloadn RX5 1 5000 1");
  queue("ctrlset RX5 3 1000 0 5000"); queue("ctrlset RX6 3 1000 0 5000"); queue("ctrlset RX5 3 0 0 0");
  queue("fire RX5 1");
  std::vector<int> order;
  QueuedCommand c;
  std::vector<int> onMs;
  while (dequeueCommand(c)) {
    order.push_back(c.messageType);
    if (c.messageType == CTRL_SET) onMs.push_back(c.targetNodeID * 10000 + ((dongle::CtrlSet*)c.ctrl_frame)->onMs);
  }
#if OMNI_BASE
  // Omni preserves arrival order among equal-priority commands.
  assert((order == std::vector<int>{CTRL_SET, CTRL_SET, CTRL_SET, MANUAL_FIRE, CLOCK_SYNC, SHOW_LOADN}));
#else
  assert((order == std::vector<int>{MANUAL_FIRE, CTRL_SET, CTRL_SET, CTRL_SET, CLOCK_SYNC, SHOW_LOADN}));
#endif
  assert((onMs == std::vector<int>{51000, 61000, 50000}));

  // A full queue makes room, also where the ring wraps.
  for (int i = 0; i < MAX_COMMANDS_IN_QUEUE; i++) queue("sync RX6 0");
  queue("ctrlset RX5 3 1000 0 5000"); queue("ctrlset RX5 3 0 0 0");
  assert(cmdQueueCount == MAX_COMMANDS_IN_QUEUE);
  dequeueCommand(c); assert(((dongle::CtrlSet*)c.ctrl_frame)->onMs == 1000);
  dequeueCommand(c); assert(((dongle::CtrlSet*)c.ctrl_frame)->onMs == 0);
  while (dequeueCommand(c)) assert(c.messageType == CLOCK_SYNC);

  // A stop drops what is queued for that receiver only.
  auto fill = [] {
    queue("ctrlbegin RX5 7 0 1 1"); queue(std::string("ctrldata RX5 1 0 ") + HEX26);
    queue("ctrlset RX5 3 1000 0 5000"); queue("ctrlset RX6 3 1000 0 5000");
  };
  fill(); queue("stop RX5 0 1");
  assert(cmdQueueCount == 2);
  dequeueCommand(c); assert(c.messageType == GENERIC_STOP && c.targetNodeID == 5);
  dequeueCommand(c); assert(c.messageType == CTRL_SET && c.targetNodeID == 6);
  // A broadcast stop drops them for everyone, or for the receivers in its show.
  fill(); queue("bcast 1 0 0"); assert(isQueueEmpty());
#if OMNI_BASE
  assert(broadcasts == BCAST_BURST_COUNT);
#else
  assert(broadcasts == 1);
#endif
  receivers[1].showId = 9;
  fill(); queue("bcast 1 9 0"); assert(cmdQueueCount == 3);
  queue("bcast 2 0 0"); assert(cmdQueueCount == 3);
  while (dequeueCommand(c)) assert(c.targetNodeID == 5);
  receivers[1].showId = 0;
#if OMNI_BASE
  // Lose an ACK, then stop before the queued retry can turn the output on.
  radioDead = true;
  queue("ctrlset RX5 3 1000 0 5000");
  dispatchOneCommand(0);
  assert(cmdQueueCount == 1 && (commandBuffer[cmdQueueHead].qflags & QF_RETRY));
  radioDead = false;
  assert(say("stop RX5 0 1") == 1);
  run(20);
  assert(allOff() && !ctrlFlag());
#endif
}

void testLoading() {
  // Two halves in either order, data out of order and repeated.
  fresh();
  assert(say(MIXED[0]) == 1);
  assert(say(MIXED[2]) == 1 && say(MIXED[2]) == 1 && say("showloadn RX5 1 500 0") == 1);
  assert(!rx::loadComplete && !rx::controlCues.ready());
  assert(say(MIXED[1]) == 1 && rx::controlCues.ready() && !rx::loadComplete);
  assert(say("showloadn RX5 1 900 1") == 1 && rx::loadComplete && rx::currentShowId == 7);
  assert((status().showState & 0x7FFF) == (7 | 1 << 14));
  assert(say(MIXED[1]) == 1 && rx::loadComplete);

  // A repeat must not count twice.
  fresh();
  load(FULL);   // so nothing left over looks like the missing event
  assert(say(MIXED[0]) == 1 && say(MIXED[1]) == 1 && say(MIXED[1]) == 1 && say(MIXED[2]) == 1);
  assert(rx::controlCues.ready());

  // Wrong tag, past the end, or no load open.
  fresh();
  assert(say(RELAY[1]) == 1 && !rx::controlCues.hasEvents() && !rx::loadComplete);
  assert(say(RELAY[0]) == 1);
  int tag = 0;
  sscanf(RELAY[1], "ctrldata RX5 %d", &tag);
  assert(say("ctrldata RX5 " + std::to_string(tag ^ 1) + " 0 " + HEX26) == 1);
  assert(say("ctrldata RX5 " + std::to_string(tag) + " 1 " + HEX26) == 1);
  assert(!rx::loadComplete);
  // Good data for another load.
  std::string event = strrchr(RELAY[1], ' ') + 1;
  assert(say("ctrldata RX5 " + std::to_string(tag ^ 1) + " 0 " + event) == 1 && !rx::loadComplete);
  // Damaged but believable (another duration): refused, and a second try loads.
  event[8] ^= 1;
  assert(say("ctrldata RX5 " + std::to_string(tag) + " 0 " + event) == 1 && !rx::loadComplete);
  assert(say(RELAY[1]) == 1 && rx::loadComplete);

  for (auto* bad : {&OVERLAP, &UNORDERED, &NO_SUCH_CUE, &SHORT_PHASE, &TOO_LATE}) {
    load(*bad);
    assert(!rx::loadComplete && rx::expectedTargets == 0);
  }
  load(FULL);
  assert(rx::loadComplete);
  rx::NUM_BOARDS = 1; load(FULL); assert(!rx::loadComplete); rx::NUM_BOARDS = 8;

  // A cue cannot both fire and switch, in either order.
  fresh();
  load(MIXED);
  assert(say("showloadn RX5 2 500 3 900 1") == 1 && !rx::targetLoaded[3] && !rx::loadComplete);
  fresh();
  assert(say(MIXED[0]) == 1 && say("showloadn RX5 2 500 3 900 1") == 1);
  assert(say(MIXED[1]) == 1 && say(MIXED[2]) == 1 && !rx::loadComplete && !rx::controlCues.ready());
  start(); run(12000);
  assert(allOff() && !rx::isPlaying);

  // A plain load replaces it. A receiver with control cues still takes one.
  fresh();
  load(RELAY);
  assert(say("startload RX5 1 7") == 1 && !rx::controlCues.hasEvents() && !rx::loadComplete);
  assert(say("showloadn RX5 1 500 3") == 1 && rx::loadComplete);
  assert(say("fire RX5 3") == 1 && rx::out[3]);
  fresh();
  load(RELAY);
  assert(say("fire RX5 3") == 1 && !rx::out[3] && !rx::targetFiring[3]);
  assert(say("fire RX5 4") == 1 && rx::out[4]);
}

void testShow() {
  // Control events only: loads, plays and ends.
  fresh();
  load(RELAY);
  start(500);
  uint32_t zero = tick + 500, on = 0, off = 0;
  bool was = false;
  while (rx::isPlaying) {
    step();
    assert(ctrlFlag() == rx::out[3] || !rx::isPlaying);
    if (rx::out[3] && !was) on = tick - zero;
    if (!rx::out[3] && was) off = tick - zero;
    was = rx::out[3];
    assert(tick - zero < 100000 || tick < zero);
  }
  assert(on == 1000 && off - on == 2000 && allOff());
  assert(!rx::startReady && !rx::currentShowId && !rx::controlCues.uses(3));

  // 30 Hz at 30%: 300 pulses of 10 ms.
  fresh();
  load(STROBE);
  start();
  int pulses = 0, onMs = 0, offFlag = 0;
  was = false;
  while (rx::isPlaying) {
    step();
    pulses += rx::out[0] && !was;
    onMs += rx::out[0];
    offFlag += !rx::out[0] && ctrlFlag();
    was = rx::out[0];
  }
  assert(pulses == 300 && onMs == 3000 && offFlag > 6000);

  // Cues at 0.5 and 0.9 s, events to 9 s. Still playing until the last ends.
  fresh();
  load(MIXED);
  assert(say("showloadn RX5 2 500 0 900 1") == 1 && rx::loadComplete);
  start();
  run(600); assert(rx::out[0] && !rx::out[3]);
  run(600); assert(!rx::out[0] && rx::targetFired[1] && rx::out[3] && rx::isPlaying);
  run(5500); assert(rx::isPlaying && rx::startReady && rx::currentShowId == 7 && !ctrlFlag());
  run(2000); assert(rx::out[3] && ctrlFlag());
  run(400); assert(!rx::isPlaying && allOff());

  // Joining late skips what is over and plays only what is left.
  fresh();
  load(RELAY);
  start(-2500);
  run(5); assert(rx::out[3]);
  run(490); assert(rx::out[3]);
  run(10); assert(!rx::out[3] && !rx::isPlaying);

  // The radio going away changes nothing.
  fresh();
  load(RELAY);
  start();
  radioDead = true;
  run(1100); assert(rx::out[3]);
  run(2000); assert(allOff() && !rx::isPlaying);

  // One ends as the next starts on the same cue.
  fresh();
  load(BACK_TO_BACK);
  start();
  run(1500); assert(rx::out[3]);
  run(515); assert(!rx::out[3] && ctrlFlag());
  run(1100); assert(!rx::isPlaying);
}

void testPause() {
  fresh();
  load(RELAY);
  start();
  run(1500); assert(rx::out[3]);
  assert(say("pause RX5 0 1") == 1);
  run(4); assert(allOff() && !ctrlFlag() && rx::isPaused);
  run(5000); assert(allOff());
  assert(say("play RX5 0 1") == 1);
  int onMs = 0;
  while (rx::isPlaying) { step(); onMs += rx::out[3]; }
  assert(onMs >= 1497 && onMs <= 1501);

  // A play ahead of its time must not repeat what ended just before the pause.
  fresh();
  load(MIXED); say("showloadn RX5 2 500 0 900 1");
  start();
  run(6100); assert(!rx::out[3]);
  assert(say("pause RX5 0 1") == 1);
  run(1000);
  assert(say("play RX5 " + std::to_string(rx::getSynchronizedTime() + 300) + " 1") == 1);
  for (int i = 0; i < 1000; i++) { step(); assert(!rx::out[3]); }
  run(1250); assert(rx::out[3]);
  // Paused and resumed ahead of time while on.
  assert(say("pause RX5 0 1") == 1);
  run(100); assert(allOff());
  assert(say("play RX5 " + std::to_string(rx::getSynchronizedTime() + 300) + " 1") == 1);
  run(295); assert(allOff());
  run(10); assert(rx::out[3]);
}

void testStops() {
  for (auto line : {"stop RX5 0 1", "reset RX5 1", "startload RX5 1 8", STROBE[0]}) {
    fresh();
    load(RELAY);
    start();
    assert(say("ctrlset RX5 40 1000 0 15000") == 1);
    run(1500);
    assert(rx::out[3] && rx::out[40] && ctrlFlag());
    assert(say(line) == 1);
    assert(allOff() && !ctrlFlag());                 // before the loop goes on
    run(3000);
    assert(allOff());
  }
  // Both implementations clear control actions immediately. Omni also
  // ends any pulse already in progress, as it has since v53.
  fresh();
  assert(say("ctrlset RX5 40 1000 0 15000") == 1);
  assert(say("fire RX5 1") == 1);
  run(5); assert(rx::out[40] && rx::out[1]);
  uint8_t stop[13] = {20, 1, 99};
  rx::handleBroadcast(stop, sizeof(stop));
  assert(!rx::out[40] && rx::out[1] == !OMNI_RECEIVER);
  run(250); assert(allOff());
  // The same show again after a stop.
  load(RELAY); start(); run(1100); assert(rx::out[3]);
  say("ctrlset RX5 255 0 0 0"); say("stop RX5 0 1");
  start(); run(1100); assert(rx::out[3]);
}

void testManual() {
  fresh();
  assert(rx::receiverIdleForOta());
  assert(say("ctrlset RX5 3 1000 0 5000") == 1);
  assert(ctrlFlag() && !rx::receiverIdleForOta());   // the answer to it already says so
  run(1); assert(rx::out[3]);
  run(4000); assert(say("ctrlset RX5 3 1000 0 5000") == 1);
  run(4990); assert(rx::out[3]);
  run(20); assert(allOff() && !ctrlFlag() && rx::receiverIdleForOta());
  assert(say("ctrlset RX5 3 1000 0 60000") == 1);    // held to 15 s
  run(14990); assert(rx::out[3]);
  run(20); assert(allOff());

  // Repeating the same setting does not restart the switching.
  assert(say("ctrlset RX5 3 700 700 5000") == 1);
  uint32_t from = tick;
  for (int i = 0; i < 7000; i++) {
    if (i % 500 == 0) say("ctrlset RX5 3 700 700 5000");
    step();
    uint32_t phase = (tick - from) % 1400;
    if (phase != 0 && phase != 700) assert(rx::out[3] == (phase < 700));
  }
  assert(say("ctrlset RX5 3 100 100 5000") == 1);
  run(50); assert(rx::out[3]);
  assert(say("ctrlset RX5 3 0 0 0") == 1);
  run(5); assert(allOff() && !ctrlFlag());

  // Refused: no such cue, or loaded to fire.
  rx::NUM_BOARDS = 1;
  assert(say("ctrlset RX5 8 1000 0 5000") == 1); run(5); assert(allOff());
  rx::NUM_BOARDS = 8;
  rx::noBoardsDetected = true;
  assert(say("ctrlset RX5 0 1000 0 5000") == 1); run(5); assert(allOff());
  rx::noBoardsDetected = false;
  assert(say("startload RX5 1 7") == 1 && say("showloadn RX5 1 500 3") == 1);
  assert(say("ctrlset RX5 3 1000 0 5000") == 1); run(5); assert(allOff());
  assert(say("ctrlset RX5 4 1000 0 5000") == 1); run(5); assert(rx::out[4]);

  // The newest source owns a cue.
  fresh();
  load(MIXED); say("showloadn RX5 2 500 0 900 1");
  start();
  say("ctrlset RX5 3 1000 1000 15000");
  run(990); assert(rx::out[3]);
  run(15);
  for (int i = 0; i < 995; i++) { step(); assert(rx::out[3]); }   // the event took over: no off part
  assert(say("ctrlset RX5 3 0 0 0") == 1);           // ends the event
  run(5); assert(!rx::out[3]);
  run(1000); assert(!rx::out[3]);
  assert(say("ctrlset RX5 3 1000 0 500") == 1); run(5); assert(rx::out[3]);
  run(600); assert(!rx::out[3]);                     // the ended event stays ended
  run(5000); assert(rx::out[3] && rx::isPlaying);    // the next one runs
  assert(say("ctrlset RX5 40 1000 0 5000") == 1); run(5);
  assert(say("ctrlset RX5 255 0 0 0") == 1);         // all off ends the last event too
  run(5); assert(allOff() && !rx::isPlaying);

  // Millisecond clock wrap.
  fresh();
  uint32_t keep = tick;
  tick = UINT32_MAX - 100;
  assert(say("ctrlset RX5 3 1000 0 500") == 1);
  run(490); assert(rx::out[3]);
  run(20); assert(allOff());
  tick = keep;
}

void testFireDuringSwitching() {
  // One cue fires while 63 others switch at 30 Hz.
  fresh();
  load(FIRE_AND_FAST);
  assert(say("showloadn RX5 1 1000 0") == 1 && rx::loadComplete);
  start();
  rx::fastestWrites = 1000000;
  int onMs = 0, first = 0;
  bool was = false;
  for (int i = 1; rx::isPlaying; i++) {
    step();
    onMs += rx::out[0];
    if (rx::out[0] && !was) first = i;
    was = rx::out[0];
    for (int p = 2; p < 64; p++) assert(rx::out[p] == rx::out[1]);
  }
  assert(first == 1000 && onMs == 250);

  // Cues out of step with each other: control-only writes keep their distance.
  fresh();
  for (int p = 0; p < 20; p++) {
    say("ctrlset RX5 " + std::to_string(p) + " " + std::to_string(10 + p) + " 23 15000");
    step();
  }
  run(5);
  rx::fastestWrites = 1000000;
  run(3000);
  assert(rx::fastestWrites == 4);
  assert(say("fire RX5 63") == 1 && rx::out[63]);    // a fire pulse does not wait
}

void testContinuityAndLeds() {
  fresh();
  rx::connected[3] = rx::connected[10] = true;
  load(MIXED); say("showloadn RX5 2 500 0 900 1");
  run(2);
  assert(led(3) == CYAN && led(8) == PURPLE && led(0) == 0xB40000 && led(10) == 0x0000AF);
  assert(status().cont64_0 == (1ULL << 3 | 1ULL << 10));
  start();
  for (int i = 0; i < 6800; i++) {
    step();
    // The output pulls its own sense line low; nobody sees that.
    assert(status().cont64_0 & 1ULL << 3);
    if (rx::out[3]) assert(led(3) == PINK);
    if (i > 2010 && i < 2990) assert(led(8) == PINK);
  }
  assert(led(3) == CYAN && led(8) == PURPLE && led(0) == 0x0000FF);
  // Disconnected while on: seen once the output is off.
  run(1400); assert(rx::out[3]);
  rx::connected[3] = false;
  run(20); assert(status().cont64_0 & 1ULL << 3);
  assert(say("ctrlset RX5 3 0 0 0") == 1);
  run(4); assert(!rx::out[3]);
  run(8); assert(!(status().cont64_0 & 1ULL << 3));
  // Over: unloaded colours.
  run(1000); assert(!rx::isPlaying && led(3) == 0 && led(8) == 0);
  // By hand.
  rx::connected[20] = true;
  run(2); assert(led(20) == 0x0000AF);
  assert(say("ctrlset RX5 20 10 23 1000") == 1);
  int shows = rx::strip.shows;
  for (int i = 0; i < 990; i++) { step(); assert(led(20) == PINK && (status().cont64_0 & 1ULL << 20)); }
  assert(rx::strip.shows == shows + 1);              // not once per flash
  run(50); assert(led(20) == 0x0000AF);
}

// The host's sync test: a blank show, whose one cue is 23 days out, with the
// click track's beats. It has to flash exactly when a real show would, from
// the same frames, and never switch an output on.
void testSyncTest() {
  const std::string id = std::to_string(BLANK_SHOW_ID), cue = std::to_string(BLANK_CUE_MS);
  // A show with no cues at all never counts as loaded, so it can't start.
  fresh();
  assert(say("startload RX5 0 " + id) == 1 && !rx::loadComplete);
  // [time since the start in ms] of every beat and of the first output, for a
  // start 5 s from now while the base's clock is corrected now and then.
  auto play = [&](const std::string& show, int cues, const std::string& load, uint64_t* firstOut) {
    fresh();
    const std::string n = std::to_string(cues);
    assert(say("startload RX5 " + n + " " + show) == 1 && say("showloadn RX5 " + n + " " + load + " 2") == 1);
    assert(rx::loadComplete);
    int64_t offset = rx::clock_offset;
    uint64_t at = rx::getSynchronizedTime() + 5000;
    assert(say("showstart RX5 " + std::to_string(at) + " 0 " + show + " 1") == 1);
    assert(say("play RX5 0 1") == 1);
    assert(say("beatflash RX5 " + show + " 750 750 80 2") == 1);
    std::vector<int> beats;
    bool was = false;
    *firstOut = 0;
    for (int i = 0; i < 66000; i++) {
      if (i % 7000 == 6999) rx::clock_offset += i % 2000 < 1000 ? 3 : -2;
      step();
      bool on = rx::beatFlashDue();
      int64_t t = rx::getSynchronizedTime() - at;
      if (on && !was) beats.push_back((int)t);
      if (!allOff() && !*firstOut) *firstOut = t;
      was = on;
    }
    rx::clock_offset = offset;
    return beats;
  };
  uint64_t realOut, blankOut;
  std::vector<int> real = play("7", 2, "1500 3 65000 4", &realOut),
                   blank = play(id, 1, cue + " 3", &blankOut);
  assert(real.size() == 80 && real == blank);
  // The real show's cue at 1500 ms switches on with the second beat, and the
  // blank show's never does.
  assert(real[0] == 750 && real[1] == 1500 && realOut == 1500 && blankOut == 0);
  // It is still running then, and a stop or an unload ends it.
  // As the base reads the frame: 14 bits of show ID, then loaded and ready.
  assert(rx::isPlaying && (status().showState & 0x3FFF) == BLANK_SHOW_ID);
  assert(status().showState & (1 << 14) && status().showState & (1 << 15));
  assert(say("reset RX5 1") == 1 && !rx::isPlaying && !rx::loadComplete && rx::currentShowId == 0 && allOff());
  // Another show's start does nothing to a receiver that holds the blank one.
  assert(say("startload RX5 1 " + id) == 1 && say("showloadn RX5 1 " + cue + " 3 2") == 1);
  start();
  assert(rx::loadComplete && !rx::startReady && !rx::isPlaying);
  fresh();
}

int main() {
  testCapabilities();
  testSyncTest();
  testLines();
  testQueue();
  testLoading();
  testShow();
  testPause();
  testStops();
  testManual();
  testFireDuringSwitching();
  testContinuityAndLeds();
}
"""


class ControlCueTests(unittest.TestCase):
    def test_line_to_output(self):
        self.check_link(False, False)

    def test_omni_to_standalone(self):
        self.check_link(True, False)

    def test_omni_to_omni(self):
        for sx in (False, True):
            with self.subTest(sx=sx):
                self.check_link(True, True, sx)

    def test_standalone_to_omni(self):
        self.check_link(False, True)

    def check_link(self, base, receiver, sx=False):
        self.assertEqual((OMNI / "control_cues.h").read_bytes(), (DEVICES / "os4_receiver/control_cues.h").read_bytes())
        omni = (DEVICES / "byh_omni/omni_proto_ext.h").read_text()
        code = "\n".join([
            STUBS, f"#define OMNI_BASE {int(base)}\n#define OMNI_RECEIVER {int(receiver)}",
            f"bool sx = {int(sx)};",
            omni_base_code() if base else dongle_code(), receiver_code(receiver),
            "namespace omni {", block(omni, "struct ReceiverConfigExt {", "__attribute__((packed));"), "}",
            f"const uint32_t BLANK_CUE_MS = {BLANK_CUE_MS}u;\nconst uint16_t BLANK_SHOW_ID = {BLANK_SHOW_ID};",
            SHOWS, TEST])
        with tempfile.TemporaryDirectory() as folder:
            source, binary = Path(folder) / "test.cpp", Path(folder) / "test"
            source.write_text(code)
            subprocess.run(["c++", "-std=c++17", "-O1", "-g", "-fsanitize=address,undefined",
                            "-fno-sanitize=alignment", "-fno-sanitize-recover=all", "-Wall", "-Wno-unused-function",
                            "-Wno-unused-variable", "-Wno-vla-cxx-extension", f"-I{OMNI}", f"-I{DEVICES / 'os4_receiver'}", source, "-o", binary], check=True)
            subprocess.run([binary], check=True, timeout=60)


if __name__ == "__main__":
    unittest.main()
