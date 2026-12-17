#pragma once

// Single source of the omni firmware version, shared by byh_omni.ino and
// ver.c (the ESP-IDF app descriptor). build_omni.sh parses FW_VERSION from
// this file.
#define FW_VERSION 51

#define OMNI_FW_RADIOS "nrf24,sx1280"
#define OMNI_STR2(x) #x
#define OMNI_STR(x) OMNI_STR2(x)
#define OMNI_APP_DESC_VERSION "byh-omni " OMNI_STR(FW_VERSION) " " OMNI_FW_RADIOS
