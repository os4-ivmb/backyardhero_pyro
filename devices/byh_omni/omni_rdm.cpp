#include "omni_rdm.h"
#include <string.h>

namespace {
// ANSI E1.20-2010. Controller packets are big-endian, unlike the radio.
constexpr uint8_t Discovery = 0x10, Get = 0x20, SetCommand = 0x30;
constexpr uint16_t BranchPid = 1, MutePid = 2, UnmutePid = 3, QueuedPid = 0x20,
                   InfoPid = 0x60, ModelPid = 0x80, MakerPid = 0x81,
                   ModePid = 0xe0, ModeNamePid = 0xe1, AddressPid = 0xf0,
                   IdentifyPid = 0x1000;
constexpr uint8_t Answered = 1, Identifying = 2;
constexpr uint64_t All = 0xffffffffffffULL;

bool allowed(DmxState state) {
  return state == DMX_EMPTY || state == DMX_ENDED || state == DMX_FAILED;
}

uint16_t get16(const uint8_t *p) {
  return uint16_t((p[0] << 8) | p[1]);
}

void put16(uint8_t *p, uint16_t v) {
  p[0] = v >> 8;
  p[1] = uint8_t(v);
}

uint64_t uidValue(const uint8_t *p) {
  uint64_t v = 0;
  for (unsigned i = 0; i < 6; ++i) v = (v << 8) | p[i];
  return v;
}

void putUid(uint8_t *p, uint64_t v) {
  for (int i = 5; i >= 0; --i) {
    p[i] = uint8_t(v);
    v >>= 8;
  }
}

bool specific(uint64_t uid) {
  // Never direct a SET or MUTE at a global or manufacturer broadcast UID.
  return uid && uint32_t(uid) != 0xffffffffu;
}

uint16_t checksum(const uint8_t *bytes, size_t len) {
  uint16_t sum = 0;
  while (len--) sum += *bytes++;
  return sum;
}

bool decodeBranch(const uint8_t *data, size_t len, uint8_t *uid) {
  // Inline splitters may shorten the seven-byte preamble to zero bytes.
  if (len < 17 || len > 24) return false;
  while (len > 17) {
    if (*data++ != 0xfe) return false;
    --len;
  }
  if (*data++ != 0xaa) return false;
  uint8_t decoded[8];
  for (unsigned i = 0; i < 8; ++i) {
    uint8_t a = data[2 * i], b = data[2 * i + 1];
    if ((a & 0xaa) != 0xaa || (b & 0x55) != 0x55) return false;
    decoded[i] = a & b;
  }
  if (get16(decoded + 6) != checksum(data, 12)) return false;
  memcpy(uid, decoded, 6);
  return true;
}
}  // namespace

void OmniRdm::init(uint32_t serial) {
  // ESTA reserves 0x7ff0..0x7fff for prototypes. Replace with the assigned
  // manufacturer ID before production. Device serial must be unique.
  putUid(controller_, (uint64_t(0x7ff0) << 32) | serial);
}

int OmniRdm::indexOf(const uint8_t *uid) const {
  for (int i = 0; i < count_; ++i)
    if (!memcmp(lights_[i].uid, uid, 6)) return i;
  return -1;
}

int OmniRdm::timerOf(const uint8_t *uid) const {
  for (int i = 0; i < timerCount_; ++i)
    if (!memcmp(timers_[i].uid, uid, 6)) return i;
  return -1;
}

void OmniRdm::clearTimer(const uint8_t *uid) {
  int i = timerOf(uid);
  if (i >= 0) timers_[i] = timers_[--timerCount_];
  int index = indexOf(uid);
  if (index >= 0) lights_[index].flags &= ~Identifying;
}

void OmniRdm::start(Exchange &ex, Step step, const uint8_t *uid) {
  Exchange fresh;
  fresh.step = step;
  if (uid) memcpy(fresh.uid, uid, 6);
  else putUid(fresh.uid, All);
  ex = fresh;
}

