#pragma once

// Control cues: cue outputs held on, or switched on and off, to drive a relay
// or similar load instead of firing. See docs/CONTROL_CUES_FIRMWARE_SPEC.md.
//
// This file decides which outputs should be on. It makes no Arduino calls, so
// tests/test_control_cues.py runs it on a computer. os4_receiver.ino gives it
// the time, writes the outputs and reads continuity.

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define CTRL_LOAD_BEGIN 0
#define CTRL_LOAD_DATA  1
#define CTRL_MAX_EVENTS 255
#define CTRL_MIN_PHASE_MS 10
#define CTRL_MAX_HOLD_MS 15000
#define CTRL_ALL 0xFF
#define CTRL_POSITIONS 128
// Continuity can be read once an output has been off this long.
#define CTRL_SETTLE_MS 5

struct CtrlLoadBegin {
  uint8_t  type, op;     // CTRL_LOAD, CTRL_LOAD_BEGIN
  uint16_t showId;
  uint8_t  numCues;      // cues to fire, may be 0
  uint8_t  numEvents;    // 1..CTRL_MAX_EVENTS
  uint32_t crc32;        // of all events in order
} __attribute__((packed));

struct CtrlEvent {
  uint32_t startMs;      // show time
  uint32_t durationMs;
  uint8_t  position;     // 0-based cue
  uint16_t onMs;
  uint16_t offMs;        // 0 = sustained
} __attribute__((packed));

struct CtrlLoadData {    // followed by 1 or 2 CtrlEvents
  uint8_t type, op;      // CTRL_LOAD, CTRL_LOAD_DATA
  uint8_t tag;           // low byte of the load's crc32
  uint8_t first;         // index of the first event here
} __attribute__((packed));

struct CtrlSet {
  uint8_t  type, position;   // CTRL_ALL with onMs 0 = everything off
  uint16_t onMs;             // 0 = off
  uint16_t offMs;            // 0 = sustained
  uint16_t holdMs;           // off this long after arrival
} __attribute__((packed));

static_assert(sizeof(CtrlLoadBegin) == 10 && sizeof(CtrlEvent) == 13 &&
              sizeof(CtrlLoadData) == 4 && sizeof(CtrlSet) == 8,
              "control cue wire layout changed");

class ControlCues {
 public:
  // ---- Loading -----------------------------------------------------------

  // Forget the show's events and turn everything off.
  void reset() {
    unload();
    stop();
  }

  // Expect a show's events. Call after reset().
  void begin(uint8_t numEvents, uint32_t crc) {
    count_ = numEvents;
    crc_ = crc;
  }

  // Store events from one CTRL_LOAD_DATA frame. `loadedToFire` says which
  // positions fire in this show, and `positions` how many exist.
  void addData(const uint8_t* buf, uint8_t len, const bool* loadedToFire, uint8_t positions) {
    if (len < sizeof(CtrlLoadData)) return;
    const CtrlLoadData* head = (const CtrlLoadData*)buf;
    uint8_t bytes = len - sizeof(CtrlLoadData);
    uint8_t n = bytes / sizeof(CtrlEvent);
    if (n == 0 || bytes % sizeof(CtrlEvent) != 0) return;
    if (count_ == 0 || ready_ || head->tag != (uint8_t)crc_ || head->first + n > count_) return;
    for (uint8_t i = 0; i < n; i++) {
      uint8_t index = head->first + i;
      if (getBit(received_, index)) continue;
      memcpy(&events_[index], buf + sizeof(CtrlLoadData) + i * sizeof(CtrlEvent), sizeof(CtrlEvent));
      setBit(received_, index, true);
      receivedCount_++;
    }
    if (receivedCount_ < count_) return;
    if (check(loadedToFire, positions)) {
      ready_ = true;
      for (uint8_t i = 0; i < count_; i++) setBit(used_, events_[i].position, true);
    } else {
      // The host sends it all again.
      memset(received_, 0, sizeof(received_));
      receivedCount_ = 0;
    }
  }

  bool hasEvents() const { return count_ != 0; }
  // Every expected event is here and valid. True for a show without any.
  bool ready() const { return count_ == 0 || ready_; }
  // A loaded event uses this position, so it must not fire.
  bool uses(uint8_t position) const { return position < CTRL_POSITIONS && getBit(used_, position); }

  // Drop the show's events. What was turned on by hand stays on.
  void unload() {
    count_ = receivedCount_ = 0;
    crc_ = 0;
    ready_ = false;
    memset(received_, 0, sizeof(received_));
    memset(ended_, 0, sizeof(ended_));
    memset(used_, 0, sizeof(used_));
  }

