"""Run the omni dongle's command queue, STOP, retry and 433 code against a
simulated radio."""
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

OMNI = Path(__file__).resolve().parents[1] / "byh_omni"


def function(source, name):
    """The definition (not a prototype) of a top-level function."""
    m = re.search(r"^(?:static )?(?:inline )?(?:void|bool|int|uint8_t|uint16_t|ReceiverInfo\*) "
                  + name + r"\([^;{]*\) *\{", source, re.M)
    line_end = source.index("\n", m.end())
    if source[m.end():line_end].rstrip().endswith("}"):
        return source[m.start():line_end]
    return source[m.start():source.index("\n}", m.end()) + 2]


def block(source, start, end):
    i = source.index(start)
    return source[i:source.index(end, i) + len(end)]


def run(code, *flags):
    with tempfile.TemporaryDirectory() as directory:
        binary = Path(directory) / "test"
        subprocess.run(["c++", "-std=c++17", "-Wall", "-Wno-unused-function", *flags,
                        "-x", "c++", "-", "-o", binary],
                       input=code, text=True, check=True)
        subprocess.run([binary], timeout=10, check=True)


class DongleQueueTests(unittest.TestCase):
    def test_queue(self):
        s = (OMNI / "omni_dongle.cpp").read_text()
        parts = [
            STUBS,
            '#include "control_cues.h"\n#include "omni_dmx_parse.h"\n#include "omni_rdm.h"',
            block(s, "enum MessageType {", "\n};"),
            CUE,
            block(s, "struct QueuedCommand {", "\n};"),
            block(s, "enum QueueRank", "\n};"),
            block(s, "constexpr uint8_t DMX_LOAD_SLOTS", '"DMX frame size");'),
            *re.findall(r"^#define (?:QF_\w+|POLL_BACKOFF_\w+|TYPE_BIT|FOLLOWUP_MS|"
                        r"CONFIG_FOLLOWUP_MS|SCRUB_ALL_NODES|SCRUB_ALL_TYPES).+", s, re.M),
            block(s, "#define SCRUB_ON_STOP", "TYPE_BIT(DMX_RDM))"),
            STATE,
        ]
        parts += [function(s, n) for n in (
            "reserveDmxSlot releaseDmxSlot "
            "isQueueFull isQueueEmpty enqueueCommand isPriorityType evictNewestNonPriority "
            "queueRank insertCommandAt queueInsertPos enqueuePriorityCommand requeueForRetry "
            "queueHeadIsPriority nodeHasQueuedPriority dequeueCommand "
            "scrubQueueForNodeTypes scrubQueueForNode takeQueuedLoadN isRoundRobinType exchangeRetries "
            "dmxCommandType parseDmxRdm parseDmxFrame nodeHasQueuedReset queueDmxCommand "
            "armsFollowUp").split()]
        parts += [SENDERS, function(s, "dispatchOneCommand"),
                  block(s, "struct Rf433Job {", "\n};"),
                  "#define RF433_QUEUE 32\nstatic Rf433Job rf433Jobs[RF433_QUEUE];\n"
                  "static uint8_t rf433Head = 0, rf433Count = 0;"]
        parts += [function(s, n) for n in
                  "rf433MidCue rf433Parse serviceRf433 rf433Enqueue rf433Cancel".split()]
        parts += [block(s, "struct BroadcastControlMessage {", "} __attribute__((packed));"),
                  block(s, "#define BCAST_BURST_COUNT", "static uint32_t bcastRepeatDueMs = 0;"),
                  "void sendBroadcastFrame(const BroadcastControlMessage&) {}",
                  "void delayMicroseconds(int) {}",
                  function(s, "sendBroadcastControl")]
        run("\n".join([*parts, TEST]), f"-I{OMNI}")

    def test_dmx_status_and_rdm_acks(self):
        s = (OMNI / "omni_dongle.cpp").read_text()
        parts = [
            STUBS,
            '#include "omni_proto_ext.h"',
            block(s, "enum MessageType {", "\n};"),
            block(s, "struct ReceiverStatusMessage {", "} __attribute__((packed));"),
            *re.findall(r"^#define (?:LEGACY_RECEIVER_STATUS_SIZE|RECEIVER_IDENT_CAP|MAX_"
                        r"(?:LATENCY_SAMPLES|SUCCESS_SAMPLES|RECEIVERS)|CONTINUITY_INDEX_CT|"
                        r"TYPE_BIT\(t\)|RXUPD_MIN_INTERVAL_MS|RX_CAP_STATUS_FLAGS) .+", s, re.M),
            block(s, "struct ReceiverInfo {", "\n};"),
            STATUS_STUBS,
        ]
        parts += [function(s, n) for n in (
            "emitDmxUpd emitRxUpd ingestStatusFrame emitDmxRdm ingestAckPayload serviceDmxTick"
        ).split()]
        run("\n".join([*parts, STATUS_TEST]), f"-I{OMNI}")

    def test_link_policy(self):
        run('#include "omni_link.h"\n' + LINK_TEST, f"-I{OMNI}")


