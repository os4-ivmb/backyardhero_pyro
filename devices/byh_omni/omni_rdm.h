#pragma once

// RDM controller for the DMX expansion. No UART, allocation or time source.
// The caller serializes calls, but may cancel between next() and receive().
#include <stddef.h>
#include <stdint.h>
#include "omni_proto_ext.h"

enum RdmOperation : uint8_t {
  RDM_FIND = 1, RDM_LIGHT, RDM_TEXT, RDM_SET_ADDRESS, RDM_SET_MODE,
  RDM_IDENTIFY, RDM_RECHECK
};

enum RdmResult : uint8_t {
  RDM_OK, RDM_WORKING, RDM_NO_ANSWER, RDM_REFUSED, RDM_NOT_NOW,
  RDM_BAD_REQUEST, RDM_LIST_FULL
};

struct RdmPacket {
  uint8_t data[38];  // Longest request is DISC_UNIQUE_BRANCH.
  uint8_t len;
  bool search;       // Discovery response, including collisions, over 5.8 ms.
  bool broadcast;    // No reply or driver turnaround (excludes search).
};

class OmniRdm {
 public:
  void init(uint32_t serial);

  // reply has room for a 32-byte radio payload. USB uses a separate ID space.
  uint8_t request(const DmxRdmMessage &req, DmxState state, uint8_t *reply, bool bench = false);
  uint8_t lastReply(uint8_t *reply, bool bench = false) const;
  bool busy() const { return job_.step != Idle; }
  void cancel(bool stop);

  // At most two exchanges per DMX frame. Pair every true next() with one
  // receive(), even for a broadcast, failed transmission, or silent cable.
  // Strip echo and the normal reply's break. Keep discovery bytes unmodified.
  bool next(uint32_t nowMs, RdmPacket &pkt, DmxState state = DMX_EMPTY);
  void receive(uint32_t nowMs, const uint8_t *data, size_t len, bool activity);

  uint8_t count() const { return count_; }
  uint32_t revision() const { return revision_; }
  const DmxRdmLight *light(uint8_t index) const {
    return index < count_ ? &lights_[index] : nullptr;
  }

 private:
  static constexpr uint8_t Capacity = 64;
  enum Step : uint8_t { Idle, Unmute, Search, Mute, Info, Text, Set, Identify, Off, AllOff };
  struct Exchange {
    Step step = Idle;
    uint8_t uid[6] = {};
    uint8_t tries = 0;
    bool deferred = false;
    uint32_t started = 0, due = 0;
  };
  struct Cache {
    DmxRdmMessage command = {};
    DmxRdmReply reply = {};
    uint8_t data[26] = {};
    uint8_t len = 0;
    bool unread = false;
    DmxRdmReply refused = {}; // transient rejection while another job is running
  };
  struct Timer {
    uint8_t uid[6];
    uint32_t due;
  };

  DmxRdmLight lights_[Capacity] = {};
  uint8_t count_ = 0, cursor_ = 0;
  uint32_t revision_ = 0;
  // A timed identify can outlive a search or target an unlisted UID.
  Timer timers_[Capacity] = {};
  uint8_t timerCount_ = 0;
  bool stopOff_ = false;
  // Depth-first search always visits the lower half first. The next
  // interval starts just above the previous one, so only store upper bounds.
  uint64_t upper_[49] = {};
  uint64_t lower_ = 0, failedMute_ = 0;
  uint8_t depth_ = 0;
  RdmResult scanResult_ = RDM_OK;
  uint8_t controller_[6] = {}, transaction_ = 0, commandClass_ = 0;
  uint16_t pid_ = 0;
  Cache cache_[2] = {};
  bool bench_ = false;
  Exchange job_, cleanup_;
  bool pending_ = false, cleaning_ = false;

  int indexOf(const uint8_t *uid) const;
  int timerOf(const uint8_t *uid) const;
  void clearTimer(const uint8_t *uid);
  void start(Exchange &ex, Step step, const uint8_t *uid = nullptr);
  void finish(RdmResult result, const void *data = nullptr, uint8_t len = 0);
  void scanInfo();
  void advanceRange(bool split);
  void discovery(const uint8_t *data, size_t len, bool activity);
  void failure(Exchange &ex, RdmResult result, uint8_t reason = 0);
  bool acknowledge(Exchange &ex, const uint8_t *data, uint8_t len);
  bool ready(Exchange &ex, uint32_t nowMs);
};

static_assert(sizeof(OmniRdm) <= 3072, "RDM controller exceeds its internal heap budget");
