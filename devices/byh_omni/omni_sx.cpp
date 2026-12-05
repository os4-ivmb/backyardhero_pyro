#include "omni_sx.h"

#include <SPI.h>
#include <RadioLib.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <freertos/task.h>

namespace omni_sx {

// Frame header (SX_HDR_LEN bytes).
#define H_SID   0
#define H_FLAGS 1
#define H_SEQ   2
#define H_NODE  3   // 2 bytes, little-endian: destination of a request, source of a reply

#define SXF_REQ   0x01   // unicast request, answer with the reply payload
#define SXF_REPLY 0x02   // receiver -> dongle reply
#define SXF_VER   0x10   // header version 1 (upper nibble)

// SPI clock. SX1280 allows 18 MHz; 8 MHz leaves margin for the board.
#define SX_SPI_HZ 8000000

// FLRC preamble length in bits, as passed to beginFLRC (also used by
// flrcAirUs below).
#define SX_FLRC_PREAMBLE_BITS 16
// Dongle: time allowed, on top of the reply's time on air, for the
// receiver to finish receiving the request, wake its task, read the frame
// and start transmitting. Only spent in full when no reply comes.
#define SX_REPLY_TURNAROUND_US 2000

// Receiver: how long a request seq is remembered for duplicate detection.
#define DUP_WINDOW_MS 2000
// Receiver: restart RX if nothing has arrived for this long (cheap
// insurance against a chip left outside RX by a glitch).
#define RX_REARM_IDLE_MS 5000
#define RX_QUEUE_DEPTH 24
#define RX_TASK_STACK  4096
#define RX_TASK_PRIO   (configMAX_PRIORITIES - 3)

// Minimal RadioLib HAL. RadioLib's ArduinoHal also implements tone() with
// the ESP32 LEDC driver, which costs ~7 KB of flash this firmware never
// uses; this one only does GPIO, delays, interrupts and SPI.
class OmniHal : public RadioLibHal {
 public:
  OmniHal(SPIClass& spi, const SPISettings& settings)
      : RadioLibHal(INPUT, OUTPUT, LOW, HIGH, RISING, FALLING), spi_(spi), settings_(settings) {}
  void pinMode(uint32_t pin, uint32_t mode) override {
    if (pin != RADIOLIB_NC) ::pinMode(pin, (uint8_t)mode);
  }
  void digitalWrite(uint32_t pin, uint32_t value) override {
    if (pin != RADIOLIB_NC) ::digitalWrite(pin, (uint8_t)value);
  }
  uint32_t digitalRead(uint32_t pin) override {
    return pin == RADIOLIB_NC ? 0 : (uint32_t)::digitalRead(pin);
  }
  void attachInterrupt(uint32_t num, void (*cb)(void), uint32_t mode) override {
    if (num != RADIOLIB_NC) ::attachInterrupt(num, cb, (int)mode);
  }
  void detachInterrupt(uint32_t num) override {
    if (num != RADIOLIB_NC) ::detachInterrupt(num);
  }
  void delay(RadioLibTime_t ms) override { ::delay(ms); }
  void delayMicroseconds(RadioLibTime_t us) override { ::delayMicroseconds(us); }
  RadioLibTime_t millis() override { return ::millis(); }
  RadioLibTime_t micros() override { return ::micros(); }
  long pulseIn(uint32_t, uint32_t, RadioLibTime_t) override { return 0; }
  void spiBegin() override {}   // SPI.begin() is done once with the board pins
  void spiBeginTransaction() override { spi_.beginTransaction(settings_); }
  void spiTransfer(uint8_t* out, size_t len, uint8_t* in) override {
    for (size_t i = 0; i < len; i++) in[i] = spi_.transfer(out[i]);
  }
  void spiEndTransaction() override { spi_.endTransaction(); }
  void spiEnd() override {}
  void yield() override { ::yield(); }
  uint32_t pinToInterrupt(uint32_t pin) override { return pin; }