STUBS = r"""
#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <map>
#include <string>
#include <utility>
#include <vector>
using String = std::string;
#define F(x) x
#define SX_MAX_PAYLOAD 122
struct { template <class T> void print(T) {} template <class T> void println(T) {}
         void write(char) {}
         template <class... A> void printf(A...) {} } Host;
uint32_t tick;
uint32_t esp_random() { return 0xef07; }
uint32_t millis() { return tick; }
void delay(uint32_t n) { tick += n; }
void esp_task_wdt_reset() {}
int debugMode = 0;
bool sx = true;
bool isSx() { return sx; }
"""

CUE = r"""
#define SHOW_LOADN_MAX_CUES 6
#define SHOW_LOADN_MAX_CUES_BIG 24
#define RX_CAP_BIG_FRAMES 0x08
struct ShowLoadNCue { uint32_t t; uint8_t p; } __attribute__((packed));
"""

STATE = r"""
#define MAX_COMMANDS_IN_QUEUE 16
QueuedCommand commandBuffer[MAX_COMMANDS_IN_QUEUE];
int cmdQueueHead = 0, cmdQueueTail = 0, cmdQueueCount = 0;
enum { CMD_NOT_DELIVERED, CMD_HANDLED, CMD_DROPPED, CMD_REJECTED };
uint16_t pendingSeq;
uint8_t cmdResult;
std::vector<std::pair<int, int>> results;   // (seq, result)
void emitCmdResult(uint16_t seq, uint8_t r) { if (seq) results.push_back({seq, r}); }
uint8_t rfArcPoll = 2, rfArcCmd = 8, traceLevelG = 0;
bool txIsRetryRound = false;
struct ReceiverInfo { uint16_t nodeID; const char* ident; uint8_t caps, pollMisses, skipRounds;
                      uint32_t followUpDueMs; uint8_t stateFlags = 0; uint16_t showId = 0;
                      struct { uint8_t nextSetId, nextRdmId; } dmx = {}; };
ReceiverInfo rx[] = {{1, "A", 0x08, 0, 0, 0}, {2, "B", 0x08, 0, 0, 0}, {3, "C", 0x08, 0, 0, 0}};
ReceiverInfo* receivers = rx;
uint8_t numReceivers = 3;
ReceiverInfo* getReceiverByNodeID(uint16_t n) { return n >= 1 && n <= 3 ? &rx[n - 1] : nullptr; }
ReceiverInfo* getReceiverByIdent(const String& ident, bool create) {
  assert(!create);
  for (auto& r : rx) if (ident == r.ident) return &r;
  return nullptr;
}
"""

SENDERS = r"""
struct Sent { int node, type, cues, attempts; bool ok; };
std::vector<Sent> sent;
std::vector<std::vector<uint8_t>> frames;
std::map<int, bool> dead;
static bool tx(uint16_t n, int type, int cues = 0) {
  bool ok = !dead[n];
  sent.push_back({n, type, cues, exchangeRetries(type) + 1, ok});
  return ok;
}
bool sendManualFire(uint16_t n, uint8_t, uint64_t) { return tx(n, MANUAL_FIRE); }
bool sendClockSync(uint16_t n, uint64_t, uint64_t) { return tx(n, CLOCK_SYNC); }
bool sendStartLoad(uint16_t n, uint8_t, uint16_t, uint64_t) { return tx(n, START_LOAD); }
bool sendShowLoad(uint16_t n, uint32_t, uint8_t, uint32_t, uint8_t, uint64_t) { return tx(n, SHOW_LOAD); }
bool sendShowLoadN(uint16_t n, const ShowLoadNCue*, uint8_t c, uint64_t) { return tx(n, SHOW_LOADN, c); }
bool sendShowStart(uint16_t n, uint64_t, uint8_t, uint16_t, uint64_t) { return tx(n, SHOW_START); }
bool sendGenericTimed(uint16_t n, int t, uint64_t, uint64_t) { return tx(n, t); }
bool sendGeneric(uint16_t n, int t, uint64_t) { return tx(n, t); }
bool sendCommandFrame(uint16_t n, const uint8_t* frame, uint8_t len, uint64_t) {
  frames.emplace_back(frame, frame + len);
  return tx(n, frame[0]);
}
template <class... A> bool sendConfigQuery(uint16_t n, A...) { return tx(n, RECEIVER_CONFIG_QUERY); }
template <class... A> bool sendBeatFlash(uint16_t n, A...) { return tx(n, BEAT_FLASH); }
int ones, zeros;
void sendOneMessage() { ones++; }
void sendZeroMessage() { zeros++; }
void rf433SendPulse(int, int) {}
"""

