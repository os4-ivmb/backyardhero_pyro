#include "omni_sx.h"
#include "omni_radio_power.h"
#include "omni_link.h"

#include <SPI.h>
#include <RadioLib.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <esp_timer.h>

namespace omni_sx {

// Frame header (SX_HDR_LEN bytes).
#define H_SID   0
#define H_FLAGS 1
#define H_SEQ   2
#define H_NODE  3   // 2 bytes, little-endian: destination of a request, source of a reply

#define SXF_REQ   0x01   // unicast request, answer with the reply payload
#define SXF_REPLY 0x02   // receiver -> dongle reply
// v45 link quality (T2). On a request: "append the link trailer to your
// reply". On a reply: the last SX_LQ_TRAILER bytes are [rssi int8 dBm][snr
// int8 dB x4] for the request as the receiver heard it. Older receivers
// ignore the request bit and never set the reply bit; older dongles never
// ask. So mixed versions keep working, just without uplink numbers.
#define SXF_LQ    0x04
#define SX_LQ_TRAILER 2
#define SXF_VER   0x10   // header version 1 (upper nibble)

// v45 (T8): the hot path (transmit, receive, read) writes the SX1280
// commands directly instead of through RadioLib's blocking transmit() /
// startReceive() / readData(), which add standby round trips, re-send the
// IRQ mapping and buffer pointers every time, and need the setSyncWord()
// workaround to restore the RX length (v43). RadioLib still does setup.
// 0 restores the v44 RadioLib path, for an A/B comparison on hardware.
#ifndef SX_FAST_PATH
#define SX_FAST_PATH 1
#endif
// LoRa preamble, symbols (as passed to begin()).
#define SX_LORA_PREAMBLE_SYMS 12

// SPI clock. SX1280 allows 18 MHz; 8 MHz leaves margin for the board.
#define SX_SPI_HZ 8000000

// FLRC preamble length in bits, as passed to beginFLRC (also used by
// airTimeUs below). v53: 32, the longest the chip takes (was 16), for more
// AGC settling time; +25 us a frame at 650 kb/s.
#define SX_FLRC_PREAMBLE_BITS 32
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
    spi_.transferBytes(out, in, len);   // v53: was one call per byte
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
  using SX128x::setPacketParamsGFSK;
  using SX128x::setPacketParamsLoRa;
  using SX128x::writeBuffer;
  using SX128x::readBuffer;
  using SX128x::setTx;
  using SX128x::setRx;
  using SX128x::setDioIrqParams;
  using SX128x::setBufferBaseAddress;
};

static Module*     mod = nullptr;
static OmniSx1280* radio = nullptr;
static Config   cfg;
static uint8_t  chApplied = SX_CH_DEFAULT;   // primary channel
static uint8_t  chTuned = SX_CH_DEFAULT;     // where the chip is now (v53)
static uint8_t  clockPath = 1;               // clockPathMs()
static int8_t   pwrApplied = SX_PWR_DEFAULT_DBM;
static uint8_t  rxgApplied = RF_RXG_SX_DEFAULT;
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
// v53 backup channel search (omni_link.h). The silence limit is set by the
// main loop, the rest belongs to the radio task (under the lock).
static OmniHunt hunt;
static volatile uint32_t huntSilenceMs = HUNT_SILENCE_MIN_MS;
static volatile uint32_t dropped = 0;
// micros() at the last DIO1 rising edge (receiver ISR).
static volatile uint32_t dio1Us = 0;
// Link quality of the last frame received (either role), from
// GetPacketStatus. SX_LQ_NONE until a frame has arrived.
static int8_t lastPktRssi = SX_LQ_NONE;
static int8_t lastPktSnr4 = SX_LQ_NONE;

// Dongle-role state.
static uint8_t txSeq = 0;

// GetPacketStatus for the frame just received: RSSI at the chip (dBm) and,
// on LoRa, SNR in dB x4. One SPI read; valid until the next packet. Caller
// holds the lock (receiver) or owns the radio (dongle).
static void readPacketQuality(int8_t* rssi, int8_t* snr4) {
  uint8_t ps[5] = { 0 };
  mod->SPIreadStream(RADIOLIB_SX128X_CMD_GET_PACKET_STATUS, ps, 5);
  int v;
  if (cfg.profile == PROFILE_LORA_SF7) {
    v = -(int)ps[0] / 2;
    int8_t snr = (int8_t)ps[1];
    // Below the noise floor the sync RSSI over-reads by the SNR deficit
    // (datasheet 11.8.2), as RadioLib's getRSSI() does.
    if (snr < 0) v -= snr / 4;
    *snr4 = snr;
  } else {
    v = -(int)ps[1] / 2;
    *snr4 = SX_LQ_NONE;
  }
  if (v < -127) v = -127;
  if (v > 20) v = 20;
  *rssi = (int8_t)v;
}

