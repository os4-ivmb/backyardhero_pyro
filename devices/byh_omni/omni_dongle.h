#pragma once

#include <Arduino.h>
#include <Adafruit_NeoPixel.h>

#include "omni_pins.h"

// 13-bit BOARD_CT. The high band includes both an open line and a promoter.
// Reserve just the bottom ~0.8% for a directly grounded end cap. A short
// or a failed ADC can look identical, so keep local outputs disabled.
constexpr int END_CAP_ADC_MAX = 64;
constexpr int DONGLE_SENSE_ADC_MIN = 7000;

struct OmniBoardSense {
  int average;
  int minimum;
  int maximum;
};

struct OmniDongleConfig {
  uint8_t  boardVersion;
  uint16_t boardCountAdcBoot;  // 13-bit average used for role selection
  bool     switchlessBase;     // fixed at boot, independent of later ADC samples
  // v37: radio fitted to this board (omniSelectHardware()) and the stored
  // SX1280 link settings (NVS sx_prof / sx_pwr / sx_pcap, SETSX).
  OmniRadioKind radio;
  uint8_t  sxProfile;
  int8_t   sxPowerDbm;
  int8_t   sxPowerCapDbm;
  // v44: nRF24 TX power and RX gain byte as stored in NVS (NRF_PWR_UNSET /
  // RF_RXG_UNSET when never set). See omni_radio_power.h.
  int8_t   nrfPowerDbm;
  uint8_t  rxGainRaw;
  // v45: RF channel / system ID as stored in NVS (rf_ch / rf_sid). The hub
  // role still prefers its own hub_rfch.
  uint8_t  rfChannel;
  uint8_t  rfSystemId;
  // v45 (T9): fingerprint of the RF2 network key in NVS (SETKEY), -1 if none.
  // A function because SETKEY can change it while running.
  int32_t (*rfKeyFingerprint)();
  uint16_t fwVersion;
  const char* ident;
  // true: WiFi AP + WebSocket host link. false: USB serial host link.
  bool     hubMode;
  // The omni's on-board status LEDs (connection indicator in dongle roles).
  Adafruit_NeoPixel* statusStrip;
  uint8_t  statusLedCount;
  // Status pixels on the base expansion board, driven from LED_PIN.
  uint8_t  hostPixelCount;
  // Bit indexes on the base expansion board's input (74HC165) / output (74HC595)
  // shift registers.
  uint8_t  armInputIndex;
  uint8_t  startInputIndex;
  uint8_t  manualInputIndex;
  uint8_t  rf433OutputIndex;
  // Offered every USB serial line before the dongle parser; returns true if
  // it consumed the line (GETID / SETID / SETBOARD / ...). Not offered lines
  // that arrive over WiFi.
  bool (*provisioningHook)(const char* line);
};

namespace omni_dongle {

// Snapshot of the base expansion board's input shift register. Bit N = input N,
// 1 = switch closed. Requires the SHIFT_IN pins to be configured.
uint8_t readHostInputs();

// Blocks until the host link is ready to run (USB serial opened, or the
// WiFi AP is up) and the radio responds.
void setup(const OmniDongleConfig& cfg);
void loop();

// v47: RF trace level (0 off, 1 summary, 2 every exchange). Also set by the
// host's `trace <n>` line.
void setTraceLevel(uint8_t lv);
uint8_t traceLevel();

}  // namespace omni_dongle
