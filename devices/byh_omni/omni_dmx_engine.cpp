#include "omni_dmx_engine.h"

#include <string.h>

namespace {
constexpr uint16_t kFirstMask = 0x1ff;
constexpr uint8_t kHeader = 9;
constexpr uint16_t kEventsPerPass = 512;
constexpr uint32_t kRenderMs = 12;
constexpr uint32_t kRepeatMs = 2000;

// Zero denotes an invalid span. Both the show and manual message use the
// same packing, including countM1 == 255 for a span of 256 channels.
size_t valueBytes(uint16_t chanKind, uint8_t countM1) {
  const unsigned kind = chanKind >> 9;
  const unsigned count = countM1 + 1;
  if (kind > 2 || (chanKind & kFirstMask) + count > 512 || (kind == 2 && (count & 1))) return 0;
  return kind == 1 ? 1 : count;
}

// The wire format and the ESP32 are little-endian. Variable-length events
// can start at any byte in PSRAM, including odd addresses.
struct Event {
  uint32_t time;
  uint16_t fade, chanKind;
  uint8_t countM1;
  explicit Event(const uint8_t* p) : countM1(p[8]) {
    memcpy(&time, p, 4);
    memcpy(&fade, p + 4, 2);
    memcpy(&chanKind, p + 6, 2);
  }
};
}  // namespace

DmxEngine::DmxEngine(uint8_t* showBuffer, uint8_t* levels)
    : bytes_(showBuffer), levels_(levels) {
  memset(levels_, 0, 512);
}

bool DmxEngine::begin(const DmxLoadBeginMessage& msg, uint8_t expectedPieceSize) {
  if ((state_ == DMX_LOADING || loaded()) && msg.gen == load_.gen &&
      msg.showId == load_.showId && msg.totalBytes == load_.totalBytes &&
      msg.crc32 == load_.crc32) return false;

  freezeShow();
  nextSeq_ = eventCount_ = 0;
  received_ = 0;
  runningCrc_ = UINT32_MAX;
  if (msg.type != DMX_LOAD_BEGIN || msg.format != DMX_SHOW_FORMAT || !msg.gen ||
      !msg.showId || msg.showId > 0x3fff || msg.totalBytes < kHeader + 1 ||
      msg.totalBytes > DMX_SHOW_MAX_BYTES || msg.flags || msg.reserved ||
      (msg.pieceSize != DMX_PIECE_NRF && msg.pieceSize != DMX_PIECE_SX) ||
      msg.pieceSize != expectedPieceSize) {
    state_ = DMX_FAILED;
    error_ = DMX_BAD_BEGIN;
  } else if (!bytes_) {
    state_ = DMX_FAILED;
    error_ = DMX_NO_MEMORY;
  } else {
    load_ = msg;
    state_ = DMX_LOADING;
    error_ = DMX_LOAD_OK;
  }
  return true;
}

void DmxEngine::data(const DmxLoadDataMessage& msg, const uint8_t* payload, size_t length) {
  if (state_ != DMX_LOADING || msg.type != DMX_LOAD_DATA ||
      msg.genLow != uint8_t(load_.gen) || msg.seq != nextSeq_ || !payload) return;
  const uint32_t left = load_.totalBytes - received_;
  if (!left || length != (left < load_.pieceSize ? left : load_.pieceSize)) return;
  memcpy(bytes_ + received_, payload, length);
  // Reflected IEEE CRC-32, the same seed and final inversion as OTA.
  for (size_t i = 0; i < length; ++i) {
    runningCrc_ ^= payload[i];
    for (int b = 0; b < 8; ++b) {
      runningCrc_ = (runningCrc_ >> 1) ^ ((runningCrc_ & 1u) ? 0xedb88320u : 0u);
    }
  }
  received_ += length;
  ++nextSeq_;
  error_ = DMX_LOAD_OK;
}

