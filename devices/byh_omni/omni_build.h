#pragma once

// v45: which radios the image carries. 0 (the default) builds the
// SX1280-only image: isSx() is a constant, so the nRF24 paths fold away and
// the linker drops them. A board without an SX1280 that boots it stays in a
// safe "wrong radio" state on USB serial (red/blue status LEDs) and never
// marks an OTA image valid, so an OTA install rolls back on the next reset.
// 1 builds the dual-radio image for nRF24 omnis (byh_omni_v<N>-dual.*,
// published next to the default image; build it with -DOMNI_FW_NRF24=1, see
// build_omni.sh --dual).
#ifndef OMNI_FW_NRF24
#define OMNI_FW_NRF24 0
#endif