void OmniRdm::finish(RdmResult result, const void *data, uint8_t len) {
  Cache &c = cache_[bench_];
  c.reply.result = result;
  c.reply.total = count_;
  c.len = len;
  c.unread = busy() && result != RDM_NOT_NOW;
  if (len) memcpy(c.data, data, len);
  job_.step = Idle;
}

uint8_t OmniRdm::lastReply(uint8_t *reply, bool bench) const {
  const Cache &c = cache_[bench];
  if (!c.reply.type) return 0;
  memcpy(reply, &c.reply, sizeof(c.reply));
  if (c.len) memcpy(reply + sizeof(c.reply), c.data, c.len);
  return sizeof(c.reply) + c.len;
}

uint8_t OmniRdm::request(const DmxRdmMessage &req, DmxState state, uint8_t *reply,
                         bool bench) {
  Cache &c = cache_[bench];
  DmxRdmReply header = {DMX_RDM_REPLY, req.id, req.op, RDM_WORKING, req.index, count_};
  // The USB command has no ID field. Its first identical repeat after
  // WORKING collects the result, even though the dongle gives that line
  // a fresh radio ID. Keep the original ID in the reply and remember the
  // poll ID as well, so a lost ACK never repeats a cable write.
  DmxRdmMessage previous = c.command;
  previous.id = req.id;
  const bool poll = !bench && (c.unread || c.reply.result == RDM_WORKING) &&
                    !memcmp(&previous, &req, sizeof(req));
  if (!allowed(state)) {
    header.result = RDM_NOT_NOW;
    c.refused = header;
  } else if (c.refused.type && c.refused.id == req.id) {
    header = c.refused;
  } else if (c.reply.type && (c.reply.id == req.id || c.command.id == req.id || poll)) {
    if (poll) c.command.id = req.id;
    c.unread = false;
    return lastReply(reply, bench);
  } else if (busy()) {
    c.refused = header;
  } else {
    c.refused = {};
    bench_ = bench;
    c.command = req;
    c.reply = header;
    c.len = 0;
    c.unread = false;
    const uint8_t *uid = req.uid;
    if (req.op == RDM_TEXT && !uidValue(uid) && req.index < count_)
      uid = lights_[req.index].uid;
    int index = indexOf(uid);
    bool validUid = specific(uidValue(uid));
    uint8_t modes = index >= 0 ? lights_[index].modes : 0;
    scanResult_ = RDM_OK;
    if (req.type != DMX_RDM || req.reserved) {
      finish(RDM_BAD_REQUEST);
    } else switch (req.op) {
      case RDM_FIND:
        ++revision_;
        count_ = c.reply.total = 0;
        failedMute_ = 0;
        start(job_, Unmute);
        break;
      case RDM_LIGHT:
        if (req.index >= count_) finish(RDM_BAD_REQUEST);
        else finish(RDM_OK, &lights_[req.index], sizeof(DmxRdmLight));
        break;
      case RDM_TEXT:
        if (!validUid || req.offset > 32 ||
            (req.value > 1 && (req.value < 257 || req.value > 511 ||
                               (modes && req.value - 256 > modes))))
          finish(RDM_BAD_REQUEST);
        else start(job_, Text, uid);
        break;
      case RDM_SET_ADDRESS:
      case RDM_SET_MODE:
        if (!validUid || !req.value ||
            req.value > (req.op == RDM_SET_ADDRESS ? 512 : (modes ? modes : 255)))
          finish(RDM_BAD_REQUEST);
        else {
          ++revision_;
          start(job_, Set, uid);
        }
        break;
      case RDM_IDENTIFY:
        if (!validUid || req.value > 30) finish(RDM_BAD_REQUEST);
        else if (req.value && timerCount_ == Capacity && timerOf(uid) < 0)
          finish(RDM_LIST_FULL);
        else start(job_, Identify, uid);
        break;
      case RDM_RECHECK:
        ++revision_;
        cursor_ = 0;
        scanInfo();
        break;
      default:
        finish(RDM_BAD_REQUEST);
    }
    return lastReply(reply, bench);
  }
  memcpy(reply, &header, sizeof(header));
  return sizeof(header);
}

