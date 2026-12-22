#pragma once

#include <stdint.h>

// GPIO assignments for the omni (receiver PCB), shared by every role.
//
// Only pins common to all boards are fixed here. omniSelectHardware()
// selects the other assignments before any role configures its GPIOs.

#define RF24_CE_PIN_V6_PLUS 37
#define RF24_CSN_PIN_V6_PLUS 36
#define RF24_CE_PIN_PRE_V6 34
#define RF24_CSN_PIN_PRE_V6 33

#define LED_PIN 11
#define STATUS_LED_COUNT 3

#define SHIFT_OUT_CLOCK 10
#define SHIFT_OUT_LATCH 9
#define SHIFT_OUT_DATA 7

#define SHIFT_IN_CLOCK 6
#define SHIFT_IN_LATCH 5

// Unused v12 lines that must remain high impedance.
#define OMNI_V12_AUXOUT 8
#define OMNI_V12_RF_DIO3 37
#define OMNI_V12_RF_DIO2 38

// Identity, receiver config, and hub WiFi settings all live here so WIPEID
// factory-resets every role at once.
#define OMNI_NVS_NAMESPACE "byh_omni"

// ---------------------------------------------------------------------------
// Per-revision pins.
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
  uint8_t rev;        // lowest board version this set describes
  OmniRadioKind radio;
  uint8_t sck, miso, mosi, cs;
  uint8_t ceOrReset;  // nRF24 CE, or SX1280 NRESET
  uint8_t busy;       // SX1280 only
  uint8_t dio1;       // SX1280 only
  uint8_t rxen, txen; // RFX2401C, SX1280 boards only
  uint8_t boardCt;    // board-count / dongle-sense ADC
  uint8_t batt;       // battery-voltage ADC
  uint8_t oe;         // output-enable drive
  uint8_t contIn;     // continuity / host switch data
  uint8_t statusLed;  // on-board NeoPixels
  uint8_t oeSense;    // v12 /OE readback, input only
};

extern const OmniPinSet OMNI_PINS_PRE_V6;
extern const OmniPinSet OMNI_PINS_V6_V10;
extern const OmniPinSet OMNI_PINS_V11;
extern const OmniPinSet OMNI_PINS_V12;

// Null during USB-only board provisioning.
extern const OmniPinSet* omniPins;

#define BATT_VOLTAGE_PIN (omniPins->batt)
#define BOARD_CT_PIN     (omniPins->boardCt)
#define SHIFT_OUT_OE     (omniPins->oe)
#define SHIFT_IN_DATA    (omniPins->contIn)
#define STATUS_LED_PIN   (omniPins->statusLed)