 private:
  SPIClass& spi_;
  SPISettings settings_;
};

// Exposes the few protected SX128x helpers this layer needs.
class OmniSx1280 : public SX1280 {
 public:
  explicit OmniSx1280(Module* m) : SX1280(m) {}
  using SX128x::clearIrqStatus;
  using SX128x::getStatus;
};

static Module*     mod = nullptr;
static OmniSx1280* radio = nullptr;
static Config   cfg;
static uint8_t  chApplied = SX_CH_DEFAULT;
static int8_t   pwrApplied = SX_PWR_DEFAULT_DBM;
static uint16_t selfNode = 0;
static bool     isReceiver = false;
static bool     isStarted = false;
static uint32_t replyTimeoutUs = 2000;

// Receiver-role state.
static SemaphoreHandle_t spiMutex = nullptr;
static QueueHandle_t     rxQueue = nullptr;
static TaskHandle_t      rxTask = nullptr;
static portMUX_TYPE      replyMux = portMUX_INITIALIZER_UNLOCKED;
static uint8_t  replyBuf[SX_MAX_PAYLOAD];
static uint8_t  replyLen = 0;
static uint8_t  lastSeq = 0;
static uint16_t lastCrc = 0;
static uint32_t lastSeqMs = 0;
static bool     haveLastSeq = false;
static uint32_t lastRxMs = 0;
static volatile uint32_t dropped = 0;

// Dongle-role state.
static uint8_t txSeq = 0;

static inline void lock()   { if (spiMutex) xSemaphoreTake(spiMutex, portMAX_DELAY); }
static inline void unlock() { if (spiMutex) xSemaphoreGive(spiMutex); }

uint8_t effectiveChannel(uint8_t requested) {
  return (requested >= SX_CH_MIN && requested <= SX_CH_MAX) ? requested : SX_CH_DEFAULT;
}

int8_t clampPower(int8_t requestedDbm, int8_t capDbm) {
  int8_t cap = capDbm;
  if (cap > SX_PWR_HARD_MAX_DBM) cap = SX_PWR_HARD_MAX_DBM;
  if (cap < SX_PWR_MIN_DBM) cap = SX_PWR_MIN_DBM;
  int8_t p = requestedDbm;
  if (p > cap) p = cap;
  if (p < SX_PWR_MIN_DBM) p = SX_PWR_MIN_DBM;
  return p;
}

static uint16_t crc16(const uint8_t* d, uint8_t n) {
  uint16_t c = 0xFFFF;
  for (uint8_t i = 0; i < n; i++) {
    c ^= (uint16_t)d[i] << 8;
    for (uint8_t b = 0; b < 8; b++) c = (c & 0x8000) ? (uint16_t)((c << 1) ^ 0x1021) : (uint16_t)(c << 1);
  }
  return c;
}

// RadioLib's SX128x::config() always selects the DC-DC regulator. v11 has
// no inductor on DCC_SW, so switch back to the LDO straight after every
// begin*(), while the chip is still in STDBY_RC (the regulator mode only
// takes effect in STDBY_XOSC / FS / RX / TX).
static int16_t forceLdo() {
  uint8_t mode = RADIOLIB_SX128X_REGULATOR_LDO;
  return mod->SPIwriteStream(RADIOLIB_SX128X_CMD_SET_REGULATOR_MODE, &mode, 1);
}

static void syncWordFor(uint8_t sid, uint8_t out[4]) {
  out[0] = (uint8_t)(0x3A ^ sid);
  out[1] = 0xC5;
  out[2] = (uint8_t)(0x96 ^ (uint8_t)(sid * 37));
  out[3] = 0x5F;
}

// Time on air of a frame of `len` bytes, us, for the current profile.
// RadioLib 7.8.1's getTimeOnAir() covers only LoRa and GFSK: for FLRC it
// returns RADIOLIB_ERR_WRONG_MODEM (-20), which as an unsigned time wrapped
// the reply window to ~1.2 ms, shorter than any reply (v42 fix). FLRC is
// computed here, conservatively: preamble + 32-bit sync word uncoded, then
// 16-bit header + payload + 16-bit CRC + 6 tail bits at the coding rate.
static uint32_t airTimeUs(uint8_t len) {
  uint32_t kbps, num, den;
  switch (cfg.profile) {
    case PROFILE_LORA_SF7: {
      RadioLibTime_t t = radio->getTimeOnAir(len);
      // Guard against an error code read as a time.
      return (t > 0 && t < 100000UL) ? (uint32_t)t : 10000UL;
    }
    case PROFILE_FLRC_1300: kbps = 1300; num = 3; den = 4; break;
    case PROFILE_FLRC_325:  kbps = 325;  num = 1; den = 2; break;
    case PROFILE_FLRC_650:
    default:                kbps = 650;  num = 3; den = 4; break;
  }
  uint32_t coded = 16 + 8UL * len + 16 + 6;
  coded = (coded * den + num - 1) / num;
  uint32_t bits = SX_FLRC_PREAMBLE_BITS + 32 + coded;
  return (bits * 1000UL + kbps - 1) / kbps;
}

// Full modem setup for cfg (chip reset included). Caller holds the lock.
static int16_t setupModem() {
  chApplied = effectiveChannel(cfg.channel);
  pwrApplied = clampPower(cfg.powerDbm, cfg.powerCapDbm);
  float freq = 2400.0f + (float)chApplied;
  int16_t st;
  switch (cfg.profile) {
    case PROFILE_FLRC_1300: st = radio->beginFLRC(freq, 1300, 3, pwrApplied, SX_FLRC_PREAMBLE_BITS, RADIOLIB_SHAPING_0_5); break;
    case PROFILE_FLRC_325:  st = radio->beginFLRC(freq, 325, 2, pwrApplied, SX_FLRC_PREAMBLE_BITS, RADIOLIB_SHAPING_0_5); break;
    case PROFILE_LORA_SF7:  st = radio->begin(freq, 812.5f, 7, 7, RADIOLIB_SX128X_SYNC_WORD_PRIVATE, pwrApplied, 12); break;
    case PROFILE_FLRC_650:
    default:                st = radio->beginFLRC(freq, 650, 3, pwrApplied, SX_FLRC_PREAMBLE_BITS, RADIOLIB_SHAPING_0_5); break;
  }
  if (st != RADIOLIB_ERR_NONE) return st;
  st = forceLdo();
  if (st != RADIOLIB_ERR_NONE) return st;
  if (cfg.profile != PROFILE_LORA_SF7) {
    uint8_t sw[4];
    syncWordFor(cfg.systemId, sw);
    st = radio->setSyncWord(sw, 4);
    if (st != RADIOLIB_ERR_NONE) return st;
  }
  // Belt and braces: re-apply the clamped power explicitly.
  st = radio->setOutputPower(pwrApplied);
  if (st != RADIOLIB_ERR_NONE) return st;
  // Reply window: the receiver needs to finish receiving our frame, wake
  // its task, read it and transmit a full-size reply.
  replyTimeoutUs = airTimeUs(SX_HDR_LEN + 40) + SX_REPLY_TURNAROUND_US;
  return RADIOLIB_ERR_NONE;
}

// In FLRC / GFSK variable-length mode the SX1280 treats the PayloadLength
// of the last SetPacketParams as the longest frame it will receive, and
// RadioLib's transmit sets it to the exact TX length without restoring it
// for receive. So after a 14-byte request the dongle discarded every
// 37-byte status reply, and after a reply the receiver dropped requests
// longer than that reply (v43 fix). setSyncWord() is the public RadioLib
// call that re-sends the packet parameters with the 255-byte default; it
// must run in standby. LoRa (explicit header) reads the length from the
// header and needs nothing.
static void armRxLength() {
  if (cfg.profile == PROFILE_LORA_SF7) return;
  uint8_t sw[4];
  syncWordFor(cfg.systemId, sw);
  radio->setSyncWord(sw, 4);
}

static void startRx() {
  radio->standby();
  armRxLength();
  radio->startReceive();
}

// ---------------------------------------------------------------------------
// Receiver role
// ---------------------------------------------------------------------------
static void IRAM_ATTR onDio1() {
  BaseType_t woken = pdFALSE;
  if (rxTask) vTaskNotifyGiveFromISR(rxTask, &woken);
  portYIELD_FROM_ISR(woken);
}

static void sendReplyFrame(uint8_t seq) {
  uint8_t f[SX_MAX_FRAME];
  f[H_SID] = cfg.systemId;
  f[H_FLAGS] = SXF_VER | SXF_REPLY;
  f[H_SEQ] = seq;
  f[H_NODE] = (uint8_t)(selfNode & 0xFF);
  f[H_NODE + 1] = (uint8_t)(selfNode >> 8);
  uint8_t n;
  portENTER_CRITICAL(&replyMux);
  n = replyLen;
  memcpy(f + SX_HDR_LEN, replyBuf, n);
  portEXIT_CRITICAL(&replyMux);
  radio->transmit(f, SX_HDR_LEN + n);
}

static void handleRxFrame(const uint8_t* buf, size_t len, uint32_t rxMs) {
  if (len < SX_HDR_LEN) return;
  if (buf[H_SID] != cfg.systemId) return;
  uint8_t flags = buf[H_FLAGS];
  if ((flags & 0xF0) != SXF_VER) return;
  if (flags & SXF_REPLY) return;   // another receiver's reply
  uint16_t node = (uint16_t)buf[H_NODE] | ((uint16_t)buf[H_NODE + 1] << 8);
  bool bcast = (node == SX_NODE_BROADCAST);
  if (!bcast && node != selfNode) return;
  const uint8_t* pl = buf + SX_HDR_LEN;
  uint8_t plen = (uint8_t)(len - SX_HDR_LEN);

  if (!bcast && (flags & SXF_REQ)) {
    uint8_t seq = buf[H_SEQ];
    uint16_t c = crc16(pl, plen);
    bool dup = haveLastSeq && seq == lastSeq && c == lastCrc && (rxMs - lastSeqMs) < DUP_WINDOW_MS;
    sendReplyFrame(seq);
    lastSeq = seq;
    lastCrc = c;
    lastSeqMs = rxMs;
    haveLastSeq = true;
    if (dup) return;   // answered again, not re-delivered
  }
  if (plen == 0) return;

  RxFrame fr;
  fr.len = plen;
  fr.broadcast = bcast;
  fr.rxMs = rxMs;
  memcpy(fr.data, pl, plen);
  if (xQueueSend(rxQueue, &fr, 0) != pdTRUE) dropped++;
}

static void serviceRadioIrq() {
  if (!digitalRead(omniPins->dio1)) {
    if (millis() - lastRxMs > RX_REARM_IDLE_MS) {
      lastRxMs = millis();
      radio->standby();
      startRx();
    }
    return;
  }
  uint16_t irq = radio->getIrqStatus();
  if (irq & RADIOLIB_SX128X_IRQ_RX_DONE) {
    uint8_t buf[SX_MAX_FRAME];
    size_t len = radio->getPacketLength();
    if (len > sizeof(buf)) len = sizeof(buf);
    uint32_t rxMs = millis();
    int16_t st = radio->readData(buf, len);   // standby + read + clear IRQs
    lastRxMs = rxMs;
    if (st == RADIOLIB_ERR_NONE) handleRxFrame(buf, len, rxMs);
  } else {
    radio->clearIrqStatus();
  }
  startRx();
}

static void rxTaskMain(void*) {
  for (;;) {
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(100));
    lock();
    serviceRadioIrq();
    unlock();
  }
}