static inline void lock()   { if (spiMutex) xSemaphoreTake(spiMutex, portMAX_DELAY); }
static inline void unlock() { if (spiMutex) xSemaphoreGive(spiMutex); }

uint8_t effectiveChannel(uint8_t requested) {
  return (requested >= SX_CH_MIN && requested <= SX_CH_MAX) ? requested : SX_CH_DEFAULT;
}

static inline uint8_t backupChannelNow() { return omniBackupChannel(chApplied); }

// Move the chip to a channel. Caller holds the lock; standby only.
static void tune(uint8_t ch) {
  if (ch == chTuned) return;
  if (radio->setFrequency(2400.0f + (float)ch) == RADIOLIB_ERR_NONE) chTuned = ch;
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

#if SX_FAST_PATH
static void fastInit();
#endif

// v44: RX gain (omni_radio_power.h). The registers are lost on a chip reset,
// so setupModem() re-applies it. Caller holds the lock; the chip must be in
// standby.
static int16_t applyRxGain() {
  rxgApplied = omniSanitizeRxGain(cfg.rxGain, true);
  int16_t st = radio->setHighSensitivityMode((rxgApplied & RF_RXG_BOOST) != 0);
  if (st != RADIOLIB_ERR_NONE) return st;
  return radio->setGainControl(rxgApplied & RF_RXG_GAIN_MASK);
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
  st = applyRxGain();
  if (st != RADIOLIB_ERR_NONE) return st;
  // Reply window: the receiver needs to finish receiving our frame, wake
  // its task, read it and transmit a full-size reply.
  replyTimeoutUs = airTimeUs(SX_HDR_LEN + 40) + SX_REPLY_TURNAROUND_US;
  clockPath = omniClockPathMs(airTimeUs(SX_HDR_LEN + 10));   // CLOCK_SYNC is 10 bytes
  chTuned = chApplied;
  hunt.reset(millis());
#if SX_FAST_PATH
  fastInit();
#endif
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

#if SX_FAST_PATH
// ---------------------------------------------------------------------------
// Direct hot path (T8)
// ---------------------------------------------------------------------------
// LoRa preamble as the SX1280 encodes it (mantissa / exponent), the same
// rounding RadioLib's setPreambleLength() uses.
static uint8_t loraPreambleCode() {
  for (uint8_t e = 1; e <= 15; e++)
    for (uint8_t m = 1; m <= 15; m++)
      if ((uint32_t)m << e >= SX_LORA_PREAMBLE_SYMS) return (uint8_t)((e << 4) | m);
  return 0x16;
}

// SetPacketParams with the given payload length and everything else as
// setupModem() configured it. FLRC (variable length) uses the length as
// the longest frame it will accept on receive, so RX passes 255.
static int16_t setPacketLen(uint8_t len) {
  if (cfg.profile == PROFILE_LORA_SF7) {
    return radio->setPacketParamsLoRa(loraPreambleCode(), RADIOLIB_SX128X_LORA_HEADER_EXPLICIT, len,
                                      RADIOLIB_SX128X_LORA_CRC_ON, RADIOLIB_SX128X_LORA_IQ_STANDARD);
  }
  return radio->setPacketParamsGFSK((uint8_t)(((SX_FLRC_PREAMBLE_BITS / 4) - 1) << 4), 4,
                                    RADIOLIB_SX128X_GFSK_FLRC_SYNC_WORD_1, RADIOLIB_SX128X_GFSK_FLRC_CRC_2_BYTE,
                                    RADIOLIB_SX128X_GFSK_BLE_WHITENING_OFF, RADIOLIB_SX128X_GFSK_FLRC_PACKET_VARIABLE,
                                    len);
}

// Once after every modem setup (and after anything that goes through
// RadioLib's startReceive, which remaps the IRQs): buffers at 0, DIO1 on
// TX done / RX done / timeout.
static void fastInit() {
  radio->standby();
  radio->setBufferBaseAddress(0, 0);
  radio->setDioIrqParams(RADIOLIB_SX128X_IRQ_TX_DONE | RADIOLIB_SX128X_IRQ_RX_DONE |
                         RADIOLIB_SX128X_IRQ_CRC_ERROR | RADIOLIB_SX128X_IRQ_HEADER_ERROR |
                         RADIOLIB_SX128X_IRQ_RX_TX_TIMEOUT,
                         RADIOLIB_SX128X_IRQ_TX_DONE | RADIOLIB_SX128X_IRQ_RX_DONE |
                         RADIOLIB_SX128X_IRQ_RX_TX_TIMEOUT);
  radio->clearIrqStatus();
}

// Continuous receive. The chip must be in standby. It stays in RX after
// each frame, so only a transmit has to restart it.
static void fastRx() {
  if (cfg.profile != PROFILE_LORA_SF7) setPacketLen(0xFF);
  radio->clearIrqStatus();
  mod->setRfSwitchState(Module::MODE_RX);
  radio->setRx(RADIOLIB_SX128X_RX_TIMEOUT_INF);
}

// Transmit one frame and wait for TX done (the chip then drops to standby
// by itself). From standby. *doneUs = micros() at TX done.
static bool fastTx(const uint8_t* f, uint8_t n, uint32_t* doneUs) {
  setPacketLen(n);
  radio->writeBuffer(f, n, 0);
  radio->clearIrqStatus();
  mod->setRfSwitchState(Module::MODE_TX);
  radio->setTx();
  uint32_t t0 = micros();
  uint32_t lim = airTimeUs(n) + 2000;
  uint8_t dio1 = omniPins->dio1;
  while (!digitalRead(dio1)) {
    if ((uint32_t)(micros() - t0) > lim) {
      radio->standby();
      radio->clearIrqStatus();
      return false;
    }
  }
  if (doneUs) *doneUs = micros();
  mod->setRfSwitchState(Module::MODE_IDLE);
  radio->clearIrqStatus();
  return true;
}

// The frame behind a DIO1 edge in receive: its length, or -1 (CRC / header
// error, timeout, or nothing received). Clears the IRQs; the chip stays in
// RX.
static int fastRead(uint8_t* buf, uint8_t cap) {
  uint16_t irq = radio->getIrqStatus();
  if (!(irq & RADIOLIB_SX128X_IRQ_RX_DONE) ||
      (irq & (RADIOLIB_SX128X_IRQ_CRC_ERROR | RADIOLIB_SX128X_IRQ_HEADER_ERROR))) {
    radio->clearIrqStatus();
    return -1;
  }
  uint8_t st[2] = { 0, 0 };
  mod->SPIreadStream(RADIOLIB_SX128X_CMD_GET_RX_BUFFER_STATUS, st, 2);
  uint8_t n = st[0];
  if (n > cap) n = cap;
  radio->readBuffer(buf, n, st[1]);
  radio->clearIrqStatus();
  return n;
}
#endif  // SX_FAST_PATH

static void startRx() {
  radio->standby();
#if SX_FAST_PATH
  fastRx();
#else
  armRxLength();
  radio->startReceive();
#endif
}

// ---------------------------------------------------------------------------
// Receiver role
// ---------------------------------------------------------------------------
static void IRAM_ATTR onDio1() {
  dio1Us = (uint32_t)esp_timer_get_time();
  BaseType_t woken = pdFALSE;
  if (rxTask) vTaskNotifyGiveFromISR(rxTask, &woken);
  portYIELD_FROM_ISR(woken);
}

static void sendReplyFrame(uint8_t seq, bool withLq) {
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
  if (withLq && n + SX_LQ_TRAILER <= SX_MAX_PAYLOAD) {
    f[H_FLAGS] |= SXF_LQ;
    f[SX_HDR_LEN + n] = (uint8_t)lastPktRssi;
    f[SX_HDR_LEN + n + 1] = (uint8_t)lastPktSnr4;
    n += SX_LQ_TRAILER;
  }
#if SX_FAST_PATH
  // From RX: standby, send, and back to RX right away.
  radio->standby();
  fastTx(f, SX_HDR_LEN + n, nullptr);
  fastRx();
#else
  radio->transmit(f, SX_HDR_LEN + n);
#endif
}

static void handleRxFrame(const uint8_t* buf, size_t len, uint32_t rxMs, uint32_t rxUs) {
  if (len < SX_HDR_LEN) return;
  if (buf[H_SID] != cfg.systemId) return;
  uint8_t flags = buf[H_FLAGS];
  if ((flags & 0xF0) != SXF_VER) return;
  if (flags & SXF_REPLY) return;   // another receiver's reply
  hunt.heard(rxMs);                // the dongle is on this channel
  uint16_t node = (uint16_t)buf[H_NODE] | ((uint16_t)buf[H_NODE + 1] << 8);
  bool bcast = (node == SX_NODE_BROADCAST);
  if (!bcast && node != selfNode) return;
  const uint8_t* pl = buf + SX_HDR_LEN;
  uint8_t plen = (uint8_t)(len - SX_HDR_LEN);

  if (!bcast && (flags & SXF_REQ)) {
    uint8_t seq = buf[H_SEQ];
    uint16_t c = crc16(pl, plen);
    bool dup = haveLastSeq && seq == lastSeq && c == lastCrc && (rxMs - lastSeqMs) < DUP_WINDOW_MS;
    // v53: never acknowledge a command that can't be delivered. Without a
    // reply or a recorded seq, the dongle's retry gets another chance. This
    // task is the queue's only writer, so the space can't vanish.
    if (!dup && plen > 0 && uxQueueSpacesAvailable(rxQueue) == 0) { dropped++; return; }
    sendReplyFrame(seq, (flags & SXF_LQ) != 0);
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
  fr.rxUs = rxUs;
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
#if SX_FAST_PATH
  // Continuous RX: the chip is still receiving. A reply (sendReplyFrame)
  // re-enters RX itself; anything else leaves it as it is.
  uint32_t rxUs = dio1Us;
  uint8_t buf[SX_MAX_FRAME];
  int n = fastRead(buf, sizeof(buf));
  if (n >= 0) {
    uint32_t rxMs = millis();
    lastRxMs = rxMs;
    readPacketQuality(&lastPktRssi, &lastPktSnr4);
    handleRxFrame(buf, (size_t)n, rxMs, rxUs);
  }
  return;
#else
  uint16_t irq = radio->getIrqStatus();
  if (irq & RADIOLIB_SX128X_IRQ_RX_DONE) {
    uint8_t buf[SX_MAX_FRAME];
    size_t len = radio->getPacketLength();
    if (len > sizeof(buf)) len = sizeof(buf);
    uint32_t rxMs = millis();
    int16_t st = radio->readData(buf, len);   // standby + read + clear IRQs
    lastRxMs = rxMs;
    if (st == RADIOLIB_ERR_NONE) {
      readPacketQuality(&lastPktRssi, &lastPktSnr4);
      handleRxFrame(buf, len, rxMs, dio1Us);
    }
  } else {
    radio->clearIrqStatus();
  }
  startRx();
#endif
}

// v53: look for the dongle on the other channel after a silence.
static void serviceHunt() {
  if (!isStarted || !hunt.due(millis(), huntSilenceMs)) return;
  radio->standby();
  tune(hunt.onBackup ? backupChannelNow() : chApplied);
  startRx();
}

static void rxTaskMain(void*) {
  for (;;) {
    ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(100));
    lock();
    serviceRadioIrq();
    serviceHunt();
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
int8_t lastRxRssi() { return lastPktRssi; }
int8_t lastRxSnr4() { return lastPktSnr4; }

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
    chTuned = chApplied;
    hunt.reset(millis());
    if (st == RADIOLIB_ERR_NONE) st = radio->setOutputPower(pwrApplied);
    if (st == RADIOLIB_ERR_NONE && cfg.profile != PROFILE_LORA_SF7) {
      uint8_t sw[4];
      syncWordFor(cfg.systemId, sw);
      st = radio->setSyncWord(sw, 4);
    }
    if (st == RADIOLIB_ERR_NONE) st = applyRxGain();
#if SX_FAST_PATH
    fastInit();
#endif
  }
  if (isReceiver) startRx();
  unlock();
  return st == RADIOLIB_ERR_NONE;
}

const Config& config() { return cfg; }
uint8_t appliedChannel() { return chApplied; }
uint8_t backupChannel() { return backupChannelNow(); }
uint8_t clockPathMs() { return clockPath; }
void setHuntSilence(uint32_t ms) { huntSilenceMs = ms; }
int8_t appliedPowerDbm() { return pwrApplied; }
uint8_t appliedRxGain() { return rxgApplied; }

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
              TxResult* res, StampFn stamp, ChannelPlan plan) {
  TxResult r = { false, 0, 0, 0, SX_LQ_NONE, SX_LQ_NONE, SX_LQ_NONE, SX_LQ_NONE, 0, 0, false };
  if (!isStarted || len > SX_MAX_PAYLOAD) { if (res) *res = r; return false; }
  uint8_t f[SX_MAX_FRAME];
  uint8_t seq = ++txSeq;
  putHeader(f, SXF_REQ | SXF_LQ, seq, node);
  uint32_t t0 = micros();
  uint8_t dio1 = omniPins->dio1;

  for (uint8_t attempt = 0; attempt <= retries && !r.ok; attempt++) {
    if (attempt > 0 && gapUs) delayMicroseconds(gapUs);
    memcpy(f + SX_HDR_LEN, req, len);
    if (stamp) stamp(f + SX_HDR_LEN, len);
    r.tries++;
    bool onBackup = plan == CH_BACKUP_FIRST;
    if (plan != CH_PRIMARY_ONLY && omniAttemptOnOther(attempt)) onBackup = !onBackup;
    tune(onBackup ? backupChannelNow() : chApplied);
    uint32_t txDone = 0;
#if SX_FAST_PATH
    if (!fastTx(f, SX_HDR_LEN + len, &txDone)) continue;
    fastRx();
#else
    if (radio->transmit(f, SX_HDR_LEN + len) != RADIOLIB_ERR_NONE) continue;
    txDone = micros();
    armRxLength();   // transmit() left standby; restore the max RX length
    radio->startReceive();
#endif
    uint32_t w0 = micros();
    while ((uint32_t)(micros() - w0) < replyTimeoutUs) {
      if (!digitalRead(dio1)) continue;
      uint32_t rxDone = micros();
      uint8_t in[SX_MAX_FRAME];
#if SX_FAST_PATH
      int got = fastRead(in, sizeof(in));
      size_t n = got > 0 ? (size_t)got : 0;
      bool good = got >= 0 && n >= SX_HDR_LEN &&
#else
      size_t n = radio->getPacketLength();
      if (n > sizeof(in)) n = sizeof(in);
      bool good = radio->readData(in, n) == RADIOLIB_ERR_NONE && n >= SX_HDR_LEN &&
#endif
                  in[H_SID] == cfg.systemId &&
                  (in[H_FLAGS] & 0xF0) == SXF_VER && (in[H_FLAGS] & SXF_REPLY) &&
                  in[H_SEQ] == seq &&
                  ((uint16_t)in[H_NODE] | ((uint16_t)in[H_NODE + 1] << 8)) == node;
      if (good) {
        uint8_t pl = (uint8_t)(n - SX_HDR_LEN);
        readPacketQuality(&r.rssiDown, &r.snrDown4);
        if ((in[H_FLAGS] & SXF_LQ) && pl >= SX_LQ_TRAILER) {
          pl -= SX_LQ_TRAILER;
          r.rssiUp = (int8_t)in[SX_HDR_LEN + pl];
          r.snrUp4 = (int8_t)in[SX_HDR_LEN + pl + 1];
        }
        if (reply) {
          if (pl > replyCap) pl = replyCap;
          memcpy(reply, in + SX_HDR_LEN, pl);
        }
        r.replyLen = pl;
        r.ok = true;
        r.backup = onBackup;
        r.txDoneUs = txDone;
        r.rxDoneUs = rxDone;
        break;
      }
      // Someone else's frame: keep listening for the rest of the window.
#if !SX_FAST_PATH
      radio->startReceive();   // (the fast path never left RX)
#endif
    }
    radio->standby();
  }
  r.us = micros() - t0;
  if (res) *res = r;
  return r.ok;
}

bool sendNoReply(uint16_t node, const void* buf, uint8_t len, bool onBackup) {
  if (!isStarted || len > SX_MAX_PAYLOAD) return false;
  uint8_t f[SX_MAX_FRAME];
  putHeader(f, 0, ++txSeq, node);
  memcpy(f + SX_HDR_LEN, buf, len);
  lock();
#if SX_FAST_PATH
  radio->standby();
  tune(onBackup ? backupChannelNow() : chApplied);
  bool ok = fastTx(f, SX_HDR_LEN + len, nullptr);
#else
  radio->standby();
  tune(onBackup ? backupChannelNow() : chApplied);
  bool ok = radio->transmit(f, SX_HDR_LEN + len) == RADIOLIB_ERR_NONE;
#endif
  unlock();
  return ok;
}

float sampleRssi(uint8_t ch, uint16_t dwellUs) {
  radio->standby();
  tune(ch);
  radio->startReceive();
  delayMicroseconds(dwellUs);
  float v = radio->getRSSI(false);
  radio->standby();
  return v;
}

void restoreChannel() {
  radio->standby();
  tune(chApplied);
#if SX_FAST_PATH
  fastInit();   // sampleRssi went through RadioLib's startReceive
#endif
}

}  // namespace omni_sx
