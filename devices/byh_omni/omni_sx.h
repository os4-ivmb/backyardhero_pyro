#pragma once

// SX1280 link layer for Omni v11 and v12 (RadioLib SX1280 + RFX2401C PA/LNA).
//
// The nRF24 gave the protocol hardware auto-ACK with ACK payloads, auto
// retransmit, hardware duplicate suppression and per-pipe addressing. This
// layer provides the same services in software so the protocol code above
// it is unchanged:
//
//   * Frame = [systemId][flags][seq][node lo][node hi] + payload. The FLRC
//     sync word is also derived from the system ID, so a neighbouring
//     system's frames are mostly rejected in hardware.
//   * Request / reply: the dongle sends a request (SXF_REQ) to one node and
//     listens for a reply. The receiver's radio task answers at once with
//     its pre-loaded reply payload (the equivalent of the nRF ACK payload,
//     loaded by the protocol code with setReply()), then hands the request
//     to the main loop.
//   * Software retries on the dongle; every retry carries the same seq and
//     the receiver answers a duplicate again without re-delivering it, so a
//     retried MANUAL_FIRE never fires twice.
//   * v53: retries alternate with a backup channel, and a receiver that
//     stops hearing the dongle searches both (omni_link.h).
//   * Broadcast (node 0xFFFF) and no-reply unicast frames are never
//     answered.
//   * DIO1 (RX / TX done) drives the receiver task by interrupt; the dongle
//     waits on it inline (its loop does nothing else during an exchange).
//
// Transmit power is clamped centrally (clampPower): the RFX2401C TXRX
// input is +5 dBm absolute max and the PA (about 25 dB gain) saturates near
// +22 dBm out. Nothing reaches RadioLib without passing through the clamp.

#include <Arduino.h>
#include "omni_pins.h"

