"""Run the OTA handlers of both dongles with a simulated clock, USB and nRF24."""
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


DEVICES = Path(__file__).resolve().parents[1]


def handler(source, name):
    start = re.search(r"^(?:(?:static )?inline )?(?:void|bool|int|size_t) " + name + r"\(",
                      source, re.M).start()
    return source[start:source.index("\n}", start) + 2]


class OtaRecoveryTests(unittest.TestCase):
    def test_dongle_recovery(self):
        for sketch in ("os4_dongle/os4_dongle.ino", "byh_omni/omni_dongle.cpp"):
            with self.subTest(sketch=sketch), tempfile.TemporaryDirectory() as directory:
                source = (DEVICES / sketch).read_text()
                limits = re.findall(r"^#define OTA_(?:PROGRESS_TIMEOUT_MS|USB_\w+) .+",
                                    source, re.M)
                names = ("otaWriteSpace otaWriteJson otaEmitLineNonBlocking serviceOtaUsbRecovery "
                         "serviceUsbTxStallWatchdog "
                         "otaNoteProgress emitOtaAckCompact sendPreparedOtaDataFrame "
                         "abortOtaSession serviceOtaProgressTimeout pruneInactiveReceivers hexNyb parseHexBlobC handleFlashDataC")
                code = "\n".join([STUBS, *limits, *(handler(source, name) for name in names.split()), TEST])
                binary = Path(directory) / "test"
                subprocess.run(["c++", "-std=c++17", "-x", "c++", "-", "-o", binary],
                               input=code, text=True, check=True)
                subprocess.run([binary], timeout=5, check=True)


STUBS = r"""
#include <cassert>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <cstdlib>
#include <string>
#define F(x) x
#define Host Serial
struct { bool hubMode = false; } dcfg;
struct {
  int room = 64;
  int pending = 0;
  int available() { return pending; }
  bool connected = true;
  bool drain = true;
  std::string written;
  operator bool() { return connected; }
  int availableForWrite() { return room; }
  size_t write(const uint8_t *p, size_t n) {
    assert(connected && n <= (size_t)room);
    written.append((const char*)p, n);
    if (!drain) room -= n;
    return n;
  }
  void print(const char*) {}
  void println(const char*) {}
} Serial;
using JsonDocument = std::string;
size_t serializeJson(JsonDocument& doc, char* out, size_t size) {
  return doc.copy(out, size);
}
uint32_t tick, resets, otaProgressMs, otaUsbTxStallSinceMs, otaSerialDropped, otaPollResumedMs;
uint32_t millis() { return tick; }
void delay(uint32_t n) { tick += n; }
void yield() {}
void esp_restart() { ++resets; }
uint32_t otaLastTransferMs, disconnects, connects, otaUsbResetTag;
uint16_t serialBufferIndex, otaUsbReconnects;
bool otaUsbRetried, mounted = true, canConnect = true;
bool tud_mounted() { return mounted; }
bool tud_disconnect() { ++disconnects; return true; }
bool tud_connect() { ++connects; return canConnect; }
size_t otaBlockedWriteSize;
bool otaActive=true, otaPollGrace, otaPartialLine;
uint8_t otaPhase=1, otaLastFrame[32], otaLastFrameLen;
uint16_t otaTotalChunks=36664, otaLastAckedChunk=0xffff, otaLastFrameChunk=0xffff;
uint16_t otaChunksAcked, otaChunksAttempted, otaHwRetryBursts;
struct { uint32_t lastContactMs; const char* ident; } receivers[2];
unsigned numReceivers=2, receiverInactivityTimeoutMs=60000;
enum {OTA_ABORT=16, OTA_PER_CHUNK_RETRIES=4, OTA_MAX_CHUNK_BYTES=29,
      OTA_RECOVERY_ROUNDS=2, OTA_RECOVERY_ATTEMPTS_PER_ROUND=3};
struct OtaDataMessage { uint8_t type; uint16_t chunkIdx; } __attribute__((packed));
uint32_t otaTotalSize = 1063248;
enum {OTA_DATA=14};
bool isSx() {return false;}
void sxOtaHandleData(...) {assert(false);}
struct OtaAbortMessage { uint8_t type; };
struct ReceiverOtaStatusMessage { uint8_t state, errorCode; uint16_t lastChunk; uint32_t bytesReceived; };
int sends, aborts;
bool sendOtaFrame(const void* payload, uint8_t len, ReceiverOtaStatusMessage* ack, bool* got) {
  otaLastTransferMs = millis();
  if (len == 1) { assert(*(const uint8_t*)payload == OTA_ABORT); ++aborts; return false; }
  ++sends;
  *got = true;
  ack->state = 2;
  ack->lastChunk = otaLastFrameChunk;
  ack->bytesReceived = (uint32_t)otaLastFrameChunk * 29 + len - 3;
  return true;
}
bool otaRecoverChunkAtCurrentRate(...) { assert(false); }
int nacks;
void emitOtaNackCompact(...) { ++nacks; }
void otaFinishMode(const char* phase, const char* key, const char* value) {
  assert(!strcmp(phase, "error") && !strcmp(key, "err") && !strcmp(value, "stream_timeout"));
  otaActive = false;
  otaPollResumedMs = millis();
  otaPollGrace = true;
}
"""