void setReply(const void* buf, uint8_t len) {
  if (len > SX_MAX_PAYLOAD) len = SX_MAX_PAYLOAD;
  portENTER_CRITICAL(&replyMux);
  memcpy(replyBuf, buf, len);
  replyLen = len;
  portEXIT_CRITICAL(&replyMux);
}

bool pop(RxFrame& f) {
  if (!rxQueue) return false;
  return xQueueReceive(rxQueue, &f, 0) == pdTRUE;
}

void rearm() {
  if (!isStarted) return;
  lock();
  radio->standby();
  radio->clearIrqStatus();
  startRx();
  unlock();
}

uint32_t droppedFrames() { return dropped; }

// ---------------------------------------------------------------------------
// Common
// ---------------------------------------------------------------------------
bool begin(const Config& c, uint16_t myNode, bool receiverRole) {
  const OmniPinSet& p = *omniPins;
  cfg = c;
  if (cfg.profile >= PROFILE_COUNT) cfg.profile = SX_PROFILE_DEFAULT;
  selfNode = myNode;
  isReceiver = receiverRole;

  if (!radio) {
    SPI.begin(p.sck, p.miso, p.mosi, p.cs);
    static OmniHal hal(SPI, SPISettings(SX_SPI_HZ, MSBFIRST, SPI_MODE0));
    mod = new Module(&hal, p.cs, p.dio1, p.ceOrReset, p.busy);
    radio = new OmniSx1280(mod);
    // RXEN first, then TXEN. RadioLib's table never drives both high.
    radio->setRfSwitchPins(p.rxen, p.txen);
  }

  int16_t st = setupModem();
  if (st != RADIOLIB_ERR_NONE) {
    Serial.print(F("SX1280 setup failed, code "));
    Serial.println(st);
    return false;
  }

  if (receiverRole && !rxTask) {
    spiMutex = xSemaphoreCreateMutex();
    rxQueue = xQueueCreate(RX_QUEUE_DEPTH, sizeof(RxFrame));
    xTaskCreate(rxTaskMain, "sx_rx", RX_TASK_STACK, nullptr, RX_TASK_PRIO, &rxTask);
    radio->setDio1Action(onDio1);
  }
  if (receiverRole) {
    lastRxMs = millis();
    startRx();
  } else {
    radio->standby();
  }
  isStarted = true;
  return true;
}

