#pragma once

// v44: radio TX power / RX gain, shared by the receiver and dongle roles and
// by both radios. The host sets them over the air (rxcfg `txp` / `rxg`) for
// receivers and with the JSON keys `rf_pwr` / `rf_rxg` for the dongle; both
// ends persist them in NVS.
//
// TX power is dBm at the radio chip's output pin, the same number for both
// radios:
//   * nRF24: the four PA levels, MIN / LOW / HIGH / MAX = -18 / -12 / -6 /
//     0 dBm. A request maps to the nearest level. Pre-v6 boards never go
//     above HIGH (their boot default).
//   * SX1280: -18 .. SX_PWR_HARD_MAX_DBM (-3), lowered further by the stored
//     cap (omni_sx::clampPower). The RFX2401C adds about 25 dB after it.
//
// RX gain byte:
//   bits 0-3  SX1280 LNA gain, 0 = automatic (AGC), 1..13 = manual (13 max).
//             Always 0 on the nRF24.
//   bit 4     Boost. SX1280: high-sensitivity mode (about +3 dB sensitivity,
//             a little more RX current). nRF24: LNA_HCURR, which only clone
//             chips such as the Si24R1 act on; a genuine nRF24L01+ ignores it.
//
// Defaults reproduce the behaviour before v44: nRF24 at its board's PA level
// with LNA_HCURR set (RF24's default), SX1280 on AGC without boost.

#include <Arduino.h>

#define RF_RXG_GAIN_MASK  0x0F
#define RF_RXG_BOOST      0x10
#define RF_RXG_GAIN_MAX   13
#define RF_RXG_NRF_DEFAULT RF_RXG_BOOST
#define RF_RXG_SX_DEFAULT  0x00
// NVS value meaning "never set": use the radio's default.
#define RF_RXG_UNSET      0xFF
#define NRF_PWR_UNSET     127

// NVS keys (namespace OMNI_NVS_NAMESPACE). The SX1280 power lives in the
// older "sx_pwr" key (SETSX).
#define OMNI_NVS_KEY_NRF_PWR "nrf_pwr"
#define OMNI_NVS_KEY_RF_RXG  "rf_rxg"
#define OMNI_NVS_KEY_SX_PWR  "sx_pwr"

// Keep only the bits the radio acts on; an out-of-range manual gain is
// lowered to the maximum.
static inline uint8_t omniSanitizeRxGain(uint8_t g, bool sx) {
  if (g == RF_RXG_UNSET) return sx ? RF_RXG_SX_DEFAULT : RF_RXG_NRF_DEFAULT;
  uint8_t boost = g & RF_RXG_BOOST;
  if (!sx) return boost;
  uint8_t gain = g & RF_RXG_GAIN_MASK;
  if (gain > RF_RXG_GAIN_MAX) gain = RF_RXG_GAIN_MAX;
  return boost | gain;
}

// ---- nRF24 PA levels (RF24_PA_MIN .. RF24_PA_MAX = 0 .. 3) -----------------
static inline int8_t omniNrfMaxDbm(uint8_t boardVersion) {
  return boardVersion < 6 ? -6 : 0;
}
static inline int8_t omniNrfLevelDbm(uint8_t level) {
  return (int8_t)(-18 + 6 * (level > 3 ? 3 : level));
}
// NRF_PWR_UNSET means the board default (its maximum).
static inline uint8_t omniNrfLevel(int8_t dbm, uint8_t boardVersion) {
  int8_t maxDbm = omniNrfMaxDbm(boardVersion);
  if (dbm == NRF_PWR_UNSET || dbm > maxDbm) dbm = maxDbm;
  if (dbm >= -3)  return 3;
  if (dbm >= -9)  return 2;
  if (dbm >= -15) return 1;
  return 0;
}