void OmniRdm::cancel(bool stop) {
  // Invalidate any exchange outside the lock so a late reply can't
  // advance a new request. Timed identify cleanup waits for an idle show.
  pending_ = false;
  cleanup_.step = Idle;
  if (busy()) finish(RDM_NOT_NOW);
  if (stop && timerCount_) stopOff_ = true;
}

void OmniRdm::scanInfo() {
  if (cursor_ < count_) start(job_, Info, lights_[cursor_].uid);
  else finish(scanResult_);
}

void OmniRdm::advanceRange(bool split) {
  const uint64_t hi = upper_[depth_];
  if (split && lower_ < hi) {
    upper_[++depth_] = (lower_ + hi) / 2;
  } else if (depth_) {
    --depth_;
    lower_ = hi + 1;
  } else {
    cursor_ = 0;
    scanInfo();
    return;
  }
  start(job_, Search);
}

void OmniRdm::discovery(const uint8_t *data, size_t len, bool activity) {
  if (!len && !activity) {
    if (job_.tries >= 2) advanceRange(false);
    return;
  }
  uint8_t uid[6];
  if (decodeBranch(data, len, uid)) {
    const uint64_t candidate = uidValue(uid);
    if (specific(candidate) && candidate >= lower_ && candidate <= upper_[depth_] &&
        candidate != failedMute_ && indexOf(uid) < 0) {
      start(job_, Mute, uid);
      return;
    }
  }
  // Includes a device which ACKed MUTE but keeps answering discovery.
  advanceRange(true);
}

bool OmniRdm::ready(Exchange &ex, uint32_t nowMs) {
  if (ex.step == Idle) return false;
  if (!ex.deferred) return true;
  if (nowMs - ex.started >= 2000) {
    failure(ex, RDM_NO_ANSWER);
    return false;
  }
  return int32_t(nowMs - ex.due) >= 0;
}