TEST = r"""
QueuedCommand cmd(int node, MessageType t, int seq, int repeat = 1, int flags = 0) {
  QueuedCommand c = {};
  c.targetNodeID = node; c.messageType = t; c.seq = seq; c.repeat_count = repeat; c.qflags = flags;
  return c;
}
void reset() {
  while (!isQueueEmpty()) { QueuedCommand c; dequeueCommand(c); releaseDmxSlot(c); }
  assert(dmxSlotsUsed == 0);
  results.clear(); sent.clear(); dead.clear(); frames.clear();
  for (auto& r : rx) r.pollMisses = r.skipRounds = 0;
}
void stop(int node, int seq, int flags = 0) {
  scrubQueueForNodeTypes(node, SCRUB_ON_STOP);
  enqueuePriorityCommand(cmd(node, GENERIC_STOP, seq, 5, flags));
}
bool has(int seq, int r) { for (auto& x : results) if (x.first == seq && x.second == r) return true; return false; }
int count(int node, int type) { int n = 0; for (auto& s : sent) n += s.node == node && s.type == type; return n; }

// Mimic processSerialCommand's ownership of immediate results.
void line(int seq, const char* command, const char* args, const char* ident = "A") {
  pendingSeq = seq;
  cmdResult = CMD_HANDLED;
  queueDmxCommand(dmxCommandType(command), command, ident, args);
  if (pendingSeq) emitCmdResult(pendingSeq, cmdResult);
}

void testDmxFrames() {
  uint8_t frame[SX_MAX_PAYLOAD], len;
  auto parse = [&](uint8_t type, const String& args) {
    return parseDmxFrame(type, args.c_str(), 97, frame, len);
  };
  for (bool radio : {false, true}) {
    sx = radio;
    uint8_t piece = sx ? 118 : 28;
    uint8_t values = sx ? 113 : 23;
    assert(parse(DMX_LOAD_BEGIN, "16383 65535 131072 4294967295 0"));
    std::vector<uint8_t> expected = {24,1,255,255,255,63,0,0,2,0,255,255,255,255,piece,0,0,0};
    assert(std::vector<uint8_t>(frame, frame + len) == expected);
    assert(parse(DMX_LOAD_DATA, "258 258 " + String(piece * 2, 'b')));
    assert(len == piece + 4 && frame[0] == 25 && frame[1] == 2 &&
           frame[2] == 2 && frame[3] == 1 && frame[len-1] == 0xbb);
    assert(!parse(DMX_LOAD_DATA, "1 0 " + String(piece * 2 + 2, 'f')));
    assert(parse(DMX_LOAD_DATA, "256 0 0f") && len == 5 && !frame[1] && frame[4] == 15);
    assert(parse(DMX_LOAD_COMMIT, "4660 305419896"));
    expected = {26,0,0x34,0x12,0x78,0x56,0x34,0x12};
    assert(std::vector<uint8_t>(frame, frame + len) == expected);
    assert(parse(DMX_SET, "512 655350 19 aB"));
    expected = {27,97,255,1,255,255,1,0,0,0xab};
    assert(std::vector<uint8_t>(frame, frame + len) == expected);
    assert(parse(DMX_SET, "257 0 0 ff*256") && frame[3] == 3 && frame[8] == 255 && len == 10);
    assert(parse(DMX_SET, "1 0 0 " + String(values * 2, '0')) && len == values + 9);
    assert(!parse(DMX_SET, "1 0 0 " + String(values * 2 + 2, '0')));
    assert(parse(DMX_SET, "1 0 0 w:" + String(values * 2 - 2, 'f')) && frame[3] == 4);
    assert(!parse(DMX_SET, "1 0 0 w:" + String(values * 2 + 2, 'f')));
    assert(parse(DMX_RDM, "4 3 11223344aabb 512 0"));
    expected = {28,97,4,3,0x11,0x22,0x33,0x44,0xaa,0xbb,0,2,0,0};
    assert(std::vector<uint8_t>(frame, frame + len) == expected);
    assert(parse(DMX_RDM, "1 0 0 0 0"));
    assert(parse(DMX_RDM, "3 63 0 511 26"));
  }
  for (auto s : {"0 1 10 0 0", "16384 1 10 0 0", "1 0 10 0 0", "1 65536 10 0 0",
                 "1 1 9 0 0", "1 1 131073 0 0", "1 1 10 0 1", "1 1 10 0 0 x"})
    assert(!parse(DMX_LOAD_BEGIN, s));
  for (auto s : {"0 0 00", "1 -1 00", "1 0 0", "1 0 ", "1 0 0x", "1 65536 00"})
    assert(!parse(DMX_LOAD_DATA, s));
  for (auto s : {"0 3", "1 3abc", "2 3 4", "1 4294967296", "1 -1", "1 0xff"})
    assert(!parse(DMX_LOAD_COMMIT, s));
  for (auto s : {"512 0 0 ffff", "0 0 0 ff", "1 655351 0 ff", "1 0 655351 00",
                 "1 0 0 w:ff", "258 0 0 ff*256", "1 0 0 ff*0", "1 0 0 ff*257", "1 0 0 ff ff"})
    assert(!parse(DMX_SET, s));
  for (auto s : {"0 0 0 0 0", "8 0 0 0 0", "2 64 0 0 0", "3 0 abc 1 0", "3 0 0 256 0",
                 "4 0 0 1 0", "4 0 1122ffffffff 1 0", "4 0 112233445566 513 0",
                 "5 0 112233445566 0 0", "6 0 112233445566 31 0", "7 0 0 0 0 0"})
    assert(!parse(DMX_RDM, s));
}

void testDmxQueue() {
  reset();
  rx[0].stateFlags = rx[1].stateFlags = STATE_FLAG_DMX;
  line(1, "dmxset", "1 0 0 ff");  // no allocation
  assert(has(1, CMD_DROPPED));
  static DmxSlot slots[DMX_SLOT_COUNT];
  dmxSlots = slots;
  line(2, "dmxset", "1 0 0 ff", "C");  // wrong role
  line(3, "dmxset", "1 0 0 ff", "unknown");
  line(4, "dmxset", "1 0 0 nope");
  assert(has(2, CMD_REJECTED) && has(3, CMD_REJECTED) && has(4, CMD_REJECTED));
  enqueueCommand(cmd(1, GENERIC_RESET, 5));
  line(6, "dmxset", "1 0 0 ff");
  assert(has(6, CMD_DROPPED) && !dmxSlotsUsed);
  line(7, "dmxset", "1 0 0 ff", "B");
  assert(dmxSlotsUsed);
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(has(7, CMD_HANDLED) && !dmxSlotsUsed);

  // Cue and pause outrank faders. RDM and all load messages retain FIFO order.
  reset();
  line(10, "dmxbegin", "1 1 10 0 0");
  line(11, "dmxdata", "1 0 00");
  line(12, "dmxcommit", "1 0");
  line(13, "dmxrdm", "1 0 0 0 0");
  line(14, "dmxset", "1 0 0 ff");
  enqueuePriorityCommand(cmd(3, MANUAL_FIRE, 15));
  enqueuePriorityCommand(cmd(1, GENERIC_PAUSE, 16));
  stop(3, 17); // removes 15
  enqueuePriorityCommand(cmd(3, MANUAL_FIRE, 18));
  while (!isQueueEmpty()) dispatchOneCommand(0);
  int order[] = {GENERIC_STOP, GENERIC_PAUSE, MANUAL_FIRE, DMX_SET, DMX_LOAD_BEGIN,
                 DMX_LOAD_DATA, DMX_LOAD_COMMIT, DMX_RDM};
  assert(sent.size() == 8 && !dmxSlotsUsed);
  for (int i = 0; i < 8; ++i) assert(sent[i].type == order[i]);
  for (int i = 24; i <= 28; ++i) assert(armsFollowUp(i));

  // A full load window cannot exhaust the four live slots, or vice versa.
  reset();
  for (int i = 0; i < 9; ++i) line(20+i, "dmxdata", "1 0 00");
  for (int i = 0; i < 4; ++i) line(30+i, "dmxset", "1 0 0 ff", "B");
  line(34, "dmxrdm", "1 0 0 0 0");
  assert(has(28, CMD_DROPPED) && has(34, CMD_DROPPED) && dmxSlotsUsed == 0xfff);
  stop(1, 40);
  assert(dmxSlotsUsed == 0xf00 && has(20, CMD_DROPPED));
  assert(scrubQueueForNode(2) == 4 && !dmxSlotsUsed && has(33, CMD_DROPPED));  // forget
  reset();
  line(41, "dmxbegin", "1 1 10 0 0");
  line(42, "dmxdata", "1 0 00");
  line(43, "dmxcommit", "1 0");
  line(44, "dmxrdm", "1 0 0 0 0");
  line(45, "dmxset", "1 0 0 ff");
  assert(scrubQueueForNodeTypes(SCRUB_ALL_NODES, SCRUB_ON_STOP) == 5 && !dmxSlotsUsed);

  reset();
  rx[0].showId = rx[2].showId = 11;
  rx[1].showId = 12;
  line(46, "dmxset", "1 0 0 aa");
  line(47, "dmxset", "1 0 0 bb", "B");
  enqueuePriorityCommand(cmd(3, MANUAL_FIRE, 48));
  assert(sendBroadcastControl(1, 11, 0));
  assert(has(46, CMD_DROPPED) && results.size() == 1 && dmxSlotsUsed == 0x200);
  assert(sendBroadcastControl(1, 0, 0));
  assert(has(47, CMD_DROPPED) && has(48, CMD_DROPPED) && !dmxSlotsUsed);

  // One failed exchange yields to fresh priority traffic, holding the same
  // slot, same payload and same ID until the third and final round.
  reset();
  rx[0].dmx.nextSetId = 255;
  rx[1].dmx.nextSetId = 14;
  uint8_t nextRdm = rx[0].dmx.nextRdmId;
  dead[1] = true;
  line(50, "dmxset", "1 100 300 fe");
  dispatchOneCommand(0);
  assert(dmxSlotsUsed == 0x100 && results.empty());
  line(51, "dmxset", "1 0 0 01", "B");
  dispatchOneCommand(0);
  assert(has(51, CMD_HANDLED) && frames[1][1] == 14 && dmxSlotsUsed == 0x100);
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(frames.size() == 4 && frames[0] == frames[2] && frames[0] == frames[3] &&
         frames[0][1] == 255 && has(50, CMD_NOT_DELIVERED) && !dmxSlotsUsed);
  assert(rx[0].dmx.nextSetId == 0 && rx[1].dmx.nextSetId == 15 &&
         rx[0].dmx.nextRdmId == nextRdm);

  // Full-queue eviction and both failed enqueue paths release their slot.
  reset();
  for (int i = 0; i < MAX_COMMANDS_IN_QUEUE - 1; ++i)
    enqueuePriorityCommand(cmd(3, GENERIC_PAUSE, 60+i));
  line(80, "dmxdata", "2 0 a0");
  line(81, "dmxcommit", "2 3");
  assert(has(81, CMD_DROPPED) && dmxSlotsUsed == 1);
  line(82, "dmxset", "1 0 0 aa");
  assert(has(80, CMD_DROPPED) && dmxSlotsUsed == 0x100);
  line(83, "dmxset", "1 0 0 bb");
  assert(has(83, CMD_DROPPED) && dmxSlotsUsed == 0x100);
  assert(scrubQueueForNode(1) == 1 && !dmxSlotsUsed);
  reset();
}

int main() {
  testDmxFrames();
  testDmxQueue();
  // A STOP drops the fire queued before it; a fire queued after it stays after it.
  reset();
  enqueuePriorityCommand(cmd(1, MANUAL_FIRE, 10));
  stop(1, 11);
  assert(has(10, CMD_DROPPED));
  enqueuePriorityCommand(cmd(1, MANUAL_FIRE, 12));
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(sent.size() == 2 && sent[0].type == GENERIC_STOP && sent[1].type == MANUAL_FIRE);
  assert(!count(1, 99) && has(11, CMD_HANDLED) && has(12, CMD_HANDLED));

  // Still true when the STOP has to be retried first.
  reset();
  dead[1] = true;
  stop(1, 20);
  enqueuePriorityCommand(cmd(1, MANUAL_FIRE, 21));
  dispatchOneCommand(0); dispatchOneCommand(0);
  assert(count(1, MANUAL_FIRE) == 0);
  dead[1] = false;
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(count(1, MANUAL_FIRE) == 1 && sent.back().type == MANUAL_FIRE);

  // Several fires behind it keep their order, and don't hold up other nodes.
  reset();
  dead[1] = true;
  stop(1, 22);
  enqueuePriorityCommand(cmd(1, MANUAL_FIRE, 23));
  enqueuePriorityCommand(cmd(2, MANUAL_FIRE, 24));
  enqueuePriorityCommand(cmd(1, MANUAL_FIRE, 25));
  dispatchOneCommand(0); dispatchOneCommand(0);
  assert(has(24, CMD_HANDLED) && count(1, MANUAL_FIRE) == 0);
  dead[1] = false;
  results.clear();
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(results.size() == 3 && results[0].first == 22 && results[1].first == 23 &&
         results[2].first == 25);

  // Stopping everything drops every node's fires and starts, not its polls.
  reset();
  enqueueCommand(cmd(2, CLOCK_SYNC, 30));
  enqueueCommand(cmd(3, SHOW_START, 31));
  enqueuePriorityCommand(cmd(1, MANUAL_FIRE, 32));
  assert(scrubQueueForNodeTypes(SCRUB_ALL_NODES, SCRUB_ON_STOP) == 2);
  assert(has(31, CMD_DROPPED) && has(32, CMD_DROPPED) && cmdQueueCount == 1);

  // Two dead receivers ahead of a live one: each costs it one short exchange.
  reset();
  dead[1] = dead[2] = true;
  stop(1, 40); stop(2, 41); stop(3, 42);
  int before = 0;
  while (!count(3, GENERIC_STOP)) { dispatchOneCommand(0); before = sent.size() - 1; }
  assert(before == 2 && sent[0].attempts == 3);
  // Known-dead receivers don't cost it anything.
  reset();
  dead[1] = dead[2] = true;
  stop(1, 43, QF_DEFER); stop(2, 44, QF_DEFER); stop(3, 45);
  dispatchOneCommand(0);
  assert(sent[0].node == 3 && has(45, CMD_HANDLED));
  // The poll that confirms the live one's STOP isn't starved.
  enqueueCommand(cmd(3, CLOCK_SYNC, 46));
  dispatchOneCommand(0); dispatchOneCommand(0);
  assert(count(3, CLOCK_SYNC) == 1);
  // A dead receiver gets the same number of attempts as before, one result.
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(count(1, GENERIC_STOP) * 3 == 5 * (rfArcCmd + 1));
  int k = 0; for (auto& x : results) k += x.first == 43;
  assert(k == 1 && has(43, CMD_NOT_DELIVERED));

  // A fire is one exchange only: a second one could fire it twice.
  reset();
  dead[1] = true;
  enqueuePriorityCommand(cmd(1, MANUAL_FIRE, 50));
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(sent.size() == 1 && sent[0].attempts == 9 && has(50, CMD_NOT_DELIVERED));

  // A retried ordinary command stays ahead of that receiver's later ones.
  reset();
  dead[1] = true;
  enqueueCommand(cmd(1, START_LOAD, 60, 3));
  enqueueCommand(cmd(1, SHOW_START, 61));
  dispatchOneCommand(0);
  dead[1] = false;
  while (!isQueueEmpty()) dispatchOneCommand(0);
  assert(sent[1].type == START_LOAD && sent[2].type == SHOW_START);

  // Loads sent with repeat 2 (what the host uses) merge into one frame.
  reset();
  for (int i = 0; i < 4; i++) {
    QueuedCommand c = cmd(1, SHOW_LOADN, 70 + i, 2);
    c.loadn_count = 6;
    enqueueCommand(c);
  }
  dispatchOneCommand(0);
  assert(sent.size() == 1 && sent[0].cues == 24 && isQueueEmpty() && results.size() == 4);

  // The buffer wraps without mixing up entries, and a full queue makes room.
  reset();
  for (int round = 0; round < 50; round++) {
    for (int i = 0; i < 5; i++) enqueueCommand(cmd(2, CLOCK_SYNC, 100 + i));
    stop(1, 200); stop(3, 201);
    results.clear();
    while (!isQueueEmpty()) dispatchOneCommand(0);
    int want[] = {200, 201, 100, 101, 102, 103, 104};
    assert(results.size() == 7);
    for (int i = 0; i < 7; i++) assert(results[i].first == want[i]);
  }
  reset();
  for (int i = 0; i < MAX_COMMANDS_IN_QUEUE; i++) enqueueCommand(cmd(2, CLOCK_SYNC, 100 + i));
  stop(1, 200);
  assert(cmdQueueCount == MAX_COMMANDS_IN_QUEUE && has(115, CMD_DROPPED));

  // 433: one repeat per pass, cues in order, STOP drops the rest.
  uint64_t bits; uint8_t n;
  assert(rf433Parse("1011", &bits, &n) && bits == 11 && n == 4);
  assert(!rf433Parse("10x1", &bits, &n) && !rf433Parse("", &bits, &n));
  reset();
  rf433Enqueue(0b1011, 4, 2, 80);
  rf433Enqueue(0, 4, 3, 81);
  assert(!rf433MidCue());
  serviceRf433();
  assert(ones == 3 && zeros == 1 && rf433MidCue() && results.empty());
  serviceRf433();
  assert(has(80, CMD_HANDLED) && !rf433MidCue());   // ordinary traffic gets a turn here
  serviceRf433();
  assert(zeros == 6);
  rf433Cancel();
  assert(has(81, CMD_DROPPED) && rf433Count == 0);
  serviceRf433();
  assert(zeros == 6);
  for (int i = 0; i < 40; i++) rf433Enqueue(1, 1, 1, 300 + i);   // more than the queue holds
  while (rf433Count) serviceRf433();
  for (int i = 0; i < 40; i++) assert(has(300 + i, CMD_HANDLED));
}
"""

