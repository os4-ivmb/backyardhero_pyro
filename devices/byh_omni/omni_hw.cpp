#include "omni_hw.h"

// Each row groups SPI + CE/reset, SX control, then the board GPIOs.
// rev, radio,           SCK MISO MOSI CS CE/RST
//   BUSY DIO1 RXEN TXEN
//   CT BATT OE CONT_IN STATUS_LED OE_SENSE
const OmniPinSet OMNI_PINS_PRE_V6 = {
  1, OMNI_RADIO_NRF24,   36, 37, 35, 33, 34,
  OMNI_PIN_NONE, OMNI_PIN_NONE, OMNI_PIN_NONE, OMNI_PIN_NONE,
  2, 3, 13, 12, 17, OMNI_PIN_NONE
};
const OmniPinSet OMNI_PINS_V6_V10 = {
  6, OMNI_RADIO_NRF24,   35, 33, 34, 36, 37,
  OMNI_PIN_NONE, OMNI_PIN_NONE, OMNI_PIN_NONE, OMNI_PIN_NONE,
  2, 3, 13, 12, 17, OMNI_PIN_NONE
};
const OmniPinSet OMNI_PINS_V11 = {
  11, OMNI_RADIO_SX1280, 34, 36, 35, 33, 21,
  38, 37, 1, 2,
  3, 4, 13, 12, 17, OMNI_PIN_NONE
};
const OmniPinSet OMNI_PINS_V12 = {
  12, OMNI_RADIO_SX1280, 34, 36, 35, 33, 21,
  40, 39, 1, 2,
  4, 3, 14, 13, 12, 17
};

const OmniPinSet* omniPins = nullptr;

// Bit-banged SPI mode 0 on the v11 pins, MSB first. ~1 MHz; only used for
// the probe, which moves a handful of bytes.
static uint8_t probeXfer(uint8_t out) {
  const OmniPinSet& p = OMNI_PINS_V11;
  uint8_t in = 0;
  for (int8_t b = 7; b >= 0; b--) {
    digitalWrite(p.mosi, (out >> b) & 1);
    delayMicroseconds(1);
    digitalWrite(p.sck, HIGH);
    delayMicroseconds(1);
    in = (uint8_t)((in << 1) | (digitalRead(p.miso) ? 1 : 0));
    digitalWrite(p.sck, LOW);
  }
  return in;
}

static void probeWaitBusyLow(uint32_t timeoutMs) {
  const OmniPinSet& p = OMNI_PINS_V11;
  uint32_t start = millis();
  while (digitalRead(p.busy) && (millis() - start) < timeoutMs) {
    delayMicroseconds(50);
  }
}

bool omniProbeSx1280() {
  const OmniPinSet& p = OMNI_PINS_V11;

  // Hold the v10 nRF24 CSN (= v11 MISO) high before anything else moves.
  pinMode(p.miso, INPUT_PULLUP);
  pinMode(p.busy, INPUT);
  // NSS idles high (v11 has a 1k pull-up; drive it high too so v10, where
  // GPIO33 is the nRF24 MISO with nothing driving it, sees a defined level
  // only once the nRF is known to be deselected -- it is, via the pull-up
  // on GPIO36 above).
  digitalWrite(p.cs, HIGH);
  pinMode(p.cs, OUTPUT);
  digitalWrite(p.sck, LOW);
  pinMode(p.sck, OUTPUT);
  digitalWrite(p.mosi, LOW);
  pinMode(p.mosi, OUTPUT);

  // Reset pulse so the SX1280 selects SPI (not UART) on the first valid
  // transaction. Released as an input: the SX1280's internal pull-up ends
  // the reset, and on v10 the unused LED line is left floating as before.
  digitalWrite(p.ceOrReset, LOW);
  pinMode(p.ceOrReset, OUTPUT);
  delay(1);
  pinMode(p.ceOrReset, INPUT);
  delay(2);
  probeWaitBusyLow(10);

  // ReadRegister(0x01F0, 8): opcode, addr hi, addr lo, NOP (status), data.
  char version[9] = { 0 };
  digitalWrite(p.cs, LOW);
  delayMicroseconds(2);
  probeXfer(0x19);
  probeXfer(0x01);
  probeXfer(0xF0);
  probeXfer(0x00);
  for (uint8_t i = 0; i < 8; i++) version[i] = (char)probeXfer(0x00);
  delayMicroseconds(2);
  digitalWrite(p.cs, HIGH);

  // Release everything the probe drove. GPIO36 keeps its pull-up until the
  // selected radio driver takes the pins over.
  pinMode(p.cs, INPUT);
  pinMode(p.sck, INPUT);
  pinMode(p.mosi, INPUT);

  return strncmp(version, "SX128", 5) == 0;
}

const OmniPinSet* omniSelectHardware(uint8_t nvsBoardVersion, uint8_t radioOverride,
                                     bool* probed, bool* probeFound) {
  if (probed) *probed = false;
  if (probeFound) *probeFound = false;

  if (nvsBoardVersion == 0 || nvsBoardVersion > OMNI_PINS_V12.rev) {
    // An SX1280 probe cannot distinguish v11 from v12. GPIO13 changes
    // direction, so wait for a known board before configuring either map.
    omniPins = nullptr;
  } else if (nvsBoardVersion == OMNI_PINS_V12.rev) {
    // A stale nRF24 bench override must never remap the v12 outputs.
    omniPins = &OMNI_PINS_V12;
  } else if (radioOverride == 2) {
    omniPins = &OMNI_PINS_V11;
  } else if (radioOverride == 1) {
    omniPins = (nvsBoardVersion < 6) ? &OMNI_PINS_PRE_V6 : &OMNI_PINS_V6_V10;
  } else if (nvsBoardVersion == 11) {
    omniPins = &OMNI_PINS_V11;
  } else if (nvsBoardVersion < 6) {
    omniPins = &OMNI_PINS_PRE_V6;
  } else {
    bool found = omniProbeSx1280();
    if (probed) *probed = true;
    if (probeFound) *probeFound = found;
    omniPins = found ? &OMNI_PINS_V11 : &OMNI_PINS_V6_V10;
  }
  return omniPins;
}
