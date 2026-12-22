#pragma once

// v53: link policy with no hardware dependencies, shared by the SX1280
// layer (omni_sx.cpp) and both roles. Unit tested in tests/link_test.cpp.

#include <stdint.h>

// ---------------------------------------------------------------------------
// Backup channel (SX1280).
//
// Both ends derive it from the primary, so there is nothing extra to
// provision and a staged RF switch moves both. 35 MHz is wider than a
// 20 MHz Wi-Fi network, so one network can't cover both channels.
//
// The dongle retries on the other channel (omniAttemptOnOther) and
// remembers which one each receiver last answered on. A receiver stays where
// it last heard the dongle, and once it has heard nothing for a while
// (OmniHunt) alternates between the two until it hears it again.
// ---------------------------------------------------------------------------
#define OMNI_BACKUP_OFFSET_MHZ 35

static inline uint8_t omniBackupChannel(uint8_t primary) {
  return primary >= OMNI_BACKUP_OFFSET_MHZ ? (uint8_t)(primary - OMNI_BACKUP_OFFSET_MHZ)
                                           : (uint8_t)(primary + OMNI_BACKUP_OFFSET_MHZ);
}

// Attempt 0 and 1 use the channel the receiver last answered on, so a lone
// lost frame costs nothing extra; after that the attempts alternate. A
// 3-attempt poll still tries both channels.
static inline bool omniAttemptOnOther(uint8_t attempt) {
  return attempt >= 2 && (attempt & 1) == 0;
}

// Longer than the default 2 s poll interval, so one lost poll doesn't start
// a search.
#define HUNT_SILENCE_MIN_MS 3000UL
#define HUNT_SILENCE_MAX_MS 45000UL
// Longer on the primary: a dongle older than v53 only transmits there.
#define HUNT_DWELL_PRIMARY_MS 1500UL
#define HUNT_DWELL_BACKUP_MS  700UL

// Silence before a receiver starts searching, from its poll gap estimate.
static inline uint32_t omniHuntSilenceMs(uint32_t pollGapMs) {
  uint32_t ms = pollGapMs + pollGapMs / 2;
  if (ms < HUNT_SILENCE_MIN_MS) return HUNT_SILENCE_MIN_MS;
  return ms > HUNT_SILENCE_MAX_MS ? HUNT_SILENCE_MAX_MS : ms;
}

struct OmniHunt {
  uint32_t heardMs = 0;    // last request or broadcast from the dongle
  uint32_t hopMs = 0;      // last channel change
  bool onBackup = false;

  void reset(uint32_t now) { heardMs = hopMs = now; onBackup = false; }
  void heard(uint32_t now) { heardMs = now; }
  // True when the receiver should change channel now (onBackup is updated).
  bool due(uint32_t now, uint32_t silenceMs) {
    if ((uint32_t)(now - heardMs) < silenceMs) return false;
    uint32_t dwell = onBackup ? HUNT_DWELL_BACKUP_MS : HUNT_DWELL_PRIMARY_MS;
    if ((uint32_t)(now - hopMs) < dwell) return false;
    hopMs = now;
    onBackup = !onBackup;
    return true;
  }
};

// ---------------------------------------------------------------------------
// Clock sync path delay, ms: SPI and interrupt handling (~300 us) plus the
// frame's time on air, rounded.
// ---------------------------------------------------------------------------
static inline uint8_t omniClockPathMs(uint32_t airUs) {
  uint32_t ms = (airUs + 300 + 500) / 1000;
  return ms < 1 ? 1 : ms > 50 ? 50 : (uint8_t)ms;
}
