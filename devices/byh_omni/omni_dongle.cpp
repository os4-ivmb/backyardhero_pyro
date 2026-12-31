// Dongle role for the BYH Omni: a port of os4_dongle.ino (FW v30) running on
// receiver hardware with a base expansion board or a grounded end cap.
// Protocol, queueing, polling, and OTA relay are unchanged from the
// dongle; see that file's FW_VERSION history for the vNN / H# tags below.
//
// Hardware differences from the stand-alone dongle:
//   * Arm / start / manual switches are read from the base expansion board's 74HC165
//     on the continuity shift-in chain (active high, pulldowns). They are
//     reported to the host inverted, matching the dongle's active-low pins.
//   * The 433MHz transmitter is keyed by one output of the base expansion board's
//     74HC595 on the cue shift-out chain, clocked at full speed per edge.
//   * The base expansion board's status pixels hang off the cue LED data pin.
//   * The omni's three on-board status LEDs show the host link: pulsing blue
//     while waiting, solid green once a host is connected.
//   * In hub mode the host link is a WebSocket served over a WiFi AP
//     (omni_hub.cpp) instead of USB serial.

#include "omni_dongle.h"
#include "omni_hub.h"
#include "omni_usb_tx.h"
#include "omni_vswitch.h"
#include "omni_pins.h"
#include "omni_sx.h"
#include "omni_radio_power.h"
#include "omni_proto_ext.h"
#include "control_cues.h"
#include "omni_dmx_parse.h"
#include "omni_rdm.h"

#include <SPI.h>
#include <RF24.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <esp_attr.h>
#include <esp_heap_caps.h>
#include <esp_task_wdt.h>
#include <esp_system.h>   // esp_restart() for the host-requested soft reboot
#include <esp_timer.h>
#include <soc/gpio_reg.h>
#include <tusb.h>

// Max pixels on the base expansion board; the configured count is clamped to this.
#define MAX_HOST_PIXELS 16
// How often the base expansion board's input register is sampled.
#define HOST_INPUT_POLL_MS 10
// Disable interrupts for each 433MHz bit (~1.5ms) so WiFi / USB interrupts
// can't stretch the pulse widths the receivers decode.
#define RF433_ATOMIC_BITS 1
// Longest line the hub link will frame as one WebSocket message.
#define HOST_LINE_CAPACITY 8192

#define CONTINUITY_INDEX_CT 2
#define MAX_LATENCY_SAMPLES 10
#define MAX_SUCCESS_SAMPLES 64

static_assert(SHIFT_OUT_DATA < 32 && SHIFT_OUT_CLOCK < 32 && SHIFT_OUT_LATCH < 32,
              "fast host-output writes use GPIO_OUT_W1TS_REG (GPIO 0-31)");

extern void rollbackPendingOnRadioFailure();
extern bool otaAwaitingClient();

namespace omni_dongle {

OmniDongleConfig dcfg;
#define FW_VERSION (dcfg.fwVersion)
// See BOARD_TYPE_* in byh_omni.ino: an omni acting as dongle is type 1.
#define DONGLE_BOARD_TYPE 1
// v37: the radio this board drives (OMNI_RADIO_NRF24 / OMNI_RADIO_SX1280).
static inline bool isSx() { return dcfg.radio == OMNI_RADIO_SX1280; }

// ---------------------------------------------------------------------------
// Host link: everything the dongle prints goes through `Host`. Over USB it
// goes through a line queue that never waits on a host that isn't reading
// (v54, omni_usb_tx.h). In hub mode it collects bytes into lines and hands
// each finished line to the WebSocket clients, mirroring whole lines to USB
// when they fit in the same queue. Print to Host, not Serial: a direct
// Serial write can land in the middle of a queued line.
// ---------------------------------------------------------------------------
struct CdcPort {
  // False when the bus is suspended too, which is how a cable pulled while
  // on battery shows up. `Serial` as a bool stays true in that case.
  static bool connected() { return tud_cdc_connected(); }
  static int space() { return Serial.availableForWrite(); }
  static size_t send(const uint8_t* data, size_t n) { return Serial.write(data, n); }
  static uint32_t now() { return millis(); }
  static void relax() { delayMicroseconds(50); }
};
// Holds a full status line (about 3 KB with STATUS_SLICE receivers).
#define USB_TX_QUEUE_BYTES 4096
#define USB_TX_RESERVE_BYTES 512   // for command acks and switch reports

// Hub mode batches host lines into one WebSocket message (T21): each
// message is its own WiFi transmission a few centimetres from the nRF24
// front end, so a burst of rxupd lines used to mean a burst of WiFi frames
// while the nRF was listening for ACKs. A batch is flushed when the next
// line would not fit, HUB_BATCH_MAX_AGE_MS after its first line, on
// flush(), or at once for urgent lines (command acks, switch state, errors).
// Both clients split a message on newlines.
#define HUB_BATCH_CAPACITY   1400
#define HUB_BATCH_MAX_AGE_MS 20

class HostLink : public Print {
 public:
  // The queue is on the heap: static RAM is nearly full, and receivers
  // don't need it.
  bool begin() {
    uint8_t* storage = (uint8_t*)malloc(USB_TX_QUEUE_BYTES);
    usb.begin(storage);
    return storage != nullptr;
  }

  void beginHub() {
    hub = true;
    line = (char*)malloc(HOST_LINE_CAPACITY);
    lineLen = 0;
    batch = (char*)malloc(HUB_BATCH_CAPACITY);
    batchLen = 0;
  }

  size_t write(uint8_t c) override { return write(&c, 1); }

  size_t write(const uint8_t* buf, size_t n) override {
    if (!hub) return usb.write(buf, n);
    if (line == nullptr) return n;
    for (size_t i = 0; i < n; i++) {
      char c = (char)buf[i];
      if (c == '\r') continue;
      if (c == '\n') { emitLine(); continue; }
      if (lineLen < HOST_LINE_CAPACITY) line[lineLen++] = c;
    }
    return n;
  }

  int availableForWrite() override {
    if (!hub) return usb.spaceNow();
    return omni_hub::writeSpace();
  }

  void flush() override {
    if (hub) {
      if (lineLen > 0) emitLine();
      flushBatch();
      omni_hub::flush(200);
    }
    settleUsb();
    Serial.flush();
  }

  // True while a USB host has the port open and is reading it.
  bool usbActive() { return trackUsb() == USB_ACTIVE; }
  // True when the USB port is closed, unplugged or asleep.
  bool usbClosed() { return trackUsb() == USB_CLOSED; }

  // Sends queued lines before something writes to Serial directly. False if
  // the host isn't reading, when a direct write could hang.
  bool settleUsb() { return usb.drain(100); }

  // Called every loop pass: moves queued USB output, reports a USB link that
  // came back, and enforces the batch age limit.
  void poll() {
    trackUsb();
    if (usbReturned) {
      usbReturned = false;
      print(F("INFO: USB link back after ")); print((unsigned long)(millis() - usbLostMs));
      print(usbLostStalled ? F(" ms (host stopped reading), dropped=") : F(" ms (closed), dropped="));
      println((unsigned long)usb.droppedLines());
    }
    if (hub && batchLen > 0 && millis() - batchStartMs >= HUB_BATCH_MAX_AGE_MS) flushBatch();
  }

 private:
  UsbSession trackUsb() {
    UsbSession s = usb.service();
    if (s != usbSeen) {
      if (s == USB_ACTIVE) {
        usbReturned = usbWasUp;
        usbWasUp = true;
      } else if (usbSeen == USB_ACTIVE) {
        usbLostMs = millis();
        usbLostStalled = s == USB_STALLED;
      }
      usbSeen = s;
    }
    return s;
  }

  static bool urgent(const char* l, size_t n) {
    if (n >= 2 && l[0] == 'K' && l[1] == ' ') return true;          // command ack
    if (n >= 3 && strncmp(l, "ERR", 3) == 0) return true;
    // {"gpio":"gpio_status",...}: look for "gpio" near the start.
    if (n < 8 || l[0] != '{') return false;
    size_t lim = n < 32 ? n : 32;
    for (size_t i = 0; i + 4 <= lim; i++) {
      if (l[i] == 'g' && l[i + 1] == 'p' && l[i + 2] == 'i' && l[i + 3] == 'o') return true;
    }
    return false;
  }

  void flushBatch() {
    if (batchLen == 0) return;
    omni_hub::sendLine(batch, batchLen);
    batchLen = 0;
  }

  void emitLine() {
    // The USB mirror stays one line at a time, and never waits.
    usb.writeLine(line, lineLen);
    if (batch == nullptr || lineLen + 1 > HUB_BATCH_CAPACITY) {
      // Too long to batch: keep ordering, then send it on its own.
      flushBatch();
      omni_hub::sendLine(line, lineLen);
      lineLen = 0;
      return;
    }
    if (batchLen > 0 && batchLen + 1 + lineLen > HUB_BATCH_CAPACITY) flushBatch();
    if (batchLen == 0) {
      batchStartMs = millis();
    } else {
      batch[batchLen++] = '\n';
    }
    memcpy(batch + batchLen, line, lineLen);
    batchLen += lineLen;
    bool now = urgent(line, lineLen);
    lineLen = 0;
    if (now) flushBatch();
  }

  bool     hub = false;
  char*    line = nullptr;
  size_t   lineLen = 0;
  char*    batch = nullptr;
  size_t   batchLen = 0;
  uint32_t batchStartMs = 0;

  UsbLineQueue<CdcPort, USB_TX_QUEUE_BYTES, USB_TX_RESERVE_BYTES> usb;
  UsbSession usbSeen = USB_CLOSED;
  bool     usbWasUp = false;
  bool     usbReturned = false;
  bool     usbLostStalled = false;
  uint32_t usbLostMs = 0;
};

HostLink Host;

// ---------------------------------------------------------------------------
// Base expansion board I/O
// ---------------------------------------------------------------------------

uint8_t hostOutShadow = 0;
uint8_t rf433Mask = 0x01;
portMUX_TYPE rf433Mux = portMUX_INITIALIZER_UNLOCKED;

static inline void fastPinWrite(uint8_t pin, bool high) {
  if (high) REG_WRITE(GPIO_OUT_W1TS_REG, 1UL << pin);
  else      REG_WRITE(GPIO_OUT_W1TC_REG, 1UL << pin);
}

// ~65ns at 240MHz: covers 74HC595 setup / pulse-width minimums at 5V plus
// the level shifter.
#define HOST_SR_SETTLE() __asm__ __volatile__("nop; nop; nop; nop; nop; nop; nop; nop; nop; nop; nop; nop; nop; nop; nop; nop")

// Shift one byte into the base expansion board's 74HC595 (bit 0 lands on QA) and
// latch it. Every call takes the same time, so edge-to-edge spacing of the
// latched output matches the caller's timing exactly.
void shiftHostOutput(uint8_t value) {
  if (dcfg.switchlessBase) return;
  fastPinWrite(SHIFT_OUT_LATCH, false);
  for (int8_t bit = 7; bit >= 0; bit--) {
    fastPinWrite(SHIFT_OUT_DATA, (value >> bit) & 1);
    HOST_SR_SETTLE();
    fastPinWrite(SHIFT_OUT_CLOCK, true);
    HOST_SR_SETTLE();
    fastPinWrite(SHIFT_OUT_CLOCK, false);
  }
  HOST_SR_SETTLE();
  fastPinWrite(SHIFT_OUT_LATCH, true);
}

void rf433Set(bool on) {
  if (on) hostOutShadow |= rf433Mask;
  else    hostOutShadow &= ~rf433Mask;
  shiftHostOutput(hostOutShadow);
}

static inline void busyWaitUntilUs(int64_t deadline) {
  while (esp_timer_get_time() < deadline) {}
}

// One PWM bit: high for highUs, then low for lowUs. Timed against absolute
// deadlines from the rising edge so the shift-out time doesn't add up.
void rf433SendPulse(uint32_t highUs, uint32_t lowUs) {
#if RF433_ATOMIC_BITS
  portENTER_CRITICAL(&rf433Mux);
#endif
  int64_t t0 = esp_timer_get_time();
  rf433Set(true);
  busyWaitUntilUs(t0 + highUs);
  rf433Set(false);
  busyWaitUntilUs(t0 + highUs + lowUs);
#if RF433_ATOMIC_BITS
  portEXIT_CRITICAL(&rf433Mux);
#endif
}

uint8_t readHostInputs() {
  // No shift register on an end cap. Never interpret floating data as
  // switch positions or button presses, including in host_inputs.
  if (dcfg.switchlessBase) return 0;
  // Same sequence and timing as the receiver's continuity read
  // (SHIFT_IN_LATCH_DELAY_US / SHIFT_IN_DELAY_US there; v53: was 30 / 20).
  digitalWrite(SHIFT_IN_LATCH, LOW);
  delayMicroseconds(5);
  digitalWrite(SHIFT_IN_LATCH, HIGH);
  delayMicroseconds(5);
  uint8_t value = 0;
  for (int8_t bit = 7; bit >= 0; bit--) {
    if (digitalRead(SHIFT_IN_DATA)) value |= (1 << bit);
    digitalWrite(SHIFT_IN_CLOCK, HIGH);
    delayMicroseconds(2);
    digitalWrite(SHIFT_IN_CLOCK, LOW);
    delayMicroseconds(2);
  }
  return value;
}

// On-board status LEDs.
//   USB dongle: pulsing blue until the host opens the port, then solid green.
//               Pulses blue again if the cable is pulled, the computer sleeps
//               or the host stops reading.
//   Hub dongle: pulsing yellow while the AP has no devices, flashing green
//               once a device joins the WiFi, solid green once it opens the
//               WebSocket.
void updateConnectionLEDs() {
  static uint32_t lastUpdate = 0;
  uint32_t nowMs = millis();
  if (nowMs - lastUpdate < 30) return;
  lastUpdate = nowMs;
  Adafruit_NeoPixel* s = dcfg.statusStrip;
  if (s == nullptr) return;
  uint32_t cyc = nowMs % 1500;
  uint8_t pulse = (cyc < 750) ? (uint8_t)((cyc * 180) / 750) : (uint8_t)(((1500 - cyc) * 180) / 750);
  uint32_t color;
  if (dcfg.hubMode) {
    if (omni_hub::clientCount() > 0) {
      color = s->Color(0, 160, 0);
    } else if (omni_hub::stationCount() > 0) {
      color = ((nowMs / 250) & 1) ? s->Color(0, 160, 0) : 0;
    } else {
      color = s->Color(pulse, (uint8_t)((pulse * 140) / 180), 0);
    }
  } else if (Host.usbActive()) {
    color = s->Color(0, 160, 0);
  } else {
    color = s->Color(0, 0, pulse);
  }
  for (uint8_t i = 0; i < dcfg.statusLedCount; i++) s->setPixelColor(i, color);
  s->show();
}
enum MessageType {
  MANUAL_FIRE              = 1,
  CLOCK_SYNC               = 2,
  START_LOAD               = 3,
  SHOW_LOAD                = 4,
  GENERIC_PLAY             = 5,
  GENERIC_STOP             = 6,
  GENERIC_RESET            = 7,
  GENERIC_PAUSE            = 8,
  SHOW_START               = 9,
  RECEIVER_STATUS          = 10,
  SHOW_LOADN               = 11,  // Packed multi-cue load (up to 6 cues per frame)
  RESET_DVC                = 12,
  OTA_BEGIN                = 13,
  OTA_DATA                 = 14,
  OTA_END                  = 15,
  OTA_ABORT                = 16,
  RECEIVER_OTA_STATUS      = 17,
  RECEIVER_CONFIG_QUERY    = 18,  // dongle -> receiver (paired with FW v22+)
  RECEIVER_CONFIG_RESPONSE = 19,  // receiver -> dongle (in ACK payload)
  BCAST_CONTROL            = 20,  // T27: dongle -> every receiver, no ACK
  OTA_DATA2                = 21,  // v37 SX1280: windowed OTA data at a byte offset, no reply
  OTA_QUERY                = 22,  // v37 SX1280: no-op request; its reply is the OTA status
  BEAT_FLASH               = 23,  // v38: beat sync flash schedule
  // DMX wire numbers live in omni_proto_ext.h, shared with the receiver.
  CMD_DMX_BEGIN            = DMX_LOAD_BEGIN,
  CMD_DMX_DATA             = DMX_LOAD_DATA,
  CMD_DMX_COMMIT           = DMX_LOAD_COMMIT,
  CMD_DMX_SET              = DMX_SET,
  CMD_DMX_RDM              = DMX_RDM,
  CTRL_LOAD                = CTRL_LOAD_ID,
  CTRL_SET                 = CTRL_SET_ID
};

// Bit flags for ReceiverConfigSetMessage.flags. flags == 0 is a pure
// fetch (no settings written). New writable knobs add new flag bits and
// new field slots in ReceiverConfigSetMessage; the receiver dispatch is
// msgSize-checked so older firmware just ignores trailing bytes.
#define CFG_FLAG_SET_FIRE_DURATION 0x01
#define CFG_FLAG_SET_TX_POWER      0x02   // v44: ReceiverConfigSetMessageV44.tx_power_dbm
#define CFG_FLAG_SET_RX_GAIN       0x04   // v44: ReceiverConfigSetMessageV44.rx_gain

struct ManualFireMessage {
  uint8_t type;
  uint8_t position;
} __attribute__((packed));

struct ClockSyncMessage {
  uint8_t type;
  uint64_t timestamp;
  // T23: bumped on every msync so receivers drop their sync window at a
  // host clock step. Receivers read it only when the frame is >= 10 bytes;
  // older receivers ignore the trailing byte.
  uint8_t epoch;
} __attribute__((packed));

struct StartLoadMessage {
  uint8_t type;
  uint8_t numTargetsToFire;
  uint16_t showId;
} __attribute__((packed));

struct ShowLoadMessage {
  uint8_t type;
  uint32_t time_1;
  uint8_t position_1;
  uint32_t time_2;
  uint8_t position_2;
} __attribute__((packed));

// SHOW_LOADN: pack up to SHOW_LOADN_MAX_CUES (time, position) pairs per frame.
// 1 (type) + 1 (count) + 6*(4+1) = 32 bytes — fills the whole nRF24 payload.
#define SHOW_LOADN_MAX_CUES 6
struct ShowLoadNCue {
  uint32_t time;
  uint8_t position;
} __attribute__((packed));

struct ShowLoadNMessage {
  uint8_t type;
  uint8_t count;
  ShowLoadNCue cues[SHOW_LOADN_MAX_CUES];
} __attribute__((packed));

struct GenericMessage {
  uint8_t type;
} __attribute__((packed));

// T25: PLAY / PAUSE with the synchronized time they take effect at. Sent
// when the host gives a non-zero timestamp; older receivers read only the
// type byte.
struct GenericTimedMessage {
  uint8_t  type;
  uint64_t at;
} __attribute__((packed));

// T27 broadcast control frame (see the receiver for the semantics).
struct BroadcastControlMessage {
  uint8_t  type;     // BCAST_CONTROL
  uint8_t  op;       // 1 stop, 2 pause, 3 play, 4 show_start
  uint8_t  seq;      // same on every repeat of one command
  uint16_t showId;   // 0 = every receiver
  uint64_t at;
} __attribute__((packed));

struct ShowStartMessage {
  uint8_t type;
  uint64_t targetStartTime;
  uint8_t numTargetsToFire;
  uint16_t showId;
} __attribute__((packed));

// v38 beat sync flashes: the receiver flashes its first 8 cue LEDs white
// `count` times, `firstBeatMs` after show start and then every `intervalMs`.
// Receivers that predate it drop the unknown type.
struct BeatFlashMessage {
  uint8_t  type;         // BEAT_FLASH
  uint16_t showId;
  uint32_t firstBeatMs;
  uint16_t intervalMs;
  uint8_t  count;
} __attribute__((packed));

static_assert(sizeof(BeatFlashMessage) == 10, "beat flash wire layout changed");

// Status piggybacks in the auto-ACK from receiver -> master.
// Must stay <= 32 bytes (nRF24 max payload). Currently 31 bytes packed.
struct ReceiverStatusMessage {
  uint8_t type;
  uint8_t nodeID;            // low byte; legacy offset preserved
  uint8_t batteryLevel;
  uint16_t showState;
  // ident used to be char[10]; receivers always NUL-terminated it at [9]
  // and idents are at most 8 characters, so the last byte now carries
  // state flags (T12). A pre-T12 receiver sends 0 there; only trust the
  // flags once the config response advertises RX_CAP_STATUS_FLAGS.
  char ident[9];             // NUL-terminated, max 8 characters
  uint8_t stateFlags;        // STATE_FLAG_*
  uint64_t cont64_0;
  uint64_t cont64_1;
  uint8_t nodeIDHigh;        // v30 optional trailing byte
} __attribute__((packed));

#define LEGACY_RECEIVER_STATUS_SIZE 31
#define STATE_FLAG_PLAYING 0x01
#define STATE_FLAG_PAUSED  0x02
// ReceiverConfigResponseMessage.reserved[3] capability bits (T12).
#define RX_CAP_STATUS_FLAGS 0x01
#define RX_CAP_TIMED_PAUSE  0x02
#define RX_CAP_RF_CONFIG    0x04   // reserved[4] channel, reserved[5] system ID
#define RX_CAP_RADIO_KIND   0x08   // v37: reserved[6] = radio (0 nRF24, 1 SX1280)
#define RX_CAP_BIG_FRAMES   0x10   // v37: SHOW_LOADN up to 24 cues, OTA_DATA2 / OTA_QUERY
#define RX_CAP_RADIO_POWER  0x40   // v44: settable TX power / RX gain; reserved[2] / [7]
// v37: an SX1280 frame carries up to 24 SHOW_LOADN cues ((122 - 2) / 5).
#define SHOW_LOADN_MAX_CUES_BIG 24
static_assert(sizeof(ReceiverStatusMessage) == 32, "receiver status wire layout changed");

// dongle -> receiver: fetch config (and optionally apply settings).
// flags == 0 is a pure fetch. Wire layout is append-only -- new knobs
// add new flag bits + new trailing fields, and older receiver firmware
// (which size-checks against its compiled struct) safely ignores them.
struct ReceiverConfigSetMessage {
  uint8_t  type;              // RECEIVER_CONFIG_QUERY
  uint8_t  flags;             // bit 0: SET_FIRE_DURATION
  uint16_t fire_duration_ms;  // applied when flags & CFG_FLAG_SET_FIRE_DURATION
} __attribute__((packed));

// v44: with radio power. Sent only when a power flag is set, so receivers
// get the short form otherwise (older ones accept either: they size-check
// with >=).
struct ReceiverConfigSetMessageV44 {
  ReceiverConfigSetMessage base;
  int8_t   tx_power_dbm;      // dBm at the chip (omni_radio_power.h)
  uint8_t  rx_gain;           // RX gain byte (omni_radio_power.h)
} __attribute__((packed));

// receiver -> dongle: piggybacks in the same ACK FIFO as
// RECEIVER_STATUS. Routed by leading type byte. `reserved` is
// zero-padded for future fields without a wire bump.
struct ReceiverConfigResponseMessage {
  uint8_t  type;              // RECEIVER_CONFIG_RESPONSE
  uint8_t  nodeID;            // low byte; legacy offset preserved
  uint8_t  fwVersion;
  uint8_t  boardVersion;
  uint8_t  numBoards;         // physical count, 0..12. Use cuesAvailable for capacity.
  uint8_t  noBoardsDetected;  // 0 or 1
  uint8_t  cuesAvailable;     // 0 if noBoardsDetected, else NUM_BOARDS * 8
  uint16_t fireDurationMs;    // currently-effective fire pulse width (ms)
  uint8_t  reserved[8];       // reserved[0] = v30 nodeID high byte
                              // reserved[1] = board type (0 dedicated, 1 omni)
                              // reserved[2] = v44 TX power, int8 dBm (RX_CAP_RADIO_POWER)
                              // reserved[3] = capability bits (RX_CAP_*)
                              // reserved[7] = v44 RX gain byte (RX_CAP_RADIO_POWER)
} __attribute__((packed));

static_assert(sizeof(ReceiverConfigResponseMessage) == 17, "config response wire layout changed");

// ---------------------------------------------------------------------------
// OTA flash protocol -- mirrors os4_receiver.ino. See FW_VERSION v10 notes.
// ---------------------------------------------------------------------------
struct OtaBeginMessage {
  uint8_t  type;         // OTA_BEGIN
  uint32_t totalSize;
  uint16_t totalChunks;
  uint8_t  dataRate;     // 0=250k, 1=1M, 2=2M
  uint32_t crc32;
} __attribute__((packed));

struct OtaDataMessage {
  uint8_t  type;         // OTA_DATA
  uint16_t chunkIdx;
  // Followed by up to (32 - sizeof(this)) bytes of raw firmware data.
} __attribute__((packed));

struct OtaEndMessage {
  uint8_t type;          // OTA_END
} __attribute__((packed));

struct OtaAbortMessage {
  uint8_t type;          // OTA_ABORT
} __attribute__((packed));

// receiver -> dongle status (in ACK payload while in flash mode)
struct ReceiverOtaStatusMessage {
  uint8_t  type;             // RECEIVER_OTA_STATUS
  uint8_t  state;            // 0=idle 1=prep_ok 2=running 3=done 4=error
  uint16_t lastChunk;
  uint32_t bytesReceived;
  uint8_t  errorCode;
  uint8_t  nodeID;           // low byte; legacy offset preserved
  uint8_t  nodeIDHigh;       // v30 optional trailing byte
} __attribute__((packed));

// v37 OTA_DATA2 (SX1280 windowed OTA), see the receiver.
struct OtaData2Message {
  uint8_t  type;      // OTA_DATA2
  uint32_t offset;
} __attribute__((packed));
// Data bytes per OTA_DATA2 frame and per host `flash_data` chunk on the
// SX1280. The chunk size is advertised as `otamax` in the status tick; the
// host only sends chunks this big to a dongle that advertises it.
#define SX_OTA_FRAME_DATA (SX_MAX_PAYLOAD - (uint8_t)sizeof(OtaData2Message))   // 117
#define SX_OTA_CHUNK_MAX  (6 * SX_OTA_FRAME_DATA)                               // 702

#define LEGACY_RECEIVER_OTA_STATUS_SIZE 10
static_assert(sizeof(ReceiverOtaStatusMessage) == 11, "OTA status wire layout changed");

// Maximum data bytes per OTA_DATA frame. 32-byte nRF payload minus the
// 3-byte OtaDataMessage header. Must match the host's chunk size.
#define OTA_MAX_CHUNK_BYTES (32 - (uint8_t)sizeof(OtaDataMessage))

// How long to keep pinging the receiver post-flash_end before declaring
// the reflash dead. The receiver's Update.end + reboot is typically
// ~1-2s, so 30s is generous.
#define OTA_REJOIN_TIMEOUT_MS 30000UL
// Match the receiver's inactivity budget. Only a newly accepted chunk
// resets this deadline. Pings and retry traffic can continue after a stall.
#define OTA_PROGRESS_TIMEOUT_MS 30000UL

// Receiver idents are "RX<nodeID>" (at most 7 characters for 16-bit IDs);
// the table stores them inline instead of as a heap String (T11).
#define RECEIVER_IDENT_CAP 10

struct ReceiverInfo {
  uint16_t nodeID;
  char ident[RECEIVER_IDENT_CAP];
  uint8_t batteryLevel;
  uint16_t showId;
  bool loadComplete;
  bool startReady;
  uint32_t lastContactMs;  // monotonic, independent of host clock corrections
  uint64_t lastMessageTime;
  uint64_t continuity[CONTINUITY_INDEX_CT];

  // Radio round-trip samples in ms (single digits in practice).
  uint16_t latencies[MAX_LATENCY_SAMPLES];
  uint8_t latencyNextIndex;
  uint8_t latencySampleCount;

  // Success tracking: the last MAX_SUCCESS_SAMPLES command results as a
  // shift register, newest in bit 0 (1 = success).
  uint64_t successBits;
  uint8_t successCount;
  // v47: RF trace counters (`trace` >= 1), reset after each summary line.
  uint16_t trTx, trOk, trFail, trEmpty, trSt, trCfg;
  uint8_t  trArcMax;
  uint16_t trUsMax;

  // T12: STATE_FLAG_* from the latest status frame, and the receiver's
  // capability bits from its config response (RX_CAP_*).
  uint8_t stateFlags;
  uint8_t caps;
  uint8_t caps2;    // ReceiverConfigExt.reserved[0], zero for legacy receivers
  // T26: the receiver's stored RF channel / system ID (valid with
  // RX_CAP_RF_CONFIG). It answered us, so they match ours today; reported so
  // the host can show and persist them.
  uint8_t rxRfChannel;
  uint8_t rxRfSystemId;
  // v44: the receiver's TX power (dBm at the chip) and RX gain byte (valid
  // with RX_CAP_RADIO_POWER).
  int8_t  rxTxPowerDbm;
  uint8_t rxRxGain;
  // v45: config extension (valid with RX_CAP_CONFIG_EXT, omni_proto_ext.h).
  bool    extValid;
  int8_t  rxPowerCapDbm;
  uint8_t rxProfile;
  uint8_t rxRfGen;          // RF config generation in force (T13)
  uint8_t rxRfPendingGen;   // staged generation, RF_STAGE_CLEAR = none
  uint8_t rxBackupCh;       // v53: backup channel, CONFIG_EXT_NONE = none
  bool    onBackup;         // v53: last answered on the backup channel
  // v45 link quality (SX1280 only, T2). Smoothed RSSI at the chip in dBm x4
  // (exponential, 1/4 weight per sample): down = replies as this dongle
  // hears them, up = requests as the receiver hears them (receivers v45+).
  // SNR is the last sample, dB x4, LoRa only. SX_LQ_NONE = not measured.
  int16_t lqRssiDown4;
  int16_t lqRssiUp4;
  int8_t  lqSnrDown4;
  int8_t  lqSnrUp4;
  bool    lqDownValid;
  bool    lqUpValid;

  uint8_t consecutiveFailures;

  // T08 poll backoff: polls in a row that went unanswered, and how many
  // more poll rounds to skip before trying this receiver again. Any
  // successful exchange zeroes both.
  uint8_t  pollMisses;
  uint8_t  skipRounds;
  // T13: moving average of auto-retries per delivered frame, scaled x16.
  uint16_t retryAvg16;
  // T09: millis() at which a follow-up poll is due (0 = none) so a state
  // change (loadComplete, startReady) reaches the host without waiting a
  // full poll cycle.
  uint32_t followUpDueMs;

  // FW v16: cached receiver-side config from the most recent
  // RECEIVER_CONFIG_RESPONSE. configValid is false until the first
  // response lands, so the per-second status JSON can omit these
  // fields rather than emit zeros and confuse the host. configQueryPending
  // is set when a receiver is freshly auto-created (initial connect or
  // post-prune re-discovery) -- maybePollNextReceiver substitutes a
  // CONFIG_QUERY for the next CLOCK_SYNC poll for that receiver, and
  // the flag clears once the response is ingested.
  bool     configValid;
  bool     configQueryPending;
  uint8_t  fwVersion;
  uint8_t  boardVersion;
  uint8_t  boardType;        // config resp reserved[1]; 0 dedicated, 1 omni
  uint8_t  radio;            // v37: config resp reserved[6] (RX_CAP_RADIO_KIND)
  uint8_t  numBoards;
  uint8_t  noBoardsDetected;
  uint8_t  cuesAvailable;
  uint16_t fireDurationMs;

  // M2: rxupd emit rate-limiting. The high-frequency latency/success-only
  // churn (one rxupd per successful poll) is throttled to
  // RXUPD_MIN_INTERVAL_MS, but an operator-visible change (load / start /
  // showId / battery / continuity) emits immediately. These cache the last
  // *emitted* values for the change comparison.
  uint32_t lastRxUpdMs;
  bool     rxUpdEverEmitted;
  uint8_t  lastEmitBattery;
  uint16_t lastEmitShowId;
  bool     lastEmitLoad;
  bool     lastEmitReady;
  uint8_t  lastEmitFlags;
  union {
    uint64_t lastEmitContinuity[CONTINUITY_INDEX_CT];
    // DMX updates have their own throttle. Keep one command ID per
    // receiver and type: 255 fader changes between RDM operations must
    // not make the next one look like a retry.
    struct {
      uint32_t lastMs;
      uint16_t gen;
      uint8_t state, fault, error, flags;
      bool valid;
      uint8_t nextSetId, nextRdmId;
    } dmx;
  };
};
static_assert(sizeof(ReceiverInfo) == 176, "keep the v56 receiver table size");
static_assert(sizeof(ReceiverInfo::continuity) == sizeof(DmxStatus), "DMX status overlay");

// M2: minimum spacing between rxupd lines for a given receiver when only
// the latency/success fields changed. Operator-visible changes bypass this.
#define RXUPD_MIN_INTERVAL_MS 100UL

// Bumped from 10 to 32 to support 20+ receivers per the throughput target,
// then to 128 once the table was slimmed and the status tick sliced (T11),
// then back to 64 because 128 overflowed static DRAM (dram0_0_seg) on the S2.
// numReceivers / nextPollReceiverIdx are uint8_t, so stay below 256.
#define MAX_RECEIVERS 64
// UART1 links enough additional IRAM to exceed the S2's shared static
// segment. Only a host needs the 11 KiB receiver table. Allocate it once
// before bringing up WiFi, with the same zero initialization as static BSS.
static ReceiverInfo *receivers = nullptr;
uint8_t numReceivers = 0;
void traceResetCounters(ReceiverInfo* r);

// Effectively disables proactive pruning: with the ACK-payload protocol
// receivers no longer self-announce, so once we know about a receiver we
// keep polling it indefinitely. The host decides "online vs offline" from
// the per-receiver lastMessageTime in the JSON status. If you really want
// to drop a receiver you can lower this via JSON config.
uint32_t receiverInactivityTimeoutMs = 3600000UL;  // 1 hour
// commandResponseTimeoutMs is now mostly informational. With ACK payloads the
// auto-ACK either arrives within ~22ms (5 retries * ARD~3.75ms) or it doesn't —
// the long 150ms application-level wait is gone.
uint32_t commandResponseTimeoutMs = 50UL;
uint32_t clockSyncIntervalMs = 2000UL;
uint8_t debugMode = 0;

// Sanity bounds for the runtime-tunable timing knobs. The previous code
// accepted anything (incl. 0), which silently broke polling math --
// pollSpacingMs = clockSyncIntervalMs / numReceivers underflows to 0,
// which the floor at 5ms then masked but in a way that decoupled cadence
// from configured intent. Clamping at parse time keeps the live values
// in a regime the rest of the firmware was tested against.
//
//   clockSyncIntervalMs:     50..30000ms
//   commandResponseTimeoutMs: 5..500ms
//   receiverInactivityTimeoutMs: 60_000..21_600_000ms (1min..6h)
//
// Implemented as a macro (not a function) so we don't introduce a
// top-level function before the QueuedCommand struct -- Arduino's
// ctags-based auto-prototype generator hoists prototypes to the
// location of the FIRST top-level function in the .ino, which would
// land before QueuedCommand and break compilation of the queue helpers.
#define CSIM_MIN_MS  50UL
#define CSIM_MAX_MS  30000UL
#define CRTM_MIN_MS  5UL
#define CRTM_MAX_MS  500UL
#define RITM_MIN_MS  60000UL
#define RITM_MAX_MS  21600000UL

#define CLAMP_U32(v, lo, hi) \
  ((uint32_t)((v) < (lo) ? (lo) : ((v) > (hi) ? (hi) : (v))))

// Runtime-tunable RF parameters. Defaults preserve previous behavior.
uint8_t rfChannel = 85;
// rfSystemId salts the RF base address so two independent firing systems on
// the same channel don't collide. 0 = legacy behavior.
uint8_t rfSystemId = 0;
// v37: the SX1280 settings the host can change at run time.
static uint8_t sxProfileNow  = SX_PROFILE_DEFAULT;
static int8_t  sxPowerNow    = SX_PWR_DEFAULT_DBM;
static int8_t  sxPowerCapNow = SX_PWR_HARD_MAX_DBM;


struct QueuedCommand {
  uint16_t targetNodeID;
  MessageType messageType;