bool OmniRdm::next(uint32_t nowMs, RdmPacket &pkt, DmxState state) {
  if (pending_ || !allowed(state)) return false;
  if (stopOff_) {
    start(cleanup_, AllOff);
  } else if (cleanup_.step == Idle) {
    for (int i = 0; i < timerCount_; ++i) {
      if (int32_t(nowMs - timers_[i].due) >= 0) {
        start(cleanup_, Off, timers_[i].uid);
        break;
      }
    }
  }
  cleaning_ = ready(cleanup_, nowMs);
  if (!cleaning_ && !ready(job_, nowMs)) return false;
  Exchange &ex = cleaning_ ? cleanup_ : job_;
  const DmxRdmMessage &req = cache_[bench_].command;
  if (!ex.tries && !ex.deferred) ex.started = nowMs;
  ++ex.tries;

  uint8_t *p = pkt.data, *pd = p + 24;
  uint8_t n = 0;
  pkt.search = ex.step == Search;
  pkt.broadcast = ex.step == AllOff || ex.step == Unmute;
  switch (ex.step) {
    case Unmute: commandClass_ = Discovery; pid_ = UnmutePid; break;
    case Search:
      commandClass_ = Discovery;
      pid_ = BranchPid;
      putUid(pd, lower_);
      putUid(pd + 6, upper_[depth_]);
      n = 12;
      break;
    case Mute: commandClass_ = Discovery; pid_ = MutePid; break;
    case Info: commandClass_ = Get; pid_ = InfoPid; break;
    case Text:
      commandClass_ = Get;
      pid_ = req.value == 0 ? ModelPid : req.value == 1 ? MakerPid : ModeNamePid;
      if (pid_ == ModeNamePid) pd[n++] = uint8_t(req.value - 256);
      break;
    case Set:
      commandClass_ = SetCommand;
      if (req.op == RDM_SET_ADDRESS) {
        pid_ = AddressPid;
        put16(pd, req.value);
        n = 2;
      } else {
        pid_ = ModePid;
        pd[n++] = uint8_t(req.value);
      }
      break;
    case Identify:
    case Off:
    case AllOff:
      commandClass_ = SetCommand;
      pid_ = IdentifyPid;
      pd[n++] = (ex.step == Identify && req.value) ? 1 : 0;
      if (pd[0] && ex.tries == 1 && !ex.deferred) {
        // Schedule before TX. Even a missing ACK may mean the fixture is on.
        int i = timerOf(ex.uid);
        if (i < 0) i = timerCount_++;
        memcpy(timers_[i].uid, ex.uid, 6);
        timers_[i].due = nowMs + req.value * 1000u;
      }
      break;
    case Idle: return false;
  }
  if (ex.deferred) {
    // E1.20 §6.3.3. Fetch the deferred response without repeating a SET.
    pd[0] = 0x04; // STATUS_ERROR
    n = 1;
  }
  p[0] = 0xcc;
  p[1] = 0x01;
  p[2] = 24 + n;
  memcpy(p + 3, ex.uid, 6);
  memcpy(p + 9, controller_, 6);
  p[15] = ++transaction_;
  p[16] = 1;  // controller port
  p[17] = p[18] = p[19] = 0;  // no pending messages, root device
  p[20] = ex.deferred ? Get : commandClass_;
  put16(p + 21, ex.deferred ? QueuedPid : pid_);
  p[23] = n;
  put16(p + p[2], checksum(p, p[2]));
  pkt.len = p[2] + 2;
  pending_ = true;
  return true;
}

void OmniRdm::failure(Exchange &ex, RdmResult result, uint8_t reason) {
  int index = indexOf(ex.uid);
  if (index >= 0) {
    if (result == RDM_REFUSED) lights_[index].flags |= Answered;
    else lights_[index].flags &= ~Answered;
  }

  if (ex.step == Off) {
    clearTimer(ex.uid);
    ex.step = Idle;
  } else if (ex.step == Mute) {
    // A collision can decode as a plausible third UID. Only a successful
    // MUTE confirms membership. Split even after a good discovery checksum.
    failedMute_ = uidValue(ex.uid);
    advanceRange(true);
  } else if (ex.step == Info && (cache_[bench_].command.op == RDM_FIND ||
                                 cache_[bench_].command.op == RDM_RECHECK)) {
    // Keep the last known data but mark this entry unreachable. A missing
    // fixture must not prevent the rest of the list from being refreshed.
    if (scanResult_ == RDM_OK) scanResult_ = result;
    ++cursor_;
    scanInfo();
  } else {
    if (ex.step == Identify && result == RDM_REFUSED) clearTimer(ex.uid);
    finish(result, &reason, result == RDM_REFUSED ? 1 : 0);
  }
}

