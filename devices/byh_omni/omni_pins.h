#pragma once

#include <stdint.h>

// GPIO assignments for the omni (receiver PCB), shared by every role.
//
// The radio, board-count and battery pins differ between hardware
// revisions; they live in an OmniPinSet chosen once at boot by
// omniSelectHardware() (omni_hw.cpp) and read through `omniPins`.
// Everything else is identical on every revision.

#define RF24_CE_PIN_V6_PLUS 37
#define RF24_CSN_PIN_V6_PLUS 36
#define RF24_CE_PIN_PRE_V6 34
#define RF24_CSN_PIN_PRE_V6 33

#define LED_PIN 11
#define STATUS_LED_PIN 17
#define STATUS_LED_COUNT 3

#define SHIFT_OUT_CLOCK 10
#define SHIFT_OUT_LATCH 9
#define SHIFT_OUT_OE 13
#define SHIFT_OUT_DATA 7

#define SHIFT_IN_CLOCK 6
#define SHIFT_IN_LATCH 5
#define SHIFT_IN_DATA 12

// Identity, receiver config, and hub WiFi settings all live here so WIPEID
// factory-resets every role at once.
#define OMNI_NVS_NAMESPACE "byh_omni"

// ---------------------------------------------------------------------------
// Per-revision pins.
//
//   rev     radio    SCK MISO MOSI CS  CE/NRESET BUSY DIO1 RXEN TXEN  CT BATT
//   pre-v6  nRF24    36  37   35   33  34        -    -    -    -     2  3
//   v6-v10  nRF24    35  33   34   36  37        -    -    -    -     2  3
//   v11+    SX1280   34  36   35   33  21        38   37   1    2     3  4
//
// v11: NSS (33) has a 1k pull-up; RXEN / TXEN (to the RFX2401C) each have a
// 100k pull-down, so the PA/LNA is shut down until firmware drives them.
// ---------------------------------------------------------------------------
enum OmniRadioKind : uint8_t {
  OMNI_RADIO_NRF24  = 0,
  OMNI_RADIO_SX1280 = 1,
};

#define OMNI_PIN_NONE 0xFF

struct OmniPinSet {
  uint8_t rev;        // lowest board version this set describes (1, 6, 11)
  OmniRadioKind radio;
  uint8_t sck, miso, mosi, cs;
  uint8_t ceOrReset;  // nRF24 CE, or SX1280 NRESET
  uint8_t busy;       // SX1280 only
  uint8_t dio1;       // SX1280 only
  uint8_t rxen, txen; // RFX2401C, SX1280 boards only
  uint8_t boardCt;    // board-count / dongle-sense ADC
  uint8_t batt;       // battery-voltage ADC
};

extern const OmniPinSet OMNI_PINS_PRE_V6;
extern const OmniPinSet OMNI_PINS_V6_V10;
extern const OmniPinSet OMNI_PINS_V11;

// Selected at boot; never null after omniSelectHardware().
extern const OmniPinSet* omniPins;

#define BATT_VOLTAGE_PIN (omniPins->batt)
#define BOARD_CT_PIN     (omniPins->boardCt)