STATUS_STUBS = r"""
ReceiverInfo receivers[2];
uint8_t numReceivers = 2, dmxTickIndex, trAckN, trAckType, trAckLen;
uint32_t clockSyncIntervalMs = 2000, scrubbed;
bool otaActive;
ReceiverInfo* getReceiverByIdent(const String& name, bool) {
  for (auto& r : receivers) if (name == r.ident) return &r;
  return nullptr;
}
ReceiverInfo* getReceiverByNodeID(uint16_t node) {
  for (auto& r : receivers) if (node && node == r.nodeID) return &r;
  return nullptr;
}
ReceiverInfo* ingestConfigResponse(const uint8_t*, uint8_t, uint64_t) { return nullptr; }
void scrubQueueForNodeTypes(uint16_t, uint32_t mask) { scrubbed = mask; }
int calculateSuccessPercent(const ReceiverInfo*) { return 0; }
int receiverRetryAvgX10(const ReceiverInfo*) { return 0; }

// Capture the key/value pairs and continuity array passed to ArduinoJson.
struct JsonArray {
  std::vector<uint64_t>& c;
  void add(uint64_t x) { c.push_back(x); }
};
struct JsonObject {};
void addLinkQuality(JsonObject, const ReceiverInfo*) {}
struct Field {
  String text;
  void operator=(const char* s) { text = s; }
  void operator=(char* s) { text = s; }
  template<class T> void operator=(T n) { text = std::to_string(n); }
};
struct JsonDocument {
  std::vector<uint64_t> c;
  std::map<String, Field> fields;
  Field& operator[](const char* k) { return fields[k]; }
  JsonArray createNestedArray(const char* k) { assert(String(k) == "c"); return {c}; }
  template<class T> T as() { return {}; }
};
template<int Size> using StaticJsonDocument = JsonDocument;
std::vector<JsonDocument> docs;
void serializeJson(JsonDocument& d, decltype(Host)&) { docs.push_back(d); }
void otaWriteJson(JsonDocument&) { assert(false); }
"""

