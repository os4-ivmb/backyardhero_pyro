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
    m = re.search(r"^(?:static )?(?:inline )?(?:void|bool|int|uint8_t|uint16_t) "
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
            block(s, "enum MessageType {", "\n};"),
            CUE,
            block(s, "struct QueuedCommand {", "\n};"),
            *re.findall(r"^#define (?:QF_\w+|POLL_BACKOFF_\w+|TYPE_BIT|FOLLOWUP_MS|"
                        r"CONFIG_FOLLOWUP_MS|SCRUB_ALL_NODES).+", s, re.M),
            block(s, "#define SCRUB_ON_STOP", "TYPE_BIT(BEAT_FLASH))"),
            STATE,
        ]
        parts += [function(s, n) for n in (
            "isQueueFull isQueueEmpty enqueueCommand isPriorityType evictNewestNonPriority "
            "queueRank insertCommandAt queueInsertPos enqueuePriorityCommand requeueForRetry "
            "queueHeadIsPriority nodeHasQueuedPriority dequeueCommand "
            "scrubQueueForNodeTypes takeQueuedLoadN isRoundRobinType exchangeRetries "
            "armsFollowUp").split()]
        parts += [SENDERS, function(s, "dispatchOneCommand"),
                  block(s, "struct Rf433Job {", "\n};"),
                  "#define RF433_QUEUE 32\nstatic Rf433Job rf433Jobs[RF433_QUEUE];\n"
                  "static uint8_t rf433Head = 0, rf433Count = 0;"]
        parts += [function(s, n) for n in
                  "rf433MidCue rf433Parse serviceRf433 rf433Enqueue rf433Cancel".split()]
        run("\n".join([*parts, TEST]))

    def test_link_policy(self):
        run('#include "omni_link.h"\n' + LINK_TEST, f"-I{OMNI}")


STUBS = r"""
#include <cassert>
#include <cstdint>
#include <cstring>
#include <map>
#include <string>
#include <utility>
#include <vector>
#define F(x) x
struct { template <class T> void print(T) {} template <class T> void println(T) {}
         template <class... A> void printf(A...) {} } Host;
uint32_t tick;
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
std::vector<std::pair<int, int>> results;   // (seq, result)
void emitCmdResult(uint16_t seq, uint8_t r) { if (seq) results.push_back({seq, r}); }
uint8_t rfArcPoll = 2, rfArcCmd = 8, traceLevelG = 0;
bool txIsRetryRound = false;
struct ReceiverInfo { uint16_t nodeID; const char* ident; uint8_t caps, pollMisses, skipRounds;
                      uint32_t followUpDueMs; };
ReceiverInfo rx[] = {{1, "A", 0x08, 0, 0, 0}, {2, "B", 0x08, 0, 0, 0}, {3, "C", 0x08, 0, 0, 0}};
ReceiverInfo* getReceiverByNodeID(uint16_t n) { return n >= 1 && n <= 3 ? &rx[n - 1] : nullptr; }
"""

SENDERS = r"""
struct Sent { int node, type, cues, attempts; bool ok; };
std::vector<Sent> sent;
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
  while (!isQueueEmpty()) { QueuedCommand c; dequeueCommand(c); }
  results.clear(); sent.clear(); dead.clear();
  for (auto& r : rx) r.pollMisses = r.skipRounds = 0;
}
void stop(int node, int seq, int flags = 0) {
  scrubQueueForNodeTypes(node, SCRUB_ON_STOP);
  enqueuePriorityCommand(cmd(node, GENERIC_STOP, seq, 5, flags));
}
bool has(int seq, int r) { for (auto& x : results) if (x.first == seq && x.second == r) return true; return false; }
int count(int node, int type) { int n = 0; for (auto& s : sent) n += s.node == node && s.type == type; return n; }

int main() {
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