bool started() { return isStarted; }

bool reconfigure(const Config& c) {
  if (!isStarted) { cfg = c; return false; }
  lock();
  bool profileChanged = (c.profile != cfg.profile);
  cfg = c;
  if (cfg.profile >= PROFILE_COUNT) cfg.profile = SX_PROFILE_DEFAULT;
  int16_t st = RADIOLIB_ERR_NONE;
  if (profileChanged) {
    st = setupModem();
  } else {
    radio->standby();
    chApplied = effectiveChannel(cfg.channel);
    pwrApplied = clampPower(cfg.powerDbm, cfg.powerCapDbm);
    st = radio->setFrequency(2400.0f + (float)chApplied);
    if (st == RADIOLIB_ERR_NONE) st = radio->setOutputPower(pwrApplied);
    if (st == RADIOLIB_ERR_NONE && cfg.profile != PROFILE_LORA_SF7) {
      uint8_t sw[4];
      syncWordFor(cfg.systemId, sw);
      st = radio->setSyncWord(sw, 4);
    }
  }
  if (isReceiver) startRx();
  unlock();
  return st == RADIOLIB_ERR_NONE;
}

const Config& config() { return cfg; }
uint8_t appliedChannel() { return chApplied; }
int8_t appliedPowerDbm() { return pwrApplied; }