STATUS_TEST = r"""
int main() {
  ReceiverInfo& r = receivers[0];
  strcpy(r.ident, "RX12");
  r.configValid = true;
  ReceiverStatusMessage status = {};
  status.type = RECEIVER_STATUS;
  strcpy(status.ident, r.ident);
  status.nodeID = 12;
  status.showState = 41 | (1 << 14);
  status.stateFlags = STATE_FLAG_DMX;
  DmxStatus d = {DMX_LOADED, 0, 0, 40, 7, 408, 305419896, 200, 1, 1};
  auto update = [&]() {
    memcpy((uint8_t*)&status + offsetof(ReceiverStatusMessage, cont64_0), &d, sizeof(d));
    auto* received = ingestAckPayload((uint8_t*)&status, sizeof(status), tick, 12);
    assert(received == &r);
    emitRxUpd(received, false);
  };
  update();
  assert(!r.configValid && r.configQueryPending && (scrubbed & TYPE_BIT(MANUAL_FIRE)));
  assert(docs.size() == 2 && docs[0]["type"].text == "dmxupd");
  assert(docs[0]["i"].text == "RX12" && docs[0]["s"].text == "41" &&
         docs[0]["seq"].text == "408" && docs[0]["crc"].text == "305419896" &&
         docs[0]["lit"].text == "1" && docs[0]["rdm"].text == "0");
  assert(docs[1]["type"].text == "rxupd" && docs[1]["pf"].text == "32" &&
         docs[1].c == std::vector<uint64_t>({0,0}));
  docs.clear();
  r.configValid = true;
  r.configQueryPending = false;
  ++d.nextSeq; tick = 99; update();
  assert(docs.empty() && r.configValid && !r.configQueryPending);
  tick = 100; update();
  assert(docs.size() == 2 && docs[0]["seq"].text == "409");
  docs.clear();
  ++d.state; update();
  ++d.fault; update();
  ++d.loadError; update();
  ++d.gen; update();
  d.flags ^= 1; update();
  d.flags ^= 2; update();
  assert(docs.size() == 6 && docs.back()["rdm"].text == "1");
  assert(r.dmx.nextSetId == 7 && r.dmx.nextRdmId == 0xef);
  tick += 1000;
  dmxTickIndex = 0;
  serviceDmxTick();
  assert(docs.size() == 7);

  docs.clear();
  uint8_t reply[33] = {DMX_RDM_REPLY,5,2,0,0,4,0xab,0x01};
  ingestAckPayload(reply, 5, tick, 12);
  ingestAckPayload(reply, 33, tick, 12);
  ingestAckPayload(reply, 8, tick);
  assert(docs.empty());
  ingestAckPayload(reply, 8, tick, 12);
  assert(docs.size() == 1 && docs[0]["type"].text == "dmxrdm" &&
         docs[0]["d"].text == "ab01" && docs[0]["id"].text == "5" &&
         docs[0]["of"].text == "4");
  ingestAckPayload(reply, 32, tick, 12);
  assert(docs.back()["d"].text.size() == 52);
  docs.clear();
  status.stateFlags = 0;
  update();
  assert(!r.configValid && r.configQueryPending && (scrubbed & TYPE_BIT(DMX_SET)));
  assert(docs.size() == 1 && docs[0]["type"].text == "rxupd" &&
         docs[0].c[0] != 0 && docs[0].c[1] != 0);
}
"""