  uint8_t fire_position;
  uint64_t sync_timestamp;
  uint8_t startload_numTargets;
  uint16_t startload_showId;
  uint32_t showload_time_1;
  uint8_t  showload_position_1;
  uint32_t showload_time_2;
  uint8_t  showload_position_2;
  uint64_t showstart_targetStartTime;
  uint8_t  showstart_numTargetsToFire;
  uint16_t showstart_showId;
  uint8_t repeat_count;

  // Two control events fit in the same space as six packed cues.
  // DMX frames alone need a slot from the heap pool.
  union { uint8_t loadn_count, ctrl_len; };
  union {
    ShowLoadNCue loadn_cues[SHOW_LOADN_MAX_CUES];
    uint8_t ctrl_frame[sizeof(CtrlLoadData) + 2 * sizeof(CtrlEvent)];
    struct { uint8_t slot, length; } dmx;
  };

  // For RECEIVER_CONFIG_QUERY (FW v16+). cfg_flags is the bitset that
  // gates which trailing fields actually get applied on the receiver;
  // 0 means a pure fetch.
  uint8_t  cfg_flags;
  uint16_t cfg_fire_duration_ms;
  int8_t   cfg_tx_power_dbm;    // v44: CFG_FLAG_SET_TX_POWER
  uint8_t  cfg_rx_gain;         // v44: CFG_FLAG_SET_RX_GAIN
  int8_t   cfg_power_cap_dbm;   // v45: CFG_FLAG_SET_POWER_CAP
  uint8_t  cfg_stage_gen;       // v45: CFG_FLAG_STAGE_RF
  uint8_t  cfg_stage_ch;
  uint8_t  cfg_stage_prof;

  // For BEAT_FLASH.
  uint16_t beat_showId;
  uint32_t beat_firstMs;
  uint16_t beat_intervalMs;
  uint8_t  beat_count;