bool chipAlive() {
  if (!isStarted) return false;
  lock();
  // GetStatus: 0x00 / 0xFF means nothing is answering on the bus.
  uint8_t s = radio->getStatus();
  unlock();
  return s != 0x00 && s != 0xFF;
}

// ---------------------------------------------------------------------------
// Dongle role
// ---------------------------------------------------------------------------
static inline void putHeader(uint8_t* f, uint8_t flags, uint8_t seq, uint16_t node) {
  f[H_SID] = cfg.systemId;
  f[H_FLAGS] = (uint8_t)(SXF_VER | flags);
  f[H_SEQ] = seq;
  f[H_NODE] = (uint8_t)(node & 0xFF);
  f[H_NODE + 1] = (uint8_t)(node >> 8);
}

bool transact(uint16_t node, const void* req, uint8_t len,
              uint8_t* reply, uint8_t replyCap,
              uint8_t retries, uint16_t gapUs,
              TxResult* res, StampFn stamp) {
  TxResult r = { false, 0, 0, 0 };
  if (!isStarted || len > SX_MAX_PAYLOAD) { if (res) *res = r; return false; }
  uint8_t f[SX_MAX_FRAME];
  uint8_t seq = ++txSeq;
  putHeader(f, SXF_REQ, seq, node);
  uint32_t t0 = micros();
  uint8_t dio1 = omniPins->dio1;

  for (uint8_t attempt = 0; attempt <= retries && !r.ok; attempt++) {
    if (attempt > 0 && gapUs) delayMicroseconds(gapUs);
    memcpy(f + SX_HDR_LEN, req, len);
    if (stamp) stamp(f + SX_HDR_LEN, len);
    r.tries++;
    if (radio->transmit(f, SX_HDR_LEN + len) != RADIOLIB_ERR_NONE) continue;
    armRxLength();   // transmit() left standby; restore the max RX length
    radio->startReceive();
    uint32_t w0 = micros();
    while ((uint32_t)(micros() - w0) < replyTimeoutUs) {
      if (!digitalRead(dio1)) continue;
      uint8_t in[SX_MAX_FRAME];
      size_t n = radio->getPacketLength();
      if (n > sizeof(in)) n = sizeof(in);
      bool good = radio->readData(in, n) == RADIOLIB_ERR_NONE && n >= SX_HDR_LEN &&
                  in[H_SID] == cfg.systemId &&
                  (in[H_FLAGS] & 0xF0) == SXF_VER && (in[H_FLAGS] & SXF_REPLY) &&
                  in[H_SEQ] == seq &&
                  ((uint16_t)in[H_NODE] | ((uint16_t)in[H_NODE + 1] << 8)) == node;
      if (good) {
        uint8_t pl = (uint8_t)(n - SX_HDR_LEN);
        if (reply) {
          if (pl > replyCap) pl = replyCap;
          memcpy(reply, in + SX_HDR_LEN, pl);
        }
        r.replyLen = pl;
        r.ok = true;
        break;
      }
      // Someone else's frame: keep listening for the rest of the window.
      radio->startReceive();
    }
    if (!r.ok) radio->standby();
  }
  r.us = micros() - t0;
  if (res) *res = r;
  return r.ok;
}

bool sendNoReply(uint16_t node, const void* buf, uint8_t len) {
  if (!isStarted || len > SX_MAX_PAYLOAD) return false;
  uint8_t f[SX_MAX_FRAME];
  putHeader(f, 0, ++txSeq, node);
  memcpy(f + SX_HDR_LEN, buf, len);
  lock();
  bool ok = radio->transmit(f, SX_HDR_LEN + len) == RADIOLIB_ERR_NONE;
  unlock();
  return ok;
}

float sampleRssi(uint8_t ch, uint16_t dwellUs) {
  radio->standby();
  radio->setFrequency(2400.0f + (float)ch);
  radio->startReceive();
  delayMicroseconds(dwellUs);
  float v = radio->getRSSI(false);
  radio->standby();
  return v;
}

void restoreChannel() {
  radio->standby();
  radio->setFrequency(2400.0f + (float)chApplied);
}

}  // namespace omni_sx