LINK_TEST = r"""
#include <cassert>
#include <initializer_list>
int main() {
  for (int ch = 0; ch <= 100; ch++) {
    int b = omniBackupChannel(ch);
    assert(b >= 0 && b <= 100 && (b - ch == 35 || ch - b == 35));
  }
  // Polls (3 attempts) and commands (9) both try the other channel.
  int other = 0;
  for (int a = 0; a < 9; a++) other += omniAttemptOnOther(a);
  assert(!omniAttemptOnOther(0) && !omniAttemptOnOther(1) && omniAttemptOnOther(2) && other == 4);

  assert(omniHuntSilenceMs(0) == 3000 && omniHuntSilenceMs(2000) == 3000);
  assert(omniHuntSilenceMs(4000) == 6000 && omniHuntSilenceMs(4000000) == 45000);

  // Also across the millis() wrap.
  for (uint32_t t0 : {0u, 0xFFFFF000u}) {
    OmniHunt h;
    h.reset(t0);
    assert(!h.due(t0 + 2999, 3000) && !h.onBackup);
    assert(h.due(t0 + 3000, 3000) && h.onBackup);
    assert(!h.due(t0 + 3699, 3000));
    assert(h.due(t0 + 3700, 3000) && !h.onBackup);
    assert(!h.due(t0 + 5199, 3000));
    assert(h.due(t0 + 5200, 3000) && h.onBackup);
    h.heard(t0 + 5300);                     // found: stay there
    assert(!h.due(t0 + 8299, 3000) && h.onBackup);
    assert(h.due(t0 + 8300, 3000) && !h.onBackup);
  }

  assert(omniClockPathMs(0) == 1 && omniClockPathMs(400) == 1);
  assert(omniClockPathMs(9200) == 10 && omniClockPathMs(10000000) == 50);
}
"""

if __name__ == "__main__":
    unittest.main()