TEST = r"""
int main() {
  // Even timestamps previously became one tick in the future, wrapping
  // elapsed time to UINT32_MAX in the same loop pass.
  for (uint32_t start : {0u, 60000u, 60001u, UINT32_MAX - 500u}) {
    otaBlockedWriteSize = 0;
    tick = start; resets = 0; Serial.room = 1;
    otaEmitLineNonBlocking("OA", 2);
    serviceUsbTxStallWatchdog(); assert(!resets);
    tick += 7999; serviceUsbTxStallWatchdog(); assert(!resets);
    ++tick; serviceUsbTxStallWatchdog(); assert(resets == 1);
  }
  Serial.connected = false;
  serviceUsbTxStallWatchdog(); assert(!otaBlockedWriteSize);
  Serial.connected = true; Serial.room = 64;
  JsonDocument large(150, 'X');
  assert(otaWriteJson(large) && Serial.written == large + "\n");
  Serial.drain = false;
  uint32_t start = tick;
  assert(!otaWriteJson(large) && tick - start == 50);
  Serial.drain = true; Serial.room = 64; resets = 0;
  assert(otaEmitLineNonBlocking("OA\n", 3) == 3);
  assert(Serial.written.substr(Serial.written.size() - 4) == "\nOA\n");
  tick = 0; otaProgressMs = tick;
  handleFlashDataC("0 aabb");
  assert(nacks == 1 && !sends);
  uint8_t data[32] = {};
  for (uint16_t idx = 0; idx < otaTotalChunks; ++idx) {
    tick += 3;
    if (idx == 18331) Serial.room = 0;
    if (idx == otaTotalChunks - 1) {
      std::string last = std::to_string(idx) + " " + std::string(2 * (otaTotalSize % 29), 'a');
      handleFlashDataC(last.c_str());
      assert(nacks == 1);
    } else {
      assert(sendPreparedOtaDataFrame(idx, data, sizeof(data)));
    }
    serviceUsbTxStallWatchdog();
    if (idx == 18331) {
      assert(otaBlockedWriteSize && resets == 0);
      uint32_t progress = otaProgressMs;
      tick += 5000; Serial.room = 64;
      assert(sendPreparedOtaDataFrame(idx, data, sizeof(data)));
      assert(otaProgressMs == progress && !otaBlockedWriteSize);
    }
    pruneInactiveReceivers(); serviceOtaProgressTimeout();
    assert(otaActive && numReceivers == 2 && otaChunksAcked == idx + 1);
  }
  assert(!resets && sends == otaTotalChunks);
  // BHAR-23: an open COM port can stop carrying requests even while
  // heartbeats still fit. Leave ordinary RF retries and rejoin alone.
  tick = otaProgressMs = UINT32_MAX - 500;
  tick += 10000;
  otaLastTransferMs = tick;
  serviceOtaUsbRecovery(); assert(!disconnects);
  tick += OTA_USB_REQUEST_GAP_MS - 1;
  serviceOtaUsbRecovery(); assert(!disconnects);
  ++tick;
  otaPhase = 2; serviceOtaUsbRecovery(); assert(!disconnects);
  otaPhase = 1; mounted = false; serviceOtaUsbRecovery(); assert(!disconnects);
  mounted = true; Serial.pending = 1; serviceOtaUsbRecovery(); assert(!disconnects);
  Serial.pending = 0; serialBufferIndex = 42;
#ifdef OTA_USB_RESET_STALL
  dcfg.hubMode = true;
  serviceOtaUsbRecovery(); assert(!disconnects && !otaUsbRetried);
  dcfg.hubMode = false;
#endif
  serviceOtaUsbRecovery();
  assert(otaActive && !resets && disconnects == 1 && connects == 1);
  assert(!serialBufferIndex && otaPartialLine && otaUsbReconnects == 1);
  assert(otaChunksAcked == otaTotalChunks && otaProgressMs == UINT32_MAX - 500);
  serviceOtaUsbRecovery(); assert(disconnects == 1);

  // A failed USB ACK at the reported chunk must be recoverable without
  // re-sending the frame to the receiver or buying another 30 seconds.
  otaChunksAcked = 8351;
  Serial.room = 0;
  assert(sendPreparedOtaDataFrame(8351, data, sizeof(data)));
  assert(!otaUsbRetried && otaBlockedWriteSize);
  uint32_t progress = otaProgressMs;
  tick += OTA_USB_TX_RECONNECT_MS - 1;
  serviceOtaUsbRecovery(); assert(disconnects == 1);
  ++tick; Serial.room = 64; serviceOtaUsbRecovery(); assert(disconnects == 1);
  Serial.room = 0; serviceOtaUsbRecovery();
  assert(connects == 2 && disconnects == 2 && !resets);
  Serial.room = 64;
  assert(sendPreparedOtaDataFrame(8351, data, sizeof(data)));
  assert(sends == otaTotalChunks + 1 && otaChunksAcked == 8352);
  assert(otaProgressMs == progress && otaUsbRetried);
  assert(Serial.written.find("\nOA 8351 2 242208 0\n") != std::string::npos);

  // Successful local writes don't prove the host received the ACK.
  // Keep replaying it without advancing either deadline.
  assert(sendPreparedOtaDataFrame(8352, data, sizeof(data)));
  progress = tick;
  for (int i = 0; i < 10; ++i) {
    tick += 1000;
    assert(sendPreparedOtaDataFrame(8352, data, sizeof(data)));
    serviceOtaUsbRecovery();
    assert(disconnects == (i < 7 ? 2 : 3));
  }
  assert(otaProgressMs == progress && sends == otaTotalChunks + 2);
  tick = progress + OTA_PROGRESS_TIMEOUT_MS;
  otaUsbRetried = false;
  serviceOtaUsbRecovery(); assert(disconnects == 3);
  // Loss of flash_end, even with repeated traffic, must release the dongle.
  tick = otaProgressMs = UINT32_MAX - 1000;
  tick += 29999; otaNoteProgress(otaLastAckedChunk); serviceOtaProgressTimeout();
  assert(otaActive && !aborts);
  ++tick; serviceOtaProgressTimeout(); assert(!otaActive && aborts == 1);
  tick += 50000; pruneInactiveReceivers(); assert(numReceivers == 2);
  receivers[1].lastContactMs = tick;
  tick += 10001; pruneInactiveReceivers(); assert(numReceivers == 1);
  otaActive = true; otaPhase = 2;
  serviceOtaProgressTimeout(); assert(otaActive && aborts == 1);

  // Just one USB reconnect per stall. A persistently blocked, open
  // port must still reach the restart backstop after that attempt.
  otaPhase = 1; otaProgressMs = otaLastTransferMs = tick;
  Serial.room = 0;
  otaEmitLineNonBlocking("OA", 2);
  tick += OTA_USB_TX_RECONNECT_MS;
  serviceOtaUsbRecovery(); serviceUsbTxStallWatchdog();
  assert(disconnects == 4 && connects == 4 && !resets);
  otaEmitLineNonBlocking("OA", 2);
  tick += OTA_USB_TX_STALL_RESTART_MS;
  serviceOtaUsbRecovery(); serviceUsbTxStallWatchdog();
  assert(disconnects == 4 && connects == 4 && resets == 1);
#ifdef OTA_USB_RESET_STALL
  assert(otaUsbResetTag == OTA_USB_RESET_STALL);
  otaUsbRetried = false; canConnect = false;
  serviceOtaUsbRecovery();
  assert(resets == 2 && otaUsbResetTag == OTA_USB_RESET_CONNECT);
#endif
}
"""

if __name__ == "__main__":
    unittest.main()