bool DmxEngine::validate() {
  uint32_t previous = 0;
  endMs_ = 0;
  eventCount_ = 0;
  for (uint32_t pos = 0; pos < received_;) {
    if (received_ - pos < kHeader) return false;
    Event event(bytes_ + pos);
    size_t n = valueBytes(event.chanKind, event.countM1);
    if (!n || n > received_ - pos - kHeader || event.time < previous) return false;
    previous = event.time;
    // A long fade can outlive several later events or extend past UINT32_MAX.
    uint64_t end = uint64_t(event.time) + 10u * event.fade;
    if (end > endMs_) endMs_ = end;
    ++eventCount_;
    pos += kHeader + n;
  }
  return eventCount_ != 0;
}

void DmxEngine::commit(const DmxLoadCommitMessage& msg) {
  if (state_ != DMX_LOADING || msg.type != DMX_LOAD_COMMIT || msg.flags ||
      msg.gen != load_.gen || msg.crc32 != load_.crc32) return;
  if (received_ != load_.totalBytes) {
    error_ = DMX_INCOMPLETE;
    return;
  }
  if (~runningCrc_ != load_.crc32) error_ = DMX_BAD_CRC;
  else if (!validate()) error_ = DMX_BAD_EVENT;
  else error_ = DMX_LOAD_OK;
  state_ = error_ == DMX_LOAD_OK ? DMX_LOADED : DMX_FAILED;
}

void DmxEngine::freezeShow() {
  // Preserve the last complete look, including if a new begin interrupts a
  // multi-pass late start. Keep manual fades and their wall-clock deadlines.
  for (unsigned i = 0; i < 512; ++i) {
    Channel& c = channels_[i];
    if (c.source == Manual || c.source == Timed) {
      if (c.part == Coarse) ++i;
    } else {
      c = {};
      c.target = levels_[i];
    }
  }
  runStart_ = 0;
}

uint16_t DmxEngine::sample(Channel& c, uint32_t nowMs, uint64_t showMs) {
  if (c.source == Timed && int32_t(nowMs - c.holdEnd) >= 0) {
    c.source = Unset;
    c.fade10ms = c.target = 0;
  }
  if (!c.fade10ms) return c.target;
  const uint32_t duration = c.fade10ms * 10u;
  const uint64_t elapsed = c.source == Show ? showMs - c.startMs : uint32_t(nowMs - c.startMs);
  if (elapsed >= duration) {
    c.fade10ms = 0;  // A completed manual fade stays complete across millis() rollover.
    return c.target;
  }
  const int64_t delta = int32_t(c.target) - c.from;
  return uint16_t(c.from + delta * int64_t(elapsed) / duration);
}

void DmxEngine::split(uint16_t index, uint32_t nowMs, uint64_t showMs) {
  if (channels_[index].part == Single) return;
  if (channels_[index].part == Fine) --index;
  Channel& high = channels_[index];
  uint16_t pair = sample(high, nowMs, showMs);
  high.part = Single;
  high.fade10ms = 0;
  high.target = pair >> 8;
  channels_[index + 1] = high;  // also preserves the original hold deadline
  channels_[index + 1].target = uint8_t(pair);
}

void DmxEngine::apply(uint16_t chanKind, uint8_t countM1, const uint8_t* values,
                      uint16_t fade, uint16_t hold, Source source, uint32_t nowMs,
                      uint64_t showMs) {
  const uint16_t first = chanKind & kFirstMask;
  const unsigned kind = chanKind >> 9;
  const bool pair = kind == 2;
  for (uint16_t i = first; i <= first + countM1; i += pair ? 2 : 1) {
    // A new pair can straddle two old ones. Split both before reading the
    // two independent bytes at the event's time, not at render time.
    split(i, nowMs, showMs);
    if (pair) split(i + 1, nowMs, showMs);
    uint16_t from = sample(channels_[i], nowMs, showMs);
    uint16_t target = values[kind == 1 ? 0 : i - first];
    if (pair) {
      from = uint16_t((from << 8) | sample(channels_[i + 1], nowMs, showMs));
      target = uint16_t((target << 8) | values[i - first + 1]);
      channels_[i + 1] = {};
      channels_[i + 1].part = Fine;
    }
    channels_[i] = {from, target, source == Show ? uint32_t(showMs) : nowMs,
                    nowMs + 10u * (fade + hold), fade, source, pair ? Coarse : Single};
  }
}

