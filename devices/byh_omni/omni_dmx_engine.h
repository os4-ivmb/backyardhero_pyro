#pragma once

#include <stddef.h>
#include <stdint.h>
#include "omni_proto_ext.h"

enum DmxLoadError : uint8_t {
  DMX_LOAD_OK, DMX_BAD_BEGIN, DMX_NO_MEMORY, DMX_INCOMPLETE, DMX_BAD_CRC, DMX_BAD_EVENT
};

// Single owner (the receiver loop). The output task only gets a copy of
// levels after tick/stop/reset return true, never the engine's work in progress.
class DmxEngine {
 public:
  // Caller owns both buffers. showBuffer is DMX_SHOW_MAX_BYTES or nullptr
  // (manual-only operation). levels is 512 bytes, without the start code.
  DmxEngine(uint8_t* showBuffer, uint8_t* levels);

  // True on a new load, even a refused one: disarm the previous show.
  // A resend returns false and leaves playback and load progress intact.
  bool begin(const DmxLoadBeginMessage& msg, uint8_t expectedPieceSize);
  void data(const DmxLoadDataMessage& msg, const uint8_t* payload, size_t length);
  void commit(const DmxLoadCommitMessage& msg);
  bool set(const DmxSetMessage& msg, const uint8_t* values, size_t length,
           uint32_t nowMs, bool fromUsb = false);

  // baseMinusPause uses the receiver's synchronized clock (or its pause
  // timestamp) minus accumulated pauses. nowMs is always local millis().
  bool tick(uint32_t nowMs, uint64_t baseMinusPause, uint64_t startTime,
            bool playing, bool paused);
  bool stop();
  bool reset();

  DmxStatus status() const;
  DmxState state() const { return state_; }
  bool loaded() const {
    return state_ == DMX_LOADED || state_ == DMX_PLAYING || state_ == DMX_PAUSED;
  }
  uint16_t showId() const { return loaded() || state_ == DMX_LOADING ? load_.showId : 0; }

 private:
  // Timed is manual with a hold. Don't use holdEnd == 0 as a sentinel:
  // a valid deadline can land exactly on millis() rollover.
  enum Source : uint8_t { Unset, Show, Manual, Timed };
  enum Part : uint8_t { Single, Coarse, Fine };
  struct Channel {
    uint16_t from, target;
    uint32_t startMs, holdEnd;
    uint16_t fade10ms;
    Source source;
    Part part;
  };
  static_assert(sizeof(Channel) == 16, "DMX channel memory budget exceeded");

  Channel channels_[512] = {};
  uint8_t* const bytes_;
  uint8_t* const levels_;
  DmxState state_ = DMX_EMPTY;
  DmxLoadError error_ = DMX_LOAD_OK;
  DmxLoadBeginMessage load_ = {};
  uint32_t received_ = 0, runningCrc_ = 0, cursor_ = 0;
  uint16_t nextSeq_ = 0, eventCount_ = 0;
  uint64_t endMs_ = 0, showMs_ = 0, runStart_ = 0;
  uint32_t lastRender_ = 0, lastSet_ = 0;
  uint8_t lastId_ = 0;
  bool rendered_ = false, lit_ = false, haveId_ = false;

  bool validate();
  void freezeShow();
  bool catchUp(uint32_t nowMs);
  static uint16_t sample(Channel& c, uint32_t nowMs, uint64_t showMs);
  void split(uint16_t index, uint32_t nowMs, uint64_t showMs);
  void apply(uint16_t chanKind, uint8_t countM1, const uint8_t* values,
             uint16_t fade, uint16_t hold, Source source, uint32_t nowMs, uint64_t showMs);
  bool render(uint32_t nowMs);
};