bool OmniRdm::acknowledge(Exchange &ex, const uint8_t *data, uint8_t len) {
  const DmxRdmMessage &req = cache_[bench_].command;
  const int index = indexOf(ex.uid);
  switch (ex.step) {
    case Mute: {
      if (len != 2 && len != 8) return false;
      if (count_ == Capacity) {
        scanResult_ = RDM_LIST_FULL;
        cursor_ = 0;
        scanInfo();
        return true;
      }
      DmxRdmLight &light = lights_[count_++];
      light = {};
      memcpy(light.uid, ex.uid, 6);
      light.address = 0xffff;
      if (timerOf(ex.uid) >= 0) light.flags |= Identifying;
      start(job_, Search);  // another fixture might answer in this range
      return true;
    }
    case Info: {
      if (len != 19) return false;
      DmxRdmLight light = {};
      memcpy(light.uid, ex.uid, 6);
      light.model = get16(data + 2);
      light.category = get16(data + 4);
      light.software = (uint32_t(get16(data + 6)) << 16) | get16(data + 8);
      light.footprint = get16(data + 10);
      light.mode = data[12];
      light.modes = data[13];
      light.address = get16(data + 14);
      light.flags = Answered;
      if (timerOf(ex.uid) >= 0) light.flags |= Identifying;
      if (index >= 0) lights_[index] = light;
      if (req.op == RDM_FIND || req.op == RDM_RECHECK) {
        ++cursor_;
        scanInfo();
      } else {
        // Only return the SET's read-back, even if the address differs.
        if (index >= 0) cache_[bench_].reply.index = uint8_t(index);
        finish(RDM_OK, &light, sizeof(light));
      }
      return true;
    }
    case Text:
      if (pid_ == ModeNamePid) {
        if (len < 3 || data[0] != req.value - 256) return false;
        data += 3;  // personality number and two-byte footprint
        len -= 3;
      }
      if (len > 32) return false;
      if (index >= 0) lights_[index].flags |= Answered;
      if (req.offset >= len) finish(RDM_OK);
      else {
        uint8_t remaining = len - req.offset;
        finish(RDM_OK, data + req.offset, remaining > 26 ? 26 : remaining);
      }
      return true;
    case Set:
      if (len) return false;
      start(job_, Info, ex.uid);
      return true;
    case Identify:
    case Off:
      if (len) return false;
      if (index >= 0) lights_[index].flags |= Answered;
      if (ex.step == Off || req.value == 0) clearTimer(ex.uid);
      else if (index >= 0 && timerOf(ex.uid) >= 0) lights_[index].flags |= Identifying;
      if (ex.step == Off) ex.step = Idle;
      else finish(RDM_OK);
      return true;
    default: return false;
  }
}

void OmniRdm::receive(uint32_t nowMs, const uint8_t *p, size_t len, bool activity) {
  if (!pending_) return;
  pending_ = false;
  Exchange &ex = cleaning_ ? cleanup_ : job_;
  if (ex.step == AllOff) {
    stopOff_ = false;
    timerCount_ = 0;
    for (int i = 0; i < count_; ++i) lights_[i].flags &= ~Identifying;
    ex.step = Idle;
    return;
  }
  if (ex.step == Unmute) {
    lower_ = depth_ = 0;
    upper_[0] = All;
    start(job_, Search);
    return;
  }
  if (ex.step == Search) {
    discovery(p, len, activity);
    return;
  }

  if (len >= 26 && p[0] == 0xcc && p[1] == 1 && len == size_t(p[2]) + 2 &&
      len == size_t(p[23]) + 26 && !memcmp(p + 3, controller_, 6) &&
      !memcmp(p + 9, ex.uid, 6) && p[15] == transaction_ && get16(p + 18) == 0 &&
      p[20] == commandClass_ + 1 && get16(p + 21) == pid_ &&
      get16(p + p[2]) == checksum(p, p[2])) {
    if (p[16] == 0 && acknowledge(ex, p + 24, p[23])) return;
    if (commandClass_ != Discovery && p[23] == 2) {
      if (p[16] == 2) {  // NACK_REASON
        failure(ex, RDM_REFUSED, p[25]);
        return;
      }
      if (p[16] == 1) {  // ACK_TIMER, in tenths of a second
        uint32_t wait = uint32_t(get16(p + 24)) * 100u;
        if (nowMs - ex.started + wait >= 2000) failure(ex, RDM_NO_ANSWER);
        else {
          ex.deferred = true;
          ex.due = nowMs + wait;
          ex.tries = 0;
        }
        return;
      }
    }
  }
  if (ex.tries >= 3) failure(ex, RDM_NO_ANSWER);
}
