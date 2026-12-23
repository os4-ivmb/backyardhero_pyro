#pragma once

#include <stdint.h>

// 13-bit BOARD_CT, shared by the boot selector and the passive bench sketch.
constexpr int END_CAP_ADC_MAX = 64;
constexpr int DMX_ID_ADC_MIN = 350;
constexpr int DMX_ID_ADC_MAX = 575;
constexpr int CUE_ID_ADC_MIN = 700;
constexpr int DONGLE_SENSE_ADC_MIN = 7000;

constexpr int CUE_CHAIN_MAX_BOARDS = 8;  // addressable, 64 cues
// Exclusive upper limits. The first seven cuts are the measured v12 gaps
// between adjacent capped chains. The rest are provisional divider estimates
// anchored at 8 boards and a 12k reference (see BOARD_CT.md).
constexpr uint16_t CUE_ADC_UPPER[] = {
  1301, 2004, 2605, 3126, 3581, 3980, 4332, 4642, 4917, 5164, 5387, 5590
};
constexpr int CUE_DETECT_MAX = sizeof(CUE_ADC_UPPER) / sizeof(CUE_ADC_UPPER[0]);
static_assert(CUE_CHAIN_MAX_BOARDS <= CUE_DETECT_MAX, "incomplete cue ladder");

struct OmniBoardSense {
  int average;
  int minimum;
  int maximum;

  bool grounded() const { return maximum <= END_CAP_ADC_MAX; }
  bool dmx() const { return minimum >= DMX_ID_ADC_MIN && maximum <= DMX_ID_ADC_MAX; }
  bool high() const { return minimum >= DONGLE_SENSE_ADC_MIN; }

  // Use the integer mean for the count, but reject any sample outside the
  // chain envelope. A mixed DMX/cue or open/cue window is not a cue count.
  uint8_t cueCount() const {
    if (minimum < CUE_ID_ADC_MIN || maximum >= CUE_ADC_UPPER[CUE_DETECT_MAX - 1]) return 0;
    for (int i = 0; i < CUE_DETECT_MAX; ++i) {
      if (average < CUE_ADC_UPPER[i]) return i + 1;
    }
    return 0;
  }
};