  // QF_* bits: where the command came from. Background polls are counted
  // toward a receiver's poll backoff (T08); follow-up polls are not (T09).
  uint8_t  qflags;
  // T14: host sequence number (0 = none). The command's K line is emitted
  // when it is dispatched, dropped or scrubbed.
  uint16_t seq;
};
static_assert(sizeof(QueuedCommand) == 120, "keep the v56 queue entry size");
#define QF_POLL      0x01
#define QF_FOLLOWUP  0x02
#define QF_RETRY     0x04   // v53: already sent at least once, requeued
#define QF_DEFER     0x08   // v53: priority command that waits behind fresh ones
// Unanswered polls in a row before a receiver counts as gone (T08).
#define POLL_BACKOFF_AFTER_MISSES 3

// Bumped from 40 to 128 — show-start can enqueue ~300 commands at once.
// 256 since T11 for 128-receiver fan-outs; 192 now that MAX_RECEIVERS is 64
// (256 x 104 B overflowed static DRAM on the S2).
#define MAX_COMMANDS_IN_QUEUE 192
QueuedCommand commandBuffer[MAX_COMMANDS_IN_QUEUE];
int cmdQueueHead = 0;
int cmdQueueTail = 0;
int cmdQueueCount = 0;

// Reserve four slots for live commands even with a full window of show
// data. Queue operations run on the same task, so no lock is needed.
constexpr uint8_t DMX_LOAD_SLOTS = 8, DMX_SLOT_COUNT = DMX_LOAD_SLOTS + 4;
struct DmxSlot { uint8_t bytes[SX_MAX_PAYLOAD]; };
static DmxSlot* dmxSlots = nullptr;
static uint16_t dmxSlotsUsed = 0;
static_assert(sizeof(DmxLoadDataMessage) + DMX_PIECE_SX == sizeof(DmxSlot) &&
              sizeof(DmxSetMessage) + DMX_SET_MAX_SX == sizeof(DmxSlot), "DMX frame size");

static bool reserveDmxSlot(QueuedCommand& cmd, const uint8_t* frame, uint8_t len) {
  if (!dmxSlots || !len || len > sizeof(DmxSlot)) return false;
  bool live = cmd.messageType == DMX_SET || cmd.messageType == DMX_RDM;
  uint8_t end = live ? DMX_SLOT_COUNT : DMX_LOAD_SLOTS;
  for (uint8_t i = live ? DMX_LOAD_SLOTS : 0; i < end; ++i) {
    if (dmxSlotsUsed & (1u << i)) continue;
    dmxSlotsUsed |= 1u << i;
    cmd.dmx.slot = i;
    cmd.dmx.length = len;
    memcpy(dmxSlots[i].bytes, frame, len);
    return true;
  }
  return false;
}

static void releaseDmxSlot(const QueuedCommand& cmd) {
  if (cmd.messageType >= DMX_LOAD_BEGIN && cmd.messageType <= DMX_RDM)
    dmxSlotsUsed &= ~(1u << cmd.dmx.slot);
}

// Aggregate latency stats (not per-receiver).
uint16_t latencies[MAX_LATENCY_SAMPLES];
uint8_t latencyNextIndex = 0;
uint8_t latencySampleCount = 0;

// TDMA-style polling: round-robin index across receivers for clock-sync/poll.
uint8_t nextPollReceiverIdx = 0;
uint32_t lastPollDispatchTime = 0;

// ---------------------------------------------------------------------------
// OTA flash mode state. While `otaActive` is true:
//   * maybePollNextReceiver / dispatchOneCommand are skipped (the dongle is
//     pinned to one receiver),
//   * the radio data rate is whatever the host requested (1M or 2M),
//   * the only serial commands serviced are flash_data / flash_end /
//     flash_abort -- everything else is rejected with `CV BUSY OTA`.
//
// `otaPhase`:
//   0 = inactive
//   1 = streaming chunks
//   2 = flash_end issued, waiting for receiver to reboot back onto 250kbps
// ---------------------------------------------------------------------------
bool     otaActive            = false;
uint8_t  otaPhase             = 0;
uint16_t otaTargetNodeID      = 0;
String   otaTargetIdent       = "";
uint8_t  otaDataRate          = 2;       // 0=250k, 1=1M, 2=2M
uint32_t otaTotalSize         = 0;
uint16_t otaTotalChunks       = 0;
uint16_t otaLastAckedChunk    = 0xFFFF;  // last chunkIdx the receiver acked
uint16_t otaChunksAttempted   = 0;       // # of `flash_data` calls received
uint16_t otaChunksAcked       = 0;       // # that completed with PREP_OK ack
uint16_t otaHwRetryBursts     = 0;       // # chunks needing >1 dongle attempt
uint8_t  otaLastFrame[32];               // last OTA_DATA frame, for recovery
uint8_t  otaLastFrameLen      = 0;
uint16_t otaLastFrameChunk    = 0xFFFF;
// FW v15: count of OTA hot-path emit calls that were dropped because
// the USB-CDC TX ring buffer didn't have room. The host can read this
// from the OS heartbeat to spot persistent backpressure.
uint32_t otaSerialDropped     = 0;
// A zero length means no stall. millis() can legitimately be zero at wrap.
size_t   otaBlockedWriteSize  = 0;
bool     otaPartialLine       = false;
uint32_t otaUsbTxStallSinceMs = 0;
uint32_t otaLastTransferMs    = 0;
bool     otaUsbRetried        = false;
uint16_t otaUsbReconnects     = 0;
uint32_t otaProgressMs        = 0;
uint32_t otaRejoinStartedMs   = 0;
uint32_t otaPollResumedMs     = 0;
bool     otaPollGrace         = false;
// v37 SX1280 windowed OTA. Host chunks are up to SX_OTA_CHUNK_MAX bytes;
// the first chunk (idx 0) sets the chunk size, so chunk N starts at byte
// N * sxOtaChunkSize. The last chunk is kept for flash_recover.
uint8_t* sxOtaBuf        = nullptr;
uint16_t sxOtaChunkSize  = 0;
uint16_t sxOtaLastIdx    = 0xFFFF;
uint16_t sxOtaLastLen    = 0;
uint32_t sxOtaBytesAcked = 0;
void sxOtaReleaseBuffer();
// Per-chunk RF retry budget on the dongle side, on top of the radio's own
// auto-retry (5 internal retries per write call). Lets a flaky channel
// recover without bouncing to the host every time.
//
// FW v14: dropped from 6 to 4. Each radio.write blocks ~95ms (RF24
// FAILURE_HANDLING) when the link is down; 6 retries = ~570ms of
// solid radio.write blocking with no chance for the USB-CDC service
// task to drain the dongle's TX ring buffer. By the time we returned,
// any subsequent Host.print would hit a clogged TX FIFO and stall
// the main loop for seconds via setTxTimeoutMs(50) per byte. 4 retries
// + per-write yield() keeps worst-case wall time under ~400ms.
#define OTA_PER_CHUNK_RETRIES 4
// If a chunk fails the normal retry burst, try to self-heal before handing
// the failure back to the host. The usual failure mode is a transient RF24
// state/link hiccup: the receiver is still in OTA mode, still expecting this
// chunk, but the dongle has lost the ACK stream for a short window. These
// recovery rounds re-assert radio configuration, clear stale FIFOs, and resend
// the same idempotent chunk. The receiver safely handles both cases:
//   * chunk not applied yet -> writes it, ACKs lastChunk=idx
//   * chunk applied but ACK lost -> treats duplicate idx as already applied,
//     refreshes ACK, and reports lastChunk=idx
//
// FW v14: dropped from 4 rounds to 2. Same reasoning as above -- the
// host's escalating `flash_recover` (levels 0/1/2) does the deeper
// recovery work; this in-band path just absorbs single-burst losses.
#define OTA_RECOVERY_ROUNDS 2
#define OTA_RECOVERY_ATTEMPTS_PER_ROUND 3

// Hardware task watchdog timeout (seconds). The OTA path is the only
// place the loop can plausibly exceed a few seconds (radio.write +
// Host.print backpressure under a hostile RF link). If we ever do
// truly hang for >10s, the watchdog soft-resets the chip so the host
// can detect the dongle disappeared, the bridge re-opens the serial
// port, and the OTA driver bails the job cleanly.
//
// FW v15: dropped from 20s to 10s. With non-blocking OTA serial writes
// (drop-on-full instead of block-with-timeout) the legitimate worst-case
// loop iteration is now ~600ms (one chunk + recovery burst). 10s gives
// 16x headroom for that and keeps the dongle silence window short
// enough that the host's retry budget can actually save the transfer.
#define OTA_DONGLE_WDT_TIMEOUT_S 10
// Re-enumerate USB once per stall, before the bridge's 10 s silence
// watchdog. A fresh, persistent TX blockage still has a restart backstop.
#define OTA_USB_TX_RECONNECT_MS 4000
#define OTA_USB_REQUEST_GAP_MS 8000
#define OTA_USB_TX_STALL_RESTART_MS 8000

// Both fallback paths have the same esp_reset_reason() as a host reboot.
// Retain a one-shot tag in RTC RAM because the blocked port can't log it.
#define OTA_USB_RESET_STALL   0x4f544101u
#define OTA_USB_RESET_CONNECT 0x4f544102u
static RTC_NOINIT_ATTR uint32_t otaUsbResetTag;

// v60: set just before the restart that turns a WiFi switchless base into a
// USB base. That boot takes the USB role without waiting for enumeration, so
// a slow computer can't send it round in circles.
#define WIRED_BOOT_TAG 0x42594857u
static RTC_NOINIT_ATTR uint32_t wiredBootTag;

// `flash_recover` level: how aggressively to try to revive the link
// before bouncing the failure back to the host. Each escalation costs
// more wall time but recovers a strictly larger set of failure modes.
#define OTA_RECOVER_LEVEL_REPLAY    0  // re-send stored frame, 1 round
#define OTA_RECOVER_LEVEL_SOFT      1  // softRadioRecovery + replay
#define OTA_RECOVER_LEVEL_FULL      2  // radio.begin() + replay + 250k probe

uint8_t lastStartStopState = HIGH;
uint8_t lastArmingState = HIGH;
uint8_t lastManFireState = HIGH;
unsigned long lastGpioCheckTime = 0;

// Base expansion board status pixels share the cue LED data pin. Sized for the max;
// setupLEDs() trims to the configured count.
uint8_t numPixels = 7;
Adafruit_NeoPixel pixels(MAX_HOST_PIXELS, LED_PIN, NEO_GRB + NEO_KHZ800);

unsigned long lastBlinkTime = 0;
bool blinkState = false;
unsigned long lastPulseTime = 0;
int pulseValue = 0;
int pulseDirection = 1;
uint8_t ledBrightness = 90;

uint32_t COLOR_OFF = pixels.Color(0, 0, 0);
uint32_t COLOR_GREEN = pixels.Color(0, 255, 0);
uint32_t COLOR_YELLOW = pixels.Color(255, 255, 0);
uint32_t COLOR_RED = pixels.Color(255, 0, 0);
uint32_t COLOR_BLUE = pixels.Color(0, 0, 255);
uint32_t COLOR_PURPLE = pixels.Color(255, 0, 255);
uint32_t COLOR_WHITE = pixels.Color(255, 255, 255);
uint32_t COLOR_CYAN = pixels.Color(0, 255, 255);

uint8_t ledStates[MAX_HOST_PIXELS] = {0};
uint8_t ledEffects[MAX_HOST_PIXELS] = {0};
// T07: set whenever a pixel state, effect or the brightness changes;
// updateLEDs() only pushes pixels when this is set or an active blink /
// pulse effect ticks.
bool ledDirty = true;

uint64_t tsOffset = 0;
// T23: incremented on every msync, carried in each CLOCK_SYNC.
uint8_t clockEpoch = 0;
uint64_t lastPrintTime = 0;

// v37: 1536 fits an SX1280 `flash_data` line (702 bytes as hex).
#define SERIAL_BUFFER_SIZE 1536
char serialLineBuffer[SERIAL_BUFFER_SIZE];
uint16_t serialBufferIndex = 0;

// Pins depend on the omni board version; set in setup().
RF24 radio;
uint8_t rfCePin = RF24_CE_PIN_V6_PLUS;
uint8_t rfCsnPin = RF24_CSN_PIN_V6_PLUS;

// v44: radio power (omni_radio_power.h). nrfPowerNow is the nRF24 TX power
// in dBm (NRF_PWR_UNSET = the board's default level, pre-v6 HIGH else MAX);
// the SX1280's is sxPowerNow. rxGainRaw is the RX gain byte as stored.
// Set from NVS at boot and by the host's `rf_pwr` / `rf_rxg` JSON keys,
// which also persist them.
static int8_t  nrfPowerNow = NRF_PWR_UNSET;
static uint8_t rxGainRaw   = RF_RXG_UNSET;
static inline uint8_t rxGainNow() { return omniSanitizeRxGain(rxGainRaw, isSx()); }
static inline int8_t nrfPowerAppliedDbm() {
  return omniNrfLevelDbm(omniNrfLevel(nrfPowerNow, dcfg.boardVersion));
}
void saveRadioPowerToNvs(bool tx, bool rx);
void saveLinkConfigToNvs();
// nRF24 only; the dongle sits in standby (radioEnterTx) between frames, where
// register writes are allowed.
static void applyNrfPower() {
  radio.setPALevel(omniNrfLevel(nrfPowerNow, dcfg.boardVersion),
                   (rxGainNow() & RF_RXG_BOOST) != 0);
}

// RF24 addressing (Star Topology):
// Master listens on pipe 0 at masterReadAddress(); receivers each listen on
// receiverAddress(nodeID). The rfSystemId is salted into the high bytes so
// two independent firing systems on the same channel won't collide.
//
// IMPORTANT (FW v8+): the low-byte math is *arithmetic addition*, not
// bitwise OR. The pre-v8 firmware used `RECEIVER_BASE | nodeID`, which
// for any even nodeID set the LSB (giving nodeID+1) but for any odd
// nodeID was a no-op (giving nodeID). That collapsed every (even N,
// odd N+1) pair onto the *same* radio address -- e.g. RX162 (even) and
// RX163 (odd) both ended up listening on address 163. Result: when the
// dongle thought it was talking to one of the pair, the other actually
// answered, and any newly-registered odd-paired receiver was silently
// invisible to the radio. Switching to `+` gives every nodeID a
// unique address. Receivers and dongle MUST be running matching firmware
// (v8+ on dongle, v10+ on receiver) for the math to agree.
//
//   rfSystemId=0:   master_read=0x0000000000, receiver_N = 0x0000000001 + N
//   rfSystemId=k:   master_read=k*0x0100000000, receiver_N = k*0x0100000000 + 1 + N
//
// Note: with the ACK-payload protocol, master rarely listens — it sends
// commands and receives status back as the ACK payload. Reading-pipe is only
// kept for legacy / out-of-band messages.
#define MASTER_READ_BASE   0x0000000000ULL
#define RECEIVER_BASE      0x0000000001ULL

// H8: high-entropy address mask. The plain `salt + base + nodeID` scheme
// produces 5-byte addresses that are almost all 0x00 -- and nRF24 uses the
// address bytes for hardware match detection, where long runs of 0x00/0xFF
// look like preamble/noise and measurably raise false matches + silent
// packet loss (worst at 250kbps). XOR'ing the computed address with this
// constant scatters the upper bytes while the low byte (mask = 0x00 there)
// still carries the per-node delta, so every nodeID keeps a unique address.
//
// BREAKING RF CHANGE: the receiver firmware applies the IDENTICAL mask, so
// dongle and receiver MUST ship together (dongle FW v20+ / receiver FW v24+,
// see the version-gate note at RECEIVER_BASE above for the precedent).
//
// NOTE: the v25 and v27 RESCUE releases temporarily set this to 0x0 (pre-v20
// unmasked addressing) to reach stranded v23 receivers. v26 and v28 restore
// the real mask -- they are the normal builds and only talk to v24+ receivers.
#define RF_ADDR_ENTROPY_MASK 0xA3C5E1B400ULL

static inline uint64_t systemSalt() {
  // 4-byte left-shift so the system ID lives in the high 32 bits and never
  // collides with the 0..65535 nodeID range in the low two bytes.
  return ((uint64_t)rfSystemId) << 32;
}
static inline uint64_t masterReadAddress() {
  // MASTER_READ_BASE is 0 so `|` and `+` are equivalent here; using `|`
  // makes the salt-merge intent explicit.
  return MASTER_READ_BASE | systemSalt();
}
// T27: shared address all receivers also listen on (pipe 1).
#define BROADCAST_BASE 0x7EB14CD39AULL
static inline uint64_t broadcastAddress() {
  return BROADCAST_BASE ^ systemSalt();
}
static inline uint64_t receiverAddress(uint16_t nodeID) {
  // See the IMPORTANT note above re: arithmetic add vs. bitwise OR, and
  // RF_ADDR_ENTROPY_MASK for the H8 entropy XOR (applied on both ends).
  return RF_ADDR_ENTROPY_MASK ^ (systemSalt() + RECEIVER_BASE + (uint64_t)nodeID);
}

// ---------------------------------------------------------------------------
// Auto-retry policy (v32/v36). ARD is the auto-retransmit delay in 250us
// steps, ARC the retry count. The nRF24L01+ minimum ARD for a 32-byte ACK
// payload at 250kbps is 1.5ms; (7 + 1) * 250us = 2ms keeps margin. Polls to
// a dead receiver get few retries (one costs ~6ms instead of ~24ms); real
// commands get more (8 retries at 2ms spans ~22ms, the same window as the
// old 5 x 4ms). All three are settable from the JSON config line
// (`rf_ard`, `rf_arc_poll`, `rf_arc_cmd`) for field comparison. The OTA path
// keeps its own fixed values.
// ---------------------------------------------------------------------------
#define RF_ARD_STEPS_DEFAULT   7
#define RF_ARC_POLL_DEFAULT    2
#define RF_ARC_COMMAND_DEFAULT 8
#define RF_OTA_ARD             15
#define RF_OTA_ARC             5
uint8_t rfArdSteps = RF_ARD_STEPS_DEFAULT;
uint8_t rfArcPoll  = RF_ARC_POLL_DEFAULT;
uint8_t rfArcCmd   = RF_ARC_COMMAND_DEFAULT;
static uint8_t currentArd = 0xFF;
static uint8_t currentArc = 0xFF;

// One SPI register write, only when the policy actually changes.
static inline void applyRetries(uint8_t ard, uint8_t arc) {
  if (ard == currentArd && arc == currentArc) return;
  radio.setRetries(ard, arc);
  currentArd = ard;
  currentArc = arc;
}
static inline void setRetryPolicy(uint8_t arc) { applyRetries(rfArdSteps, arc); }
// Call after anything that rewrites SETUP_RETR behind applyRetries' back
// (radio.begin(), a raw setRetries) so the next frame re-applies its policy.
static inline void invalidateRetryPolicy() { currentArd = 0xFF; currentArc = 0xFF; }

// ---------------------------------------------------------------------------
// Radio mode (v32/v36). The dongle never needs to be in RX mode: status
// arrives as the ACK payload, which lands in the RX FIFO in TX mode too. It
// stays in TX standby so each frame skips stopListening()'s ~0.5ms settle
// delay at 250kbps. Only the RF scan listens. Every listen / stop-listen
// goes through these so the cached state stays correct.
// ---------------------------------------------------------------------------
static bool radioListening = false;
static inline void radioEnterTx() {
  if (radioListening) { radio.stopListening(); radioListening = false; }
}
static inline void radioEnterRx() { radio.startListening(); radioListening = true; }

// T14 command-ack state; see processSerialCommand.
#define CMD_NOT_DELIVERED 0
#define CMD_HANDLED       1
#define CMD_DROPPED       2
#define CMD_REJECTED      3
#define DONGLE_CAPS_CMD_ACKS   0x01
#define DONGLE_CAPS_TIMED_PAUSE 0x02   // forwards `play/pause IDENT <at>` (T25)
#define DONGLE_CAPS_BCAST       0x04   // `bcast <op> <showId> <at>` (T27)
#define DONGLE_CAPS_SX_OTA      0x08   // v37: SX1280 radio, `flash_data` chunks up to `otamax`
#define DONGLE_CAPS_BEAT_FLASH  0x10   // v38: `beatflash IDENT <showId> <firstMs> <intervalMs> <count> <rep>`
#define DONGLE_CAPS_RADIO_POWER 0x20   // v44: JSON rf_pwr / rf_rxg, `rxcfg ... txp / rxg`; status pwr / pcap / rxg
                                       // (0x08 on main's nRF24 omni v37, taken here)
#define DONGLE_CAPS_RF_STAGE   0x80   // v45: `rxcfg ... sgen/sch/sprof`, `rfswitch`; rxcfg rg / rpg
#define DONGLE_CAPS_POWER_CAP  0x40   // v45: JSON rf_pwr_cap persists; `rxcfg ... pcap`; rxcfg pcap / sxp
#define DONGLE_CAPS_433_STOP   0x100  // v53: `433stop`; 433 repeats don't block other commands
uint16_t pendingSeq = 0;
uint8_t  cmdResult = CMD_HANDLED;

void emitCmdResult(uint16_t seq, uint8_t result) {
  if (seq == 0) return;
  char buf[32];
  int n = snprintf(buf, sizeof(buf), "K %u %u %d\n", (unsigned)seq, (unsigned)result, cmdQueueCount);
  if (n > 0 && n < (int)sizeof(buf)) Host.write((const uint8_t*)buf, (size_t)n);
}

bool isQueueFull() { return cmdQueueCount >= MAX_COMMANDS_IN_QUEUE; }
bool isQueueEmpty() { return cmdQueueCount == 0; }

void enqueueCommand(const QueuedCommand& cmd) {
  if (isQueueFull()) {
    releaseDmxSlot(cmd);
    // A sequenced command is reported (and retried) through its K line.
    if (cmd.seq != 0) emitCmdResult(cmd.seq, CMD_DROPPED);
    else Host.println(F("ERR: Command queue full. Command dropped."));
    return;
  }
  commandBuffer[cmdQueueTail] = cmd;
  cmdQueueTail = (cmdQueueTail + 1) % MAX_COMMANDS_IN_QUEUE;
  cmdQueueCount++;
}

// STOP, PAUSE, MANUAL_FIRE, CTRL_SET and DMX_SET jump the queue (enqueuePriorityCommand) and
// are never evicted to make room for another command.
static inline bool isPriorityType(uint8_t t) {
  return t == MANUAL_FIRE || t == GENERIC_STOP || t == GENERIC_PAUSE || t == CTRL_SET || t == DMX_SET;
}

// Queue full: make room for a priority command by dropping the newest
// non-priority entry (walking back from the tail). Returns false when every
// queued entry is itself a priority command.
bool evictNewestNonPriority() {
  int idx = (cmdQueueTail - 1 + MAX_COMMANDS_IN_QUEUE) % MAX_COMMANDS_IN_QUEUE;
  for (int k = 0; k < cmdQueueCount; k++) {
    if (!isPriorityType(commandBuffer[idx].messageType)) {
      releaseDmxSlot(commandBuffer[idx]);
      if (commandBuffer[idx].seq != 0) {
        emitCmdResult(commandBuffer[idx].seq, CMD_DROPPED);
      } else {
        Host.print(F("ERR: Command queue full. Evicted queued command type="));
        Host.print((int)commandBuffer[idx].messageType);
        Host.print(F(" N"));
        Host.println(commandBuffer[idx].targetNodeID);
      }
      // Close the gap: shift every newer entry one slot toward the head.
      int cur = idx;
      int next = (cur + 1) % MAX_COMMANDS_IN_QUEUE;
      while (next != cmdQueueTail) {
        commandBuffer[cur] = commandBuffer[next];
        cur = next;
        next = (next + 1) % MAX_COMMANDS_IN_QUEUE;
      }
      cmdQueueTail = cur;
      cmdQueueCount--;
      return true;
    }
    idx = (idx - 1 + MAX_COMMANDS_IN_QUEUE) % MAX_COMMANDS_IN_QUEUE;
  }
  return false;
}

// Fresh commands precede deferred retries. A fader never outranks a cue.
enum QueueRank : uint8_t {
  RANK_STOP, RANK_FIRE_PAUSE, RANK_DMX_SET, RANK_DEFERRED, RANK_ORDINARY
};
static uint8_t queueRank(const QueuedCommand& c) {
  if (!isPriorityType(c.messageType)) return RANK_ORDINARY;
  if (c.qflags & (QF_RETRY | QF_DEFER)) return RANK_DEFERRED;
  if (c.messageType == GENERIC_STOP) return RANK_STOP;
  return c.messageType == DMX_SET ? RANK_DMX_SET : RANK_FIRE_PAUSE;
}

// Insert at `pos` places from the head. The queue must have room.
static void insertCommandAt(int pos, const QueuedCommand& cmd) {
  cmdQueueHead = (cmdQueueHead - 1 + MAX_COMMANDS_IN_QUEUE) % MAX_COMMANDS_IN_QUEUE;
  for (int k = 0; k < pos; k++) {
    commandBuffer[(cmdQueueHead + k) % MAX_COMMANDS_IN_QUEUE] =
        commandBuffer[(cmdQueueHead + k + 1) % MAX_COMMANDS_IN_QUEUE];
  }
  commandBuffer[(cmdQueueHead + pos) % MAX_COMMANDS_IN_QUEUE] = cmd;
  cmdQueueCount++;
}

// Preserve order within a receiver, especially across STOP retries. A
// fresh pause can still pass a pending fader change for that receiver.
static int queueInsertPos(const QueuedCommand& cmd) {
  uint8_t rank = queueRank(cmd);
  int pos = 0;
  for (int k = 0; k < cmdQueueCount; k++) {
    const QueuedCommand& q = commandBuffer[(cmdQueueHead + k) % MAX_COMMANDS_IN_QUEUE];
    if (!isPriorityType(q.messageType)) break;
    bool preserve = q.targetNodeID == cmd.targetNodeID &&
                    !(q.messageType == DMX_SET && rank == RANK_FIRE_PAUSE);
    if (queueRank(q) <= rank || preserve) pos = k + 1;
  }
  return pos;
}

void enqueuePriorityCommand(const QueuedCommand& cmd) {
  if (isQueueFull() && !evictNewestNonPriority()) {
    releaseDmxSlot(cmd);
    Host.println(F("ERR: Command queue full. Priority command dropped."));
    emitCmdResult(cmd.seq, CMD_DROPPED);
    return;
  }
  insertCommandAt(queueInsertPos(cmd), cmd);
}

// Put a command that wasn't answered back for its next round: a priority
// one behind the other priority commands, any other at the front of the
// ordinary ones. Either way it stays ahead of that receiver's later ones.
// Called right after a dequeue, so there is room.
static void requeueForRetry(QueuedCommand& cmd) {
  cmd.qflags |= QF_RETRY;
  int pos = queueInsertPos(cmd);
  insertCommandAt(pos, cmd);
  if (!isPriorityType(cmd.messageType)) return;
  // Priority commands queued since for the same receiver move behind it: a
  // fire must not overtake the STOP before it.
  int k = 0;
  for (int left = pos; left > 0; left--) {
    QueuedCommand q = commandBuffer[(cmdQueueHead + k) % MAX_COMMANDS_IN_QUEUE];
    if (q.targetNodeID != cmd.targetNodeID) { k++; continue; }
    for (int j = k; j < pos; j++) {
      commandBuffer[(cmdQueueHead + j) % MAX_COMMANDS_IN_QUEUE] =
          commandBuffer[(cmdQueueHead + j + 1) % MAX_COMMANDS_IN_QUEUE];
    }
    commandBuffer[(cmdQueueHead + pos) % MAX_COMMANDS_IN_QUEUE] = q;
  }
}

static bool queueHeadIsPriority() {
  return cmdQueueCount > 0 && isPriorityType(commandBuffer[cmdQueueHead].messageType);
}

static bool nodeHasQueuedPriority(uint16_t nodeID) {
  for (int k = 0; k < cmdQueueCount; k++) {
    const QueuedCommand& q = commandBuffer[(cmdQueueHead + k) % MAX_COMMANDS_IN_QUEUE];
    if (!isPriorityType(q.messageType)) return false;
    if (q.targetNodeID == nodeID) return true;
  }
  return false;
}

bool dequeueCommand(QueuedCommand& cmd) {
  if (isQueueEmpty()) return false;
  // v53: deferred commands take turns with ordinary traffic, so the polls
  // that confirm a STOP keep running while dead receivers are retried.
  static bool lastWasDeferred = false;
  int pos = 0;
  bool deferred = queueRank(commandBuffer[cmdQueueHead]) == RANK_DEFERRED;
  if (deferred && lastWasDeferred) {
    for (int k = 1; k < cmdQueueCount; k++) {
      const QueuedCommand& q = commandBuffer[(cmdQueueHead + k) % MAX_COMMANDS_IN_QUEUE];
      if (isPriorityType(q.messageType) || nodeHasQueuedPriority(q.targetNodeID)) continue;
      pos = k;
      deferred = false;
      break;
    }
  }
  lastWasDeferred = deferred;
  cmd = commandBuffer[(cmdQueueHead + pos) % MAX_COMMANDS_IN_QUEUE];
  for (int k = pos; k > 0; k--) {
    commandBuffer[(cmdQueueHead + k) % MAX_COMMANDS_IN_QUEUE] =
        commandBuffer[(cmdQueueHead + k - 1) % MAX_COMMANDS_IN_QUEUE];
  }
  cmdQueueHead = (cmdQueueHead + 1) % MAX_COMMANDS_IN_QUEUE;
  cmdQueueCount--;
  return true;
}

void setupLEDs() {
  pixels.updateLength(numPixels);
  pixels.begin();
  pixels.setBrightness(map(ledBrightness, 0, 100, 0, 255));
  pixels.clear();
  pixels.setPixelColor(0, COLOR_GREEN);
  pixels.show();
}

// Minimum spacing between pixels.show() calls. Each show() holds the loop
// for the strip's latch gap plus the data time (~0.3-0.5ms), which used to
// be paid on every loop pass.
#define LED_SHOW_MIN_INTERVAL_MS 20

void updateLEDs() {
  static unsigned long lastLedShowMs = 0;
  unsigned long currentMillis = millis();
  bool blinkTick = false;
  bool pulseTick = false;

  if (currentMillis - lastBlinkTime >= 500) {
    blinkState = !blinkState;
    lastBlinkTime = currentMillis;
    blinkTick = true;
  }

  if (currentMillis - lastPulseTime >= 50) {
    pulseValue += pulseDirection * 5;
    if (pulseValue >= 100) { pulseValue = 100; pulseDirection = -1; }
    else if (pulseValue <= 0) { pulseValue = 0; pulseDirection = 1; }
    lastPulseTime = currentMillis;
    pulseTick = true;
  }

  bool usesBlink = false;
  bool usesPulse = false;
  for (int i = 0; i < numPixels; i++) {
    if (ledEffects[i] == 1) usesBlink = true;
    else if (ledEffects[i] == 2) usesPulse = true;
  }
  if ((blinkTick && usesBlink) || (pulseTick && usesPulse)) ledDirty = true;
  if (!ledDirty) return;
  if (currentMillis - lastLedShowMs < LED_SHOW_MIN_INTERVAL_MS) return;  // stays dirty
  ledDirty = false;
  lastLedShowMs = currentMillis;

  for (int i = 0; i < numPixels; i++) {
    uint32_t color;

    switch (ledStates[i]) {
      case 0: color = COLOR_OFF; break;
      case 1: color = COLOR_GREEN; break;
      case 2: color = COLOR_YELLOW; break;
      case 3: color = COLOR_RED; break;
      case 4: color = COLOR_BLUE; break;
      case 5: color = COLOR_PURPLE; break;
      case 6: color = COLOR_WHITE; break;
      case 7: color = COLOR_CYAN; break;
      default: color = COLOR_OFF;
    }

    if (ledEffects[i] == 1) {
      if (!blinkState) color = COLOR_OFF;
    } else if (ledEffects[i] == 2) {
      uint8_t r = ((color >> 16) & 0xFF) * pulseValue / 100;
      uint8_t g = ((color >> 8) & 0xFF) * pulseValue / 100;
      uint8_t b = (color & 0xFF) * pulseValue / 100;
      color = pixels.Color(r, g, b);
    }

    pixels.setPixelColor(i, color);
  }

  pixels.show();
}

// Forward declarations so parseLedJSON can poke RF settings.
void applyRfConfig();
void noteHubNrfChannel();

void parseLedJSON(const String& json) {
  StaticJsonDocument<1024> doc;
  DeserializationError error = deserializeJson(doc, json);
  if (error) {
    Host.print(F("deserializeJson() failed: "));
    Host.print(error.f_str());
    Host.print(F(" JSON length: "));
    Host.println(json.length());
    return;
  }

  if (doc.containsKey("led_brightness") || doc.containsKey("daemon_act") ||
      doc.containsKey("web_act_state") || doc.containsKey("tx_active") ||
      doc.containsKey("show_load_state") || doc.containsKey("show_run_state") ||
      doc.containsKey("error_state") || doc.containsKey("arm_state")) {
    ledDirty = true;
  }

  if (doc.containsKey("led_brightness")) {
    ledBrightness = doc["led_brightness"].as<int>();
    if (ledBrightness < 1) ledBrightness = 1;
    if (ledBrightness > 100) ledBrightness = 100;
    pixels.setBrightness(map(ledBrightness, 0, 100, 0, 255));
  }
  if (doc.containsKey("daemon_act"))     ledStates[0] = doc["daemon_act"].as<int>() ? 1 : 0;
  if (doc.containsKey("web_act_state"))  ledStates[1] = doc["web_act_state"].as<int>();
  if (doc.containsKey("tx_active"))      ledStates[2] = doc["tx_active"].as<int>();
  if (doc.containsKey("show_load_state"))ledStates[3] = doc["show_load_state"].as<int>();
  if (doc.containsKey("show_run_state")) {
    int runState = doc["show_run_state"].as<int>();
    ledStates[4] = runState;
    if (runState == 1)      ledEffects[4] = 2;
    else if (runState == 2) ledEffects[4] = 1;
    else if (runState == 8) ledEffects[4] = 1;
    else if (runState == 7) ledEffects[4] = 1;
    else                    ledEffects[4] = 0;
  }
  if (doc.containsKey("error_state"))    ledStates[5] = doc["error_state"].as<int>();
  if (doc.containsKey("arm_state")) {
    int armState = doc["arm_state"].as<int>();
    if (armState == 1) { ledStates[6] = 3; ledEffects[6] = 2; }
    else               { ledStates[6] = 4; ledEffects[6] = 0; }
  }

  if (doc.containsKey("receiver_timeout_ms")) {
    receiverInactivityTimeoutMs = CLAMP_U32(
      doc["receiver_timeout_ms"].as<uint32_t>(), RITM_MIN_MS, RITM_MAX_MS);
  }
  if (doc.containsKey("response_timeout_ms")) {
    commandResponseTimeoutMs = CLAMP_U32(
      doc["response_timeout_ms"].as<uint32_t>(), CRTM_MIN_MS, CRTM_MAX_MS);
  }
  if (doc.containsKey("clock_sync_interval_ms")) {
    uint32_t newCsim = CLAMP_U32(
      doc["clock_sync_interval_ms"].as<uint32_t>(), CSIM_MIN_MS, CSIM_MAX_MS);
    if (newCsim != clockSyncIntervalMs) {
      clockSyncIntervalMs = newCsim;
      // Reset the round-robin clock so the next poll fires promptly under
      // the new cadence rather than honoring the old spacing's deadline.
      lastPollDispatchTime = 0;
    }
  }
  if (doc.containsKey("debug_mode"))             debugMode                   = doc["debug_mode"].as<uint8_t>();

  // Auto-retry policy (T05). ARD in 250us steps, counts are retries per
  // frame; all are 4-bit fields on the chip. The ARD floor keeps it at or
  // above the 1.5ms the datasheet requires for a 32-byte ACK at 250kbps.
  bool retryChanged = false;
  if (doc.containsKey("rf_ard")) {
    rfArdSteps = (uint8_t)CLAMP_U32(doc["rf_ard"].as<uint32_t>(), 5UL, 15UL);
    retryChanged = true;
  }
  if (doc.containsKey("rf_arc_poll")) {
    rfArcPoll = (uint8_t)CLAMP_U32(doc["rf_arc_poll"].as<uint32_t>(), 0UL, 15UL);
    retryChanged = true;
  }
  if (doc.containsKey("rf_arc_cmd")) {
    rfArcCmd = (uint8_t)CLAMP_U32(doc["rf_arc_cmd"].as<uint32_t>(), 1UL, 15UL);
    retryChanged = true;
  }
  if (retryChanged) invalidateRetryPolicy();

  bool rfChanged = false;
  bool linkChanged = false;   // v45: channel / system ID / profile / cap, persisted
  if (doc.containsKey("rf_channel")) {
    uint8_t newCh = doc["rf_channel"].as<uint8_t>();
    if (newCh <= 125 && newCh != rfChannel) { rfChannel = newCh; rfChanged = linkChanged = true; }
  }
  if (doc.containsKey("rf_system_id")) {
    uint8_t newSid = doc["rf_system_id"].as<uint8_t>();
    if (newSid != rfSystemId) { rfSystemId = newSid; rfChanged = linkChanged = true; }
  }
  // v37 SX1280 link settings (ignored on the nRF24). The profile must match
  // the receivers' (SETSX), like the channel. Power is clamped centrally.
  if (doc.containsKey("rf_profile")) {
    uint8_t v = doc["rf_profile"].as<uint8_t>();
    if (v < omni_sx::PROFILE_COUNT && v != sxProfileNow) { sxProfileNow = v; rfChanged = linkChanged = true; }
  }
  if (doc.containsKey("rf_pwr_cap")) {
    int v = constrain(doc["rf_pwr_cap"].as<int>(), -50, 50);
    int8_t c = omni_sx::clampPower((int8_t)v, SX_PWR_HARD_MAX_DBM);
    if (c != sxPowerCapNow) { sxPowerCapNow = c; rfChanged = linkChanged = true; }
  }
  // v44: rf_pwr (dBm at the chip) and rf_rxg (RX gain byte) apply to both
  // radios and persist in NVS (omni_radio_power.h). An nRF24 request maps to
  // the nearest PA level.
  bool pwrSet = false, rxgSet = false;
  if (doc.containsKey("rf_pwr")) {
    int8_t v = (int8_t)constrain(doc["rf_pwr"].as<int>(), -50, 50);
    if (isSx()) {
      if (v != sxPowerNow) { sxPowerNow = v; rfChanged = true; pwrSet = true; }
    } else {
      int8_t lv = omniNrfLevelDbm(omniNrfLevel(v, dcfg.boardVersion));
      if (lv != nrfPowerNow) { nrfPowerNow = lv; rfChanged = true; pwrSet = true; }
    }
  }
  if (doc.containsKey("rf_rxg")) {
    uint8_t g = omniSanitizeRxGain((uint8_t)constrain(doc["rf_rxg"].as<int>(), 0, 255), isSx());
    if (g != rxGainRaw) { rxGainRaw = g; rfChanged = true; rxgSet = true; }
  }
  if (isSx()) sxPowerNow = omni_sx::clampPower(sxPowerNow, sxPowerCapNow);
  if (pwrSet || rxgSet) saveRadioPowerToNvs(pwrSet, rxgSet);
  if (linkChanged) saveLinkConfigToNvs();
  if (rfChanged) {
    applyRfConfig();
    if (dcfg.hubMode) noteHubNrfChannel();
  }
}

// v44: persist the dongle's own radio power (same keys as the receiver role,
// so a board keeps its setting across roles).
void saveRadioPowerToNvs(bool tx, bool rx) {
  Preferences p;
  if (!p.begin(OMNI_NVS_NAMESPACE, false)) return;
  if (tx) {
    if (isSx()) p.putChar(OMNI_NVS_KEY_SX_PWR, sxPowerNow);
    else        p.putChar(OMNI_NVS_KEY_NRF_PWR, nrfPowerNow);
  }
  if (rx) p.putUChar(OMNI_NVS_KEY_RF_RXG, rxGainRaw);
  p.end();
}

// v45: persist the link settings the host sets (channel, system ID and, on
// the SX1280, profile, power cap and the TX power as clamped to it), so a
// dongle that reboots mid-show comes back on the fleet's channel instead of
// the compiled-in default. Same keys as the receiver role (byh_omni.ino).
void saveLinkConfigToNvs() {
  Preferences p;
  if (!p.begin(OMNI_NVS_NAMESPACE, false)) return;
  if (p.getUChar("rf_ch", 0xFF) != rfChannel)  p.putUChar("rf_ch", rfChannel);
  if (p.getUChar("rf_sid", 0xFF) != rfSystemId) p.putUChar("rf_sid", rfSystemId);
  if (isSx()) {
    p.putUChar("sx_prof", sxProfileNow);
    p.putChar("sx_pcap", sxPowerCapNow);
    p.putChar(OMNI_NVS_KEY_SX_PWR, sxPowerNow);
  }
  p.end();
}

// Hub mode only: remember the host's nRF channel so the next boot can place
// the AP away from it, and warn if it now overlaps the running AP.
void noteHubNrfChannel() {
  uint8_t ch = isSx() ? omni_sx::appliedChannel() : rfChannel;
  omni_hub::noteNrfChannel(ch);
  int apMhz = 2407 + 5 * omni_hub::apChannel();
  int nrfMhz = 2400 + ch;
  if (abs(apMhz - nrfMhz) < 12) {
    StaticJsonDocument<192> d;
    d["type"] = "hub_warn";
    d["msg"] = "RF channel overlaps the WiFi AP; reboot the hub to move the AP";
    d["rf_channel"] = ch;
    d["ap_channel"] = omni_hub::apChannel();
    serializeJson(d, Host);
    Host.write('\n');
  }
}

// Inputs 5–8 are shift-register indexes 4–7. A new level is accepted only
// after it has held still this long, so contact bounce is one edge.
#define AUX_DEBOUNCE_MS 50

// Switch states come from the base expansion board's input register (closed = 1).
// They're reported inverted so the host sees the same active-low levels as
// the stand-alone dongle's INPUT_PULLUP switches. `inputs` is all 8 lines,
// active-low (0 = closed). Indexes 4–7 are the debounced momentary buttons.
// If a write stopped partway, delimit that fragment before sending a
// new line. Otherwise a partial JSON record swallows the next chunk ACK.
int otaWriteSpace() {
  int room = Host.availableForWrite();
  if (otaPartialLine && room > 0) {
    if (Host.write((const uint8_t*)"\n", 1) != 1) return 0;
    otaPartialLine = false;
    --room;
  }
  return room;
}

// On the ESP32-S2 even a single JSON line can exceed the USB TX FIFO.
// USBCDC::write spins while connected with no space. Bound the entire
// message, writing only what fits, so the main loop can still recover.
bool otaWriteJson(JsonDocument& doc) {
  char line[512];
  size_t n = serializeJson(doc, line, sizeof(line));
  if (n >= sizeof(line)) { otaSerialDropped++; return false; }
  line[n++] = '\n';
  uint32_t start = millis();
  size_t sent = 0;
  while (sent < n && (uint32_t)(millis() - start) < 50) {
    int room = otaWriteSpace();
    if (room <= 0) { delay(1); continue; }
    size_t count = n - sent;
    if (count > (size_t)room) count = (size_t)room;
    size_t wrote = Host.write((const uint8_t*)line + sent, count);
    if (!wrote) break;
    sent += wrote;
  }
  if (sent == n) {
    otaBlockedWriteSize = 0;
    return true;
  }
  if (sent) otaPartialLine = true;
  otaSerialDropped++;
  return false;
}

// v60: a switchless base has no switches to read. It reports the virtual ones
// (`vsw`) through the same fields, so every client treats them alike.
static VirtualSwitches vswitches;
// A device that holds them and has been silent this long is gone. Clients
// answer the 2 s ping, so this rides out a short WiFi fade.
#define VSW_LEASE_MS 8000

static uint8_t virtualInputs() {
  const uint8_t s = vswitches.state();
  return ((s & VSW_ARM)    ? 1 << dcfg.armInputIndex    : 0) |
         ((s & VSW_START)  ? 1 << dcfg.startInputIndex  : 0) |
         ((s & VSW_MANUAL) ? 1 << dcfg.manualInputIndex : 0);
}

void checkGpioStatus() {
  static uint32_t lastInputRead = 0;
  static uint8_t hostInputs = 0;
  static uint8_t auxDebounced = 0;
  static uint8_t auxCandidate = 0;
  static uint32_t auxCandidateSince = 0;
  static bool auxAnnounced = false;
  static bool auxPending = false;
  if (millis() - lastInputRead >= HOST_INPUT_POLL_MS) {
    hostInputs = readHostInputs();
    lastInputRead = millis();
    uint8_t aux = hostInputs & 0xF0;
    if (aux != auxCandidate) {
      auxCandidate = aux;
      auxCandidateSince = millis();
    } else if (millis() - auxCandidateSince >= AUX_DEBOUNCE_MS) {
      if (!auxAnnounced || aux != auxDebounced) {
        auxDebounced = aux;
        auxAnnounced = true;
        auxPending = true;
      }
    }
  }
  if (dcfg.switchlessBase) hostInputs = virtualInputs();
  uint8_t startStopState = ((hostInputs >> dcfg.startInputIndex) & 1) ? LOW : HIGH;
  uint8_t armingState    = ((hostInputs >> dcfg.armInputIndex) & 1) ? LOW : HIGH;
  uint8_t manFireState   = ((hostInputs >> dcfg.manualInputIndex) & 1) ? LOW : HIGH;

  bool switchChanged = startStopState != lastStartStopState ||
      armingState != lastArmingState ||
      manFireState != lastManFireState;
  bool heartbeat = millis() - lastGpioCheckTime > (dcfg.switchlessBase ? 1000 : 10000);
  // Aux edges flush immediately. A short tap would otherwise be gone by the
  // time the 200ms switch gate opened, and the host would never see it.
  // Virtual switches don't bounce.
  if ((switchChanged || heartbeat || auxPending) &&
      (auxPending || dcfg.switchlessBase || millis() - lastGpioCheckTime > 200)) {
    lastGpioCheckTime = millis();
    bool sendInputs = auxAnnounced;
    StaticJsonDocument<320> doc;
    doc["gpio"] = "gpio_status";
    doc["switchless_base"] = dcfg.switchlessBase;
    doc["start_stop"] = (startStopState);
    doc["armed"] = (armingState);
    doc["man_fire"] = (manFireState);
    if (dcfg.switchlessBase) {
      // ok: this link may turn switches on. by: `cid` in control, 0 = nobody.
      JsonObject v = doc["vsw"].to<JsonObject>();
      v["ok"] = !dcfg.hubMode || !omni_hub::defaultPassword();
      v["by"] = vswitches.owner();
    }
    if (sendInputs) {
      uint8_t reported = (hostInputs & 0x0F) | auxDebounced;
      JsonArray inputs = doc.createNestedArray("inputs");
      for (uint8_t i = 0; i < 8; i++) inputs.add(((reported >> i) & 1) ? 0 : 1);
    }
    if (otaActive) {
      if (!otaWriteJson(doc)) return;
    } else {
      String jsonString;
      serializeJson(doc, jsonString);
      // v54: not taken (USB closed or not being read): report it again,
      // rather than leave the host with an old stop / arm switch state.
      if (Host.println(jsonString) == 0) return;
    }
    lastStartStopState = startStopState;
    lastArmingState = armingState;
    lastManFireState = manFireState;
    auxPending = false;
  }
}

// Convention: receiver ident always has the form "RX<nodeID>" (e.g. "RX161").
// We exploit this so the dongle can address a freshly-known receiver before
// receiving its first status frame. Returns 0 if the ident doesn't match the
// pattern.
uint16_t nodeIDFromIdent(const String &ident) {
  if (ident.length() < 3) return 0;
  if (ident.charAt(0) != 'R' || ident.charAt(1) != 'X') return 0;
  long val = 0;
  for (uint16_t i = 2; i < ident.length(); i++) {
    char c = ident.charAt(i);
    if (c < '0' || c > '9') return 0;
    val = val * 10 + (c - '0');
    if (val > 65535) return 0;
  }
  return (uint16_t)val;
}

ReceiverInfo* getReceiverByIdent(const String &ident, bool createIfNotExist) {
  if (ident.length() == 0 || ident.charAt(0) != 'R') return nullptr;

  for (uint8_t i = 0; i < numReceivers; i++) {
    if (strcmp(receivers[i].ident, ident.c_str()) == 0) return &receivers[i];
  }
  if (!createIfNotExist) return nullptr;
  if (ident.length() >= RECEIVER_IDENT_CAP) {
    Host.print(F("ERR: ident too long: ")); Host.println(ident);
    return nullptr;
  }

  if (numReceivers < MAX_RECEIVERS) {
    uint16_t newNodeID = nodeIDFromIdent(ident);
    // Defensive: refuse to register a receiver whose radio address would
    // collide with one we already know about. A collision means radio
    // writes to the new receiver land on the old one (RX162 ACKs for
    // RX163 etc.), which manifests as silent retries plus duplicated
    // status emits. The old `|`-based address math used to make this
    // happen for every (even N, odd N+1) pair; v8+ uses `+`, but the
    // check is cheap and protects against future regressions.
    if (newNodeID != 0) {
      uint64_t newAddr = receiverAddress(newNodeID);
      for (uint8_t i = 0; i < numReceivers; i++) {
        if (receivers[i].nodeID == 0) continue;
        if (receiverAddress(receivers[i].nodeID) == newAddr) {
          Host.print(F("ERR: RF addr collision adding "));
          Host.print(ident);
          Host.print(F(" (N"));
          Host.print(newNodeID);
          Host.print(F(") with "));
          Host.print(receivers[i].ident);
          Host.print(F(" (N"));
          Host.print(receivers[i].nodeID);
          Host.println(F(") -- registration refused"));
          return nullptr;
        }
      }
    }

    ReceiverInfo &r = receivers[numReceivers];
    memset(&r, 0, sizeof(r));
    strlcpy(r.ident, ident.c_str(), sizeof(r.ident));
    // Bootstrap nodeID from the ident pattern so we can address the receiver
    // before its first ACK-payload status comes back. The next ACK payload
    // will overwrite this with the receiver's authoritative value.
    r.nodeID = newNodeID;
    r.batteryLevel = 0;
    r.showId = 0;
    r.loadComplete = false;
    r.startReady = false;
    r.lastContactMs = millis();
    r.lastMessageTime = r.lastContactMs + tsOffset;
    for (uint8_t j = 0; j < CONTINUITY_INDEX_CT; j++) r.continuity[j] = 0;
    r.latencyNextIndex = 0;
    r.latencySampleCount = 0;
    for (uint8_t k = 0; k < MAX_LATENCY_SAMPLES; k++) r.latencies[k] = 0;
    r.successBits = 0;
    r.successCount = 0;
    r.stateFlags = 0;
    r.caps = 0;
    r.caps2 = 0;
    traceResetCounters(&r);
    r.consecutiveFailures = 0;
    r.pollMisses = 0;
    r.skipRounds = 0;
    r.retryAvg16 = 0;
    r.followUpDueMs = 0;
    // FW v16: queue an automatic CONFIG_QUERY for the next poll slot
    // assigned to this receiver. Covers initial connect AND post-prune
    // re-discovery (the operator turned the unit off, swapped a cue
    // board, turned it back on -- we want the new NUM_BOARDS *and* any
    // operator-set fire_duration_ms reflected on the host immediately).
    r.configValid = false;
    r.configQueryPending = true;
    r.fwVersion = 0;
    r.boardVersion = 0;
    r.boardType = 0;
    r.radio = (uint8_t)dcfg.radio;
    r.numBoards = 0;
    r.noBoardsDetected = 0;
    r.cuesAvailable = 0;
    r.fireDurationMs = 0;
    // M2: rxupd throttle state. rxUpdEverEmitted=false forces the first
    // emit (and seeds the caches) regardless of timing.
    r.lastRxUpdMs = 0;
    r.rxUpdEverEmitted = false;
    r.lastEmitBattery = 0;
    r.lastEmitShowId = 0;
    r.lastEmitLoad = false;
    r.lastEmitReady = false;
    r.lastEmitFlags = 0;
    for (uint8_t j = 0; j < CONTINUITY_INDEX_CT; j++) r.lastEmitContinuity[j] = 0;
    numReceivers++;
    return &receivers[numReceivers - 1];
  }

  Host.println(F("ERR: Max receivers reached. Cannot add new."));
  return nullptr;
}

ReceiverInfo* getReceiverByNodeID(uint16_t nodeID) {
  if (nodeID == 0) return nullptr;
  for (uint8_t i = 0; i < numReceivers; i++) {
    if (receivers[i].nodeID == nodeID) return &receivers[i];
  }
  return nullptr;
}

// Drop every queued command targeting `nodeID`. Used by `forget` so a
// disabled receiver doesn't keep eating radio time on retries that will
// never succeed. Compacts the ring in-place to preserve queue ordering
// for everyone else.
//
// `typeMask` selects which message types are dropped (bit = 1 << type);
// SCRUB_ALL_TYPES drops everything for the node.
//
// Returns the number of commands dropped.
#define SCRUB_ALL_TYPES 0xFFFFFFFFUL
#define TYPE_BIT(t) (1UL << (uint8_t)(t))
#define SCRUB_ALL_NODES 0xFFFF
// What a STOP removes for its receiver: everything that would fire, re-arm
// or restart it afterwards, and any older STOP or PAUSE it replaces.
#define SCRUB_ON_STOP                                                     \
  (TYPE_BIT(MANUAL_FIRE) | TYPE_BIT(GENERIC_PLAY) | TYPE_BIT(GENERIC_PAUSE) | \
   TYPE_BIT(GENERIC_STOP) | TYPE_BIT(SHOW_START) | TYPE_BIT(START_LOAD) |  \
   TYPE_BIT(SHOW_LOAD) | TYPE_BIT(SHOW_LOADN) | TYPE_BIT(BEAT_FLASH) |    \
   TYPE_BIT(CTRL_LOAD) | TYPE_BIT(CTRL_SET) |                              \
   TYPE_BIT(DMX_LOAD_BEGIN) | TYPE_BIT(DMX_LOAD_DATA) | TYPE_BIT(DMX_LOAD_COMMIT) | \
   TYPE_BIT(DMX_SET) | TYPE_BIT(DMX_RDM))
uint16_t scrubQueueForNodeTypes(uint16_t nodeID, uint32_t typeMask) {
  if (cmdQueueCount == 0 || nodeID == 0) return 0;
  uint16_t dropped = 0;
  // Walk the live range and copy survivors back to a fresh head.
  // This works even with the wrap-around layout because we read in
  // order and write in order to indices we've already read past.
  int readIdx = cmdQueueHead;
  int writeIdx = cmdQueueHead;
  int remaining = cmdQueueCount;
  while (remaining-- > 0) {
    QueuedCommand& src = commandBuffer[readIdx];
    if ((nodeID == SCRUB_ALL_NODES || src.targetNodeID == nodeID) &&
        (typeMask & TYPE_BIT(src.messageType))) {
      dropped++;
      releaseDmxSlot(src);
      emitCmdResult(src.seq, CMD_DROPPED);
    } else {
      if (writeIdx != readIdx) commandBuffer[writeIdx] = src;
      writeIdx = (writeIdx + 1) % MAX_COMMANDS_IN_QUEUE;
    }
    readIdx = (readIdx + 1) % MAX_COMMANDS_IN_QUEUE;
  }
  cmdQueueTail = writeIdx;
  cmdQueueCount -= dropped;
  return dropped;
}

uint16_t scrubQueueForNode(uint16_t nodeID) {
  return scrubQueueForNodeTypes(nodeID, SCRUB_ALL_TYPES);
}

// Remove a receiver by ident. Used for the host-driven `forget IDENT` serial
// command (host edited the Receivers DB table, told us this one is no longer
// in scope). Returns true if the receiver was found and removed. Also
// scrubs any pending queued commands targeting the removed receiver --
// otherwise dispatchOneCommand would keep retrying them and silently
// burn ~22ms of radio time per cmd on TX-FAIL retries.
bool removeReceiverByIdent(const String &ident) {
  for (uint8_t i = 0; i < numReceivers; i++) {
    if (strcmp(receivers[i].ident, ident.c_str()) == 0) {
      uint16_t goneNodeID = receivers[i].nodeID;
      // Shift the tail down to keep the array compact.
      for (uint8_t j = i; j < numReceivers - 1; ++j) receivers[j] = receivers[j + 1];
      numReceivers--;
      // Reset the round-robin pointer to a safe slot — it might have pointed
      // past the end after the shift.
      if (nextPollReceiverIdx >= numReceivers) nextPollReceiverIdx = 0;
      uint16_t dropped = scrubQueueForNode(goneNodeID);
      if (dropped > 0 && debugMode > 0) {
        Host.print(F("INFO: forget scrubbed ")); Host.print(dropped);
        Host.print(F(" queued cmd(s) for N")); Host.println(goneNodeID);
      }
      return true;
    }
  }
  return false;
}

void pushCommandResult(ReceiverInfo* rinfo, bool success) {
  if (!rinfo) return;
  rinfo->successBits = (rinfo->successBits << 1) | (success ? 1ULL : 0ULL);
  if (rinfo->successCount < MAX_SUCCESS_SAMPLES) rinfo->successCount++;
}

uint8_t calculateSuccessPercent(const ReceiverInfo* rinfo) {
  if (!rinfo || rinfo->successCount == 0) return 0;
  uint64_t mask = (rinfo->successCount >= 64) ? ~0ULL
                                              : ((1ULL << rinfo->successCount) - 1ULL);
  uint32_t cnt = (uint32_t)__builtin_popcountll(rinfo->successBits & mask);
  return (uint8_t)((cnt * 100) / rinfo->successCount);
}

// Mean of a receiver's latency samples, rounded (ms).
uint16_t receiverAvgLatency(const ReceiverInfo* r) {
  if (r->latencySampleCount == 0) return 0;
  uint32_t sum = 0;
  for (uint8_t k = 0; k < r->latencySampleCount; k++) sum += r->latencies[k];
  return (uint16_t)((sum + r->latencySampleCount / 2) / r->latencySampleCount);
}

// Average auto-retries per delivered frame x10 (T13), for the `rt` key.
static inline uint16_t receiverRetryAvgX10(const ReceiverInfo* r) {
  return (uint16_t)(((uint32_t)r->retryAvg16 * 10U + 8U) / 16U);
}

// v45 link quality keys (T2), shared by rxupd and the status slice:
// rsd / rsu = smoothed RSSI dBm at the chip (down = receiver -> dongle,
// up = dongle -> receiver), snd / snu = SNR dB (LoRa only).
static void addLinkQuality(JsonObject o, const ReceiverInfo* r) {
  if (r->lqDownValid) o["rsd"] = (int)((r->lqRssiDown4 - 2) / 4);
  if (r->lqUpValid)   o["rsu"] = (int)((r->lqRssiUp4 - 2) / 4);
  if (r->lqDownValid && r->lqSnrDown4 != SX_LQ_NONE) o["snd"] = r->lqSnrDown4 / 4.0f;
  if (r->lqUpValid && r->lqSnrUp4 != SX_LQ_NONE)     o["snu"] = r->lqSnrUp4 / 4.0f;
}

static inline int16_t lqSmooth(int16_t avg4, bool valid, int8_t sample) {
  int16_t x4 = (int16_t)sample * 4;
  return valid ? (int16_t)(avg4 + (x4 - avg4) / 4) : x4;
}

// Copy from the two continuity words instead of aliasing packed data.
static void emitDmxUpd(ReceiverInfo& r) {
  DmxStatus s;
  memcpy(&s, r.continuity, sizeof(s));
  auto& last = r.dmx;
  uint32_t ms = millis();
  if (last.valid && last.state == s.state && last.fault == s.fault &&
      last.error == s.loadError && last.gen == s.gen && last.flags == (s.flags & 3) &&
      ms - last.lastMs < RXUPD_MIN_INTERVAL_MS) return;
  last.valid = true;
  last.lastMs = ms;
  last.gen = s.gen;
  last.state = s.state;
  last.fault = s.fault;
  last.error = s.loadError;
  last.flags = s.flags & 3;

  StaticJsonDocument<384> d;
  d["type"] = "dmxupd";
  d["i"] = r.ident;
  d["n"] = r.nodeID;
  d["s"] = r.showId;
  d["st"] = s.state;
  d["flt"] = s.fault;
  d["err"] = s.loadError;
  d["fps"] = s.fps;
  d["gen"] = s.gen;
  d["seq"] = s.nextSeq;
  d["crc"] = s.crc32;
  d["ev"] = s.eventCount;
  d["lit"] = s.flags & 1;
  d["rdm"] = (s.flags >> 1) & 1;
  if (otaActive) { otaWriteJson(d); return; }
  serializeJson(d, Host);
  Host.write('\n');
}

// Stream a single-receiver update line to the host the instant we have
// fresh data. This collapses the 0..1s latency that the per-second status
// dump used to impose. Field names match the per-second `receivers[]`
// array entries so the host can ingest both shapes through the same
// abbreviated-key map.
//
// What lives in rxupd vs. the per-second tick:
//   * `x` (latest single-sample radio RTT) — included when caller has
//     just landed a TX/ACK pair, NULL when emitted from the unsolicited
//     path. Host adds samples to a sliding window and recomputes the
//     averaged `lat` per rxupd.
//   * `sp` (rolling success%) — included so the daemon-side rate of
//     successful TX matches reality between aggregate ticks.
//   * `q`/`ch`/`fw` (dongle housekeeping) — stay on the slow tick.
void emitRxUpd(ReceiverInfo* r, bool includeFreshLatency) {
  if (!r) return;

  // M2: rate-limit latency/success-only churn. Decide whether an
  // operator-visible field changed; if not, and we emitted recently, skip
  // this line. The per-second aggregate status tick still carries the
  // averaged latency/success, so the host loses nothing but write volume.
  ReceiverInfo* rw = r;
  const bool dmx = r->stateFlags & STATE_FLAG_DMX;
  if (dmx) emitDmxUpd(*r);
  uint32_t nowMs = millis();
  bool material = !rw->rxUpdEverEmitted
               || rw->loadComplete != rw->lastEmitLoad
               || rw->startReady   != rw->lastEmitReady
               || rw->showId       != rw->lastEmitShowId
               || rw->batteryLevel != rw->lastEmitBattery
               || ((rw->stateFlags ^ rw->lastEmitFlags) & STATE_FLAG_DMX)
               || ((rw->caps & RX_CAP_STATUS_FLAGS) && rw->stateFlags != rw->lastEmitFlags);
  if (!dmx && !material) {
    for (uint8_t j = 0; j < CONTINUITY_INDEX_CT; j++) {
      if (rw->continuity[j] != rw->lastEmitContinuity[j]) { material = true; break; }
    }
  }
  if (!material && (nowMs - rw->lastRxUpdMs) < RXUPD_MIN_INTERVAL_MS) {
    return;
  }
  rw->lastRxUpdMs = nowMs;
  rw->rxUpdEverEmitted = true;
  rw->lastEmitLoad = rw->loadComplete;
  rw->lastEmitReady = rw->startReady;
  rw->lastEmitShowId = rw->showId;
  rw->lastEmitBattery = rw->batteryLevel;
  rw->lastEmitFlags = rw->stateFlags;
  if (!dmx) memcpy(rw->lastEmitContinuity, rw->continuity, sizeof(rw->continuity));

  StaticJsonDocument<384> d;
  d["type"] = "rxupd";
  d["i"]    = r->ident;
  d["n"]    = r->nodeID;
  d["b"]    = r->batteryLevel;
  d["s"]    = r->showId;
  d["l"]    = r->loadComplete ? 1 : 0;
  d["r"]    = r->startReady   ? 1 : 0;
  d["t"]    = r->lastMessageTime;
  if (includeFreshLatency && r->latencySampleCount > 0) {
    // Most-recent single-sample RTT lives one slot behind the write head.
    uint8_t lastIdx = (r->latencyNextIndex + MAX_LATENCY_SAMPLES - 1) %
                      MAX_LATENCY_SAMPLES;
    d["x"] = r->latencies[lastIdx];
  }
  d["sp"] = calculateSuccessPercent(r);
  // Playing / paused flags only from receivers that advertise them; without
  // the capability the host can't tell "not playing" from "unknown" (T12).
  if (dmx || (r->caps & RX_CAP_STATUS_FLAGS)) d["pf"] = r->stateFlags;
  d["rt"] = receiverRetryAvgX10(r);
  addLinkQuality(d.as<JsonObject>(), r);
  JsonArray ca = d.createNestedArray("c");
  for (uint8_t j = 0; j < CONTINUITY_INDEX_CT; j++) ca.add(dmx ? 0 : r->continuity[j]);
  if (otaActive) { otaWriteJson(d); return; }
  serializeJson(d, Host);
  Host.write('\n');
}

// Process a status message (whether received as an ACK payload or unsolicited).
// Validates length first.
//
// Returns the ReceiverInfo* we updated, or NULL if the frame was rejected.
// Caller is responsible for pushing a follow-up `rxupd` line — we deliberately
// don't emit here so the caller can record post-ACK bookkeeping (latency,
// success%) before the line goes out, ensuring rxupd carries the freshest
// possible sample for that TX.
ReceiverInfo* ingestStatusFrame(const uint8_t* buf, uint8_t len, uint64_t now) {
  if (len < LEGACY_RECEIVER_STATUS_SIZE) {
    if (debugMode > 0) {
      Host.print(F("WARN: short status frame, len=")); Host.println(len);
    }
    return NULL;
  }

  const ReceiverStatusMessage* status = (const ReceiverStatusMessage*)buf;
  if (status->type != RECEIVER_STATUS) {
    if (debugMode > 0) {
      Host.print(F("WARN: ack payload type mismatch=")); Host.println(status->type);
    }
    return NULL;
  }

  // ident must be a printable, NUL-terminated string starting with 'R'.
  // Copy 9 bytes: the 10th wire byte is stateFlags (T12). A pre-T12
  // receiver NUL-terminates at [9], so its idents (max 8 chars) fit too.
  char identBuf[sizeof(status->ident) + 1];
  memcpy(identBuf, status->ident, sizeof(status->ident));
  identBuf[sizeof(status->ident)] = '\0';
  if (identBuf[0] != 'R') {
    if (debugMode > 0) {
      Host.print(F("WARN: bogus ident in status: ")); Host.println(identBuf);
    }
    return NULL;
  }

  ReceiverInfo* r = getReceiverByIdent(String(identBuf), true);
  if (!r) {
    Host.print(F("ERR: Status from unknown ident/node ")); Host.println(status->nodeID);
    return NULL;
  }

  // Reconnect re-query (FW v29): a receiver that drops and comes back *within*
  // receiverInactivityTimeoutMs (default 1h) keeps its table entry, so the
  // autocreate-path auto-query above never re-fires -- the host would miss a
  // board/fire-duration change made while it was powered off. If the receiver
  // has been silent long enough that the host considers it offline, treat this
  // fresh status frame as a reconnect and re-arm a CONFIG_QUERY (same rationale
  // as the initial-connect/post-prune auto-query). The threshold tracks the
  // poll cadence (4 missed cycles) with an 8s floor so a single dropped poll
  // can't trip it and it still holds if clockSyncIntervalMs is retuned. The
  // configQueryPending guard skips freshly-registered receivers (flag already
  // set, lastMessageTime just seeded) and avoids redundant re-arms.
  uint32_t reconnectGapMs = clockSyncIntervalMs * 4UL;
  if (reconnectGapMs < 8000UL) reconnectGapMs = 8000UL;
  if (!r->configQueryPending && (uint32_t)(millis() - r->lastContactMs) > reconnectGapMs) {
    r->configQueryPending = true;
  }

  uint16_t wireNodeID = status->nodeID;
  if (len >= sizeof(ReceiverStatusMessage)) {
    wireNodeID |= ((uint16_t)status->nodeIDHigh) << 8;
  }
  r->nodeID = wireNodeID;
  r->batteryLevel = status->batteryLevel;
  r->showId = status->showState & 0x3FFF;
  r->loadComplete = (status->showState & (1 << 14)) ? true : false;
  r->startReady   = (status->showState & (1 << 15)) ? true : false;
  r->lastContactMs = millis();
  r->lastMessageTime = now;
  r->continuity[0] = status->cont64_0;
  r->continuity[1] = status->cont64_1;
  if ((r->stateFlags ^ status->stateFlags) & STATE_FLAG_DMX) {
    // A board swap invalidates the old config and changes what occupies
    // the two continuity words. Drop incompatible work still in the queue.
    r->configValid = false;
    r->caps2 = 0;
    r->configQueryPending = true;
    if (status->stateFlags & STATE_FLAG_DMX) {
      r->dmx = {};
      uint32_t seed = esp_random();
      r->dmx.nextSetId = (uint8_t)seed;
      r->dmx.nextRdmId = (uint8_t)(seed >> 8);
      scrubQueueForNodeTypes(wireNodeID, TYPE_BIT(MANUAL_FIRE) | TYPE_BIT(START_LOAD) |
          TYPE_BIT(SHOW_LOAD) | TYPE_BIT(SHOW_LOADN) | TYPE_BIT(BEAT_FLASH) |
          TYPE_BIT(CTRL_LOAD) | TYPE_BIT(CTRL_SET));
    } else {
      memset(r->lastEmitContinuity, 0, sizeof(r->lastEmitContinuity));
      scrubQueueForNodeTypes(wireNodeID, TYPE_BIT(DMX_LOAD_BEGIN) | TYPE_BIT(DMX_LOAD_DATA) |
          TYPE_BIT(DMX_LOAD_COMMIT) | TYPE_BIT(DMX_SET) | TYPE_BIT(DMX_RDM));
    }
  }
  r->stateFlags = status->stateFlags;
  return r;
}

// FW v16: emit a single `rxcfg` JSON line summarizing the latest
// CONFIG_RESPONSE for a receiver. Mirrors emitRxUpd's compact key
// scheme so the host parser can stay symmetric:
//   i=ident n=nodeID fw=fwVersion bv=boardVersion nb=numBoards
//   nbd=noBoardsDetected ca=cuesAvailable fd=fireDurationMs t=lastMsgTime
void emitRxCfg(const ReceiverInfo* r) {
  if (!r || !r->configValid) return;
  StaticJsonDocument<256> d;
  d["type"] = "rxcfg";
  d["i"]    = r->ident;
  d["n"]    = r->nodeID;
  d["fw"]   = r->fwVersion;
  d["bv"]   = r->boardVersion;
  d["bt"]   = r->boardType;
  d["nb"]   = r->numBoards;
  d["nbd"]  = r->noBoardsDetected;
  d["ca"]   = r->cuesAvailable;
  d["fd"]   = r->fireDurationMs;
  d["rc"]   = r->caps;
  d["rc2"]  = r->caps2;
  d["rd"]   = r->radio;
  if (r->caps & RX_CAP_RF_CONFIG) {
    d["ch"]  = r->rxRfChannel;
    d["sid"] = r->rxRfSystemId;
  }
  if (r->caps & RX_CAP_RADIO_POWER) {
    d["txp"] = r->rxTxPowerDbm;
    d["rxg"] = r->rxRxGain;
  }
  // v45: SX1280 power cap and link profile (RX_CAP_CONFIG_EXT).
  if (r->extValid && r->radio == OMNI_RADIO_SX1280) {
    d["pcap"] = r->rxPowerCapDbm;
    d["sxp"]  = r->rxProfile;
    d["rg"]   = r->rxRfGen;
    if (r->rxRfPendingGen != RF_STAGE_CLEAR) d["rpg"] = r->rxRfPendingGen;
    if (r->rxBackupCh != CONFIG_EXT_NONE) d["bch"] = r->rxBackupCh;
  }
  d["t"]    = r->lastMessageTime;
  serializeJson(d, Host);
  Host.write('\n');
}

// FW v16: ingest a RECEIVER_CONFIG_RESPONSE arrived via the ACK FIFO.
// Routed to from ingestAckPayload(). Updates the cached config fields,
// clears configQueryPending so future polls go back to CLOCK_SYNC, and
// emits the `rxcfg` line so the host can persist the new values.
ReceiverInfo* ingestConfigResponse(const uint8_t* buf, uint8_t len, uint64_t now) {
  if (len < sizeof(ReceiverConfigResponseMessage)) {
    if (debugMode > 0) {
      Host.print(F("WARN: short cfg resp, len=")); Host.println(len);
    }
    return NULL;
  }
  const ReceiverConfigResponseMessage* cr = (const ReceiverConfigResponseMessage*)buf;
  uint16_t wireNodeID = (uint16_t)cr->nodeID
      | (((uint16_t)cr->reserved[0]) << 8);
  if (wireNodeID == 0) {
    if (debugMode > 0) Host.println(F("WARN: cfg resp nodeID=0"));
    return NULL;
  }
  ReceiverInfo* r = getReceiverByNodeID(wireNodeID);
  if (!r) {
    // Unknown nodeID -- we don't have an ident here so we can't auto-create.
    // The next normal status frame will register the receiver, after which a
    // fresh config query (auto- or operator-driven) will succeed.
    if (debugMode > 0) {
      Host.print(F("WARN: cfg resp from unknown N")); Host.println(wireNodeID);
    }
    return NULL;
  }
  r->configValid       = true;
  r->configQueryPending = false;
  r->fwVersion         = cr->fwVersion;
  r->boardVersion      = cr->boardVersion;
  r->boardType         = cr->reserved[1];
  r->caps              = cr->reserved[3];
  r->rxRfChannel       = cr->reserved[4];
  r->rxRfSystemId      = cr->reserved[5];
  r->rxTxPowerDbm      = (int8_t)cr->reserved[2];
  r->rxRxGain          = cr->reserved[7];
  // A receiver that answers uses this dongle's radio; older firmware
  // doesn't say so explicitly.
  r->radio             = (r->caps & RX_CAP_RADIO_KIND) ? cr->reserved[6] : (uint8_t)dcfg.radio;
  r->numBoards         = cr->numBoards;
  r->noBoardsDetected  = cr->noBoardsDetected;
  r->cuesAvailable     = cr->cuesAvailable;
  r->fireDurationMs    = cr->fireDurationMs;
  bool hadControl = r->caps2 & RX_CAP2_CONTROL;
  r->extValid          = false;
  r->caps2             = 0;
  if ((r->caps & RX_CAP_CONFIG_EXT) && len >= RECEIVER_CONFIG_RESPONSE_EXT_LEN) {
    const ReceiverConfigExt* ext =
        (const ReceiverConfigExt*)(buf + RECEIVER_CONFIG_RESPONSE_LEN);
    if (ext->ver >= 1) {
      r->extValid      = true;
      r->caps2         = ext->reserved[0];
      r->rxPowerCapDbm = ext->powerCapDbm;
      r->rxProfile     = ext->profile;
      r->rxRfGen        = ext->rfConfigGen;
      r->rxRfPendingGen = ext->rfPendingGen;
      r->rxBackupCh     = ext->backupChannel;
    }
  }
  if (hadControl && !(r->caps2 & RX_CAP2_CONTROL)) {
    scrubQueueForNodeTypes(wireNodeID, TYPE_BIT(CTRL_LOAD) | TYPE_BIT(CTRL_SET));
  }
  r->lastContactMs = millis();
  r->lastMessageTime   = now;
  emitRxCfg(r);
  return r;
}

// v47: RF trace, set by the host with `trace <0|1|2>` (RAM only; a reboot
// turns it off). Every line starts with "TR " so the host can route them to
// its trace log instead of the JSON parser.
//   1: `TR s` one summary line a second per receiver that was sent anything,
//      plus `TR e` events (poll backoff, soft radio recovery).
//   2: also `TR x` for every radio exchange.
// Exchange fields: t type, l length, ok delivered, arc auto-retries, us radio
// time, ack = ACK payloads read (count/type/length of the last). ok=1 with
// ack=0 is an empty ACK: the receiver heard the frame but had no status
// loaded, so the host gets no fresh contact from it.
// Summary fields (last second): tx frames, ok / fail, empty = ok with no ACK
// payload, st / cfg = status / config replies, arc / us = worst exchange,
// lst = ms since the last status reply (the host's contact clock), miss /
// skip = poll backoff state.
uint8_t traceLevelG = 0;
static uint8_t trAckN = 0, trAckType = 0, trAckLen = 0;

void traceResetCounters(ReceiverInfo* r) {
  r->trTx = r->trOk = r->trFail = r->trEmpty = r->trSt = r->trCfg = 0;
  r->trArcMax = 0;
  r->trUsMax = 0;
}

void setTraceLevel(uint8_t lv) {
  traceLevelG = lv > 2 ? 2 : lv;
  for (uint8_t i = 0; i < numReceivers; i++) traceResetCounters(&receivers[i]);
}

void traceExchange(uint16_t nodeID, uint8_t msgType, uint8_t msgLen, bool ok,
                   uint8_t arc, uint32_t us) {
  ReceiverInfo* r = getReceiverByNodeID(nodeID);
  if (r) {
    r->trTx++;
    if (ok) r->trOk++; else r->trFail++;
    if (ok && trAckN == 0) r->trEmpty++;
    if (trAckN && trAckType == RECEIVER_STATUS) r->trSt++;
    if (trAckN && trAckType == RECEIVER_CONFIG_RESPONSE) r->trCfg++;
    if (arc > r->trArcMax) r->trArcMax = arc;
    if (us > r->trUsMax) r->trUsMax = us > 0xFFFF ? 0xFFFF : (uint16_t)us;
  }
  if (traceLevelG < 2) return;
  Host.printf("TR x %lu N%u %s t=%u l=%u ok=%u arc=%u us=%lu ack=%u/%u/%u q=%u\n",
               (unsigned long)millis(), nodeID, r ? r->ident : "?", msgType, msgLen,
               ok ? 1 : 0, arc, (unsigned long)us, trAckN, trAckType, trAckLen,
               (unsigned)cmdQueueCount);
}

void traceSummary(uint64_t now) {
  if (traceLevelG == 0) return;
  for (uint8_t i = 0; i < numReceivers; i++) {
    ReceiverInfo* r = &receivers[i];
    if (r->trTx == 0) continue;
    Host.printf("TR s %lu N%u %s tx=%u ok=%u fail=%u empty=%u st=%u cfg=%u arc=%u us=%u lst=%lu miss=%u skip=%u\n",
                 (unsigned long)millis(), r->nodeID, r->ident, r->trTx, r->trOk, r->trFail,
                 r->trEmpty, r->trSt, r->trCfg, r->trArcMax, r->trUsMax,
                 (unsigned long)(r->lastMessageTime && now >= r->lastMessageTime ? now - r->lastMessageTime : 0),
                 r->pollMisses, r->skipRounds);
    traceResetCounters(r);
  }
}

// RDM replies have no node field. Only an ACK from a known exchange
// supplies that identity, never an unsolicited frame in the RX FIFO.
static void emitDmxRdm(const uint8_t* buf, uint8_t len, uint16_t nodeID) {
  if (len < sizeof(DmxRdmReply) || len > 32) return;
  ReceiverInfo* r = getReceiverByNodeID(nodeID);
  if (!r || !(r->stateFlags & STATE_FLAG_DMX)) return;
  DmxRdmReply reply;
  memcpy(&reply, buf, sizeof(reply));
  const char* digits = "0123456789abcdef";
  char hex[2 * (32 - sizeof(reply)) + 1];
  uint8_t n = 0;
  for (uint8_t i = sizeof(reply); i < len; ++i) {
    hex[n++] = digits[buf[i] >> 4];
    hex[n++] = digits[buf[i] & 15];
  }
  hex[n] = '\0';
  StaticJsonDocument<256> d;
  d["type"] = "dmxrdm";
  d["i"] = r->ident;
  d["id"] = reply.id;
  d["op"] = reply.op;
  d["res"] = reply.result;
  d["n"] = reply.index;
  d["of"] = reply.total;
  d["d"] = hex;
  serializeJson(d, Host);
  Host.write('\n');
  // This ACK replaced a status. Fetch the busy flag without waiting for
  // the next full poll cycle.
  uint32_t due = millis() + RXUPD_MIN_INTERVAL_MS;
  r->followUpDueMs = due ? due : 1;
}

// FW v16: dispatch an ACK-payload frame by leading type byte. Lets the
// receiver multiplex RECEIVER_STATUS and RECEIVER_CONFIG_RESPONSE
// across the same single ACK FIFO without a separate transport. New
// ACK payload types add new cases here.
ReceiverInfo* ingestAckPayload(const uint8_t* buf, uint8_t len, uint64_t now, uint16_t nodeID = 0) {
  if (len == 0) return NULL;
  trAckN++;
  trAckType = buf[0];
  trAckLen = len;
  switch (buf[0]) {
    case RECEIVER_STATUS:
      return ingestStatusFrame(buf, len, now);
    case RECEIVER_CONFIG_RESPONSE:
      return ingestConfigResponse(buf, len, now);
    case DMX_RDM_REPLY:
      emitDmxRdm(buf, len, nodeID);
      return nullptr;
    default:
      if (debugMode > 0) {
        Host.print(F("WARN: unknown ack type=")); Host.println(buf[0]);
      }
      return NULL;
  }
}

// Soft recovery: clear the radio FIFOs and reapply config without a power-cycle.
// Avoids the previous 20+ ms stall that blocked all other receivers.
static omni_sx::Config sxConfigNow() {
  omni_sx::Config c;
  c.channel     = rfChannel;
  c.systemId    = rfSystemId;
  c.profile     = sxProfileNow;
  c.powerDbm    = sxPowerNow;
  c.powerCapDbm = sxPowerCapNow;
  c.rxGain      = rxGainNow();
  return c;
}

// v53 backup channel (omni_link.h). A receiver older than v53 never leaves
// the primary, so trying the backup would only waste retries on it. One
// whose config isn't known yet gets both once the primary has failed.
static bool sxMayUseBackup(const ReceiverInfo* r) {
  if (r->configValid) return r->extValid && r->rxBackupCh != CONFIG_EXT_NONE;
  return r->consecutiveFailures > 0;
}

// omni_sx::transact on the channel this receiver last answered on.
static bool sxTransact(uint16_t nodeID, const void* msg, uint8_t len, uint8_t* reply,
                       uint8_t replyCap, uint8_t retries, uint16_t gapUs,
                       omni_sx::TxResult* tr, omni_sx::StampFn stamp = nullptr) {
  ReceiverInfo* r = getReceiverByNodeID(nodeID);
  omni_sx::ChannelPlan plan = omni_sx::CH_PRIMARY_ONLY;
  if (r && sxMayUseBackup(r)) plan = r->onBackup ? omni_sx::CH_BACKUP_FIRST : omni_sx::CH_PRIMARY_FIRST;
  bool ok = omni_sx::transact(nodeID, msg, len, reply, replyCap, retries, gapUs, tr, stamp, plan);
  if (ok && r) r->onBackup = tr->backup;
  return ok;
}

// A broadcast frame, repeated on the backup channel when a receiver is or
// may be there.
static void sxBroadcast(const void* msg, uint8_t len) {
  omni_sx::sendNoReply(SX_NODE_BROADCAST, msg, len);
  for (uint8_t i = 0; i < numReceivers; i++) {
    const ReceiverInfo& r = receivers[i];
    if (!r.onBackup && !(sxMayUseBackup(&r) && r.consecutiveFailures > 0)) continue;
    omni_sx::sendNoReply(SX_NODE_BROADCAST, msg, len, true);
    return;
  }
}

void softRadioRecovery() {
  if (traceLevelG) Host.printf("TR e %lu recovery fail_streak\n", (unsigned long)millis());
  if (debugMode > 0) Host.println(F("INFO: soft radio recovery"));
  if (isSx()) { omni_sx::reconfigure(sxConfigNow()); return; }
  radio.flush_tx();
  radio.flush_rx();
  // Re-apply core settings in case a glitch corrupted a register.
  radio.setChannel(rfChannel);
  invalidateRetryPolicy();
  setRetryPolicy(rfArcCmd);
  applyNrfPower();
  radio.setDataRate(RF24_250KBPS);
  radio.setCRCLength(RF24_CRC_16);
  radio.setAutoAck(true);
  radio.setAutoAck(0, true);
  // Re-arm dynamic payloads + ACK-payload features so a soft recovery doesn't
  // silently demote us to the legacy single-frame protocol.
  radio.enableDynamicPayloads();
  radio.enableAckPayload();
  radio.enableDynamicAck();   // broadcast frames are sent without auto-ACK (T27)
}

// Apply current rfChannel/rfSystemId to the live radio without a full reboot.
void applyRfConfig() {
  if (debugMode > 0) {
    Host.print(F("INFO: RF reconfigure ch=")); Host.print(rfChannel);
    Host.print(F(" sid=")); Host.println(rfSystemId);
  }
  if (isSx()) {
    omni_sx::reconfigure(sxConfigNow());
    for (uint8_t i = 0; i < numReceivers; i++) receivers[i].onBackup = false;
    return;
  }
  radioEnterTx();
  radio.setChannel(rfChannel);
  applyNrfPower();
  // The reading pipe is kept for legacy unsolicited frames, but the dongle
  // stays in TX mode (see radioEnterTx).
  radio.openReadingPipe(0, masterReadAddress());
}

// Spectrum scan using the nRF24L01+'s RPD (Received Power Detector) register.
// RPD latches if any signal stronger than ~-64 dBm appeared during the last
// RX window — protocol-agnostic, so it sees Wi-Fi, BLE, microwaves, other
// nRF systems, etc. A single channel sample takes ~180us (1us PRX entry +
// ~130us settle + a small margin); a full 126-channel × 10-pass sweep is
// ~230ms. We block the main loop for the duration — fine for an explicitly
// host-initiated diagnostic, but the daemon must gate this behind
// !show_loaded && !armed.
//
// Output is a single JSON line so the host can parse one read.
void runRadioScan(uint16_t passes, uint8_t chStart, uint8_t chEnd) {
  if (chEnd > 125) chEnd = 125;
  // v45: clamp to what the SX1280 tunes BEFORE sizing the result. The old
  // clamp came after nCh, so channels 101..125 were reported with 0 hits and
  // the host recommended one of them (the SX1280 maps those to ch 85).
  if (isSx() && chEnd > SX_CH_MAX) chEnd = SX_CH_MAX;
  if (chStart > chEnd) chStart = chEnd;
  if (passes == 0) passes = 1;
  if (passes > 50) passes = 50;  // hard cap to keep scan under ~1.2s

  const uint16_t nCh = (chEnd - chStart + 1);
  // Per-channel hit count buffer. 126 * uint16_t = 252B max — fine on stack.
  uint16_t hits[126];
  for (uint16_t i = 0; i < nCh; i++) hits[i] = 0;
  // v45 SX1280: per-channel RSSI, average and peak over the passes (T3).
  static float rssiSum[SX_CH_MAX + 1];
  static float rssiPeak[SX_CH_MAX + 1];

  uint64_t startMs = millis();

  if (isSx()) {
    // v37 SX1280: instantaneous RSSI per channel instead of the nRF24 RPD
    // latch; a "hit" is a reading above the nRF24 RPD threshold (~-64 dBm
    // at the chip) minus the LNA gain, so the numbers stay comparable.
    for (uint16_t i = 0; i < nCh; i++) { rssiSum[i] = 0.0f; rssiPeak[i] = -127.0f; }
    for (uint16_t p = 0; p < passes; p++) {
      for (uint16_t i = 0; i < nCh; i++) {
        float v = omni_sx::sampleRssi(chStart + i, 200);
        rssiSum[i] += v;
        if (v > rssiPeak[i]) rssiPeak[i] = v;
        if (v > -80.0f) hits[i]++;
      }
      esp_task_wdt_reset();
    }
    omni_sx::restoreChannel();
  } else {
  // Park the radio in a known state. Drain any pending TX/RX so leftover
  // ACK payloads don't pollute the first-channel RPD reading.
  radioEnterTx();
  radio.flush_tx();
  radio.flush_rx();

  for (uint16_t p = 0; p < passes; p++) {
    for (uint16_t i = 0; i < nCh; i++) {
      uint8_t ch = chStart + i;
      radio.setChannel(ch);
      radioEnterRx();
      // Trx2rx is ~130us on nRF24L01+. 180us gives us the settle + a
      // ~50us RPD latch window with margin.
      delayMicroseconds(180);
      if (radio.testRPD()) hits[i]++;
      radioEnterTx();
    }
  }
  }  // nRF24

  uint64_t durMs = millis() - startMs;

  // Restore the radio to live operation BEFORE we spend time serializing
  // JSON, so polling resumes ASAP.
  applyRfConfig();

  // Emit a single JSON line. We size the doc generously: 126 channels × ~22B
  // per entry = ~2.8KB, plus headroom for the wrapper.
  DynamicJsonDocument doc(4096);
  doc["type"]        = "scan_result";
  doc["fw"]          = FW_VERSION;
  doc["passes"]      = passes;
  doc["ch_start"]    = chStart;
  doc["ch_end"]      = chEnd;
  doc["current_ch"]  = isSx() ? omni_sx::appliedChannel() : rfChannel;
  // v45: radio, so the host knows the tunable range and whether `avg` /
  // `pk` (dBm at the chip, SX1280 only) are present.
  doc["rd"]          = (uint8_t)dcfg.radio;
  doc["started_ms"]  = startMs;
  doc["duration_ms"] = durMs;
  JsonArray arr = doc.createNestedArray("results");
  for (uint16_t i = 0; i < nCh; i++) {
    JsonObject o = arr.createNestedObject();
    o["ch"]   = chStart + i;
    o["hits"] = hits[i];
    if (isSx()) {
      o["avg"] = (int)lroundf(rssiSum[i] / (float)passes);
      o["pk"]  = (int)lroundf(rssiPeak[i]);
    }
  }
  String out;
  serializeJson(doc, out);
  Host.println(out);
}

// Link-health bookkeeping for the global radio-recovery trigger (T08). A
// single powered-off receiver used to trigger softRadioRecovery() every 10
// polls although the radio was fine; recovery now needs a run of failures
// that spans at least two receivers with no success in between.
#define RECOVERY_FAIL_STREAK    20
static uint16_t globalFailStreak = 0;
static uint16_t globalFailFirstNode = 0;
static bool     globalFailMultiNode = false;

// isChipConnected() is an SPI round trip; check it once a second or right
// after a failed write instead of before every frame (T06).
static uint32_t lastChipCheckMs = 0;
static bool     chipConnected = true;

// Debug-only throughput stats (debugMode > 0): time spent in
// sendCommandFrame per frame and frames per second over 100 frames.
static uint32_t txStatFrames = 0;
static uint64_t txStatUs = 0;
static uint32_t txStatStartMs = 0;

// Core send-and-collect-status routine. With ACK-payloads enabled, radio.write()
// returns true once the receiver auto-ACKs. If that ACK carried a payload
// (which it should, since the receiver pre-loads its status), we read it out
// and ingest it as a status update.
// v37 SX1280: stamp a queued CLOCK_SYNC (timestamp 0) right before each
// transmit attempt, retries included.
static bool sxStampClock = false;
static void sxStampClockSync(uint8_t* payload, uint8_t len) {
  if (!sxStampClock || len < 9 || payload[0] != CLOCK_SYNC) return;
  uint64_t stamp = (uint64_t)((esp_timer_get_time() + 500) / 1000) + tsOffset;
  memcpy(payload + 1, &stamp, sizeof(stamp));
}

// Link quality of the last successful SX exchange (radioExchange), read by
// sendCommandFrame into the receiver's entry.
static omni_sx::TxResult lastSxResult;
// v45 (T8) timing telemetry, in the status tick: xus = smoothed time of a
// first-try exchange (us, 1/8 weight), xmx = slowest exchange and lgx =
// longest gap between loop() passes since the previous tick (us).
static uint32_t exchUsAvg = 0, exchUsMax = 0, loopGapMaxUs = 0;

// v37: software retry spacing on the SX1280, us. The reply window itself
// is sized from the profile's time on air (omni_sx).
#define SX_RETRY_GAP_US 300

// v53: retries within one exchange. STOP and PAUSE use the short poll
// policy and make up for it with more rounds (dispatchOneCommand), so an
// unanswered one gives way to the next receiver quickly.
static inline bool isRoundRobinType(uint8_t t) { return t == GENERIC_STOP || t == GENERIC_PAUSE; }
static inline uint8_t exchangeRetries(uint8_t t) {
  return (t == CLOCK_SYNC || isRoundRobinType(t)) ? rfArcPoll : rfArcCmd;
}
// Set while re-sending a requeued command: a failed round is not counted
// again in the success rate, fail streak or host updates.
static bool txIsRetryRound = false;

// Radio-specific half of sendCommandFrame: one exchange, reply ingested.
static bool radioExchange(uint16_t nodeID, const void* msg, uint8_t msgLen, uint64_t now,
                          uint8_t msgType, uint8_t* arcOut, int64_t* txStartUs,
                          int64_t* txEndUs, ReceiverInfo** updatedOut) {
  if (isSx()) {
    const ClockSyncMessage* cs = (const ClockSyncMessage*)msg;
    sxStampClock = (msgType == CLOCK_SYNC && msgLen >= 9 && cs->timestamp == 0);
    uint8_t reply[SX_MAX_PAYLOAD];
    omni_sx::TxResult tr;
    *txStartUs = esp_timer_get_time();
    bool ok = sxTransact(nodeID, msg, msgLen, reply, sizeof(reply),
                         exchangeRetries(msgType), SX_RETRY_GAP_US, &tr, sxStampClockSync);
    *txEndUs = esp_timer_get_time();
    sxStampClock = false;
    *arcOut = tr.tries > 0 ? (uint8_t)(tr.tries - 1) : 0;
    lastSxResult = tr;
    if (ok && tr.replyLen > 0) *updatedOut = ingestAckPayload(reply, tr.replyLen, now, nodeID);
    return ok;
  }

  // Polls (CLOCK_SYNC) get the short retry policy, everything else the long
  // one. The dongle stays in TX mode between frames (radioEnterTx is a
  // no-op unless an RF scan left it listening).
  setRetryPolicy(exchangeRetries(msgType));
  radioEnterTx();
  radio.openWritingPipe(receiverAddress(nodeID));

  // A CLOCK_SYNC queued with timestamp 0 is stamped here, as late as
  // possible, from the microsecond timer rounded to the nearest ms (T23).
  uint8_t frame[32];
  const void* txMsg = msg;
  if (msgType == CLOCK_SYNC && msgLen >= 9 && msgLen <= sizeof(frame) &&
      ((const ClockSyncMessage*)msg)->timestamp == 0) {
    memcpy(frame, msg, msgLen);
    uint64_t stamp = (uint64_t)((esp_timer_get_time() + 500) / 1000) + tsOffset;
    memcpy(frame + 1, &stamp, sizeof(stamp));
    txMsg = frame;
  }

  // Latency is the radio exchange only, not LED / host-input time earlier
  // in this loop pass.
  *txStartUs = esp_timer_get_time();
  bool ok = radio.write(txMsg, msgLen);
  *txEndUs = esp_timer_get_time();
  // Auto-retries the last frame needed (OBSERVE_TX ARC_CNT).
  *arcOut = radio.getARC();

  // Drain anything in the RX FIFO. With ACK payloads enabled, a successful
  // write deposits the receiver's status here. Use radio.available() rather
  // than isAckPayloadAvailable() so we also pick up rare stale entries
  // (legacy unsolicited frames during the migration window).
  while (radio.available()) {
    uint8_t ackBuf[32];
    uint8_t ackLen = radio.getDynamicPayloadSize();
    if (ackLen == 0 || ackLen > sizeof(ackBuf)) {
      // Library can return 0xFF on corrupt frames; flush and bail.
      radio.flush_rx();
      break;
    }
    radio.read(ackBuf, ackLen);
    ReceiverInfo* maybeR = ingestAckPayload(ackBuf, ackLen, now, ok ? nodeID : 0);
    if (maybeR) *updatedOut = maybeR;
  }
  return ok;
}

static inline bool radioChipConnected() {
  return isSx() ? omni_sx::chipAlive() : radio.isChipConnected();
}

bool sendCommandFrame(uint16_t nodeID, const void* msg, uint8_t msgLen, uint64_t now) {
  int64_t fnStartUs = esp_timer_get_time();
  uint32_t nowMs = millis();
  if (!chipConnected || nowMs - lastChipCheckMs >= 1000) {
    chipConnected = radioChipConnected();
    lastChipCheckMs = nowMs;
  }
  if (!chipConnected) {
    if (debugMode > 0) {
      Host.print(F("TX ERR: radio not connected, N")); Host.println(nodeID);
    }
    return false;
  }

  uint8_t msgType = ((const uint8_t*)msg)[0];
  uint8_t arc = 0;
  int64_t txStartUs = 0, txEndUs = 0;
  ReceiverInfo* updatedR = NULL;
  trAckN = trAckType = trAckLen = 0;
  bool ok = radioExchange(nodeID, msg, msgLen, now, msgType, &arc,
                          &txStartUs, &txEndUs, &updatedR);
  uint32_t exchUs = (uint32_t)(txEndUs - txStartUs);
  if (exchUs > exchUsMax) exchUsMax = exchUs;  // include failed exchanges
  traceExchange(nodeID, msgType, msgLen, ok, arc, exchUs);

  if (ok) {
    globalFailStreak = 0;
    globalFailMultiNode = false;
    if (arc == 0) exchUsAvg = exchUsAvg ? exchUsAvg - exchUsAvg / 8 + exchUs / 8 : exchUs;
    uint32_t latency = (uint32_t)((txEndUs - txStartUs + 500) / 1000);
    latencies[latencyNextIndex] = latency;
    latencyNextIndex = (latencyNextIndex + 1) % MAX_LATENCY_SAMPLES;
    if (latencySampleCount < MAX_LATENCY_SAMPLES) latencySampleCount++;

    ReceiverInfo* r = getReceiverByNodeID(nodeID);
    if (r) {
      r->latencies[r->latencyNextIndex] = latency;
      r->latencyNextIndex = (r->latencyNextIndex + 1) % MAX_LATENCY_SAMPLES;
      if (r->latencySampleCount < MAX_LATENCY_SAMPLES) r->latencySampleCount++;
      pushCommandResult(r, true);
      r->consecutiveFailures = 0;
      // Any successful exchange ends a backoff (T08).
      r->pollMisses = 0;
      r->skipRounds = 0;
      // Moving average of auto-retries per delivered frame, x16 (T13).
      r->retryAvg16 = r->retryAvg16 - r->retryAvg16 / 8 + arc * 2;
      if (isSx()) {
        const omni_sx::TxResult& tr = lastSxResult;
        if (tr.rssiDown != SX_LQ_NONE) {
          r->lqRssiDown4 = lqSmooth(r->lqRssiDown4, r->lqDownValid, tr.rssiDown);
          r->lqSnrDown4 = tr.snrDown4;
          r->lqDownValid = true;
        }
        if (tr.rssiUp != SX_LQ_NONE) {
          r->lqRssiUp4 = lqSmooth(r->lqRssiUp4, r->lqUpValid, tr.rssiUp);
          r->lqSnrUp4 = tr.snrUp4;
          r->lqUpValid = true;
        }
      }
    }
    // Emit AFTER the latency/success bookkeeping so the just-arrived
    // sample is what the host sees. Prefer the pointer the ACK actually
    // came from, fall back to the node-id lookup.
    ReceiverInfo* emit = updatedR ? updatedR : r;
    if (emit) emitRxUpd(emit, true);
  } else if (txIsRetryRound) {
    chipConnected = radioChipConnected();
    lastChipCheckMs = millis();
  } else {
    if (debugMode > 0) {
      Host.print(F("TX FAIL: N")); Host.println(nodeID);
    }
    chipConnected = radioChipConnected();
    lastChipCheckMs = millis();
    if (globalFailStreak == 0) {
      globalFailFirstNode = nodeID;
      globalFailMultiNode = false;
    } else if (nodeID != globalFailFirstNode) {
      globalFailMultiNode = true;
    }
    if (globalFailStreak < 0xFFFF) globalFailStreak++;
    if (globalFailStreak >= RECOVERY_FAIL_STREAK && globalFailMultiNode) {
      softRadioRecovery();
      globalFailStreak = 0;
      globalFailMultiNode = false;
    }
    ReceiverInfo* r = getReceiverByNodeID(nodeID);
    if (r) {
      pushCommandResult(r, false);
      if (r->consecutiveFailures < 0xFF) r->consecutiveFailures++;
      // Push the success% delta to the host even on TX fail, so the
      // displayed success rate dips in real time. Skip the fresh latency
      // sample (we don't have one) and don't update lmt — freshness is
      // still bounded by the most recent successful poll.
      emitRxUpd(r, false);
    }
  }

  if (debugMode > 0) {
    if (txStatFrames == 0) txStatStartMs = millis();
    txStatUs += (uint64_t)(esp_timer_get_time() - fnStartUs);
    if (++txStatFrames >= 100) {
      uint32_t spanMs = millis() - txStatStartMs;
      Host.print(F("INFO: txstat n=100 avg_us="));
      Host.print((uint32_t)(txStatUs / txStatFrames));
      Host.print(F(" fps="));
      Host.println(spanMs > 0 ? (uint32_t)(100000UL / spanMs) : 0);
      txStatFrames = 0;
      txStatUs = 0;
    }
  }
  return ok;
}

bool sendManualFire(uint16_t nodeID, uint8_t position, uint64_t now) {
  ManualFireMessage msg = { (uint8_t)MANUAL_FIRE, position };
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

bool sendClockSync(uint16_t nodeID, uint64_t timestamp, uint64_t now) {
  // timestamp 0 = stamp at TX time: sendCommandFrame writes it immediately
  // before radio.write (T23), so the switch to TX and any queueing don't
  // make it stale. The receiver applies clockTxOffsetMs() for the
  // residual stamp-to-apply latency.
  ClockSyncMessage msg;
  msg.type = CLOCK_SYNC;
  msg.timestamp = timestamp;
  msg.epoch = clockEpoch;
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

bool sendStartLoad(uint16_t nodeID, uint8_t numTargets, uint16_t showId, uint64_t now) {
  StartLoadMessage msg = { (uint8_t)START_LOAD, numTargets, showId };
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

bool sendShowLoad(uint16_t nodeID, uint32_t t1, uint8_t p1, uint32_t t2, uint8_t p2, uint64_t now) {
  ShowLoadMessage msg = { (uint8_t)SHOW_LOAD, t1, p1, t2, p2 };
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

bool sendShowLoadN(uint16_t nodeID, const ShowLoadNCue* cues, uint8_t count, uint64_t now) {
  if (count == 0) return false;
  // v37: an SX1280 frame takes up to 24 cues (only merged frames for
  // receivers advertising RX_CAP_BIG_FRAMES get more than 6).
  uint8_t maxCues = isSx() ? SHOW_LOADN_MAX_CUES_BIG : SHOW_LOADN_MAX_CUES;
  if (count > maxCues) count = maxCues;
  uint8_t msg[2 + SHOW_LOADN_MAX_CUES_BIG * sizeof(ShowLoadNCue)];
  msg[0] = SHOW_LOADN;
  msg[1] = count;
  memcpy(msg + 2, cues, count * sizeof(ShowLoadNCue));
  // Send only the meaningful prefix (saves air time vs. always sending 32 bytes).
  uint8_t bytesUsed = 2 + count * sizeof(ShowLoadNCue);
  return sendCommandFrame(nodeID, msg, bytesUsed, now);
}

// v37 SX1280: move further queued SHOW_LOADN commands for `nodeID` into one
// frame of up to SHOW_LOADN_MAX_CUES_BIG cues. Stops at the first other
// command queued for that node, so its commands keep their order; other
// nodes' entries are untouched. Taken commands' seqs go to seqs[] so the
// caller reports each with the merged frame's result.
static uint8_t takeQueuedLoadN(uint16_t nodeID, ShowLoadNCue* cues, uint8_t have,
                               uint16_t* seqs, uint8_t* nSeqs, uint8_t seqCap) {
  if (cmdQueueCount == 0) return have;
  int readIdx = cmdQueueHead;
  int writeIdx = cmdQueueHead;
  int remaining = cmdQueueCount;
  int taken = 0;
  bool blocked = false;
  while (remaining-- > 0) {
    QueuedCommand& src = commandBuffer[readIdx];
    bool take = false;
    if (src.targetNodeID == nodeID && !blocked) {
      if (src.messageType == SHOW_LOADN &&
          have + src.loadn_count <= SHOW_LOADN_MAX_CUES_BIG && *nSeqs < seqCap) {
        take = true;
      } else {
        blocked = true;
      }
    }
    if (take) {
      memcpy(cues + have, src.loadn_cues, src.loadn_count * sizeof(ShowLoadNCue));
      have += src.loadn_count;
      seqs[(*nSeqs)++] = src.seq;
      taken++;
    } else {
      if (writeIdx != readIdx) commandBuffer[writeIdx] = src;
      writeIdx = (writeIdx + 1) % MAX_COMMANDS_IN_QUEUE;
    }
    readIdx = (readIdx + 1) % MAX_COMMANDS_IN_QUEUE;
  }
  cmdQueueTail = writeIdx;
  cmdQueueCount -= taken;
  return have;
}

bool sendShowStart(uint16_t nodeID, uint64_t startTime, uint8_t numTargets, uint16_t showId, uint64_t now) {
  ShowStartMessage msg = { (uint8_t)SHOW_START, startTime, numTargets, showId };
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

bool sendBeatFlash(uint16_t nodeID, uint16_t showId, uint32_t firstMs, uint16_t intervalMs,
                   uint8_t count, uint64_t now) {
  BeatFlashMessage msg = { (uint8_t)BEAT_FLASH, showId, firstMs, intervalMs, count };
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

bool sendGeneric(uint16_t nodeID, uint8_t commandType, uint64_t now) {
  GenericMessage msg = { commandType };
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

// PLAY / PAUSE with a synchronized effect time (T25); `at` 0 = legacy form.
bool sendGenericTimed(uint16_t nodeID, uint8_t commandType, uint64_t at, uint64_t now) {
  if (at == 0) return sendGeneric(nodeID, commandType, now);
  GenericTimedMessage msg = { commandType, at };
  return sendCommandFrame(nodeID, &msg, sizeof(msg), now);
}

// FW v16: send a RECEIVER_CONFIG_QUERY. Its auto-ACK carries the
// receiver's previously-loaded RECEIVER_STATUS (ingested as normal); the
// receiver then loads its CONFIG_RESPONSE into the ACK FIFO and keeps it
// there until the next inbound frame. dispatchOneCommand arms a follow-up
// poll (CONFIG_FOLLOWUP_MS later, T09) whose auto-ACK carries the response;
// ingestAckPayload routes it to ingestConfigResponse, which emits `rxcfg`.
// This used to block the loop with delay(8) between the two frames.
//
// If the follow-up is lost, configQueryPending stays set and the next poll
// slot for the receiver re-issues the query.
bool sendConfigQuery(uint16_t nodeID, uint8_t flags, uint16_t fire_dur_ms,
                     int8_t txPowerDbm, uint8_t rxGain, int8_t powerCapDbm,
                     uint8_t stageGen, uint8_t stageCh, uint8_t stageProf,
                     uint64_t now) {
  ReceiverConfigSetMessageV45 q;
  q.type = RECEIVER_CONFIG_QUERY;
  q.flags = flags;
  q.fire_duration_ms = fire_dur_ms;
  q.tx_power_dbm = txPowerDbm;
  q.rx_gain = rxGain;
  q.power_cap_dbm = powerCapDbm;
  q.stage_gen = stageGen;
  q.stage_channel = stageCh;
  q.stage_profile = stageProf;
  // The shortest form that carries every field being set: v45 for the power
  // cap, v44 for radio power, otherwise the original 4 bytes. A receiver
  // older than v45 ignores flag 0x08 and the extra byte.
  uint8_t len = sizeof(ReceiverConfigSetMessage);
  if (flags & (CFG_FLAG_SET_TX_POWER | CFG_FLAG_SET_RX_GAIN))
    len = sizeof(ReceiverConfigSetMessageV44);
  if (flags & CFG_FLAG_SET_POWER_CAP) len = CFG_V45_PCAP_LEN;
  if (flags & CFG_FLAG_STAGE_RF) len = CFG_V45_STAGE_LEN;
  return sendCommandFrame(nodeID, &q, len, now);
}

// 433 MHz Bilusocn TX path (unchanged).
bool isValidMessage(const String &message) {
  return message.startsWith(">>") && message.endsWith("<<") && message.indexOf(':') != -1;
}

String parseBinaryString(const String &message) {
  int start = message.indexOf(">>") + 2;
  int colon = message.indexOf(':');
  return message.substring(start, colon);
}

int parseRepetitions(const String &message) {
  int colon = message.indexOf(':');
  int end = message.indexOf("<<");
  return message.substring(colon + 1, end).toInt();
}

void sendOneMessage() {
  rf433SendPulse(376, 1030);
}

void sendZeroMessage() {
  rf433SendPulse(1032, 566);
}

// v53: 433 MHz cues are queued and sent one repeat (~47 ms) per loop pass,
// so a STOP gets in between repeats instead of waiting for all of them. A
// cue's repeats still go out back to back, cues in the order they arrived.
struct Rf433Job {
  uint64_t bits;      // first bit sent = bit nbits-1
  uint8_t  nbits;
  uint8_t  left;      // repeats still to send
  uint16_t seq;       // host sequence number, 0 = none
  bool     started;   // at least one repeat is out
};
#define RF433_QUEUE 32
static Rf433Job rf433Jobs[RF433_QUEUE];
static uint8_t rf433Head = 0, rf433Count = 0;
static inline bool rf433MidCue() { return rf433Count && rf433Jobs[rf433Head].started; }

static bool rf433Parse(const char* s, uint64_t* bits, uint8_t* nbits) {
  *bits = 0;
  *nbits = 0;
  for (; *s; s++) {
    if ((*s != '0' && *s != '1') || *nbits >= 64) return false;
    *bits = (*bits << 1) | (uint64_t)(*s - '0');
    ++*nbits;
  }
  return *nbits > 0;
}

// Send one repeat of the oldest cue.
static void serviceRf433() {
  if (!rf433Count) return;
  Rf433Job& j = rf433Jobs[rf433Head];
  for (int8_t i = j.nbits - 1; i >= 0; i--) {
    if ((j.bits >> i) & 1) sendOneMessage();
    else                   sendZeroMessage();
  }
  rf433SendPulse(400, 0);
  delay(10);
  j.started = true;
  if (--j.left) return;
  uint16_t seq = j.seq;
  rf433Head = (rf433Head + 1) % RF433_QUEUE;
  rf433Count--;
  emitCmdResult(seq, CMD_HANDLED);
}

static void rf433Enqueue(uint64_t bits, uint8_t nbits, uint8_t repeats, uint16_t seq) {
  while (rf433Count >= RF433_QUEUE) {   // full: send, never drop a cue
    esp_task_wdt_reset();
    serviceRf433();
  }
  rf433Jobs[(rf433Head + rf433Count) % RF433_QUEUE] = { bits, nbits, repeats, seq, false };
  rf433Count++;
}

// STOP: forget every repeat not sent yet.
static void rf433Cancel() {
  while (rf433Count) {
    uint16_t seq = rf433Jobs[rf433Head].seq;
    rf433Head = (rf433Head + 1) % RF433_QUEUE;
    rf433Count--;
    emitCmdResult(seq, CMD_DROPPED);
  }
}

bool parseRepeat(const char* cursor, QueuedCommand& qc) {
  uint32_t repeat = 1;
  if (*cursor && (!nextDecimal(cursor, UINT8_MAX, repeat) || !repeat || *cursor)) return false;
  qc.repeat_count = repeat;
  return true;
}

bool parseManualPosition(const char* cursor, QueuedCommand& qc) {
  uint32_t pos;
  if (!nextDecimal(cursor, 127, pos) || !parseRepeat(cursor, qc)) return false;
  qc.fire_position = pos;
  return true;
}

bool parseShowLoad(const char* cursor, QueuedCommand& qc) {
  uint32_t p1, p2;
  if (!nextDecimal(cursor, UINT32_MAX, qc.showload_time_1) ||
      !nextDecimal(cursor, 127, p1) ||
      !nextDecimal(cursor, UINT32_MAX, qc.showload_time_2) ||
      !nextDecimal(cursor, 127, p2) || !parseRepeat(cursor, qc)) return false;
  qc.showload_position_1 = p1;
  qc.showload_position_2 = p2;
  return true;
}

bool parseShowLoadN(const String& argsAfterIdent, QueuedCommand& qc) {
  qc.messageType = SHOW_LOADN;
  const char* cursor = argsAfterIdent.c_str();
  uint32_t count;
  if (!nextDecimal(cursor, SHOW_LOADN_MAX_CUES, count) || !count) return false;
  qc.loadn_count = count;
  for (uint8_t i = 0; i < count; i++) {
    uint32_t time, pos;
    if (!nextDecimal(cursor, UINT32_MAX, time) || !nextDecimal(cursor, 127, pos)) return false;
    qc.loadn_cues[i].time = time;
    qc.loadn_cues[i].position = pos;
  }
  return parseRepeat(cursor, qc);
}

// ---------------------------------------------------------------------------
// OTA flash mode driver.
// ---------------------------------------------------------------------------

// Translate an `otaDataRate` byte to the matching RF24 enum. Mirrors the
// receiver's otaWireRate(); duplicated here so we don't need a shared
// header.
rf24_datarate_e otaWireRate(uint8_t b) {
  if (b == 1) return RF24_1MBPS;
  if (b == 2) return RF24_2MBPS;
  return RF24_250KBPS;
}

// Hex helpers. We use raw 0..9a..fA..F in the wire protocol so a
// `flash_data` line is one printable token after the chunk index.
inline int hexNyb(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return 10 + (c - 'a');
  if (c >= 'A' && c <= 'F') return 10 + (c - 'A');
  return -1;
}

bool parseCtrlBegin(const char* cursor, QueuedCommand& qc) {
  uint32_t showId, cues, events, crc;
  if (!nextDecimal(cursor, UINT16_MAX, showId) || !nextDecimal(cursor, 128, cues) ||
      !nextDecimal(cursor, CTRL_MAX_EVENTS, events) || !events ||
      !nextDecimal(cursor, UINT32_MAX, crc) || *cursor) return false;
  CtrlLoadBegin m = { (uint8_t)CTRL_LOAD, CTRL_LOAD_BEGIN, (uint16_t)showId,
                      (uint8_t)cues, (uint8_t)events, crc };
  qc.messageType = CTRL_LOAD;
  qc.ctrl_len = sizeof(m);
  memcpy(qc.ctrl_frame, &m, sizeof(m));
  return true;
}

bool parseCtrlData(const char* cursor, QueuedCommand& qc) {
  uint32_t tag, first;
  if (!nextDecimal(cursor, UINT8_MAX, tag) ||
      !nextDecimal(cursor, CTRL_MAX_EVENTS - 1, first)) return false;
  size_t digits = strlen(cursor);
  if (digits != sizeof(CtrlEvent) * 2 && digits != sizeof(CtrlEvent) * 4) return false;
  if (first + digits / (sizeof(CtrlEvent) * 2) > CTRL_MAX_EVENTS) return false;
  CtrlLoadData m = { (uint8_t)CTRL_LOAD, CTRL_LOAD_DATA, (uint8_t)tag, (uint8_t)first };
  memcpy(qc.ctrl_frame, &m, sizeof(m));
  for (size_t i = 0; i < digits / 2; i++) {
    int hi = hexNyb(cursor[i * 2]), lo = hexNyb(cursor[i * 2 + 1]);
    if (hi < 0 || lo < 0) return false;
    qc.ctrl_frame[sizeof(m) + i] = (uint8_t)((hi << 4) | lo);
  }
  qc.messageType = CTRL_LOAD;
  qc.ctrl_len = sizeof(m) + digits / 2;
  return true;
}

bool parseCtrlSet(const char* cursor, QueuedCommand& qc) {
  uint32_t pos, onMs, offMs, holdMs;
  if (!nextDecimal(cursor, CTRL_ALL, pos) || !nextDecimal(cursor, UINT16_MAX, onMs) ||
      !nextDecimal(cursor, UINT16_MAX, offMs) || !nextDecimal(cursor, UINT16_MAX, holdMs) ||
      *cursor) return false;
  if (pos > 127 && (pos != CTRL_ALL || onMs)) return false;
  if (onMs && (onMs < CTRL_MIN_PHASE_MS || (offMs && offMs < CTRL_MIN_PHASE_MS) || !holdMs)) return false;
  CtrlSet m = { (uint8_t)CTRL_SET, (uint8_t)pos, (uint16_t)onMs, (uint16_t)offMs, (uint16_t)holdMs };
  qc.messageType = CTRL_SET;
  qc.ctrl_len = sizeof(m);
  memcpy(qc.ctrl_frame, &m, sizeof(m));
  qc.repeat_count = 2;   // repeating it is harmless
  return true;
}

// Parse 2*N hex characters from `s` into `out`. Returns the number of
// bytes decoded, or -1 on any malformed nibble. Caller pre-allocates
// `out` for at least N bytes; we cap at OTA_MAX_CHUNK_BYTES so a
// runaway line can't blow past the radio frame.
int parseHexBlob(const String& s, uint8_t* out, uint8_t outCap) {
  int len = s.length();
  if (len & 1) return -1;
  int bytes = len / 2;
  if (bytes > outCap) return -1;
  for (int i = 0; i < bytes; i++) {
    int hi = hexNyb(s.charAt(i * 2));
    int lo = hexNyb(s.charAt(i * 2 + 1));
    if (hi < 0 || lo < 0) return -1;
    out[i] = (uint8_t)((hi << 4) | lo);
  }
  return bytes;
}

int parseHexBlobC(const char* s, uint8_t* out, uint8_t outCap) {
  size_t len = strlen(s);
  while (len > 0 && (s[len - 1] == '\r' || s[len - 1] == '\n' || s[len - 1] == ' ')) {
    len--;
  }
  if (len & 1) return -1;
  size_t bytes = len / 2;
  if (bytes > outCap) return -1;
  for (size_t i = 0; i < bytes; i++) {
    int hi = hexNyb(s[i * 2]);
    int lo = hexNyb(s[i * 2 + 1]);
    if (hi < 0 || lo < 0) return -1;
    out[i] = (uint8_t)((hi << 4) | lo);
  }
  return (int)bytes;
}

// Drain the radio's RX FIFO and return the most recent ACK payload that
// looked like a RECEIVER_OTA_STATUS, or false if none was present. Same
// pattern sendCommandFrame uses for the normal status piggyback, just
// dispatched on the OTA type byte.
bool readOtaAckPayload(ReceiverOtaStatusMessage* outMsg) {
  bool found = false;
  while (radio.available()) {
    uint8_t buf[32];
    uint8_t len = radio.getDynamicPayloadSize();
    if (len == 0 || len > sizeof(buf)) {
      radio.flush_rx();
      break;
    }
    radio.read(buf, len);
    if (len >= LEGACY_RECEIVER_OTA_STATUS_SIZE &&
        buf[0] == RECEIVER_OTA_STATUS) {
      memset(outMsg, 0, sizeof(*outMsg));
      uint8_t copyLen = len < sizeof(*outMsg) ? len : sizeof(*outMsg);
      memcpy(outMsg, buf, copyLen);
      found = true;
    }
  }
  return found;
}

// Emit a single-line JSON event so the host can parse OTA state changes
// without re-using the per-second status frame. extras is merged shallowly
// at the top level (callers stuff per-event fields like idx / bytes / err
// into it).
void emitOtaEvent(const char* phase, JsonDocument& extras) {
  StaticJsonDocument<256> d;
  d["type"] = "ota";
  d["phase"] = phase;
  if (otaTargetIdent.length() > 0) d["ident"] = otaTargetIdent;
  d["n"] = otaTargetNodeID;
  JsonObject src = extras.as<JsonObject>();
  for (JsonPair kv : src) {
    d[kv.key().c_str()] = kv.value();
  }
  otaWriteJson(d);
}

// Hot-path OTA ACK/NACK events use a compact line protocol instead of JSON.
// A full JSON ACK is ~80-100 bytes; over a 13k chunk image that is >1MB of
// dongle->host serial/log traffic on the same path that paces the transfer.
// These compact lines are ~18-35 bytes and avoid ArduinoJson work per chunk.
//
//   OA <idx> <state> <bytes> <attempts>
//   ON <idx> <rf_ok> <got_ack> <state> <err> <last> <bytes> <fatal>
//
// Lifecycle events (begin_ok/error/end_sent/done) stay JSON for readability.
// Compact replies fit the CDC FIFO. Write in one call or drop the
// line and let the host retry. The CDC write timeout bounds lock
// acquisition only. Waiting for space inside write() can still spin.
//
// Returns the number of bytes written (0 if dropped). Always yields so
// the USB-CDC service task gets a chance to drain.
static inline size_t otaEmitLineNonBlocking(const char* buf, size_t len) {
  if (len == 0) return 0;
  // availableForWrite() returns 0 if the device isn't enumerated /
  // connected -- treat that the same as "no room", drop silently.
  int avail = otaWriteSpace();
  size_t n = avail >= (int)len ? Host.write((const uint8_t*)buf, len) : 0;
  if (n == len) {
    otaBlockedWriteSize = 0;
  } else {
    if (n) otaPartialLine = true;
    otaSerialDropped++;
    if (dcfg.hubMode || !Serial) {
      otaBlockedWriteSize = 0;
    } else if (!otaBlockedWriteSize) {
      otaBlockedWriteSize = len;
      otaUsbTxStallSinceMs = millis();
    }
  }
  yield();
  return n;
}

// As on the dedicated v39 base, let the bridge reopen the port and retry
// the missing chunk. Keep the target, cached ACK and progress deadline.
void serviceOtaUsbRecovery() {
  if (dcfg.hubMode || !otaActive || otaPhase != 1 || otaUsbRetried || !tud_mounted()) return;
  uint32_t now = millis();
  uint32_t idle = now - otaProgressMs;
  if (idle >= OTA_PROGRESS_TIMEOUT_MS) return;
  // RF attempts show traffic is still getting through, even when the
  // receiver is slow. Pings and cached replies alone do not show that.
  bool noRequests = idle >= OTA_USB_REQUEST_GAP_MS &&
                    (uint32_t)(now - otaLastTransferMs) >= OTA_USB_REQUEST_GAP_MS;
  bool blocked = otaBlockedWriteSize &&
                 (uint32_t)(now - otaUsbTxStallSinceMs) >= OTA_USB_TX_RECONNECT_MS &&
                 Serial.availableForWrite() < (int)otaBlockedWriteSize;
  if ((!noRequests && !blocked) || Serial.available() > 0) return;
  otaUsbRetried = true;
  if (!tud_disconnect()) return;
  ++otaUsbReconnects;
  serialBufferIndex = 0;
  otaPartialLine = true;
  otaBlockedWriteSize = 0;
  delay(300);
  if (!tud_connect()) {
    otaUsbResetTag = OTA_USB_RESET_CONNECT;
    esp_restart();
  }
}

// Last resort when USB recovery failed and an open port still cannot
// accept output. A full restart loses the session.
void serviceUsbTxStallWatchdog() {
  if (!otaBlockedWriteSize) return;
  if (!otaActive || dcfg.hubMode || !Serial) {
    otaBlockedWriteSize = 0;
    return;
  }
  if ((uint32_t)(millis() - otaUsbTxStallSinceMs) >= OTA_USB_TX_STALL_RESTART_MS) {
    // A reader may have recovered since the last heartbeat attempt.
    if (Host.availableForWrite() >= (int)otaBlockedWriteSize) {
      otaBlockedWriteSize = 0;
      return;
    }
    otaUsbResetTag = OTA_USB_RESET_STALL;
    esp_restart();
  }
}

// Count unique chunks, not acknowledgments. A dropped USB line can cause
// the same RF chunk to be acknowledged several times.
void otaNoteProgress(uint16_t idx) {
  if (idx >= otaTotalChunks || idx < otaChunksAcked) return;
  otaLastAckedChunk = idx;
  otaChunksAcked = idx + 1;
  otaUsbRetried = false;
  otaProgressMs = millis();
}

void emitOtaAckCompact(uint16_t idx, uint8_t state, uint32_t bytes, uint8_t attempts) {
  char buf[48];
  int n = snprintf(buf, sizeof(buf), "OA %u %u %u %u\n",
                   (unsigned)idx, (unsigned)state, (unsigned)bytes,
                   (unsigned)attempts);
  if (n > 0 && n < (int)sizeof(buf)) {
    otaEmitLineNonBlocking(buf, (size_t)n);
  }
}

void emitOtaNackCompact(uint16_t idx, bool rfOk, bool gotAck,
                        uint8_t state, uint8_t err, uint16_t last,
                        uint32_t bytes, uint8_t fatal) {
  char buf[64];
  int n = snprintf(buf, sizeof(buf), "ON %u %u %u %u %u %u %u %u\n",
                   (unsigned)idx, rfOk ? 1u : 0u, gotAck ? 1u : 0u,
                   (unsigned)state, (unsigned)err, (unsigned)last,
                   (unsigned)bytes, (unsigned)fatal);
  if (n > 0 && n < (int)sizeof(buf)) {
    otaEmitLineNonBlocking(buf, (size_t)n);
  }
}

// Liveness reply for `flash_ping`. Emits a ~40B compact line so the host
// can confirm the dongle's main loop is making progress without
// consuming a chunk-retry slot. Non-blocking: if the TX buffer is full
// we drop the pong (host treats that as a wedge anyway).
//   `OP <millis> <attempted> <acked> <retries> <last> <dropped>\n`
void emitOtaPongCompact() {
  char buf[64];
  int n = snprintf(buf, sizeof(buf), "OP %lu %u %u %u %u %lu\n",
                   (unsigned long)millis(),
                   (unsigned)otaChunksAttempted,
                   (unsigned)otaChunksAcked,
                   (unsigned)otaHwRetryBursts,
                   (unsigned)otaLastAckedChunk,
                   (unsigned long)otaSerialDropped);
  if (n > 0 && n < (int)sizeof(buf)) {
    otaEmitLineNonBlocking(buf, (size_t)n);
  }
}

// Send one OTA frame to the pinned target receiver. Mirrors the inner
// half of sendCommandFrame -- swap to TX, point at the right writing
// pipe, write, drain ACK FIFO, swap back to RX. Caller decides what to
// do with the ACK payload (or its absence).
bool sendOtaFrame(const void* payload, uint8_t payloadLen,
                  ReceiverOtaStatusMessage* ackOut, bool* gotAck) {
  *gotAck = false;
  if (otaTargetNodeID == 0) return false;
  otaLastTransferMs = millis();
  if (isSx()) {
    uint8_t rep[SX_MAX_PAYLOAD];
    omni_sx::TxResult tr;
    bool ok = sxTransact(otaTargetNodeID, payload, payloadLen, rep, sizeof(rep),
                                RF_OTA_ARC, 1000, &tr);
    if (ok && tr.replyLen >= LEGACY_RECEIVER_OTA_STATUS_SIZE && rep[0] == RECEIVER_OTA_STATUS) {
      ReceiverOtaStatusMessage tmp;
      memset(&tmp, 0, sizeof(tmp));
      memcpy(&tmp, rep, tr.replyLen < sizeof(tmp) ? tr.replyLen : sizeof(tmp));
      if (ackOut) *ackOut = tmp;
      *gotAck = true;
    }
    esp_task_wdt_reset();
    yield();
    return ok;
  }
  applyRetries(RF_OTA_ARD, RF_OTA_ARC);
  radioEnterTx();
  radio.openWritingPipe(receiverAddress(otaTargetNodeID));
  bool ok = radio.write(payload, payloadLen);
  ReceiverOtaStatusMessage tmp;
  if (readOtaAckPayload(&tmp)) {
    if (ackOut) *ackOut = tmp;
    *gotAck = true;
  }
  // radio.write blocks up to ~95ms on a failed link (RF24 FAILURE_HANDLING
  // backstop). Yield so the USB-CDC service task can drain the dongle's
  // TX ring buffer between attempts -- otherwise multiple back-to-back
  // failed writes monopolize the loop task and Host.print stalls.
  // Also feed the WDT so the watchdog doesn't trip during a long but
  // legitimate recovery burst.
  esp_task_wdt_reset();
  yield();
  return ok;
}

void otaReassertRadioConfig(rf24_datarate_e rate) {
  radioEnterTx();
  radio.flush_tx();
  radio.flush_rx();
  radio.setChannel(rfChannel);
  radio.setDataRate(rate);
  applyNrfPower();
  invalidateRetryPolicy();
  applyRetries(RF_OTA_ARD, RF_OTA_ARC);
  radio.setCRCLength(RF24_CRC_16);
  radio.setAutoAck(true);
  radio.setAutoAck(0, true);
  radio.enableDynamicPayloads();
  radio.enableAckPayload();
  radio.enableDynamicAck();
  radio.openReadingPipe(0, masterReadAddress());
  radio.openWritingPipe(receiverAddress(otaTargetNodeID));
  esp_task_wdt_reset();
  yield();
}

// Aggressive radio re-init: full radio.begin() restart from scratch.
// Used by `flash_recover` level 2 when the link has been silent long
// enough that the RF24 chip itself may be wedged (rare but does happen
// on a hostile RF environment with strong adjacent-channel transmitters).
//
// Returns true if begin() reported the radio is responding.
bool otaFullRadioRestart(rf24_datarate_e rate) {
  radioEnterTx();
  radio.powerDown();
  delay(10);
  bool ok = radio.begin(&SPI, rfCePin, rfCsnPin);
  if (!ok) {
    // Try once more with a longer settle.
    delay(30);
    ok = radio.begin(&SPI, rfCePin, rfCsnPin);
  }
  // begin() leaves the chip in TX standby with its default retry setting.
  radioListening = false;
  invalidateRetryPolicy();
  if (ok) {
    otaReassertRadioConfig(rate);
  }
  esp_task_wdt_reset();
  yield();
  return ok;
}

// Recover a chunk at the OTA rate. `rounds` and `attemptsPerRound`
// control how aggressively we retry in this window. Each round
// re-asserts radio config (cheap: ~5ms of SPI) before the attempts.
bool otaRecoverChunkAtCurrentRate(const void* payload, uint8_t payloadLen,
                                  uint16_t chunkIdx,
                                  ReceiverOtaStatusMessage* ackOut,
                                  bool* gotAckOut,
                                  uint8_t* attemptsOut,
                                  uint8_t rounds,
                                  uint8_t attemptsPerRound) {
  if (gotAckOut) *gotAckOut = false;
  if (attemptsOut) *attemptsOut = 0;

  for (uint8_t round = 0; round < rounds; round++) {
    // Reapply config each round. RF24 clones and long transfers can get into
    // stale FIFO / lost pipe states; this is cheap compared with aborting a
    // 200KB+ transfer.
    otaReassertRadioConfig(otaWireRate(otaDataRate));
    delay(5 + (round * 10));

    for (uint8_t attempt = 0; attempt < attemptsPerRound; attempt++) {
      ReceiverOtaStatusMessage ack;
      bool gotAck = false;
      bool ok = sendOtaFrame(payload, payloadLen, &ack, &gotAck);
      if (attemptsOut) (*attemptsOut)++;

      if (gotAckOut && gotAck) *gotAckOut = true;
      if (gotAck && ackOut) *ackOut = ack;

      if (ok && gotAck && ack.lastChunk == chunkIdx) {
        return true;
      }

      // The receiver is alive in OTA mode but hasn't accepted this chunk yet
      // (or ACK payload is one frame behind). Keep trying in this recovery
      // window instead of bouncing all the way back to the host.
      if (ok || gotAck) {
        delay(5);
      } else {
        delay(10);
      }
    }
  }

  otaReassertRadioConfig(otaWireRate(otaDataRate));
  return false;
}

// Best-effort cleanup before starting a new OTA session. A prior failed
// begin can leave the receiver parked at the target OTA rate until its
// inactivity watchdog fires. Sending OTA_ABORT at both possible rates pulls
// that half-open session back to normal polling before we try OTA_BEGIN again.
bool otaSendAbortAtRate(rf24_datarate_e rate) {
  OtaAbortMessage abortMsg;
  abortMsg.type = OTA_ABORT;

  ReceiverOtaStatusMessage ack;
  bool gotAck = false;
  otaReassertRadioConfig(rate);
  delay(5);
  bool ok = sendOtaFrame(&abortMsg, sizeof(abortMsg), &ack, &gotAck);
  delay(15);
  return ok || gotAck;
}

bool otaProbeReceiverAtNormalRate(const void* payload, uint8_t payloadLen) {
  otaReassertRadioConfig(RF24_250KBPS);
  delay(5);

  ReceiverOtaStatusMessage probeAck;
  bool probeGotAck = false;
  bool probeOk = sendOtaFrame(payload, payloadLen, &probeAck, &probeGotAck);

  // Restore OTA rate for any caller that decides to keep the session alive.
  otaReassertRadioConfig(otaWireRate(otaDataRate));

  // If radio.write succeeds at 250kbps, the node is reachable at normal rate.
  // It may ACK with regular RECEIVER_STATUS (not RECEIVER_OTA_STATUS), so
  // probeGotAck is not required.
  return probeOk;
}

// Tear down OTA mode without rebooting the dongle. Hops the radio back
// to the standard 250kbps so the rest of the fleet resumes polling
// promptly.
void otaFinishMode(const char* phase, const char* extraKey, const char* extraVal) {
  StaticJsonDocument<128> e;
  if (extraKey && extraVal) e[extraKey] = extraVal;
  emitOtaEvent(phase, e);

  otaActive = false;
  otaPhase = 0;
  otaTargetNodeID = 0;
  otaTargetIdent = "";
  otaTotalSize = 0;
  otaTotalChunks = 0;
  otaLastAckedChunk = 0xFFFF;
  otaLastFrameLen = 0;
  otaBlockedWriteSize = 0;
  otaPollResumedMs = millis();
  otaPollGrace = true;

  sxOtaReleaseBuffer();
  if (isSx()) return;
  // Always restore the channel + standard 250kbps so the rest of the
  // fleet can be polled normally even if we left flash mode mid-stream.
  radio.setDataRate(RF24_250KBPS);
  radio.openReadingPipe(0, masterReadAddress());
  radioEnterTx();
  // Bounce the radio's gap estimate by clearing TX/RX FIFOs.
  radio.flush_tx();
  radio.flush_rx();
}

// Service the post-`flash_end` rejoin window. Periodically pings the
// receiver at 250kbps and watches for a normal RECEIVER_STATUS ACK
// (which only the rebooted-into-new-firmware receiver will produce).
// Emits `ota_done` on success or `ota_timeout` after OTA_REJOIN_TIMEOUT_MS.
void serviceOtaRejoin(uint64_t now) {
  if (otaPhase != 2) return;

  // Send a no-op CLOCK_SYNC to the target every ~250ms.
  static uint64_t lastRejoinPing = 0;
  if (now - lastRejoinPing >= 250) {
    lastRejoinPing = now;
    if (isSx()) {
      ClockSyncMessage msg;
      msg.type = CLOCK_SYNC;
      msg.timestamp = now;
      msg.epoch = clockEpoch;
      uint8_t rep[SX_MAX_PAYLOAD];
      omni_sx::TxResult tr;
      if (sxTransact(otaTargetNodeID, &msg, sizeof(msg), rep, sizeof(rep),
                            RF_OTA_ARC, 1000, &tr) &&
          tr.replyLen > 0 && rep[0] == RECEIVER_STATUS) {
        ReceiverInfo* r = ingestStatusFrame(rep, tr.replyLen, now);
        if (r && r->nodeID == otaTargetNodeID && otaTargetIdent == r->ident) {
          emitRxUpd(r, false);
          otaFinishMode("done", nullptr, nullptr);
          return;
        }
      }
    } else {
    applyRetries(RF_OTA_ARD, RF_OTA_ARC);
    radioEnterTx();
    radio.openWritingPipe(receiverAddress(otaTargetNodeID));
    ClockSyncMessage msg;
    msg.type = CLOCK_SYNC;
    msg.timestamp = now;
    msg.epoch = clockEpoch;
    bool ok = radio.write(&msg, sizeof(msg));
    // If a normal-status ACK came back, the rebooted receiver is alive
    // again. Anything that ingestStatusFrame accepts counts.
    if (ok) {
      while (radio.available()) {
        uint8_t buf[32];
        uint8_t len = radio.getDynamicPayloadSize();
        if (len == 0 || len > sizeof(buf)) {
          radio.flush_rx();
          break;
        }
        radio.read(buf, len);
        if (len > 0 && buf[0] == RECEIVER_STATUS) {
          ReceiverInfo* r = ingestStatusFrame(buf, len, now);
          if (!r || r->nodeID != otaTargetNodeID || otaTargetIdent != r->ident) continue;
          emitRxUpd(r, false);
          // otaFinishMode below restores 250kbps.
          otaFinishMode("done", nullptr, nullptr);
          return;
        }
      }
    }
    }  // nRF24
  }

  if ((uint32_t)(millis() - otaRejoinStartedMs) >= OTA_REJOIN_TIMEOUT_MS) {
    otaFinishMode("timeout", nullptr, nullptr);
  }
}

// ---------------------------------------------------------------------------
// v37 SX1280 OTA. The line protocol is the nRF24 one (flash_begin /
// flash_data / flash_recover / flash_end / flash_abort, OA / ON replies);
// only the radio side differs:
//   * flash_begin: OTA_ABORT, then OTA_BEGIN, then OTA_QUERY to read the
//     receiver's state after Update.begin(). No data-rate hop.
//   * flash_data: the chunk (up to `otamax` bytes) goes out as back-to-back
//     OTA_DATA2 frames without replies, then OTA_QUERY polls report how far
//     the receiver has written. A window that stops advancing for
//     SX_OTA_STALL_MS is resent from the receiver's byte count (it ignores
//     frames that don't start exactly there). OA once it has the chunk.
// ---------------------------------------------------------------------------
// A receiver erasing a 4 KB flash sector (~45 ms) runs no flash code, so
// its radio task can't receive or answer; a window is resent only after
// progress has stalled for longer than that.
#define SX_OTA_STALL_MS        80
#define SX_OTA_CHUNK_BUDGET_MS 1500
// Gap between OTA_DATA2 frames: the receiver needs ~0.3 ms after RX done to
// read the frame and re-enter RX.
#define SX_OTA_FRAME_GAP_US    500

void sxOtaReleaseBuffer() {
  if (sxOtaBuf) { free(sxOtaBuf); sxOtaBuf = nullptr; }
  sxOtaChunkSize = 0;
  sxOtaLastIdx = 0xFFFF;
  sxOtaLastLen = 0;
}

// One OTA_QUERY; true with *st filled when the receiver answered with an
// OTA status.
static bool sxOtaQuery(ReceiverOtaStatusMessage* st) {
  uint8_t q = OTA_QUERY;
  bool gotAck = false;
  bool ok = sendOtaFrame(&q, 1, st, &gotAck);
  return ok && gotAck;
}

static int sxParseHex(const char* s, uint8_t* out, uint16_t cap) {
  size_t len = strlen(s);
  while (len > 0 && (s[len - 1] == '\r' || s[len - 1] == '\n' || s[len - 1] == ' ')) len--;
  if (len & 1) return -1;
  size_t bytes = len / 2;
  if (bytes > cap) return -1;
  for (size_t i = 0; i < bytes; i++) {
    int hi = hexNyb(s[i * 2]);
    int lo = hexNyb(s[i * 2 + 1]);
    if (hi < 0 || lo < 0) return -1;
    out[i] = (uint8_t)((hi << 4) | lo);
  }
  return (int)bytes;
}

static void sxOtaSendRange(uint32_t chunkBase, uint32_t from, uint32_t end) {
  uint8_t f[SX_MAX_PAYLOAD];
  OtaData2Message* h = (OtaData2Message*)f;
  h->type = OTA_DATA2;
  const ReceiverInfo* target = getReceiverByNodeID(otaTargetNodeID);
  bool onBackup = target && target->onBackup;   // these frames get no reply
  for (uint32_t off = from; off < end; off += SX_OTA_FRAME_DATA) {
    if (off != from) delayMicroseconds(SX_OTA_FRAME_GAP_US);
    uint32_t n = end - off;
    if (n > SX_OTA_FRAME_DATA) n = SX_OTA_FRAME_DATA;
    h->offset = off;
    memcpy(f + sizeof(OtaData2Message), sxOtaBuf + (off - chunkBase), n);
    omni_sx::sendNoReply(otaTargetNodeID, f, (uint8_t)(sizeof(OtaData2Message) + n), onBackup);
  }
}

// Deliver sxOtaBuf[0..len) as chunk `idx`. Emits OA on success, ON on
// failure (fatal when the receiver has left OTA mode).
static bool sxOtaSendChunk(uint16_t idx, uint16_t len, uint32_t budgetMs) {
  uint32_t base = (uint32_t)idx * sxOtaChunkSize;
  uint32_t end = base + len;
  uint32_t pos = base;
  uint32_t deadline = millis() + budgetMs;
  uint8_t rounds = 0;
  bool anyReply = false;
  ReceiverOtaStatusMessage st;
  memset(&st, 0, sizeof(st));

  while ((int32_t)(millis() - deadline) < 0) {
    rounds++;
    sxOtaSendRange(base, pos, end);
    uint32_t lastBytes = pos;
    uint32_t lastAdvance = millis();
    while ((int32_t)(millis() - deadline) < 0) {
      esp_task_wdt_reset();
      if (!sxOtaQuery(&st)) {
        if (millis() - lastAdvance > SX_OTA_STALL_MS) break;
        continue;
      }
      anyReply = true;
      if (st.state != /*PREP_OK*/1 && st.state != /*RUNNING*/2) {
        // Receiver left OTA mode (inactivity watchdog, write error, reboot).
        // `last` is in host chunk units (the host resumes from it).
        emitOtaNackCompact(idx, true, true, st.state, st.errorCode, otaLastAckedChunk,
                           st.bytesReceived, 1);
        otaFinishMode("error", "err", "rx_dropped_ota");
        return false;
      }
      if (st.bytesReceived >= end) {
        otaNoteProgress(idx);
        sxOtaBytesAcked = st.bytesReceived;
        if (rounds > 1) otaHwRetryBursts++;
        emitOtaAckCompact(idx, st.state, st.bytesReceived, rounds);
        return true;
      }
      if (st.bytesReceived > lastBytes) {
        lastBytes = st.bytesReceived;
        lastAdvance = millis();
      } else if (millis() - lastAdvance > SX_OTA_STALL_MS) {
        break;
      }
      delay(2);
    }
    // Resend from what the receiver has; never before this chunk.
    pos = lastBytes > base ? lastBytes : base;
    if (pos >= end) pos = base;
  }
  otaHwRetryBursts++;
  emitOtaNackCompact(idx, anyReply, anyReply, st.state, st.errorCode, otaLastAckedChunk,
                     st.bytesReceived, 0);
  return false;
}

static void sxOtaBegin(const OtaBeginMessage& msg) {
  ReceiverOtaStatusMessage ack;
  bool gotAck = false;
  // Clear a half-open session left by an earlier failed begin.
  OtaAbortMessage ab;
  ab.type = OTA_ABORT;
  sendOtaFrame(&ab, sizeof(ab), &ack, &gotAck);
  delay(15);

  bool anyOk = false;
  for (uint8_t attempt = 0; attempt < 16; attempt++) {
    if (!sendOtaFrame(&msg, sizeof(msg), &ack, &gotAck)) { delay(40); continue; }
    anyOk = true;
    // The reply above was loaded before the receiver ran Update.begin().
    bool have = false;
    for (uint8_t q = 0; q < 10 && !have; q++) {
      delay(10);
      have = sxOtaQuery(&ack);
    }
    if (have && ack.state == /*PREP_OK*/1) {
      sxOtaReleaseBuffer();
      sxOtaBuf = (uint8_t*)malloc(SX_OTA_CHUNK_MAX);
      if (!sxOtaBuf) { otaFinishMode("error", "err", "no_mem"); return; }
      sxOtaBytesAcked = 0;
      StaticJsonDocument<128> e;
      e["size"] = msg.totalSize;
      e["chunks"] = msg.totalChunks;
      e["rate"] = 0;
      e["otamax"] = SX_OTA_CHUNK_MAX;
      emitOtaEvent("begin_ok", e);
      return;
    }
    if (have && ack.errorCode != 0) {
      static char errBuf[24];
      snprintf(errBuf, sizeof(errBuf), "rx_err_%u", (unsigned)ack.errorCode);
      otaFinishMode("error", "err", errBuf);
      return;
    }
    delay(40);
  }
  otaFinishMode("error", "err", anyOk ? "no_prep_ok_ack" : "no_begin_ack");
}

static void sxOtaHandleData(uint16_t idx, const char* hex) {
  if (!sxOtaBuf) { Host.println(F("CV flash_data: no OTA buffer")); return; }
  int n = sxParseHex(hex, sxOtaBuf, SX_OTA_CHUNK_MAX);
  if (n <= 0) {
    sxOtaLastLen = 0;
    Host.println(F("CV flash_data: bad hex"));
    return;
  }
  if (idx == 0) sxOtaChunkSize = (uint16_t)n;
  if (sxOtaChunkSize == 0 || n > sxOtaChunkSize) {
    sxOtaLastLen = 0;
    emitOtaNackCompact(idx, false, false, 0, 0, otaLastAckedChunk, 0, 0);
    return;
  }
  sxOtaLastIdx = idx;
  sxOtaLastLen = (uint16_t)n;
  otaChunksAttempted++;
  sxOtaSendChunk(idx, (uint16_t)n, SX_OTA_CHUNK_BUDGET_MS);
}

static void sxOtaRecover(uint16_t idx, uint8_t level) {
  if (otaLastAckedChunk != 0xFFFF && idx <= otaLastAckedChunk) {
    emitOtaAckCompact(idx, /*RUNNING*/2, sxOtaBytesAcked, 0);
    return;
  }
  if (!sxOtaBuf || sxOtaLastLen == 0 || sxOtaLastIdx != idx) {
    emitOtaNackCompact(idx, false, false, 0, 0, otaLastAckedChunk, 0, 0);
    return;
  }
  if (level >= OTA_RECOVER_LEVEL_SOFT) {
    omni_sx::reconfigure(sxConfigNow());
    if (level >= OTA_RECOVER_LEVEL_FULL && !omni_sx::chipAlive()) {
      emitOtaNackCompact(idx, false, false, 0, 0, otaLastAckedChunk, 0, 1);
      otaFinishMode("error", "err", "radio_dead");
      return;
    }
  }
  sxOtaSendChunk(idx, sxOtaLastLen, level == OTA_RECOVER_LEVEL_REPLAY ? 800 : SX_OTA_CHUNK_BUDGET_MS);
}

// Handle the `flash_begin <ident> <size> <chunks> <crc32_hex> [<rate>]`
// serial command. Switches the dongle into OTA mode pinned to that
// receiver and sends the OTA_BEGIN frame at the standard 250kbps so the
// receiver has a chance to ACK before its own rate hop.
void handleFlashBegin(const String& args) {
  if (otaActive) { Host.println(F("CV BUSY OTA")); return; }

  // Parse: <ident> <size> <chunks> <crc32_hex> [<rate>]
  int sp1 = args.indexOf(' ');
  if (sp1 < 0) { Host.println(F("CV flash_begin: ident missing")); return; }
  String ident = args.substring(0, sp1);
  String rest = args.substring(sp1 + 1);
  int sp2 = rest.indexOf(' ');
  if (sp2 < 0) { Host.println(F("CV flash_begin: size missing")); return; }
  uint32_t totalSize = (uint32_t)atoll(rest.substring(0, sp2).c_str());
  rest = rest.substring(sp2 + 1);
  int sp3 = rest.indexOf(' ');
  if (sp3 < 0) { Host.println(F("CV flash_begin: chunks missing")); return; }
  uint16_t totalChunks = (uint16_t)atoi(rest.substring(0, sp3).c_str());
  rest = rest.substring(sp3 + 1);
  int sp4 = rest.indexOf(' ');
  String crcStr = (sp4 < 0) ? rest : rest.substring(0, sp4);
  uint32_t crc32 = (uint32_t)strtoul(crcStr.c_str(), NULL, 16);
  uint8_t rate = 2;  // default 2Mbps
  if (sp4 > 0) {
    int v = rest.substring(sp4 + 1).toInt();
    if (v == 0 || v == 1 || v == 2) rate = (uint8_t)v;
  }

  if (totalSize == 0 || totalChunks == 0) {
    Host.println(F("CV flash_begin: zero size/chunks")); return;
  }

  ReceiverInfo* r = getReceiverByIdent(ident, false);
  if (!r) { Host.println(F("CV flash_begin: RNE")); return; }
  if (r->nodeID == 0) {
    Host.print(F("CV flash_begin: NID0 ")); Host.println(ident); return;
  }

  // Drop any queued commands targeting this receiver -- we're about to
  // monopolize the radio for it, and stale queued cmds would just spew
  // post-OTA when the receiver comes back.
  scrubQueueForNode(r->nodeID);

  otaActive = true;
  otaPhase = 1;
  otaTargetNodeID = r->nodeID;
  otaTargetIdent = ident;
  otaDataRate = rate;
  otaTotalSize = totalSize;
  otaTotalChunks = totalChunks;
  otaLastAckedChunk = 0xFFFF;
  otaChunksAttempted = 0;
  otaChunksAcked = 0;
  otaHwRetryBursts = 0;
  otaSerialDropped = 0;
  otaBlockedWriteSize = 0;
  otaLastFrameLen = 0;
  otaUsbRetried = false;
  otaUsbReconnects = 0;
  otaLastTransferMs = otaProgressMs = millis();

  OtaBeginMessage msg;
  msg.type = OTA_BEGIN;
  msg.totalSize = totalSize;
  msg.totalChunks = totalChunks;
  msg.dataRate = rate;
  msg.crc32 = crc32;

  if (isSx()) {
    // v37 SX1280: no data-rate hop, so one request/reply phase. The reply
    // to OTA_BEGIN carries the status loaded before the receiver handled
    // it; an OTA_QUERY afterwards reads the post-Update.begin state.
    msg.dataRate = 0;
    sxOtaBegin(msg);
    return;
  }

  // Start from a known radio state and clear any half-open OTA session left
  // behind by a previous failed begin. Target-rate abort is the important
  // one: after Phase A succeeds, a receiver immediately hops to the requested
  // OTA rate, so a quick user retry would otherwise start at 250kbps while
  // the receiver is still listening at 1M/2M.
  otaReassertRadioConfig(RF24_250KBPS);
  otaSendAbortAtRate(RF24_250KBPS);
  if (rate != 0) {
    otaSendAbortAtRate(otaWireRate(rate));
  }
  otaReassertRadioConfig(RF24_250KBPS);

  // OTA_BEGIN handshake -- two-phase, retried on a marginal link.
  //
  // Why two phases: the very first OTA_BEGIN we send at 250kbps causes the
  // receiver's NRF24 to auto-ACK at the hardware level *before* its CPU
  // processes the message. That auto-ACK carries whatever was previously
  // in the receiver's TX FIFO -- i.e. its regular RECEIVER_STATUS payload,
  // not OTA_PREP_OK. The receiver only loads PREP_OK into the FIFO and
  // hops the data rate *after* the auto-ACK has fired. So we cannot
  // confirm OTA prep from the first attempt's ACK alone, and a naive
  // retry at 250kbps would fail because the receiver has now hopped.
  //
  //   Phase A: send OTA_BEGIN at 250kbps. Goal is just to get the receiver
  //            into OTA mode. ACK payload contents don't matter here.
  //   Phase B: hop the dongle to the target rate, send OTA_BEGIN again
  //            (idempotent on the receiver side -- it just refreshes the
  //            ACK payload), and *now* read PREP_OK out of the ACK. This
  //            confirms (a) Update.begin() succeeded on the receiver and
  //            (b) the rate hop is symmetric.
  //
  // Loop strategy:
  //   * Phase A is needed only ONCE per OTA session. After it succeeds
  //     once, the receiver is in OTA mode at the target rate; we stay at
  //     the target rate and keep retrying Phase B until PREP_OK arrives.
  //   * If Phase A itself misses at 250kbps, also probe at the target
  //     rate. This catches the common retry-after-failure case where the
  //     receiver was already pushed into OTA mode by the previous attempt
  //     and has not hit its 30s inactivity watchdog yet.
  //   * If Phase A succeeded but Phase B never sees PREP_OK, the receiver
  //     will tear itself down via OTA_INACTIVITY_TIMEOUT_MS (30s) and
  //     rejoin normal polling. Operator can retry.
  ReceiverOtaStatusMessage ack;
  bool gotAck = false;
  bool got_prep_ok = false;
  bool any_tx_ok = false;
  bool receiver_pushed = false;  // Phase A succeeded at least once
  bool dongle_at_target = false;
  bool tried_target_recovery = false;
  const uint8_t BEGIN_HOST_RETRIES = 16;
  for (uint8_t attempt = 0; attempt < BEGIN_HOST_RETRIES; attempt++) {
    if (!receiver_pushed) {
      // Phase A: send OTA_BEGIN at 250kbps to push the receiver into
      // OTA mode. ACK payload contents don't matter on this attempt --
      // the receiver hadn't processed the message yet when its auto-ACK
      // fired (auto-ACK rides whatever was in the TX FIFO, i.e. the
      // pre-OTA RECEIVER_STATUS payload).
      if (dongle_at_target) {
        radio.setDataRate(RF24_250KBPS);
        dongle_at_target = false;
        delay(2);
      }
      bool ok_a = sendOtaFrame(&msg, sizeof(msg), &ack, &gotAck);
      if (ok_a) {
        any_tx_ok = true;
        receiver_pushed = true;
        // radio.write() returns after the hardware auto-ACK, before the
        // receiver CPU has necessarily finished Update.begin() and hopped.
        // Give flash prep real breathing room before the target-rate probe.
        delay(80);
      } else {
        // TX failed at 250kbps. This can be a genuinely marginal link, but
        // it can also mean a previous begin already pushed the receiver to
        // the target OTA rate. Probe there before declaring no begin ACK.
        if (rate != 0) {
          tried_target_recovery = true;
          radio.setDataRate(otaWireRate(rate));
          dongle_at_target = true;
          delay(5);
          bool ok_recover = sendOtaFrame(&msg, sizeof(msg), &ack, &gotAck);
          if (ok_recover) {
            any_tx_ok = true;
            receiver_pushed = true;
            delay(40);
          } else {
            radio.setDataRate(RF24_250KBPS);
            dongle_at_target = false;
            delay(40);
            continue;
          }
        } else {
          delay(40);
          continue;
        }
      }
    }

    // Phase B: probe at the target rate to read a fresh PREP_OK ACK.
    if (!dongle_at_target) {
      radio.setDataRate(otaWireRate(rate));
      dongle_at_target = true;
      delay(2);
    }
    bool ok_b = sendOtaFrame(&msg, sizeof(msg), &ack, &gotAck);
    if (ok_b) any_tx_ok = true;

    if (ok_b && gotAck && ack.state == /*PREP_OK*/1) {
      got_prep_ok = true;
      break;
    }
    if (ok_b && gotAck && ack.state != /*PREP_OK*/1) {
      // Receiver responded but rejected the BEGIN (Update.begin()
      // failed -- likely oversize or no OTA partition). No amount
      // of retrying will fix this; bail with the receiver's own
      // error code.
      radio.setDataRate(RF24_250KBPS);
      static char errBuf[24];
      snprintf(errBuf, sizeof(errBuf), "rx_err_%u", (unsigned)ack.errorCode);
      otaFinishMode("error", "err", errBuf);
      return;
    }
    // Probe TX failed or ACK was lost. Stay at target rate and try
    // Phase B again on next iteration -- the receiver is in OTA mode
    // at the target rate now, so dropping back to 250kbps would just
    // make us miss it entirely.
    delay(40);
  }

  if (!got_prep_ok) {
    // Restore standard rate before bailing so the rest of the fleet
    // can resume polling. If the receiver was successfully pushed into
    // OTA mode but we couldn't confirm via Phase B, it'll tear itself
    // down via OTA_INACTIVITY_TIMEOUT_MS (30s) and rejoin normally.
    if (dongle_at_target) radio.setDataRate(RF24_250KBPS);
    const char* errStr;
    if (!any_tx_ok) {
      errStr = tried_target_recovery ? "no_begin_ack_250_or_target" : "no_begin_ack_250";
    } else if (!receiver_pushed) {
      errStr = tried_target_recovery ? "no_begin_ack_250_or_target" : "no_begin_ack_250";
    } else {
      errStr = "no_prep_ok_ack";
    }
    otaFinishMode("error", "err", errStr);
    return;
  }

  StaticJsonDocument<128> e;
  e["size"] = totalSize;
  e["chunks"] = totalChunks;
  e["rate"] = rate;
  emitOtaEvent("begin_ok", e);
}

bool sendPreparedOtaDataFrame(uint16_t chunkIdx, uint8_t* buf, uint8_t totalLen) {
  // The host may have missed only the USB ACK. Replay it locally for an
  // identical retry, without writing to the radio or extending the deadline.
  if (chunkIdx == otaLastAckedChunk && chunkIdx == otaLastFrameChunk &&
      totalLen == otaLastFrameLen && memcmp(otaLastFrame, buf, totalLen) == 0) {
    emitOtaAckCompact(chunkIdx, /*RUNNING*/2,
                      (uint32_t)chunkIdx * OTA_MAX_CHUNK_BYTES + totalLen - sizeof(OtaDataMessage), 0);
    return true;
  }
  memcpy(otaLastFrame, buf, totalLen);
  otaLastFrameLen = totalLen;
  otaLastFrameChunk = chunkIdx;

  otaChunksAttempted++;

  ReceiverOtaStatusMessage ack;
  bool gotAck = false;
  bool ok = false;
  uint8_t usedAttempts = 0;
  for (uint8_t attempt = 0; attempt <= OTA_PER_CHUNK_RETRIES; attempt++) {
    usedAttempts = attempt + 1;
    ok = sendOtaFrame(buf, totalLen, &ack, &gotAck);
    if (ok && gotAck && ack.lastChunk == chunkIdx) break;
    // Brief pause between dongle-side retries so the receiver has time
    // to push a fresh ACK payload after each attempt.
    delay(2);
  }
  if (usedAttempts > 1) otaHwRetryBursts++;

  if (ok && gotAck && ack.lastChunk == chunkIdx) {
    otaNoteProgress(chunkIdx);
    emitOtaAckCompact(chunkIdx, ack.state, ack.bytesReceived, usedAttempts);
    return true;
  }

  // Normal retry burst failed. Try to self-remediate (level 0 recovery)
  // before handing the failure to the host: reassert RF24 config + resend
  // the idempotent chunk at the OTA rate. This recovers transient stalls
  // where the receiver is still alive and expecting this same chunk.
  //
  // FW v14: do NOT do the heavy 250kbps probe here. That hops the radio
  // twice (20-50ms wall time) and isn't useful in the common case
  // (single failed chunk). The host-side OtaFlashDriver will escalate
  // to `flash_recover <idx> 1`/`2` if multiple consecutive chunks fail,
  // and *those* paths do the probe.
  uint8_t recoveryAttempts = 0;
  bool recoveryGotAck = false;
  ReceiverOtaStatusMessage recoveryAck = {};
  bool recovered = otaRecoverChunkAtCurrentRate(
    buf, totalLen, chunkIdx, &recoveryAck, &recoveryGotAck, &recoveryAttempts,
    OTA_RECOVERY_ROUNDS, OTA_RECOVERY_ATTEMPTS_PER_ROUND
  );
  otaHwRetryBursts++;
  if (recovered) {
    otaNoteProgress(chunkIdx);
    emitOtaAckCompact(
      chunkIdx,
      recoveryAck.state,
      recoveryAck.bytesReceived,
      usedAttempts + recoveryAttempts
    );
    return true;
  }

  // Still failed. Report a recoverable NACK so the host's retry loop
  // can decide whether to resend, escalate to `flash_recover <idx> 1`,
  // or eventually give up. We do NOT do the 250kbps probe here -- that's
  // explicitly a level-2 recover behavior.
  uint8_t nackState = recoveryGotAck ? recoveryAck.state : 0;
  uint8_t nackErr = recoveryGotAck ? recoveryAck.errorCode : 0;
  uint16_t nackLast = recoveryGotAck ? recoveryAck.lastChunk : 0xFFFF;
  uint32_t nackBytes = recoveryGotAck ? recoveryAck.bytesReceived : 0;
  emitOtaNackCompact(chunkIdx, ok, recoveryGotAck, nackState, nackErr,
                     nackLast, nackBytes, 0);
  return false;
}

// Handle `flash_data <chunkIdx> <hex_payload>` -- one OTA_DATA frame to
// the pinned target. Auto-retries up to OTA_PER_CHUNK_RETRIES times on
// no-ACK before reporting failure to the host.
void handleFlashDataC(const char* args) {
  if (!otaActive || otaPhase != 1) {
    Host.println(F("CV flash_data: not in OTA stream phase"));
    return;
  }
  char* endPtr = nullptr;
  unsigned long idxUl = strtoul(args, &endPtr, 10);
  if (endPtr == args || *endPtr != ' ') {
    Host.println(F("CV flash_data: hex missing"));
    return;
  }
  uint16_t chunkIdx = (uint16_t)idxUl;
  const char* hex = endPtr + 1;

  if (isSx()) {
    sxOtaHandleData(chunkIdx, hex);
    return;
  }

  uint8_t buf[32];
  // First two bytes after the type byte hold chunkIdx; we'll fill them
  // with the OtaDataMessage header below.
  uint8_t* dataDest = buf + sizeof(OtaDataMessage);
  int dataLen = parseHexBlobC(hex, dataDest,
                              sizeof(buf) - sizeof(OtaDataMessage));
  // A truncated serial line can still be valid hex. Reject it before it
  // advances the receiver's append-only write position for the whole job.
  uint32_t offset = (uint32_t)chunkIdx * OTA_MAX_CHUNK_BYTES;
  uint32_t expected = offset < otaTotalSize ? otaTotalSize - offset : 0;
  if (expected > OTA_MAX_CHUNK_BYTES) expected = OTA_MAX_CHUNK_BYTES;
  if (idxUl >= otaTotalChunks || dataLen <= 0 || (uint32_t)dataLen != expected) {
    emitOtaNackCompact(chunkIdx, false, false, 0, 0, otaLastAckedChunk, 0, 0);
    return;
  }

  OtaDataMessage* hdr = (OtaDataMessage*)buf;
  hdr->type = OTA_DATA;
  hdr->chunkIdx = chunkIdx;

  uint8_t totalLen = (uint8_t)(sizeof(OtaDataMessage) + dataLen);
  sendPreparedOtaDataFrame(chunkIdx, buf, totalLen);
}

void handleFlashData(const String& args) {
  handleFlashDataC(args.c_str());
}

// `flash_recover <idx> [<level>]` -- escalating link-recovery for a
// stuck chunk. Levels are independent; the host typically calls
// level 0 first, then 1, then 2 across host-side retries.
//
//   Level 0 (REPLAY, ~150ms wall time):
//     * Idempotent fast-ack: if idx is already <= otaLastAckedChunk we
//       have nothing to do, ack immediately from cached state.
//     * Otherwise reassert RF24 config + replay the stored frame for
//       2 rounds * 3 attempts = up to 6 sendOtaFrame calls.
//
//   Level 1 (SOFT, ~250ms wall time):
//     * softRadioRecovery() (flush_tx/rx + reapply core registers).
//     * Reassert OTA-rate config.
//     * Replay stored frame, 3 rounds * 3 attempts = up to 9 calls.
//
//   Level 2 (FULL, ~400-600ms wall time):
//     * Full radio.begin() restart + reapply config.
//     * Replay stored frame, 3 rounds * 3 attempts.
//     * If still failing, probe the receiver at 250kbps to detect
//       receiver-side OTA teardown (fatal -- host must give up).
void handleFlashRecoverC(const char* args) {
  if (!otaActive || otaPhase != 1) {
    Host.println(F("CV flash_recover: not in OTA stream phase"));
    return;
  }
  char* endPtr = nullptr;
  unsigned long idxUl = strtoul(args, &endPtr, 10);
  uint16_t chunkIdx = (uint16_t)idxUl;
  if (endPtr == args) {
    emitOtaNackCompact(chunkIdx, false, false, 0, 0, otaLastAckedChunk, 0, 0);
    return;
  }
  uint8_t level = OTA_RECOVER_LEVEL_REPLAY;
  if (*endPtr == ' ') {
    unsigned long lvl = strtoul(endPtr + 1, nullptr, 10);
    if (lvl <= OTA_RECOVER_LEVEL_FULL) level = (uint8_t)lvl;
  }

  if (isSx()) {
    sxOtaRecover(chunkIdx, level);
    return;
  }

  // Idempotent fast-ack: if the receiver has already applied this chunk
  // (we just lost the ACK on the way back to the host) re-ack immediately
  // from cached state. No radio work, no risk of triggering a fresh
  // wedge. The receiver's OTA path treats duplicate idx as a no-op.
  if (otaLastAckedChunk != 0xFFFF && chunkIdx <= otaLastAckedChunk) {
    emitOtaAckCompact(chunkIdx, /*RUNNING*/2,
                      (uint32_t)(otaLastAckedChunk + 1) *
                          (uint32_t)OTA_MAX_CHUNK_BYTES,
                      0);
    return;
  }

  // We need a stored frame matching this idx to replay. If it doesn't
  // line up, the host got out of sync (rare); report a non-fatal NACK so
  // the host's normal retry loop can resync via `flash_data`.
  if (otaLastFrameLen == 0 || otaLastFrameChunk != chunkIdx) {
    emitOtaNackCompact(chunkIdx, false, false, 0, 0, otaLastAckedChunk, 0, 0);
    return;
  }

  // Per-level pre-recovery setup.
  if (level == OTA_RECOVER_LEVEL_SOFT) {
    softRadioRecovery();
    otaReassertRadioConfig(otaWireRate(otaDataRate));
  } else if (level == OTA_RECOVER_LEVEL_FULL) {
    bool ok = otaFullRadioRestart(otaWireRate(otaDataRate));
    if (!ok) {
      // Radio chip itself is unresponsive. This is a hardware-level
      // failure -- bail out of OTA mode so the host stops trying. The
      // dongle's main loop will keep running; the operator can re-init
      // by re-flashing or power-cycling.
      emitOtaNackCompact(chunkIdx, false, false, 0, 0, otaLastAckedChunk,
                         0, 1);
      otaFinishMode("error", "err", "radio_dead");
      return;
    }
  }

  uint8_t rounds = (level == OTA_RECOVER_LEVEL_REPLAY) ? 2 : 3;
  uint8_t attemptsPerRound = OTA_RECOVERY_ATTEMPTS_PER_ROUND;
  uint8_t attempts = 0;
  bool gotAck = false;
  ReceiverOtaStatusMessage ack;
  bool recovered = otaRecoverChunkAtCurrentRate(
    otaLastFrame, otaLastFrameLen, chunkIdx, &ack, &gotAck, &attempts,
    rounds, attemptsPerRound
  );
  otaHwRetryBursts++;
  if (recovered) {
    otaNoteProgress(chunkIdx);
    emitOtaAckCompact(chunkIdx, ack.state, ack.bytesReceived, attempts);
    return;
  }

  // Level 2 only: if recovery at OTA rate failed, probe at 250kbps to
  // tell the host whether the receiver tore down OTA mode (fatal) or
  // the link is just deeply lossy (recoverable).
  bool fatal = false;
  // At 250 kbps an ordinary OTA reply also answers this probe.
  if (level == OTA_RECOVER_LEVEL_FULL && otaDataRate != 0) {
    if (otaProbeReceiverAtNormalRate(otaLastFrame, otaLastFrameLen)) {
      fatal = true;
    }
  }
  emitOtaNackCompact(
    chunkIdx,
    false,
    gotAck,
    gotAck ? ack.state : 0,
    gotAck ? ack.errorCode : 0,
    gotAck ? ack.lastChunk : otaLastAckedChunk,
    gotAck ? ack.bytesReceived : 0,
    fatal ? 1 : 0
  );
  if (fatal) {
    otaFinishMode("error", "err", "rx_dropped_ota");
  }
}

void handleFlashRecover(const String& args) {
  handleFlashRecoverC(args.c_str());
}

// `flash_ping` -- liveness probe. Emits OP <millis> <attempted> <acked>
// <retries> <last>. Doesn't touch the radio. Useful for the host to
// verify the dongle's main loop is making progress when chunk acks
// are stuck.
void handleFlashPing() {
  emitOtaPongCompact();
}

// Handle `flash_end` -- send OTA_END to the receiver, then enter the
// post-end rejoin watch.
void handleFlashEnd() {
  if (!otaActive || otaPhase != 1) {
    Host.println(F("CV flash_end: not in OTA stream phase"));
    return;
  }
  OtaEndMessage msg;
  msg.type = OTA_END;
  ReceiverOtaStatusMessage ack;
  bool gotAck = false;
  bool ok = false;

  // Same reasoning as handleFlashBegin: a single OTA_END that's lost on
  // a marginal link means the receiver never calls Update.end(true), so
  // it sits in OTA_STATE_RUNNING until its inactivity watchdog tears it
  // down -- and the new firmware is never committed. Retry until either
  // the receiver acks DONE or we exhaust attempts.
  const uint8_t END_HOST_RETRIES = 6;
  for (uint8_t attempt = 0; attempt < END_HOST_RETRIES; attempt++) {
    ok = sendOtaFrame(&msg, sizeof(msg), &ack, &gotAck);
    // The receiver reboots almost immediately after Update.end(true),
    // so on the *successful* attempt we may not get an ACK back at all
    // (it rebooted before its NRF24 could push the ACK). Treat
    // rf_ok=true as success even without an ACK; we'll confirm post-
    // reboot via serviceOtaRejoin.
    if (ok) break;
    delay(8);
  }

  StaticJsonDocument<128> e;
  e["rf_ok"] = ok;
  e["got_ack"] = gotAck;
  if (gotAck) {
    e["state"] = ack.state;
    e["err"] = ack.errorCode;
  }
  emitOtaEvent("end_sent", e);

  // Hop the radio back to 250kbps for the rejoin window. The receiver
  // is mid-reboot at this point and will come back at 250kbps.
  delay(20);
  if (!isSx()) radio.setDataRate(RF24_250KBPS);

  otaPhase = 2;
  otaRejoinStartedMs = millis();
}

void abortOtaSession(const char* phase, const char* err) {
  OtaAbortMessage msg;
  msg.type = OTA_ABORT;
  ReceiverOtaStatusMessage ack;
  bool gotAck = false;
  if (otaPhase == 1) {
    sendOtaFrame(&msg, sizeof(msg), &ack, &gotAck);
  }
  otaFinishMode(phase, "err", err);
}

void handleFlashAbort() {
  if (!otaActive) {
    Host.println(F("CV flash_abort: not in OTA"));
    return;
  }
  // Best-effort: tell the receiver to tear down. It might already be
  // unreachable (e.g. mid-reboot), in which case we still finish on
  // our side so the dongle resumes normal operation.
  abortOtaSession("aborted", nullptr);
}

void serviceOtaProgressTimeout() {
  if (otaActive && otaPhase == 1 &&
      (uint32_t)(millis() - otaProgressMs) >= OTA_PROGRESS_TIMEOUT_MS) {
    abortOtaSession("error", "stream_timeout");
  }
}

// Host-requested soft reboot. The operator triggers this from the UI
// (Settings → Dongle → "Reboot dongle") when the dongle needs a clean
// restart without unplugging the USB cable or reflashing -- e.g. to clear
// transient radio state or recover a wedged-but-not-watchdog-tripped link.
// We ack first so the host log shows the command landed, flush the USB-CDC
// TX FIFO so that ack actually leaves before the USB device tears down,
// then give the host a beat to read it before esp_restart() drops the
// link. This mirrors the watchdog's soft-reset path (trigger_panic=false):
// the device comes back on the same /dev/tty.usbmodem* within ~2s, the
// bridge's auto-reconnect re-attaches, and the daemon re-runs msync /
// receiver sync exactly as it does after a WDT reboot or a replug.
void handleReboot() {
  Host.println(F("C+ reboot"));
  Host.flush();
  delay(50);
  esp_restart();
}

// `vsw <arm|start|manual> <0|1> <token>` (v60). The new state goes out in
// gpio_status first, then {"type":"vsw","t":<token>,"ok":...,"err":...}. Every
// client gets the reply; the token tells the sender it is theirs.
void handleVirtualSwitch(const String& args) {
  char name[8] = "", token[25] = "";
  int value = -1;
  const char* err = nullptr;
  const int n = sscanf(args.c_str(), "%7s %d %24s", name, &value, token);
  const uint8_t sw = vswitchByName(name);
  if (!dcfg.switchlessBase) {
    err = "This base has its own switches.";
  } else if (n < 2 || !sw || (value != 0 && value != 1)) {
    err = "Invalid virtual switch.";
  } else {
    const uint32_t hubClient = omni_hub::activeClient();
    const bool usb = hubClient == 0;
    err = vswitches.set(sw, value == 1, usb ? VSW_CLIENT_USB : hubClient,
                        usb || !omni_hub::defaultPassword());
    if (err == nullptr) checkGpioStatus();
  }
  if (err != nullptr) cmdResult = CMD_REJECTED;
  JsonDocument d;
  d["type"] = "vsw";
  d["t"] = token;
  d["ok"] = err == nullptr;
  if (err != nullptr) d["err"] = err;
  serializeJson(d, Host);
  Host.write('\n');
}

// Turns the virtual switches off when the device that set them is gone.
static void serviceVirtualSwitches() {
  if (!dcfg.switchlessBase) return;
  const uint32_t owner = vswitches.owner();
  if (dcfg.hubMode) omni_hub::watchClient(owner);
  if (owner == 0) return;
  const bool alive = owner == VSW_CLIENT_USB ? Host.usbActive()
                                             : omni_hub::clientAlive(owner, VSW_LEASE_MS);
  if (!alive && vswitches.clear()) {
    Host.println(F("WARN: virtual switches off, the controlling device disconnected"));
  }
}

// Hub WiFi settings. Replies are a single `wifi_cfg` JSON line; the stored
// password is only ever described (pass_set / pass_default), never echoed.
//   wifi_get
//   wifi_set {"ssid":"...","pass":"...","txpower":8.5}   (any key may be omitted;
//                                          txpower is the AP transmit power in
//                                          dBm, applied at once and stored)
//   wifi_reset                              (back to the built-in defaults)
void reportWifiConfig(bool ok, const char* err) {
  StaticJsonDocument<384> d;
  omni_hub::wifiDescribe(d);
  d["ok"] = ok;
  if (err != nullptr) d["err"] = err;
  serializeJson(d, Host);
  Host.write('\n');
}

// Instantaneous diagnostic, independent of the role latched at boot. An
// open or unterminated chain and the 200k promoter can all clip the ADC.
static const char* boardSenseHint(int raw) {
  if (raw >= 0 && raw <= END_CAP_ADC_MAX) return "grounded";
  if (raw >= DONGLE_SENSE_ADC_MIN && raw <= 8191) return "open_or_promoter";
  return "unknown";
}

// Retain the exact boot reading even when the host connects much later.
// One fresh sample per report avoids the delays in the boot averaging loop.
// Neither value establishes switch presence or changes the boot role.
static void addBoardSense(JsonDocument& doc) {
  const int raw = analogRead(BOARD_CT_PIN);
  doc["switchless_base"] = dcfg.switchlessBase;
  doc["bcadc_boot"] = dcfg.boardCountAdcBoot;
  doc["bcadc"] = raw;
  doc["board_sense_hint"] = boardSenseHint(raw);
}

// Diagnostic: one fresh read of the base expansion board's input register.
// bits[i] is input index i (1 = high / switch closed).
void reportHostInputs() {
  uint8_t raw = readHostInputs();
  char bits[9];
  for (uint8_t i = 0; i < 8; i++) bits[i] = ((raw >> i) & 1) ? '1' : '0';
  bits[8] = '\0';
  StaticJsonDocument<160> d;
  d["type"]   = "host_inputs";
  addBoardSense(d);
  d["raw"]    = raw;
  d["bits"]   = bits;
  d["arm"]    = (raw >> dcfg.armInputIndex) & 1;
  d["start"]  = (raw >> dcfg.startInputIndex) & 1;
  d["manual"] = (raw >> dcfg.manualInputIndex) & 1;
  serializeJson(d, Host);
  Host.write('\n');
}

void handleWifiSet(const String& args) {
  StaticJsonDocument<256> in;
  if (deserializeJson(in, args) != DeserializationError::Ok || !in.is<JsonObject>()) {
    reportWifiConfig(false, "expected {\"ssid\":\"...\",\"pass\":\"...\"}");
    return;
  }
  const char* ssid = in["ssid"] | (const char*)nullptr;
  const char* pass = in["pass"] | (const char*)nullptr;
  bool hasTxPower = in.containsKey("txpower");
  float txPower = hasTxPower ? in["txpower"].as<float>() : NAN;
  if (ssid == nullptr && pass == nullptr && !hasTxPower) {
    reportWifiConfig(false, "nothing to set");
    return;
  }
  const char* err = nullptr;
  bool ok = omni_hub::wifiSet(ssid, pass, &err, txPower);
  reportWifiConfig(ok, err);
}

// T27 broadcast control. `bcast <op> <showId> <at>` is handled at once (not
// queued): the frame goes to broadcastAddress() without auto-ACK, 5 times
// 3ms apart, then once more ~100ms later from loop(). Receivers apply a
// given seq once. Delivery is confirmed per receiver from the status flags
// (T12); the host follows up with unicast for receivers that didn't change.
#define BCAST_BURST_COUNT     5
#define BCAST_BURST_GAP_US    3000
#define BCAST_LATE_REPEAT_MS  100
static uint8_t bcastSeq = 0;
static BroadcastControlMessage bcastPending;
static uint32_t bcastRepeatDueMs = 0;   // 0 = none

static void sendBroadcastFrame(const BroadcastControlMessage& m) {
  if (isSx()) { sxBroadcast(&m, sizeof(m)); return; }
  radioEnterTx();
  radio.openWritingPipe(broadcastAddress());
  radio.write(&m, sizeof(m), true);   // multicast: NO_ACK bit set
}

bool sendBroadcastControl(uint8_t op, uint16_t showId, uint64_t at) {
  if (op < 1 || op > 4) return false;
  if (op == 1) {   // STOP
    rf433Cancel();
    // A targeted STOP can be confirmed by status without a later unicast
    // STOP. Discard queued changes and retries that could reactivate it.
    if (showId == 0) {
      scrubQueueForNodeTypes(SCRUB_ALL_NODES, SCRUB_ON_STOP);
    } else {
      for (uint8_t i = 0; i < numReceivers; ++i) {
        const ReceiverInfo& r = receivers[i];
        if (r.showId != showId) continue;
        scrubQueueForNodeTypes(r.nodeID, (r.stateFlags & STATE_FLAG_DMX) ? SCRUB_ON_STOP :
                               (TYPE_BIT(CTRL_LOAD) | TYPE_BIT(CTRL_SET)));
      }
    }
  }
  BroadcastControlMessage m;
  m.type = BCAST_CONTROL;
  m.op = op;
  // Start from a random seq after boot so the first broadcast can't repeat
  // the last one before a reboot (receivers also expire seqs after 2s, T1).
  static bool bcastSeqSeeded = false;
  if (!bcastSeqSeeded) { bcastSeq = (uint8_t)esp_random(); bcastSeqSeeded = true; }
  m.seq = ++bcastSeq;
  m.showId = showId;
  m.at = at;
  for (uint8_t i = 0; i < BCAST_BURST_COUNT; i++) {
    if (i > 0) delayMicroseconds(BCAST_BURST_GAP_US);
    sendBroadcastFrame(m);
  }
  bcastPending = m;
  uint32_t due = millis() + BCAST_LATE_REPEAT_MS;
  bcastRepeatDueMs = due ? due : 1;
  return true;
}

void serviceBroadcastRepeat() {
  if (bcastRepeatDueMs == 0 || (int32_t)(millis() - bcastRepeatDueMs) < 0) return;
  bcastRepeatDueMs = 0;
  sendBroadcastFrame(bcastPending);
}

// v45 (T13): staged RF switch. `rfswitch <gen> <ch> <prof> <delayMs>`
// broadcasts RF_SWITCH about every RF_SWITCH_REPEAT_MS, each copy carrying
// the time left, so receivers that staged <gen> (rxcfg ... sgen/sch/sprof)
// switch together. At the deadline the base moves too, saves the new link
// config and reports {"type":"rf_switch"}. Receivers that don't hear the
// base on the new settings within RF_SWITCH_PROBATION_MS go back; the host
// can then return everyone by staging and switching to the old settings.
#define RF_SWITCH_REPEAT_MS 120
static bool     rfSwitchActive = false;
static uint32_t rfSwitchAtMs = 0, rfSwitchNextTxMs = 0;
static RfSwitchMessage rfSwitchMsg;

static bool startRfSwitch(uint8_t gen, uint8_t ch, uint8_t prof, uint16_t delayMs) {
  if (!isSx() || gen == RF_STAGE_CLEAR || ch > 125 || prof >= omni_sx::PROFILE_COUNT) return false;
  if (delayMs < RF_SWITCH_MIN_DELAY_MS || delayMs > RF_SWITCH_MAX_DELAY_MS) return false;
  rfSwitchMsg.type = RF_SWITCH;
  rfSwitchMsg.gen = gen;
  rfSwitchMsg.channel = ch;
  rfSwitchMsg.profile = prof;
  rfSwitchAtMs = millis() + delayMs;
  rfSwitchNextTxMs = millis();
  rfSwitchActive = true;
  return true;
}

static void emitRfSwitch(const char* phase) {
  JsonDocument d;
  d["type"] = "rf_switch";
  d["phase"] = phase;
  d["gen"] = rfSwitchMsg.gen;
  d["ch"] = rfSwitchMsg.channel;
  d["sxp"] = rfSwitchMsg.profile;
  serializeJson(d, Host);
  Host.write('\n');
}

void serviceRfSwitchBroadcast() {
  if (!rfSwitchActive) return;
  uint32_t now = millis();
  int32_t left = (int32_t)(rfSwitchAtMs - now);
  if (left <= 0) {
    rfSwitchActive = false;
    rfChannel = rfSwitchMsg.channel;
    sxProfileNow = rfSwitchMsg.profile;
    applyRfConfig();
    saveLinkConfigToNvs();
    if (dcfg.hubMode) noteHubNrfChannel();
    emitRfSwitch("done");
    return;
  }
  if ((int32_t)(now - rfSwitchNextTxMs) < 0) return;
  rfSwitchNextTxMs = now + RF_SWITCH_REPEAT_MS;
  // Don't send a copy so late that a receiver would schedule past the base.
  if (left < 20) return;
  rfSwitchMsg.delayMs = (uint16_t)left;
  sxBroadcast(&rfSwitchMsg, sizeof(rfSwitchMsg));
}

static uint8_t dmxCommandType(const String& command) {
  if (command == "dmxbegin")  return DMX_LOAD_BEGIN;
  if (command == "dmxdata")   return DMX_LOAD_DATA;
  if (command == "dmxcommit") return DMX_LOAD_COMMIT;
  if (command == "dmxset")    return DMX_SET;
  if (command == "dmxrdm")    return DMX_RDM;
  return 0;
}

static bool parseDmxRdm(const char* args, uint8_t id, DmxRdmMessage& msg) {
  uint32_t op, index, value, offset;
  if (!nextDecimal(args, RDM_RECHECK, op) || !op || !nextDecimal(args, 63, index)) return false;
  const char* end = strchr(args, ' ');
  if (!end || (end - args != 1 && end - args != 12)) return false;
  char uid[13] = {};
  memcpy(uid, args, end - args);
  args = end;
  if (!dmxParseUid(uid, msg.uid) || !nextDecimal(args, UINT16_MAX, value) ||
      !nextDecimal(args, 32, offset) || *args) return false;
  if (op == RDM_TEXT && !(value <= 1 || (value >= 257 && value <= 511))) return false;
  if (op == RDM_SET_ADDRESS || op == RDM_SET_MODE || op == RDM_IDENTIFY) {
    // An address, mode or identify command always targets one fixture.
    const uint8_t zero[6] = {}, broadcast[4] = {0xff, 0xff, 0xff, 0xff};
    if (!memcmp(msg.uid, zero, 6) || !memcmp(msg.uid + 2, broadcast, 4)) return false;
    if (op == RDM_SET_ADDRESS && (!value || value > 512)) return false;
    if (op == RDM_SET_MODE && (!value || value > 255)) return false;
    if (op == RDM_IDENTIFY && value > 30) return false;
  }
  msg.type = DMX_RDM;
  msg.id = id;
  msg.op = op;
  msg.index = index;
  msg.value = value;
  msg.offset = offset;
  msg.reserved = 0;
  return true;
}

// Build one complete frame before claiming a slot. No splitting or partial
// acceptance, even when the host is sending a full window of pieces.
static bool parseDmxFrame(uint8_t type, const char* args, uint8_t id, uint8_t* out, uint8_t& len) {
  const uint8_t piece = isSx() ? DMX_PIECE_SX : DMX_PIECE_NRF;
  uint32_t show, gen, size, crc, flags, seq;
  switch (type) {
    case DMX_LOAD_BEGIN: {
      if (!nextDecimal(args, 16383, show) || !show ||
          !nextDecimal(args, UINT16_MAX, gen) || !gen ||
          !nextDecimal(args, DMX_SHOW_MAX_BYTES, size) || size < 10 ||
          !nextDecimal(args, UINT32_MAX, crc) ||
          !nextDecimal(args, 0, flags) || *args) return false;
      DmxLoadBeginMessage m = {type, DMX_SHOW_FORMAT, (uint16_t)gen, (uint16_t)show,
                               size, crc, piece, 0, 0};
      len = sizeof(m);
      memcpy(out, &m, len);
      return true;
    }
    case DMX_LOAD_DATA: {
      if (!nextDecimal(args, UINT16_MAX, gen) || !gen ||
          !nextDecimal(args, (DMX_SHOW_MAX_BYTES - 1) / piece, seq)) return false;
      DmxLoadDataMessage m = {type, (uint8_t)gen, (uint16_t)seq};
      uint8_t n;
      if (!dmxParseHex(args, out + sizeof(m), piece, n)) return false;
      memcpy(out, &m, sizeof(m));
      len = sizeof(m) + n;
      return true;
    }
    case DMX_LOAD_COMMIT: {
      if (!nextDecimal(args, UINT16_MAX, gen) || !gen ||
          !nextDecimal(args, UINT32_MAX, crc) || *args) return false;
      DmxLoadCommitMessage m = {type, 0, (uint16_t)gen, crc};
      len = sizeof(m);
      memcpy(out, &m, len);
      return true;
    }
    case DMX_SET:
      return dmxParseSet(args, isSx() ? DMX_SET_MAX_SX : DMX_SET_MAX_NRF, id, out, len);
    case DMX_RDM: {
      DmxRdmMessage m;
      if (!parseDmxRdm(args, id, m)) return false;
      len = sizeof(m);
      memcpy(out, &m, len);
      return true;
    }
    default: return false;
  }
}

static bool nodeHasQueuedReset(uint16_t nodeID) {
  for (int k = 0; k < cmdQueueCount; ++k) {
    const QueuedCommand& q = commandBuffer[(cmdQueueHead + k) % MAX_COMMANDS_IN_QUEUE];
    if (q.targetNodeID == nodeID &&
        (q.messageType == GENERIC_RESET || q.messageType == RESET_DVC)) return true;
  }
  return false;
}

static void queueDmxCommand(uint8_t type, const String& command, const String& ident,
                            const char* args) {
  ReceiverInfo* r = getReceiverByIdent(ident, false);
  if (!r || !r->nodeID || !(r->stateFlags & STATE_FLAG_DMX)) {
    cmdResult = CMD_REJECTED;
    Host.print(F("CV NODMX ")); Host.println(ident);
    return;
  }
  uint8_t frame[SX_MAX_PAYLOAD], len;
  uint8_t& nextId = type == DMX_SET ? r->dmx.nextSetId : r->dmx.nextRdmId;
  if (!parseDmxFrame(type, args, nextId, frame, len)) {
    cmdResult = CMD_REJECTED;
    Host.print(F("CV ")); Host.println(command);
    return;
  }
  QueuedCommand cmd = {};
  cmd.targetNodeID = r->nodeID;
  cmd.messageType = (MessageType)type;
  cmd.repeat_count = 3;
  if ((type == DMX_SET && nodeHasQueuedReset(r->nodeID)) || !reserveDmxSlot(cmd, frame, len)) {
    cmdResult = CMD_DROPPED;
    return;
  }
  if (type == DMX_SET || type == DMX_RDM) ++nextId;
  cmd.seq = pendingSeq;
  pendingSeq = 0;
  if (isPriorityType(type)) enqueuePriorityCommand(cmd);
  else enqueueCommand(cmd);
}

void processSerialCommandBody(String inStr) {
  inStr.trim();
  if (inStr.length() == 0) return;

  if (inStr.startsWith("{")) { parseLedJSON(inStr); return; }

  // Bare-word commands (no args) — handled before the space-required parser
  // so manual serial testing of e.g. `scan` doesn't require a trailing arg.
  if (inStr == "scan")        { runRadioScan(10, 0, 125); return; }
  if (inStr == "flash_end")   { handleFlashEnd();         return; }
  if (inStr == "flash_abort") { handleFlashAbort();       return; }
  if (inStr == "flash_ping")  { handleFlashPing();        return; }
  if (inStr == "reboot" || inStr == "restart") { handleReboot(); return; }
  if (inStr == "host_inputs") { reportHostInputs(); return; }
  if (inStr == "433stop")     { rf433Cancel(); return; }
  if (inStr == "wifi_get")    { reportWifiConfig(true, nullptr); return; }
  if (inStr == "wifi_reset")  { omni_hub::wifiReset(); reportWifiConfig(true, nullptr); return; }

  int firstSpace = inStr.indexOf(' ');
  if (firstSpace < 0) {
    cmdResult = CMD_REJECTED;
    if (dmxCommandType(inStr)) { Host.print(F("CV ")); Host.println(inStr); }
    else Host.println(F("C?NFS"));
    return;
  }
  String cmdStr = inStr.substring(0, firstSpace);
  String args = inStr.substring(firstSpace + 1);

  uint8_t dmxType = dmxCommandType(cmdStr);
  if (dmxType) {
    args.trim();
    int space = args.indexOf(' ');
    if (space <= 0) {
      cmdResult = CMD_REJECTED;
      Host.print(F("CV ")); Host.println(cmdStr);
      return;
    }
    queueDmxCommand(dmxType, cmdStr, args.substring(0, space), args.c_str() + space + 1);
    return;
  }

  if (cmdStr == "wifi_set") { handleWifiSet(args); return; }
  if (cmdStr == "vsw")      { handleVirtualSwitch(args); return; }

  // OTA flash mode commands. The bare-word forms (flash_end, flash_abort)
  // are dispatched up above before the space-split. flash_begin /
  // flash_data both have their own grammar (not the standard
  // `cmd IDENT params` shape) so they bypass the receiver lookup below.
  if (cmdStr == "flash_begin") { handleFlashBegin(args); return; }
  if (cmdStr == "flash_data")  { handleFlashData(args);  return; }
  if (cmdStr == "flash_recover") { handleFlashRecover(args); return; }

  if (cmdStr == "bcast") {
    // bcast <op> <showId> <at>
    if (otaActive) { cmdResult = CMD_REJECTED; Host.println(F("CV BUSY OTA")); return; }
    unsigned op = 0, showId = 0;
    unsigned long long at = 0;
    if (sscanf(args.c_str(), "%u %u %llu", &op, &showId, &at) < 2 ||
        !sendBroadcastControl((uint8_t)op, (uint16_t)showId, (uint64_t)at)) {
      cmdResult = CMD_REJECTED;
      Host.println(F("CV bcast"));
    }
    return;
  }

  if (cmdStr == "rfswitch") {
    // rfswitch <gen> <ch> <prof> <delayMs>   |   rfswitch cancel
    if (otaActive) { cmdResult = CMD_REJECTED; Host.println(F("CV BUSY OTA")); return; }
    if (args == "cancel") {
      if (rfSwitchActive) { rfSwitchActive = false; emitRfSwitch("cancelled"); }
      return;
    }
    unsigned gen = 0, ch = 0, prof = 0, delayMs = 0;
    if (rfSwitchActive || sscanf(args.c_str(), "%u %u %u %u", &gen, &ch, &prof, &delayMs) != 4 ||
        gen > 255 || delayMs > 65535 ||
        !startRfSwitch((uint8_t)gen, (uint8_t)ch, (uint8_t)prof, (uint16_t)delayMs)) {
      cmdResult = CMD_REJECTED;
      Host.println(F("CV rfswitch"));
      return;
    }
    emitRfSwitch("started");
    return;
  }

  if (cmdStr == "433fire") {
    if (dcfg.switchlessBase) {
      cmdResult = CMD_REJECTED;
      Host.println(F("CV 433 unavailable without promoter"));
      return;
    }
    if (isValidMessage(args)) {
      String binaryString = parseBinaryString(args);
      int repetitions = parseRepetitions(args);
      uint64_t bits;
      uint8_t nbits;
      if (!rf433Parse(binaryString.c_str(), &bits, &nbits)) {
        cmdResult = CMD_REJECTED; Host.println(F("CV 433"));
        return;
      }
      if (debugMode > 0) {
        Host.print(F("Processing 433MHz: ")); Host.print(binaryString);
        Host.print(F(" x")); Host.println(repetitions);
      }
      if (repetitions > 0) {
        rf433Enqueue(bits, nbits, repetitions > 255 ? 255 : (uint8_t)repetitions, pendingSeq);
        pendingSeq = 0;   // answered when the last repeat is out
      }
      if (debugMode > 0) Host.println(F("C+ 433"));
    } else {
      cmdResult = CMD_REJECTED; Host.println(F("CV 433"));
    }
    return;
  }

  // RF spectrum scan. No ident, optional whitespace-separated args:
  //   scan                       → 10 passes, full 0..125
  //   scan <passes>              → custom passes, full 0..125
  //   scan <passes> <s> <e>      → custom passes + channel range
  // Always emits a `scan_result` JSON line; the host parses + persists it.
  if (cmdStr == "scan") {
    uint16_t passes  = 10;
    uint8_t  chStart = 0;
    uint8_t  chEnd   = 125;
    // `args` is everything after "scan ". When invoked as bare "scan", the
    // outer parser already returned C?NFS at firstSpace<0, so here we
    // always have at least one token.
    int sp1 = args.indexOf(' ');
    String t1 = (sp1 < 0) ? args : args.substring(0, sp1);
    if (t1.length() > 0) {
      long v = t1.toInt();
      if (v > 0) passes = (uint16_t)v;
    }
    if (sp1 > 0) {
      String rest = args.substring(sp1 + 1);
      int sp2 = rest.indexOf(' ');
      if (sp2 > 0) {
        chStart = (uint8_t)constrain(rest.substring(0, sp2).toInt(), 0, 125);
        chEnd   = (uint8_t)constrain(rest.substring(sp2 + 1).toInt(), 0, 125);
      }
    }
    runRadioScan(passes, chStart, chEnd);
    return;
  }

  // v47: RF trace level (see traceExchange).
  if (cmdStr == "trace") {
    long lv = args.toInt();
    if (lv < 0 || lv > 2 || (lv == 0 && args != "0")) {
      cmdResult = CMD_REJECTED; Host.println(F("CV trace"));
      return;
    }
    setTraceLevel((uint8_t)lv);
    Host.print(F("C+ trace ")); Host.println(traceLevelG);
    return;
  }

  int secondSpace = args.indexOf(' ');
  // `msync` and `forget` are single-arg commands; `rxcfg` is single-arg
  // when invoked as a pure fetch (no key/value tail). Everything else
  // requires `IDENT <params...>`.
  if (secondSpace < 0 && cmdStr != "msync" && cmdStr != "forget" && cmdStr != "rxcfg") {
    cmdResult = CMD_REJECTED; Host.println(F("C?NSS")); return;
  }

  String ident = (secondSpace > 0) ? args.substring(0, secondSpace) : args;
  String paramsStr = (secondSpace > 0) ? args.substring(secondSpace + 1) : "";

  if (cmdStr == "msync") {
    uint64_t ts = atoll(paramsStr.c_str());
    tsOffset = ts - millis();
    clockEpoch++;
    Host.println(F("C+ msync"));
    return;
  }

  // forget IDENT — host-driven removal of a receiver from the poll table.
  // Used after the user disables/deletes the receiver in the DB-backed UI.
  // We don't bounce the radio or the queue; if there's a pending command for
  // this ident in the queue, dispatchOneCommand will simply not find the
  // receiver and report no-route.
  if (cmdStr == "forget") {
    if (ident.length() == 0) { cmdResult = CMD_REJECTED; Host.println(F("CV forget")); return; }
    if (removeReceiverByIdent(ident)) {
      Host.print(F("C+ forget ")); Host.println(ident);
    } else {
      Host.print(F("CV forget RNF ")); Host.println(ident);
    }
    return;
  }

  ReceiverInfo* rinfo = getReceiverByIdent(ident, true);
  if (!rinfo) { cmdResult = CMD_REJECTED; Host.println(F("CV RNE")); return; }
  if ((rinfo->stateFlags & STATE_FLAG_DMX) && (cmdStr == "fire" || cmdStr == "startload" ||
      cmdStr == "showload" || cmdStr == "showloadn" || cmdStr == "beatflash")) {
    cmdResult = CMD_REJECTED;
    Host.print(F("CV NOCUE ")); Host.println(ident);
    return;
  }

  // Drop the previous "if nodeID==0 then targetNodeID=1" footgun. If we don't
  // know the receiver's nodeID yet (haven't heard from it), we can't address
  // it. Tell the operator clearly instead of misfiring on N1.
  if (rinfo->nodeID == 0) {
    cmdResult = CMD_REJECTED; Host.print(F("CV NID0 ")); Host.println(ident);
    return;
  }
  uint16_t targetNodeID = rinfo->nodeID;

  QueuedCommand qc = {0};
  qc.targetNodeID = targetNodeID;
  qc.repeat_count = 1;

  if (cmdStr == "fire") {
    qc.messageType = MANUAL_FIRE;
    if (!parseManualPosition(paramsStr.c_str(), qc)) {
      cmdResult = CMD_REJECTED; Host.println(F("CV fire")); return;
    }
  } else if (cmdStr == "sync") {
    qc.messageType = CLOCK_SYNC;
    // An explicit sync (registration, retry_receiver) ends any poll backoff
    // so the operator can force an immediate retry (T08).
    rinfo->pollMisses = 0;
    rinfo->skipRounds = 0;
    int lastSpace = paramsStr.lastIndexOf(' ');
    if (lastSpace > 0) {
      qc.sync_timestamp = atoll(paramsStr.substring(0, lastSpace).c_str());
      int rep = paramsStr.substring(lastSpace + 1).toInt();
      qc.repeat_count = rep > 0 ? rep : 1;
    } else {
      qc.sync_timestamp = atoll(paramsStr.c_str());
    }
  } else if (cmdStr == "startload") {
    qc.messageType = START_LOAD;
    // Grammar is exactly `startload IDENT <numTargets> <showId>` — no repeat
    // suffix. Do NOT apply the trailing-token repeat heuristic here: a showId
    // of 1..10 would be mistaken for a repeat count, dropping the last param
    // and rejecting the command (CV startload). That leaves the receiver with
    // currentShowId==0 even though cues still load (cyan LED, showId 0).
    int spaceIdx = paramsStr.indexOf(' ');
    if (spaceIdx < 0) { cmdResult = CMD_REJECTED; Host.println(F("CV startload")); return; }
    qc.startload_numTargets = paramsStr.substring(0, spaceIdx).toInt();
    qc.startload_showId = paramsStr.substring(spaceIdx + 1).toInt();
  } else if (cmdStr == "showload") {
    qc.messageType = SHOW_LOAD;
    if (!parseShowLoad(paramsStr.c_str(), qc)) {
      cmdResult = CMD_REJECTED; Host.println(F("CV showload")); return;
    }
  } else if (cmdStr == "showloadn") {
    if (!parseShowLoadN(paramsStr, qc)) { cmdResult = CMD_REJECTED; Host.println(F("CV showloadn")); return; }
  } else if (cmdStr == "ctrlbegin" || cmdStr == "ctrldata" || cmdStr == "ctrlset") {
    if ((rinfo->stateFlags & STATE_FLAG_DMX) || !(rinfo->caps2 & RX_CAP2_CONTROL)) {
      cmdResult = CMD_REJECTED; Host.print(F("CV NOCTRL ")); Host.println(ident);
      return;
    }
    const char* params = paramsStr.c_str();
    bool parsed = cmdStr == "ctrlbegin" ? parseCtrlBegin(params, qc)
                : cmdStr == "ctrldata"  ? parseCtrlData(params, qc)
                                        : parseCtrlSet(params, qc);
    if (!parsed) {
      cmdResult = CMD_REJECTED; Host.print(F("CV ")); Host.println(cmdStr);
      return;
    }
  } else if (cmdStr == "showstart") {
    qc.messageType = SHOW_START;
    int lastSpace = paramsStr.lastIndexOf(' ');
    String mainParams = paramsStr;
    if (lastSpace > 0) {
      mainParams = paramsStr.substring(0, lastSpace);
      int rep = paramsStr.substring(lastSpace + 1).toInt();
      qc.repeat_count = rep > 0 ? rep : 1;
    }
    uint64_t ts_param = 0;
    int int_tokens[2] = {0, 0};
    int currentIdx = 0;
    for (uint8_t i = 0; i < 3; i++) {
      int sp = mainParams.indexOf(' ', currentIdx);
      if (sp < 0) sp = mainParams.length();
      String valStr = mainParams.substring(currentIdx, sp);
      if (i == 0) ts_param = atoll(valStr.c_str());
      else        int_tokens[i - 1] = atoi(valStr.c_str());
      currentIdx = sp + 1;
      if (currentIdx >= (int)mainParams.length() && i < 2) break;
    }
    qc.showstart_targetStartTime = ts_param;
    qc.showstart_numTargetsToFire = int_tokens[0];
    qc.showstart_showId = int_tokens[1];
  } else if (cmdStr == "beatflash") {
    // beatflash IDENT <showId> <firstMs> <intervalMs> <count> <repeat>
    unsigned showId = 0, intervalMs = 0, count = 0, rep = 0;
    unsigned long firstMs = 0;
    if (sscanf(paramsStr.c_str(), "%u %lu %u %u %u", &showId, &firstMs, &intervalMs, &count, &rep) < 4 ||
        showId > 0xFFFF || intervalMs > 0xFFFF || count > 0xFF) {
      cmdResult = CMD_REJECTED; Host.println(F("CV beatflash"));
      return;
    }
    qc.messageType = BEAT_FLASH;
    qc.beat_showId = (uint16_t)showId;
    qc.beat_firstMs = (uint32_t)firstMs;
    qc.beat_intervalMs = (uint16_t)intervalMs;
    qc.beat_count = (uint8_t)count;
    qc.repeat_count = rep > 0 ? (uint8_t)(rep > 10 ? 10 : rep) : 1;
  } else if (cmdStr == "rxcfg") {
    // FW v16: receiver config query/set. Grammar:
    //   rxcfg IDENT                  (pure fetch)
    //   rxcfg IDENT fd <ms>          (set fire_duration_ms + fetch)
    //   rxcfg IDENT txp <dBm>        (v44: set TX power, dBm at the chip)
    //   rxcfg IDENT rxg <0..31>      (v44: set the RX gain byte)
    // Keys combine: `rxcfg IDENT txp -10 rxg 16`. The receiver clamps power
    // to what its radio allows and reports the applied values.
    // Future writable knobs add new tokens after the ident, each as
    // `<key> <value>`. Unknown tokens are rejected so a typoed key
    // doesn't silently no-op (looking like a successful set on the host
    // side without anything actually changing on the receiver).
    qc.messageType = RECEIVER_CONFIG_QUERY;
    qc.cfg_flags = 0;
    qc.cfg_fire_duration_ms = 0;
    qc.cfg_stage_gen = RF_STAGE_CLEAR;
    qc.cfg_stage_ch = 0;
    qc.cfg_stage_prof = 0;
    uint8_t stageSeen = 0;
    String rest = paramsStr;
    rest.trim();
    while (rest.length() > 0) {
      int sp = rest.indexOf(' ');
      String key = (sp > 0) ? rest.substring(0, sp) : rest;
      if (sp <= 0) {
        cmdResult = CMD_REJECTED; Host.print(F("CV rxcfg missing value for ")); Host.println(key);
        return;
      }
      String afterKey = rest.substring(sp + 1);
      afterKey.trim();
      int sp2 = afterKey.indexOf(' ');
      String val = (sp2 > 0) ? afterKey.substring(0, sp2) : afterKey;
      String tail = (sp2 > 0) ? afterKey.substring(sp2 + 1) : String("");
      tail.trim();
      if (key == "fd") {
        long fdv = val.toInt();
        if (fdv <= 0 || fdv > 65535) {
          cmdResult = CMD_REJECTED; Host.print(F("CV rxcfg fd out-of-range ")); Host.println(val);
          return;
        }
        qc.cfg_flags |= CFG_FLAG_SET_FIRE_DURATION;
        qc.cfg_fire_duration_ms = (uint16_t)fdv;
      } else if (key == "txp") {
        long v = val.toInt();
        if ((v == 0 && val != "0") || v < -50 || v > 50) {
          cmdResult = CMD_REJECTED; Host.print(F("CV rxcfg txp out-of-range ")); Host.println(val);
          return;
        }
        qc.cfg_flags |= CFG_FLAG_SET_TX_POWER;
        qc.cfg_tx_power_dbm = (int8_t)v;
      } else if (key == "rxg") {
        long v = val.toInt();
        if ((v == 0 && val != "0") || v < 0 || v > (RF_RXG_GAIN_MASK | RF_RXG_BOOST)) {
          cmdResult = CMD_REJECTED; Host.print(F("CV rxcfg rxg out-of-range ")); Host.println(val);
          return;
        }
        qc.cfg_flags |= CFG_FLAG_SET_RX_GAIN;
        qc.cfg_rx_gain = (uint8_t)v;
      } else if (key == "pcap") {
        // v45: SX1280 regional power cap, dBm at the chip. The receiver
        // clamps it to its hardware limit and reports what it applied.
        long v = val.toInt();
        if ((v == 0 && val != "0") || v < -50 || v > 50) {
          cmdResult = CMD_REJECTED; Host.print(F("CV rxcfg pcap out-of-range ")); Host.println(val);
          return;
        }
        qc.cfg_flags |= CFG_FLAG_SET_POWER_CAP;
        qc.cfg_power_cap_dbm = (int8_t)v;
      } else if (key == "sgen" || key == "sch" || key == "sprof") {
        // v45 (T13): staged RF config. sgen 255 drops a staged config; any
        // other sgen needs sch and sprof too (checked after the loop).
        long v = val.toInt();
        long hi = (key == "sch") ? 125 : (key == "sprof") ? (long)omni_sx::PROFILE_COUNT - 1 : 255;
        if ((v == 0 && val != "0") || v < 0 || v > hi) {
          cmdResult = CMD_REJECTED; Host.print(F("CV rxcfg ")); Host.print(key);
          Host.print(F(" out-of-range ")); Host.println(val);
          return;
        }
        if (key == "sgen") { qc.cfg_flags |= CFG_FLAG_STAGE_RF; qc.cfg_stage_gen = (uint8_t)v; stageSeen |= 1; }
        else if (key == "sch") { qc.cfg_stage_ch = (uint8_t)v; stageSeen |= 2; }
        else { qc.cfg_stage_prof = (uint8_t)v; stageSeen |= 4; }
      } else {
        cmdResult = CMD_REJECTED; Host.print(F("CV rxcfg unknown key ")); Host.println(key);
        return;
      }
      rest = tail;
    }
    if ((qc.cfg_flags & CFG_FLAG_STAGE_RF) && qc.cfg_stage_gen != RF_STAGE_CLEAR &&
        (stageSeen & 6) != 6) {
      cmdResult = CMD_REJECTED; Host.println(F("CV rxcfg sgen needs sch and sprof"));
      return;
    }
  } else if (cmdStr == "play" || cmdStr == "stop" || cmdStr == "reset" || cmdStr == "pause") {
    if (cmdStr == "play")       qc.messageType = GENERIC_PLAY;
    else if (cmdStr == "stop")  qc.messageType = GENERIC_STOP;
    else if (cmdStr == "reset") qc.messageType = GENERIC_RESET;
    else                        qc.messageType = GENERIC_PAUSE;
    int lastSpace = paramsStr.lastIndexOf(' ');
    if (lastSpace > 0) {
      int rep = paramsStr.substring(lastSpace + 1).toInt();
      qc.repeat_count = rep > 0 ? rep : 1;
      // `play|pause IDENT <at> <repeat>`: <at> was always a 0 placeholder;
      // non-zero is the synchronized effect time (T25).
      if (qc.messageType == GENERIC_PLAY || qc.messageType == GENERIC_PAUSE) {
        qc.sync_timestamp = strtoull(paramsStr.substring(0, lastSpace).c_str(), nullptr, 10);
      }
    }
  } else {
    cmdResult = CMD_REJECTED; Host.println(F("C?UK"));
    return;
  }

  if (qc.messageType != 0) {
    // The queue now owns the result for this sequence number (T14).
    qc.seq = pendingSeq;
    pendingSeq = 0;
    if (qc.messageType == GENERIC_STOP) {
      scrubQueueForNodeTypes(targetNodeID, SCRUB_ON_STOP);
      rf433Cancel();
      if (rinfo->pollMisses >= POLL_BACKOFF_AFTER_MISSES) qc.qflags |= QF_DEFER;
    } else if (qc.messageType == GENERIC_PAUSE) {
      // PAUSE jumps the queue, so an older queued PLAY would otherwise run
      // after it and undo the pause.
      scrubQueueForNodeTypes(targetNodeID, TYPE_BIT(GENERIC_PLAY));
    }
    if (isPriorityType(qc.messageType)) enqueuePriorityCommand(qc);
    else enqueueCommand(qc);
    if (debugMode > 0) {
      Host.print(F("C+ Q (repeat=")); Host.print(qc.repeat_count); Host.println(F(")"));
    }
  } else {
    cmdResult = CMD_REJECTED; Host.println(F("C? PE"));
  }
}

// T14 command acks. A host line may start with `#<seq> ` (1..65535). For
// every such line exactly one `K <seq> <result> <q>` follows:
//   1 delivered (auto-ACK received) / handled, for immediate commands
//   0 not delivered after all repeats
//   2 dropped (queue full, evicted, or scrubbed by a later STOP / forget)
//   3 rejected by the parser
// q is the queue depth at the time. Lines without a prefix behave exactly
// as before. Advertised as bit 0 of `caps` in the status tick.
void processSerialCommand(String inStr) {
  inStr.trim();
  pendingSeq = 0;
  if (inStr.length() > 1 && inStr.charAt(0) == '#') {
    int sp = inStr.indexOf(' ');
    long v = (sp > 1) ? inStr.substring(1, sp).toInt() : 0;
    if (sp < 0 || v <= 0 || v > 65535) {
      Host.println(F("C?SEQ"));
      return;
    }
    pendingSeq = (uint16_t)v;
    inStr = inStr.substring(sp + 1);
  }
  cmdResult = CMD_HANDLED;
  processSerialCommandBody(inStr);
  // Not consumed by the queue: an immediate command or a rejection.
  if (pendingSeq != 0) emitCmdResult(pendingSeq, cmdResult);
  pendingSeq = 0;
}

// One complete host line, from USB serial or a hub WebSocket client.
// Provisioning commands (GETID / SETID / SETBOARD / ...) are only honored
// over USB so a WiFi client can't re-identify the board.
void dispatchHostLine(char* line, bool fromSerial) {
  if (line[0] == '\0') return;
  if (fromSerial && dcfg.provisioningHook != nullptr) {
    // Provisioning commands are the only upper-case ones and answer straight
    // to Serial, so queued lines go first. If the host isn't reading, that
    // answer could hang the loop: skip the command.
    bool upper = line[0] >= 'A' && line[0] <= 'Z';
    if (upper && !Host.settleUsb()) return;
    if (dcfg.provisioningHook(line)) return;
  }
  // OTA hot-path commands are parsed as C strings to avoid thousands of
  // Arduino String heap allocations during a firmware image transfer.
  // Heap fragmentation here can make the dongle appear to "quit" after
  // a few thousand chunks.
  if (strncmp(line, "flash_data ", 11) == 0) {
    handleFlashDataC(line + 11);
  } else if (strncmp(line, "flash_recover ", 14) == 0) {
    handleFlashRecoverC(line + 14);
  } else if (strcmp(line, "flash_ping") == 0) {
    // Hot-path liveness probe -- bypass String parsing so a
    // wedged-by-backpressure dongle can still reply quickly
    // once it catches up on the inbound buffer.
    handleFlashPing();
  } else {
    String s = String(line);
    processSerialCommand(s);
  }
}

void onHubLine(char* line) {
  dispatchHostLine(line, false);
}

void serviceSerialInput() {
  while (Serial.available() > 0) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      if (serialBufferIndex > 0) {
        serialLineBuffer[serialBufferIndex] = '\0';
        dispatchHostLine(serialLineBuffer, true);
        serialBufferIndex = 0;
      }
      if (c == '\r' && Serial.available() > 0 && Serial.peek() == '\n') Serial.read();
    } else if (serialBufferIndex < (SERIAL_BUFFER_SIZE - 1)) {
      serialLineBuffer[serialBufferIndex++] = c;
    } else {
      serialBufferIndex = 0;
      if (debugMode > 0) Host.println(F("WARN: Serial buffer overflow"));
    }
  }
}

// Follow-up poll delays (T09). Status is one exchange behind: the ACK to a
// command carries the status loaded before that command was processed.
// A short follow-up poll after a state-changing command brings the new
// state (loadComplete, startReady, ...) to the host without waiting for
// the receiver's next round-robin poll. 10ms covers the receiver's status
// rebuild (up to ~3ms with 8 boards); 8ms is the config-response gap the
// blocking sendConfigQuery used to wait.
#define FOLLOWUP_MS        10
#define CONFIG_FOLLOWUP_MS  8

// Backoff for registered receivers that don't answer (T08). After
// POLL_BACKOFF_AFTER_MISSES unanswered polls in a row a receiver is polled
// only every 2nd, 3rd, then 5th round (skipRounds 1, 2, then capped at 4),
// so a powered-off unit stops costing a full retry burst every cycle. With
// the cap, a receiver that comes back is found within ~5 cycles (~10s at
// the default 2s interval). Host commands to it are never skipped.
// (POLL_BACKOFF_AFTER_MISSES is defined with the queue flags.)
#define POLL_BACKOFF_MAX_ROUNDS   4

static inline bool armsFollowUp(uint8_t t) {
  switch (t) {
    case START_LOAD: case SHOW_LOAD: case SHOW_LOADN: case SHOW_START:
    case GENERIC_PLAY: case GENERIC_STOP: case GENERIC_RESET: case GENERIC_PAUSE:
    case RESET_DVC: case RECEIVER_CONFIG_QUERY:
    case CTRL_LOAD: case CTRL_SET:
    case DMX_LOAD_BEGIN: case DMX_LOAD_DATA: case DMX_LOAD_COMMIT: case DMX_SET: case DMX_RDM:
      return true;
    default:
      return false;
  }
}

static inline bool nodeHasQueuedCommand(uint16_t nodeID) {
  int idx = cmdQueueHead;
  for (int k = 0; k < cmdQueueCount; k++) {
    if (commandBuffer[idx].targetNodeID == nodeID) return true;
    idx = (idx + 1) % MAX_COMMANDS_IN_QUEUE;
  }
  return false;
}

// Dispatch one command from the queue. With ACK payloads, this is non-blocking
// in the sense that radio.write() returns within ~3ms (success) to ~22ms
// (all-retry failure) — no 150ms application-level wait, no busy-poll loop.
void dispatchOneCommand(uint64_t now) {
  if (isQueueEmpty()) return;

  QueuedCommand cmd;
  if (!dequeueCommand(cmd)) return;

  if (cmd.targetNodeID == 0 && cmd.messageType != CLOCK_SYNC) {
    Host.print(F("WARN: cmd for N0 dropped, type=")); Host.println(cmd.messageType);
    releaseDmxSlot(cmd);
    emitCmdResult(cmd.seq, CMD_NOT_DELIVERED);
    return;
  }

  // v37 SX1280: merge this receiver's queued loads into one big frame.
  ShowLoadNCue bigCues[SHOW_LOADN_MAX_CUES_BIG];
  uint8_t bigCount = 0;
  uint16_t mergedSeqs[SHOW_LOADN_MAX_CUES_BIG];
  uint8_t mergedN = 0;
  // (v53: whatever its repeat count; the host sends 2, which used to turn
  // merging off. The merged frame repeats as often as its first command.)
  if (isSx() && cmd.messageType == SHOW_LOADN) {
    ReceiverInfo* lr = getReceiverByNodeID(cmd.targetNodeID);
    if (lr && (lr->caps & RX_CAP_BIG_FRAMES)) {
      memcpy(bigCues, cmd.loadn_cues, cmd.loadn_count * sizeof(ShowLoadNCue));
      bigCount = takeQueuedLoadN(cmd.targetNodeID, bigCues, cmd.loadn_count,
                                 mergedSeqs, &mergedN, SHOW_LOADN_MAX_CUES_BIG);
    }
  }

  // v53: one exchange per pass. An unanswered command goes back in the
  // queue for its next round, so a STOP or a fire waits for one exchange at
  // most. Loads repeat in place because a merged frame isn't in the queue.
  const bool isRetry = cmd.qflags & QF_RETRY;
  if (!isRetry && isRoundRobinType(cmd.messageType)) {
    // Shorter exchanges, more rounds: the same number of attempts in all.
    uint16_t rounds = (uint16_t)cmd.repeat_count * ((rfArcCmd + 1 + rfArcPoll) / (rfArcPoll + 1));
    cmd.repeat_count = rounds > 255 ? 255 : (uint8_t)rounds;
  }
  const uint8_t repeats = cmd.messageType == SHOW_LOADN ? cmd.repeat_count : (cmd.repeat_count ? 1 : 0);
  txIsRetryRound = isRetry;

  bool gotAck = false;
  for (uint8_t r = 0; r < repeats && !gotAck; r++) {
    bool ok = false;
    switch (cmd.messageType) {
      case MANUAL_FIRE:
        ok = sendManualFire(cmd.targetNodeID, cmd.fire_position, now); break;
      case CLOCK_SYNC:
        ok = sendClockSync(cmd.targetNodeID, cmd.sync_timestamp, now); break;
      case START_LOAD:
        ok = sendStartLoad(cmd.targetNodeID, cmd.startload_numTargets, cmd.startload_showId, now); break;
      case SHOW_LOAD:
        ok = sendShowLoad(cmd.targetNodeID, cmd.showload_time_1, cmd.showload_position_1,
                          cmd.showload_time_2, cmd.showload_position_2, now); break;
      case SHOW_LOADN:
        if (bigCount > 0) ok = sendShowLoadN(cmd.targetNodeID, bigCues, bigCount, now);
        else              ok = sendShowLoadN(cmd.targetNodeID, cmd.loadn_cues, cmd.loadn_count, now);
        break;
      case SHOW_START:
        ok = sendShowStart(cmd.targetNodeID, cmd.showstart_targetStartTime,
                           cmd.showstart_numTargetsToFire, cmd.showstart_showId, now); break;
      case GENERIC_PLAY:
      case GENERIC_PAUSE:
        ok = sendGenericTimed(cmd.targetNodeID, cmd.messageType, cmd.sync_timestamp, now); break;
      case GENERIC_STOP:
      case GENERIC_RESET:
      case RESET_DVC:
        ok = sendGeneric(cmd.targetNodeID, cmd.messageType, now); break;
      case RECEIVER_CONFIG_QUERY:
        ok = sendConfigQuery(cmd.targetNodeID, cmd.cfg_flags,
                             cmd.cfg_fire_duration_ms, cmd.cfg_tx_power_dbm,
                             cmd.cfg_rx_gain, cmd.cfg_power_cap_dbm,
                             cmd.cfg_stage_gen, cmd.cfg_stage_ch, cmd.cfg_stage_prof, now); break;
      case BEAT_FLASH:
        ok = sendBeatFlash(cmd.targetNodeID, cmd.beat_showId, cmd.beat_firstMs,
                           cmd.beat_intervalMs, cmd.beat_count, now); break;
      case CTRL_LOAD: case CTRL_SET:
        ok = sendCommandFrame(cmd.targetNodeID, cmd.ctrl_frame, cmd.ctrl_len, now); break;
      case CMD_DMX_BEGIN: case CMD_DMX_DATA: case CMD_DMX_COMMIT:
      case CMD_DMX_SET: case CMD_DMX_RDM:
        ok = sendCommandFrame(cmd.targetNodeID, dmxSlots[cmd.dmx.slot].bytes, cmd.dmx.length, now);
        break;
      default:
        Host.print(F("ERR: unknown cmd type=")); Host.println(cmd.messageType);
        emitCmdResult(cmd.seq, CMD_NOT_DELIVERED);
        txIsRetryRound = false;
        return;
    }
    if (ok) gotAck = true;
  }
  txIsRetryRound = false;
  if (!gotAck && cmd.messageType != SHOW_LOADN && cmd.repeat_count > 1) {
    cmd.repeat_count--;
    requeueForRetry(cmd);
    return;
  }
  releaseDmxSlot(cmd);
  emitCmdResult(cmd.seq, gotAck ? CMD_HANDLED : CMD_NOT_DELIVERED);
  for (uint8_t k = 0; k < mergedN; k++) {
    emitCmdResult(mergedSeqs[k], gotAck ? CMD_HANDLED : CMD_NOT_DELIVERED);
  }

  ReceiverInfo* ri = getReceiverByNodeID(cmd.targetNodeID);
  if (ri) {
    if (gotAck && armsFollowUp(cmd.messageType)) {
      // DMX_SET may land immediately after a 12 ms render tick. Leave
      // room for the new lit flag to reach the receiver's ACK slot.
      uint32_t due = millis() + (cmd.messageType == RECEIVER_CONFIG_QUERY ? CONFIG_FOLLOWUP_MS :
                                 cmd.messageType == DMX_SET ? 15 : FOLLOWUP_MS);
      ri->followUpDueMs = due ? due : 1;
    }
    // T08: only background polls count toward the backoff; explicit host
    // commands and follow-up polls never do.
    if (!gotAck && (cmd.qflags & QF_POLL) && ri->pollMisses < 0xFF) {
      ri->pollMisses++;
      if (ri->pollMisses >= POLL_BACKOFF_AFTER_MISSES) {
        uint8_t e = ri->pollMisses - POLL_BACKOFF_AFTER_MISSES;
        ri->skipRounds = (e >= 2) ? POLL_BACKOFF_MAX_ROUNDS : (uint8_t)(1 << e);
        if (traceLevelG) {
          Host.printf("TR e %lu backoff N%u %s miss=%u skip=%u\n", (unsigned long)millis(),
                       ri->nodeID, ri->ident, ri->pollMisses, ri->skipRounds);
        }
      }
    }
  }
}

static inline bool receiverBackedOff(const ReceiverInfo& r) {
  return r.pollMisses >= POLL_BACKOFF_AFTER_MISSES;
}

uint8_t countBackedOffReceivers() {
  uint8_t n = 0;
  for (uint8_t i = 0; i < numReceivers; i++) {
    if (receivers[i].nodeID != 0 && receiverBackedOff(receivers[i])) n++;
  }
  return n;
}

// T09: queue a follow-up poll for one receiver whose follow-up is due and
// that has nothing queued. Returns true if one was queued.
static bool maybeQueueFollowUp() {
  uint32_t nowMs = millis();
  for (uint8_t i = 0; i < numReceivers; i++) {
    ReceiverInfo& r = receivers[i];
    if (r.followUpDueMs == 0 || r.nodeID == 0) continue;
    if ((int32_t)(nowMs - r.followUpDueMs) < 0) continue;
    // A queued command's own ACK carries the status (and re-arms the
    // follow-up after it), so leave the field set and look again later.
    if (nodeHasQueuedCommand(r.nodeID)) continue;
    r.followUpDueMs = 0;
    QueuedCommand qc = {};
    qc.targetNodeID = r.nodeID;
    qc.repeat_count = 1;
    qc.messageType = CLOCK_SYNC;
    qc.sync_timestamp = 0;
    qc.qflags = QF_FOLLOWUP;
    enqueueCommand(qc);
    return true;
  }
  return false;
}

// TDMA-style poll: round-robin one receiver per pollInterval. The "poll"
// itself is just a CLOCK_SYNC — its ACK carries the receiver's status.
// This means status freshness is bounded by (numReceivers * pollInterval),
// and the master never bursts all syncs at once.
void maybePollNextReceiver(uint64_t now) {
  if (numReceivers == 0) return;
  if (maybeQueueFollowUp()) return;

  // Spread one poll per (clockSyncIntervalMs / receivers in the normal
  // state). Backed-off receivers are visited between those polls without
  // taking a slot of their own (T08).
  uint8_t normal = 0;
  for (uint8_t i = 0; i < numReceivers; i++) {
    if (receivers[i].nodeID != 0 && !receiverBackedOff(receivers[i])) normal++;
  }
  uint32_t pollSpacingMs = clockSyncIntervalMs / (normal > 0 ? normal : 1);
  if (pollSpacingMs < 5) pollSpacingMs = 5;
  uint32_t pollMs = millis();
  if (pollMs - lastPollDispatchTime < pollSpacingMs) return;

  // Find the next receiver with a known nodeID.
  uint8_t tries = 0;
  while (tries < numReceivers) {
    if (nextPollReceiverIdx >= numReceivers) nextPollReceiverIdx = 0;
    ReceiverInfo &r = receivers[nextPollReceiverIdx];
    nextPollReceiverIdx++;
    tries++;
    if (r.nodeID == 0) continue;

    if (receiverBackedOff(r) && r.skipRounds > 0) {
      r.skipRounds--;
      continue;
    }

    // Don't double-poll if there's already a queued command for this node;
    // the queued command's ACK will carry status. Advance to the next slot.
    if (nodeHasQueuedCommand(r.nodeID)) continue;

    QueuedCommand qc = {};
    qc.targetNodeID = r.nodeID;
    qc.repeat_count = 1;
    qc.qflags = QF_POLL;
    if (r.configQueryPending) {
      // FW v16: instead of the regular CLOCK_SYNC poll, dispatch a
      // pure-fetch CONFIG_QUERY (flags=0). Its follow-up poll (T09)
      // retrieves the CONFIG_RESPONSE from the ACK FIFO and carries the
      // clock sync, so the cadence for this receiver isn't skipped.
      qc.messageType = RECEIVER_CONFIG_QUERY;
      qc.cfg_flags = 0;
      qc.cfg_fire_duration_ms = 0;
    } else {
      qc.messageType = CLOCK_SYNC;
      qc.sync_timestamp = 0;  // 0 = stamp at TX time
    }
    enqueueCommand(qc);
    lastPollDispatchTime = pollMs;
    return;
  }
  // Every receiver was skipped (all backed off or already queued). Count
  // this as a slot so skipRounds count down once per spacing, not once per
  // loop pass.
  lastPollDispatchTime = pollMs;
}

// Waits for the USB host to open the port, pulsing the status LEDs.
static void waitForSerialHost() {
  while (!Serial) {
    updateConnectionLEDs();
    delay(10);
  }
  updateConnectionLEDs();
  delay(1000);
}

bool usbHostPresent() { return tud_mounted(); }

bool waitForUsbHost(uint32_t untilMs) {
  const bool asked = wiredBootTag == WIRED_BOOT_TAG && esp_reset_reason() == ESP_RST_SW;
  wiredBootTag = 0;
  if (asked) return true;
  while (!tud_mounted()) {
    if ((int32_t)(millis() - untilMs) >= 0) return false;
    delay(10);
  }
  return true;
}

// A computer that was asleep or still starting when this base chose WiFi.
static void serviceLateUsbHost() {
  static LateUsbHost late;
  if (!dcfg.switchlessBase || !dcfg.hubMode) return;
  // A restart would roll back an update that isn't confirmed yet.
  const bool mayRestart = tud_mounted() && !otaAwaitingClient();
  if (!late.update(omni_hub::stationCount() > 0, mayRestart, millis())) return;
  Serial.println(F("HUB: computer connected before any WiFi device; restarting as a USB base"));
  wiredBootTag = WIRED_BOOT_TAG;
  delay(50);
  esp_restart();
}

static void startHub() {
  Host.beginHub();
  omni_hub::HubConfig hc;
  hc.ident      = dcfg.ident;
  hc.fwVersion  = dcfg.fwVersion;
  hc.nrfChannel = omni_hub::storedNrfChannel(rfChannel);
  hc.onLine     = onHubLine;
  if (!omni_hub::begin(hc)) {
    Serial.println(F("ERROR: WiFi AP failed to start; restarting"));
    Serial.flush();
    delay(2000);
    esp_restart();
  }
  // Seed the radio with the same channel the AP was placed against; the
  // host's first config JSON can still move it.
  rfChannel = hc.nrfChannel;
}

void setup(const OmniDongleConfig& cfg) {
  dcfg = cfg;
  // v45: start on the stored channel / system ID (the host's last setting).
  if (cfg.rfChannel <= 125) rfChannel = cfg.rfChannel;
  rfSystemId = cfg.rfSystemId;
  numPixels = cfg.hostPixelCount;
  if (numPixels < 1) numPixels = 1;
  if (numPixels > MAX_HOST_PIXELS) numPixels = MAX_HOST_PIXELS;
  rf433Mask = (uint8_t)(1 << (cfg.rf433OutputIndex & 7));

  hostOutShadow = 0;
  shiftHostOutput(hostOutShadow);

  // Bounds the wait for the CDC lock only; Host keeps prints from blocking.
  Serial.setTxTimeoutMs(20);
  receivers = (ReceiverInfo*)heap_caps_calloc(MAX_RECEIVERS, sizeof(ReceiverInfo),
                                               MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  if (!receivers || !Host.begin()) esp_restart();   // out of memory at boot
  dmxSlots = (DmxSlot*)heap_caps_malloc(DMX_SLOT_COUNT * sizeof(DmxSlot),
                                         MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);

  if (dcfg.hubMode) {
    startHub();
  } else {
    waitForSerialHost();
  }

  // Subscribe the loop task to the hardware task watchdog (see os4_dongle
  // setup() for the rationale and the init/reconfigure dance).
  esp_task_wdt_config_t wdtCfg = {
    .timeout_ms     = OTA_DONGLE_WDT_TIMEOUT_S * 1000,
    .idle_core_mask = 0,
    // Must be true: with false, ESP-IDF's TWDT only logs a warning and
    // never resets, so a wedged loop stays mute until the user replugs it.
    .trigger_panic  = true,
  };
  esp_err_t wdtErr = esp_task_wdt_init(&wdtCfg);
  if (wdtErr == ESP_ERR_INVALID_STATE) {
    esp_task_wdt_reconfigure(&wdtCfg);
  }
  esp_task_wdt_add(NULL);

  serialBufferIndex = 0;
  serialLineBuffer[0] = '\0';

  if (!dcfg.switchlessBase) setupLEDs();

  nrfPowerNow = dcfg.nrfPowerDbm;
  rxGainRaw   = dcfg.rxGainRaw;
  if (isSx()) {
    sxProfileNow  = dcfg.sxProfile;
    sxPowerCapNow = omni_sx::clampPower(dcfg.sxPowerCapDbm, SX_PWR_HARD_MAX_DBM);
    sxPowerNow    = omni_sx::clampPower(dcfg.sxPowerDbm, sxPowerCapNow);
    Host.println(F("Initializing SX1280..."));
    while (!omni_sx::begin(sxConfigNow(), SX_NODE_DONGLE, false)) {
      Host.println(F("ERROR: SX1280 not responding!"));
      if (!dcfg.switchlessBase) {
        pixels.setPixelColor(5 % numPixels, COLOR_RED); pixels.show();
      }
      for (int i = 0; i < 50; i++) {
        esp_task_wdt_reset();
        if (dcfg.hubMode) omni_hub::loop();
        updateConnectionLEDs();
        delay(100);
      }
    }
    Host.print(F("INFO: SX1280 ch=")); Host.print(omni_sx::appliedChannel());
    Host.print(F(" profile=")); Host.print(sxProfileNow);
    Host.print(F(" power_dbm=")); Host.print(omni_sx::appliedPowerDbm());
    Host.print(F(" rx_gain=0x")); Host.println(omni_sx::appliedRxGain(), HEX);
    Host.println(dcfg.hubMode ? F("M+ (SX1280 Master Hub Online v5: request/reply, WiFi hub)")
                              : F("M+ (SX1280 Master Hub Online v5: request/reply)"));
  } else {
  // Radio wiring and the default PA level follow the omni board version,
  // same as the receiver role.
  if (dcfg.boardVersion < 6) {
    SPI.begin(36, 37, 35);
    rfCePin = RF24_CE_PIN_PRE_V6;
    rfCsnPin = RF24_CSN_PIN_PRE_V6;
  } else {
    SPI.begin(35, 33, 34);
    rfCePin = RF24_CE_PIN_V6_PLUS;
    rfCsnPin = RF24_CSN_PIN_V6_PLUS;
  }

  Host.println(F("Initializing Radio..."));
  uint8_t radioFailures = 0;
  while (!radio.begin(&SPI, rfCePin, rfCsnPin)) {
    if (radioFailures < 3 && ++radioFailures == 3) rollbackPendingOnRadioFailure();
    Host.println(F("ERROR: Radio hardware not responding!"));
    if (!dcfg.switchlessBase) {
      pixels.setPixelColor(5 % numPixels, COLOR_RED); pixels.show();
    }
    for (int i = 0; i < 50; i++) {
      esp_task_wdt_reset();
      if (dcfg.hubMode) omni_hub::loop();
      updateConnectionLEDs();
      delay(100);
    }
  }
  radio.setDataRate(RF24_250KBPS);
  applyNrfPower();
  radio.setChannel(rfChannel);
  // Retry policy is applied per frame (setRetryPolicy); start with the
  // command policy.
  invalidateRetryPolicy();
  setRetryPolicy(rfArcCmd);
  radio.setCRCLength(RF24_CRC_16);
  radio.setAutoAck(true);
  radio.setAutoAck(0, true);
  radio.enableDynamicPayloads();
  radio.enableAckPayload();
  // Broadcast control frames (T27) go out without auto-ACK.
  radio.enableDynamicAck();

  // The reading pipe is kept for legacy unsolicited frames, but the dongle
  // stays in TX mode from here on (see radioEnterTx).
  radio.openReadingPipe(0, masterReadAddress());
  radio.stopListening();
  radioListening = false;

  Host.println(dcfg.hubMode ? F("M+ (RF24 Master Hub Online v4: ACK-payloads, WiFi hub)")
                            : F("M+ (RF24 Master Hub Online v4: ACK-payloads)"));
  }  // nRF24
  esp_reset_reason_t reason = esp_reset_reason();
  uint32_t tag = otaUsbResetTag;
  otaUsbResetTag = 0;
  Host.print(F("INFO: reset_reason=")); Host.print((int)reason);
  if (reason == ESP_RST_SW && tag == OTA_USB_RESET_STALL) Host.print(F(" cause=ota_usb_tx_stall"));
  if (reason == ESP_RST_SW && tag == OTA_USB_RESET_CONNECT) Host.print(F(" cause=ota_usb_connect_failed"));
  Host.println();

  // Memory check for the receiver table and command queue (T11).
  Host.print(F("INFO: rx_entry=")); Host.print((unsigned)sizeof(ReceiverInfo));
  Host.print(F("B rx_table=")); Host.print((unsigned)(MAX_RECEIVERS * sizeof(ReceiverInfo)));
  Host.print(F("B queue=")); Host.print((unsigned)sizeof(commandBuffer));
  Host.print(F("B free_heap=")); Host.println((unsigned)ESP.getFreeHeap());

  if (!dcfg.switchlessBase) {
    for (int i = 0; i < numPixels; i++) {
      pixels.setPixelColor(i, COLOR_GREEN); pixels.show(); delay(50);
      pixels.setPixelColor(i, COLOR_OFF); pixels.show();
    }
    pixels.setPixelColor(0, COLOR_GREEN);
    pixels.show();
  }
  ledStates[0] = 1;
  for (int i = 1; i < numPixels; i++) { ledStates[i] = 0; ledEffects[i] = 0; }
  ledDirty = true;

  Serial.setTimeout(1);
}

// One pass of host-link input: USB serial always (provisioning works in
// either role), plus the WiFi hub when it's running.
static void serviceHostInput() {
  serviceSerialInput();
  // A command cut short by a lost link must not join the next session's
  // first line.
  if (serialBufferIndex > 0 && Host.usbClosed() && Serial.available() == 0) serialBufferIndex = 0;
  if (dcfg.hubMode) omni_hub::loop();
  Host.poll();
}

// Per-second status line (T10). Top-level fields are unchanged; the
// receivers[] array carries a rotating slice of at most STATUS_SLICE
// receivers (`rn` = registered receivers, `ro` = this slice's offset) so the
// line stays small whatever the fleet size: with 32 receivers the old full
// dump was ~5KB and needed ~9KB of heap per tick, and in hub mode it broke
// the 8KB host line limit above ~50 receivers. The host and the Android app
// merge per entry; operator-visible changes still go out at once as rxupd,
// so the slice only refreshes the slow fields (averaged latency, sp, rt).
// One static document, serialised straight to the host link: no String
// and no per-tick allocation.
#define STATUS_SLICE 8
static StaticJsonDocument<4096> statusDoc;
static uint8_t statusSliceOffset = 0;
static uint8_t dmxTickIndex = MAX_RECEIVERS;

// Keep separate lines out of the large status document. Pace a fleet's
// periodic refresh across passes so commands can still be dispatched.
static void serviceDmxTick() {
  while (dmxTickIndex < numReceivers) {
    ReceiverInfo& r = receivers[dmxTickIndex++];
    if (r.stateFlags & STATE_FLAG_DMX) { emitDmxUpd(r); return; }
  }
}

void emitStatusTick(uint64_t now) {
  statusDoc.clear();
  JsonDocument& doc = statusDoc;
  doc["timestamp"] = now;
  doc["q"] = cmdQueueCount;
  doc["qmax"] = MAX_COMMANDS_IN_QUEUE;
  doc["fw"] = FW_VERSION;
  doc["ch"] = rfChannel;
  // Identify the dongle itself so the host flashes the right image.
  doc["bt"] = DONGLE_BOARD_TYPE;
  doc["bv"] = dcfg.boardVersion;
  addBoardSense(doc);
  doc["csim"] = clockSyncIntervalMs;
  // Receivers currently in poll backoff (T08).
  doc["off"] = countBackedOffReceivers();
  // v45 (T9): RF2 network key fingerprint, null when not provisioned.
  if (dcfg.rfKeyFingerprint) {
    int32_t fp = dcfg.rfKeyFingerprint();
    char kfp[5];
    if (fp >= 0) { snprintf(kfp, sizeof(kfp), "%04x", (unsigned)fp); doc["kfp"] = kfp; }
    else doc["kfp"] = nullptr;
  }
  doc["xus"] = exchUsAvg;
  doc["xmx"] = exchUsMax;
  doc["lgx"] = loopGapMaxUs;
  exchUsMax = 0;
  loopGapMaxUs = 0;
  // Capability bits: bit 0 = `#<seq>` command acks (T14).
  doc["caps"] = DONGLE_CAPS_CMD_ACKS | DONGLE_CAPS_TIMED_PAUSE | DONGLE_CAPS_BCAST |
                DONGLE_CAPS_BEAT_FLASH | DONGLE_CAPS_RADIO_POWER | DONGLE_CAPS_CTRL |
                (dmxSlots ? DONGLE_CAPS_DMX : 0) |
                DONGLE_CAPS_POWER_CAP | (dcfg.switchlessBase ? DONGLE_CAPS_VSWITCH : DONGLE_CAPS_433_STOP) |
                (isSx() ? (DONGLE_CAPS_SX_OTA | DONGLE_CAPS_RF_STAGE) : 0);
  // v44: radio power. pwr = TX dBm at the chip as applied, pcap = the most
  // this dongle allows, rxg = RX gain byte (omni_radio_power.h).
  doc["pwr"]  = isSx() ? omni_sx::appliedPowerDbm() : nrfPowerAppliedDbm();
  doc["pcap"] = isSx() ? sxPowerCapNow : omniNrfMaxDbm(dcfg.boardVersion);
  doc["rxg"]  = rxGainNow();
  doc["trc"]  = traceLevelG;   // v47: RF trace level
  // v37: radio (0 nRF24, 1 SX1280). The host must only pair receivers of
  // the same radio, and picks the OTA chunk size from `otamax`.
  doc["rd"] = (uint8_t)dcfg.radio;
  if (isSx()) {
    doc["otamax"] = SX_OTA_CHUNK_MAX;
    doc["sxp"]    = omni_sx::config().profile;
    doc["ch"]     = omni_sx::appliedChannel();
    doc["bch"]    = omni_sx::backupChannel();   // v53
  }

  uint32_t totalLat = 0; int avgLat = 0;
  if (latencySampleCount > 0) {
    for (uint8_t i = 0; i < latencySampleCount; i++) totalLat += latencies[i];
    avgLat = (int)((totalLat + latencySampleCount / 2) / latencySampleCount);
  }
  doc["l"] = avgLat;

  if (statusSliceOffset >= numReceivers) statusSliceOffset = 0;
  doc["rn"] = numReceivers;
  doc["ro"] = statusSliceOffset;
  JsonArray arr = doc.createNestedArray("receivers");
  uint8_t count = numReceivers < STATUS_SLICE ? numReceivers : STATUS_SLICE;
  for (uint8_t k = 0; k < count; k++) {
    const ReceiverInfo& r = receivers[(statusSliceOffset + k) % numReceivers];
    JsonObject ro = arr.createNestedObject();
    ro["i"] = (const char*)r.ident;
    ro["n"] = r.nodeID;
    ro["b"] = r.batteryLevel;
    ro["s"] = r.showId;
    ro["l"] = r.loadComplete ? 1 : 0;
    ro["r"] = r.startReady   ? 1 : 0;
    ro["t"] = r.lastMessageTime;
    ro["x"] = receiverAvgLatency(&r);
    ro["sp"] = calculateSuccessPercent(&r);
    ro["rt"] = receiverRetryAvgX10(&r);
    bool dmx = r.stateFlags & STATE_FLAG_DMX;
    if (dmx || (r.caps & RX_CAP_STATUS_FLAGS)) ro["pf"] = r.stateFlags;
    addLinkQuality(ro, &r);
    if (r.onBackup) ro["bk"] = 1;   // v53: reached on the backup channel

    // FW v16: include the cached receiver-side config when valid.
    // Skipped entirely on receivers we haven't queried yet so the
    // host can tell "no answer yet" from "really has 0 cues".
    if (r.configValid) {
      ro["fw"]  = r.fwVersion;
      ro["bv"]  = r.boardVersion;
      ro["bt"]  = r.boardType;
      ro["nb"]  = r.numBoards;
      ro["nbd"] = r.noBoardsDetected;
      ro["ca"]  = r.cuesAvailable;
      ro["fd"]  = r.fireDurationMs;
      ro["rc"]  = r.caps;
      ro["rc2"] = r.caps2;
      ro["rd"]  = r.radio;
    }

    JsonArray ca = ro.createNestedArray("c");
    for (uint8_t j = 0; j < CONTINUITY_INDEX_CT; j++) ca.add(dmx ? 0 : r.continuity[j]);
  }
  if (numReceivers > 0) {
    statusSliceOffset = (uint8_t)((statusSliceOffset + count) % numReceivers);
  }
  serializeJson(doc, Host);
  Host.write('\n');
  if (dmxTickIndex >= numReceivers) dmxTickIndex = 0;
  traceSummary(now);
}

// OTA suspends polling for the whole fleet. Do not expire registrations or
// print a burst of prune messages mid-transfer. Give polling a full timeout
// to recover afterwards without fabricating fresh status timestamps.
void pruneInactiveReceivers() {
  if (otaActive) return;
  if (otaPollGrace) {
    if ((uint32_t)(millis() - otaPollResumedMs) < receiverInactivityTimeoutMs) return;
    otaPollGrace = false;
  }
  uint32_t pruneMs = millis();
  // Prune inactive receivers.
  for (uint8_t i = 0; i < numReceivers; ) {
    if ((pruneMs - receivers[i].lastContactMs) > receiverInactivityTimeoutMs) {
      Host.print(F("INFO: Pruning inactive receiver: ")); Host.println(receivers[i].ident);
      for (uint8_t j = i; j < numReceivers - 1; ++j) receivers[j] = receivers[j + 1];
      numReceivers--;
    } else {
      i++;
    }
  }
}

void loop() {
  {
    static uint32_t lastLoopUs = 0;
    uint32_t nowUs = micros();
    if (lastLoopUs && nowUs - lastLoopUs > loopGapMaxUs) loopGapMaxUs = nowUs - lastLoopUs;
    lastLoopUs = nowUs;
  }

  // Feed the task watchdog. Long inner loops (OTA recovery, radio.write
  // bursts) also feed it inline -- this is the baseline tick.
  esp_task_wdt_reset();
  serviceOtaUsbRecovery();
  serviceUsbTxStallWatchdog();
  serviceOtaProgressTimeout();

  // Pull host commands in before routine LED/status/poll work. Manual fire
  // commands also enter the front of the queue, so the next dispatch can send
  // them ahead of background CLOCK_SYNC traffic.
  serviceHostInput();

  serviceLateUsbHost();
  serviceVirtualSwitches();
  checkGpioStatus();
  if (!dcfg.switchlessBase) updateLEDs();
  updateConnectionLEDs();

  // Host input can register a node or change tsOffset during this pass.
  uint64_t now = millis() + tsOffset;
  pruneInactiveReceivers();

  // Drain any unsolicited inbound frames (e.g. from legacy receivers that
  // haven't been upgraded yet, or ACK payloads we missed). The SX1280 link
  // only listens inside an exchange.
  while (!isSx() && radio.available()) {
    uint8_t buf[32];
    uint8_t msgSize = radio.getDynamicPayloadSize();
    if (msgSize == 0 || msgSize > sizeof(buf)) {
      radio.flush_rx();
      break;
    }
    radio.read(&buf, msgSize);
    if (msgSize == 0) continue;
    ReceiverInfo* r = ingestAckPayload(buf, msgSize, now);
    if (r && buf[0] == RECEIVER_STATUS) emitRxUpd(r, false);
  }

  // While OTA flash mode is active the dongle is pinned to one receiver on
  // a non-standard data rate; skip regular polling and command dispatch.
  if (otaActive) {
    serviceOtaRejoin(now);
  } else {
    serviceBroadcastRepeat();
    serviceRfSwitchBroadcast();
    if (rf433MidCue()) {
      // Keep a 433 cue's repeats close together. Only priority commands
      // can run between repeats.
      if (queueHeadIsPriority()) dispatchOneCommand(now);
    } else {
      maybePollNextReceiver(now);
      if (!isQueueEmpty()) dispatchOneCommand(now);
    }
  }
  serviceRf433();

  // Per-second status JSON for the host (compact heartbeat during OTA; see
  // os4_dongle FW v14/v15 notes).
  if (now - lastPrintTime >= 1000) {
    lastPrintTime = now;
    if (otaActive) {
      //   OS <attempted> <acked> <retries> <last> <bytes> <phase> <dropped> <usb_reconnects>
      char buf[80];
      int n = snprintf(buf, sizeof(buf), "OS %u %u %u %u %lu %u %lu %u\n",
                       (unsigned)otaChunksAttempted,
                       (unsigned)otaChunksAcked,
                       (unsigned)otaHwRetryBursts,
                       (unsigned)otaLastAckedChunk,
                       (unsigned long)(isSx() ? sxOtaBytesAcked
                                              : (uint32_t)otaChunksAcked *
                                                (uint32_t)OTA_MAX_CHUNK_BYTES),
                       (unsigned)otaPhase,
                       (unsigned long)otaSerialDropped,
                       (unsigned)otaUsbReconnects);
      if (n > 0 && n < (int)sizeof(buf)) {
        otaEmitLineNonBlocking(buf, (size_t)n);
      }
    } else {
      emitStatusTick(now);
    }
  }

  if (!otaActive) serviceDmxTick();

  // Service any bytes that arrived while we were doing RF/status work.
  serviceHostInput();
}

// v47: RF trace level, for the USB `TRACE` provisioning command
// (setTraceLevel is defined with the trace code above).
uint8_t traceLevel() { return traceLevelG; }

}  // namespace omni_dongle