namespace omni_sx {

#define SX_MAX_FRAME      127
#define SX_HDR_LEN        5
#define SX_MAX_PAYLOAD    (SX_MAX_FRAME - SX_HDR_LEN)   // 122
#define SX_NODE_DONGLE    0x0000
#define SX_NODE_BROADCAST 0xFFFF
// Link-quality value meaning "not measured" (int8).
#define SX_LQ_NONE        (-128)

// Output power at the SX1280 pin, dBm. The hard ceiling is compile-time
// and below the RFX2401C 0..+5 dBm input limit; a stored (regional) cap can
// only lower it.
#define SX_PWR_HARD_MAX_DBM (-3)
#define SX_PWR_MIN_DBM      (-18)
#define SX_PWR_DEFAULT_DBM  (-10)
static_assert(SX_PWR_HARD_MAX_DBM <= 0, "SX1280 drive must stay below the RFX2401C input limit");

// Channel numbering matches the nRF24: centre = 2400 + ch MHz. Any channel
// the SX1280 can tune (0..100 = 2400..2500 MHz) is used as given, so the
// fleet's channel 85 (2485 MHz) works unchanged. Values the SX1280 can't
// tune map to SX_CH_DEFAULT; both ends apply the same mapping, so a dongle
// and receiver given the same stored channel always meet.
#define SX_CH_MIN     0
#define SX_CH_MAX     100
#define SX_CH_DEFAULT 85
uint8_t effectiveChannel(uint8_t requested);

enum Profile : uint8_t {
  PROFILE_FLRC_1300 = 0,   // FLRC 1.3 Mb/s, CR 3/4
  PROFILE_FLRC_650  = 1,   // FLRC 650 kb/s, CR 3/4 (default)
  PROFILE_FLRC_325  = 2,   // FLRC 325 kb/s, CR 1/2
  PROFILE_LORA_SF7  = 3,   // LoRa SF7 / BW 812.5 kHz / CR 4/7 (robust)
  PROFILE_COUNT
};
#define SX_PROFILE_DEFAULT ((uint8_t)1)   // PROFILE_FLRC_650

struct Config {
  uint8_t channel;      // requested; effectiveChannel() is applied
  uint8_t systemId;
  uint8_t profile;      // Profile
  int8_t  powerDbm;     // requested; clampPower() is applied
  int8_t  powerCapDbm;  // stored regional cap (<= SX_PWR_HARD_MAX_DBM)
  uint8_t rxGain;       // v44: RX gain byte (omni_radio_power.h)
};

// The only function that turns a requested power into one RadioLib sees.
int8_t clampPower(int8_t requestedDbm, int8_t capDbm);

// receiverRole: start the interrupt-driven radio task (receiver), or run
// inline (dongle). myNode is the receiver's NODE_ID (0 for the dongle).
bool begin(const Config& cfg, uint16_t myNode, bool receiverRole);
bool started();
// Apply a new channel / system ID / profile / power / RX gain. A profile
// change re-runs the modem setup.
bool reconfigure(const Config& cfg);
const Config& config();          // as requested
uint8_t appliedChannel();        // primary
uint8_t backupChannel();         // v53: derived from it (omni_link.h)
// v53: transmit-to-receive delay of a CLOCK_SYNC on this profile, ms.
uint8_t clockPathMs();
int8_t  appliedPowerDbm();
uint8_t appliedRxGain();
// One GetStatus round trip; false if the chip doesn't answer sanely.
bool chipAlive();
// Longest payload a frame can carry.
inline uint8_t maxPayload() { return SX_MAX_PAYLOAD; }

// ---- receiver role --------------------------------------------------------
struct RxFrame {
  uint8_t  len;
  bool     broadcast;
  uint32_t rxMs;          // millis() when RX_DONE was serviced
  uint32_t rxUs;          // v45: micros() at the RX_DONE interrupt (T11 time sync)
  uint8_t  data[SX_MAX_PAYLOAD];
};
// The payload answered to the next request(s); stays until replaced.
void setReply(const void* buf, uint8_t len);
// Next request / broadcast for the protocol code, if any.
bool pop(RxFrame& f);
// Restart reception (disconnect recovery).
void rearm();
uint32_t droppedFrames();
// v53: search the backup channel after this long without the dongle.
void setHuntSilence(uint32_t ms);
// Link quality of the last frame this receiver received (SX_LQ_NONE if
// none yet): RSSI dBm at the chip, SNR dB x4 (LoRa only).
int8_t lastRxRssi();
int8_t lastRxSnr4();

// ---- dongle role ----------------------------------------------------------
// Called right before each transmit attempt with the payload, so a
// CLOCK_SYNC can be stamped as late as possible on every retry.
typedef void (*StampFn)(uint8_t* payload, uint8_t len);

struct TxResult {
  bool     ok;
  uint8_t  tries;       // transmissions used (1 = first attempt answered)
  uint32_t us;          // first transmit to reply (or give-up)
  uint8_t  replyLen;
  // v45 link quality of the exchange that succeeded (SX_LQ_NONE if not
  // known). Down = the reply as this dongle heard it; up = the request as
  // the receiver heard it (receivers v45+). RSSI dBm at the SX1280 pin
  // (after the RFX2401C LNA); SNR dB x4, LoRa only.
  int8_t   rssiDown, snrDown4;
  int8_t   rssiUp, snrUp4;
  // v45 (T8): micros() when the answered request finished transmitting and
  // when its reply finished arriving (0 if none). For time sync (T11).
  uint32_t txDoneUs, rxDoneUs;
  bool     backup;      // v53: answered on the backup channel
};

// v53: which channels an exchange may use. Only receivers that report a
// backup channel (config extension) listen there.
enum ChannelPlan : uint8_t { CH_PRIMARY_ONLY, CH_PRIMARY_FIRST, CH_BACKUP_FIRST };

// Request / reply exchange with up to `retries` retransmissions spaced by
// gapUs. reply may be null. Returns true when a reply arrived.
bool transact(uint16_t node, const void* req, uint8_t len,
              uint8_t* reply, uint8_t replyCap,
              uint8_t retries, uint16_t gapUs,
              TxResult* res, StampFn stamp = nullptr,
              ChannelPlan plan = CH_PRIMARY_ONLY);
// Unacknowledged frame (node may be SX_NODE_BROADCAST).
bool sendNoReply(uint16_t node, const void* buf, uint8_t len, bool onBackup = false);
// Instantaneous RSSI (dBm) on a channel, for the spectrum scan. Leaves the
// radio in standby; call reconfigure()/restore afterwards.
float sampleRssi(uint8_t ch, uint16_t dwellUs);
void restoreChannel();

}  // namespace omni_sx