bool DmxEngine::set(const DmxSetMessage& msg, const uint8_t* values, size_t length,
                    uint32_t nowMs, bool fromUsb) {
  if (msg.type != DMX_SET || !values || !length ||
      length != valueBytes(msg.chanKind, msg.countM1)) return false;
  if (!fromUsb) {
    const bool repeat = haveId_ && msg.id == lastId_ && nowMs - lastSet_ < kRepeatMs;
    lastSet_ = nowMs;
    lastId_ = msg.id;
    haveId_ = true;
    if (repeat) return false;
  }
  apply(msg.chanKind, msg.countM1, values, msg.fade10ms, msg.hold10ms,
        msg.hold10ms ? Timed : Manual, nowMs, showMs_);
  return true;
}

bool DmxEngine::catchUp(uint32_t nowMs) {
  unsigned applied = 0;
  while (cursor_ < received_) {
    Event event(bytes_ + cursor_);  // fully checked at commit
    if (event.time > showMs_) break;
    if (applied++ == kEventsPerPass) return false;
    const uint8_t* values = bytes_ + cursor_ + kHeader;
    // Show fades use the original event time. A manual fade being replaced
    // uses the corresponding wall-clock time, including any delay this pass.
    const uint32_t wallAtEvent = nowMs - uint32_t(showMs_ - event.time);
    apply(event.chanKind, event.countM1, values, event.fade, 0, Show, wallAtEvent, event.time);
    cursor_ += kHeader + valueBytes(event.chanKind, event.countM1);
  }
  return true;
}

bool DmxEngine::render(uint32_t nowMs) {
  bool changed = false;
  lit_ = false;
  for (unsigned i = 0; i < 512; ++i) {
    Channel& c = channels_[i];
    const uint16_t v = sample(c, nowMs, showMs_);
    lit_ |= v != 0;
    if (c.part == Coarse) {
      changed |= levels_[i] != (v >> 8);
      levels_[i++] = v >> 8;
    }
    changed |= levels_[i] != uint8_t(v);
    levels_[i] = uint8_t(v);
  }
  return changed;
}

bool DmxEngine::tick(uint32_t nowMs, uint64_t baseMinusPause, uint64_t startTime,
                     bool playing, bool paused) {
  if (haveId_ && nowMs - lastSet_ >= kRepeatMs) haveId_ = false;
  if (loaded()) {
    if (runStart_ && startTime != runStart_) freezeShow();
    if (!runStart_ && playing && !paused && startTime && baseMinusPause >= startTime) {
      memset(channels_, 0, sizeof(channels_));
      cursor_ = 0;
      showMs_ = 0;
      runStart_ = startTime;
    }
    state_ = paused ? DMX_PAUSED : (runStart_ ? DMX_PLAYING : DMX_LOADED);
    if (runStart_) {
      if (baseMinusPause >= runStart_ && baseMinusPause - runStart_ > showMs_) {
        showMs_ = baseMinusPause - runStart_;
      }
      if (!catchUp(nowMs)) return false;
    }
  }
  if (rendered_ && nowMs - lastRender_ < kRenderMs) return false;
  rendered_ = true;
  lastRender_ = nowMs;
  bool changed = render(nowMs);
  if (runStart_ && showMs_ > endMs_) {
    state_ = DMX_ENDED;
    runStart_ = 0;
  }
  return changed;
}

bool DmxEngine::stop() {
  if (loaded()) state_ = DMX_LOADED;
  runStart_ = 0;
  showMs_ = 0;
  memset(channels_, 0, sizeof(channels_));
  memset(levels_, 0, 512);
  bool changed = lit_;
  lit_ = rendered_ = false;
  return changed;
}

bool DmxEngine::reset() {
  bool changed = stop();
  state_ = DMX_EMPTY;
  error_ = DMX_LOAD_OK;
  load_ = {};
  nextSeq_ = eventCount_ = 0;
  return changed;
}

DmxStatus DmxEngine::status() const {
  DmxStatus s = {};
  s.state = state_;
  s.loadError = error_;
  s.gen = load_.gen;
  s.nextSeq = nextSeq_;
  if (loaded()) {
    s.crc32 = load_.crc32;
    s.eventCount = eventCount_;
  }
  s.flags = lit_ ? 1 : 0;
  s.version = 1;
  return s;
}