  // ---- Running -----------------------------------------------------------

  // Turn everything off, whether a show or an operator turned it on.
  void stop() {
    memset(manualOn_, 0, sizeof(manualOn_));
    memset(ended_, 0, sizeof(ended_));
    memset(active_, 0, sizeof(active_));
    memset(wanted_, 0, sizeof(wanted_));
  }

  // One CTRL_SET. `inShow` with `showMs`: the show has started, paused or
  // not, and is at that time.
  void set(const CtrlSet* m, uint32_t nowMs, bool inShow, uint64_t showMs,
           const bool* loadedToFire, uint8_t positions) {
    if (m->position == CTRL_ALL) {
      if (m->onMs != 0) return;
      memset(manualOn_, 0, sizeof(manualOn_));
      if (inShow) endEvents(CTRL_ALL, showMs);
      return;
    }
    if (m->position >= positions || m->position >= CTRL_POSITIONS || loadedToFire[m->position]) return;
    if (m->onMs != 0 && (!validPhases(m->onMs, m->offMs) || m->holdMs == 0)) return;
    if (inShow) endEvents(m->position, showMs);
    if (m->onMs == 0) {
      setBit(manualOn_, m->position, false);
      return;
    }
    Manual& manual = manual_[m->position];
    // The same setting again only extends the hold; the switching goes on.
    if (!manualRunning(m->position, nowMs) || manual.onMs != m->onMs || manual.offMs != m->offMs) {
      manual.onMs = m->onMs;
      manual.offMs = m->offMs;
      manual.startMs = nowMs;
    }
    manual.heardMs = nowMs;
    manual.holdMs = m->holdMs > CTRL_MAX_HOLD_MS ? CTRL_MAX_HOLD_MS : m->holdMs;
    setBit(manualOn_, m->position, true);
  }

  // Work out which outputs should be on. `running`: the show is playing and
  // is at `showMs`.
  void update(uint32_t nowMs, bool running, uint64_t showMs) {
    memset(active_, 0, sizeof(active_));
    memset(wanted_, 0, sizeof(wanted_));
    if (running && ready_) {
      for (uint8_t i = 0; i < count_; i++) {
        const CtrlEvent& e = events_[i];
        if (showMs < e.startMs) break;   // they are in order
        uint64_t t = showMs - e.startMs;
        if (t >= e.durationMs || getBit(ended_, i)) continue;
        // A manual command ends the event running at the time, so this one
        // started since and takes the position over.
        setBit(manualOn_, e.position, false);
        drive(e.position, e.onMs, e.offMs, (uint32_t)t);
      }
    }
    for (uint8_t p = 0; p < CTRL_POSITIONS; p++) {
      if (!getBit(manualOn_, p)) continue;
      if (manualRunning(p, nowMs)) drive(p, manual_[p].onMs, manual_[p].offMs, nowMs - manual_[p].startMs);
      else setBit(manualOn_, p, false);
    }
  }

  // Every event has ended by this show time.
  bool finished(uint64_t showMs) const {
    if (count_ == 0) return true;
    if (!ready_) return false;
    for (uint8_t i = 0; i < count_; i++) {
      if (!getBit(ended_, i) && showMs < (uint64_t)events_[i].startMs + events_[i].durationMs) return false;
    }
    return true;
  }

  // A control action is running here, in its on or off part.
  bool active(uint8_t position) const { return position < CTRL_POSITIONS && getBit(active_, position); }
  bool anyActive() const {
    for (uint8_t byte : active_) if (byte) return true;
    return false;
  }

  // ---- Outputs and continuity --------------------------------------------

  bool wantsOn(uint8_t position) const { return position < CTRL_POSITIONS && getBit(wanted_, position); }
  // The outputs differ from what was last written.
  bool changed() const { return memcmp(wanted_, written_, sizeof(written_)) != 0; }

  // The wanted outputs are now on the pins.
  void noteWritten(uint32_t nowMs) {
    for (uint8_t p = 0; p < CTRL_POSITIONS; p++) {
      if (getBit(written_, p) && !getBit(wanted_, p)) {
        setBit(settling_, p, true);
        offAtMs_[p] = nowMs;
      }
    }
    memcpy(written_, wanted_, sizeof(written_));
  }

