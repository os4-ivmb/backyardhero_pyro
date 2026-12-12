#pragma once

// Single source of the omni firmware version, shared by byh_omni.ino and
// ver.c (the ESP-IDF app descriptor). build_omni.sh parses FW_VERSION from
// this file.
#define FW_VERSION 47

#include "omni_build.h"   // OMNI_FW_NRF24

// Radios this image drives. The host's flash guards read this from the
// app descriptor's `version` field ("byh-omni 37 nrf24,sx1280") and refuse
// an image without "sx1280" for a board that reports an SX1280. Images
// before v37 carry just "byh-omni", so they read as nRF24-only.
#if OMNI_FW_NRF24
#define OMNI_FW_RADIOS "nrf24,sx1280"
#else
#define OMNI_FW_RADIOS "sx1280"
#endif

#define OMNI_STR2(x) #x
#define OMNI_STR(x) OMNI_STR2(x)
#define OMNI_APP_DESC_VERSION "byh-omni " OMNI_STR(FW_VERSION) " " OMNI_FW_RADIOS
