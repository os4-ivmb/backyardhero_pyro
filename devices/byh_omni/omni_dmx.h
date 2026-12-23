#pragma once

#include "omni_proto_ext.h"

// Receiver-side adapter. Only setup()/loop() call this API. The output
// task owns UART1 and never reads the engine or the sketch's show globals.
namespace omni_dmx {
constexpr unsigned USB_CAP = 288;
bool start();
char *usbBuffer();
bool handleUsb(const char *line, bool receiver, bool updating);
void tick(uint64_t baseMinusPause, uint64_t startTime, bool playing, bool paused);
void stop();
void reset();
void cancelRdm();

// Returns the size of a dedicated RDM reply, or 0 for the normal status ACK.
// A new begin disarms the previous run even if validation fails.
uint8_t handleFrame(const uint8_t *buf, uint8_t len, bool sx, bool &newLoad, uint8_t reply[32]);
uint16_t showId();
bool loaded();
DmxStatus status();
}  // namespace omni_dmx
