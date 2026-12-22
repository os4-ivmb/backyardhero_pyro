#pragma once

#include <Arduino.h>
#include "omni_pins.h"

// Hardware-revision selection, run first thing in setup() before any pin
// is driven or the board-count ADC is read.
//
//   0 or unknown -> no map, USB provisioning only
//   12           -> v12 SX1280 pins, even with a stale radio override
//   11           -> v11 SX1280 pins, no probe
//   1..5         -> pre-v6 nRF24 pins, no probe
//   6..10        -> legacy probe for a v11 SX1280, else v6-v10 nRF24
//
// radioOverride (NVS "radio"): 0 = auto, 1 = force nRF24, 2 = force SX1280.
// On legacy boards the override picks the pin set without probing.
//
// Returns the selected set and stores it in `omniPins`. *probed is set
// when the probe ran, *probeFound when it found an SX1280.
const OmniPinSet* omniSelectHardware(uint8_t nvsBoardVersion, uint8_t radioOverride,
                                     bool* probed, bool* probeFound);

// The legacy probe runs only on revisions 6..10:
//   * GPIO36 is held as INPUT_PULLUP: on v6-v10 that is the nRF24 CSN, so
//     the nRF never drives GPIO33 (its MISO); on v11 it is the SX1280 MISO.
//   * GPIO21 (v11 NRESET, v10 unused LED_BUILTIN2 line) gets one 1ms low
//     pulse and is then released to an input (the SX1280 has an internal
//     pull-up on NRESET), per SX1280 DS 9.2 / 9.7.
//   * GPIO38 (v11 BUSY) is only read.
//   * GPIO33 / 34 / 35 are bit-banged as NSS / SCK / MOSI, then returned to
//     inputs. On v6-v10 those are the nRF24 MISO (high-Z while deselected),
//     MOSI and SCK inputs.
//   * GPIO1, 2 and 37 are never touched.
// Reads the SX1280 version string at 0x01F0 and returns true if it starts
// with "SX128". On boards without one MISO reads 0xFF from the pull-up.
bool omniProbeSx1280();