  // An output that is on pulls its sense line low. Replace what was read at
  // those positions, and just after, with the last good reading.
  void holdContinuity(uint8_t* inputs, uint8_t boards, uint32_t nowMs) {
    for (uint8_t b = 0; b < boards && b < sizeof(written_); b++) {
      if (settling_[b]) {
        for (uint8_t p = b * 8; p < b * 8 + 8; p++) {
          if (getBit(settling_, p) && nowMs - offAtMs_[p] >= CTRL_SETTLE_MS) setBit(settling_, p, false);
        }
      }
      uint8_t held = written_[b] | settling_[b];
      inputs[b] = (inputs[b] & ~held) | (lastInputs_[b] & held);
      lastInputs_[b] = inputs[b];
    }
  }

 private:
  struct Manual { uint32_t startMs, heardMs; uint16_t onMs, offMs, holdMs; };

  static bool getBit(const uint8_t* bits, uint8_t i) { return bits[i / 8] & (1 << (i % 8)); }
  static void setBit(uint8_t* bits, uint8_t i, bool on) {
    if (on) bits[i / 8] |= (1 << (i % 8));
    else    bits[i / 8] &= ~(1 << (i % 8));
  }

  static bool validPhases(uint16_t onMs, uint16_t offMs) {
    return onMs >= CTRL_MIN_PHASE_MS && (offMs == 0 || offMs >= CTRL_MIN_PHASE_MS);
  }

  bool manualRunning(uint8_t p, uint32_t nowMs) const {
    return getBit(manualOn_, p) && nowMs - manual_[p].heardMs < manual_[p].holdMs;
  }

  void drive(uint8_t p, uint16_t onMs, uint16_t offMs, uint32_t t) {
    setBit(active_, p, true);
    setBit(wanted_, p, offMs == 0 || t % ((uint32_t)onMs + offMs) < onMs);
  }

  // End the events running at `position`, or everywhere with CTRL_ALL.
  void endEvents(uint8_t position, uint64_t showMs) {
    if (!ready_) return;
    for (uint8_t i = 0; i < count_; i++) {
      const CtrlEvent& e = events_[i];
      if (showMs < e.startMs) break;
      if (showMs - e.startMs >= e.durationMs) continue;
      if (position == CTRL_ALL || position == e.position) setBit(ended_, i, true);
    }
  }

  bool check(const bool* loadedToFire, uint8_t positions) const {
    // Same CRC-32 as Python's zlib.crc32.
    uint32_t crc = 0xFFFFFFFF;
    const uint8_t* bytes = (const uint8_t*)events_;
    for (size_t i = 0; i < count_ * sizeof(CtrlEvent); i++) {
      crc ^= bytes[i];
      for (uint8_t b = 0; b < 8; b++) crc = (crc >> 1) ^ ((crc & 1) ? 0xEDB88320u : 0);
    }
    if ((crc ^ 0xFFFFFFFF) != crc_) return false;
    uint64_t freeAt[CTRL_POSITIONS] = {};
    for (uint8_t i = 0; i < count_; i++) {
      const CtrlEvent& e = events_[i];
      if (e.position >= positions || e.position >= CTRL_POSITIONS || loadedToFire[e.position]) return false;
      uint64_t end = (uint64_t)e.startMs + e.durationMs;
      if (e.durationMs < CTRL_MIN_PHASE_MS || end > UINT32_MAX) return false;
      if (!validPhases(e.onMs, e.offMs)) return false;
      if (i > 0 && e.startMs < events_[i - 1].startMs) return false;
      if (e.startMs < freeAt[e.position]) return false;   // overlaps the one before
      freeAt[e.position] = end;
    }
    return true;
  }

  CtrlEvent events_[CTRL_MAX_EVENTS] = {};
  uint8_t   count_ = 0;            // events in the show being loaded or loaded
  uint8_t   receivedCount_ = 0;
  uint32_t  crc_ = 0;
  bool      ready_ = false;
  // One bit per event.
  uint8_t   received_[(CTRL_MAX_EVENTS + 7) / 8] = {};
  uint8_t   ended_[(CTRL_MAX_EVENTS + 7) / 8] = {};   // ended early by hand
  // One bit per position.
  uint8_t   used_[CTRL_POSITIONS / 8] = {};
  uint8_t   manualOn_[CTRL_POSITIONS / 8] = {};
  uint8_t   active_[CTRL_POSITIONS / 8] = {};
  uint8_t   wanted_[CTRL_POSITIONS / 8] = {};
  uint8_t   written_[CTRL_POSITIONS / 8] = {};
  uint8_t   settling_[CTRL_POSITIONS / 8] = {};       // off for less than CTRL_SETTLE_MS
  uint8_t   lastInputs_[CTRL_POSITIONS / 8] = {};
  uint32_t  offAtMs_[CTRL_POSITIONS] = {};
  Manual    manual_[CTRL_POSITIONS] = {};
};
