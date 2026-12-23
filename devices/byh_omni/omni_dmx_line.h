#pragma once

#include <stdint.h>

enum DmxFault : uint8_t { DMX_LINE = 1, DMX_NO_READBACK = 2, DMX_DRIVER = 4 };

// Count consecutive failures of the same kind. An intermittent return
// never clears a previously latched fault until 40 whole frames match.
class DmxReadback {
 public:
  uint8_t observe(bool anyBytes, bool match) {
    if (!anyBytes) {
      good_ = bad_ = 0;
      if (missing_ < 10 && ++missing_ == 10) faults_ |= DMX_NO_READBACK;
    } else if (!match) {
      good_ = missing_ = 0;
      if (bad_ < 10 && ++bad_ == 10) faults_ |= DMX_LINE;
    } else {
      bad_ = missing_ = 0;
      if (good_ < 40 && ++good_ == 40) faults_ = 0;
    }
    return faults_;
  }

 private:
  uint8_t good_ = 0, bad_ = 0, missing_ = 0, faults_ = 0;
};
