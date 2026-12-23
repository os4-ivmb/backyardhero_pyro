#include "omni_rdm.h"
#include <cassert>
#include <cstdio>
#include <cstring>
#include <vector>

namespace {
using Bytes = std::vector<uint8_t>;
constexpr uint64_t first = 0x123400000080ULL;
constexpr uint64_t broadcast = 0xffffffffffffULL;
constexpr uint64_t controller = 0x7ff012345678ULL;
constexpr uint16_t branch = 1, mute = 2, unmute = 3, info = 0x60, queued = 0x20,
                   model = 0x80, maker = 0x81, mode = 0xe0, modeName = 0xe1,
                   address = 0xf0, identify = 0x1000;

uint64_t read(const uint8_t *p, unsigned n = 6) {
  uint64_t v = 0;
  for (unsigned i = 0; i < n; ++i) v = 256 * v + p[i];
  return v;
}

void store(uint8_t *p, uint64_t v, unsigned n = 6) {
  while (n) {
    p[--n] = uint8_t(v);
    v /= 256;
  }
}

uint16_t sum(const uint8_t *p, unsigned len) {
  uint16_t total = 0;
  for (unsigned i = 0; i < len; ++i) total += p[i];
  return total;
}

uint16_t pid(const RdmPacket &pkt) { return uint16_t(read(pkt.data + 21, 2)); }

DmxRdmMessage command(uint8_t id, uint8_t op, uint64_t uid = 0, uint16_t value = 0) {
  DmxRdmMessage req = {DMX_RDM, id, op, 0, {}, value, 0, 0};
  store(req.uid, uid);
  return req;
}

void seal(Bytes &p) { store(&p[p[2]], sum(p.data(), p[2]), 2); }

Bytes answer(const RdmPacket &pkt, const Bytes &params = {}, uint8_t kind = 0,
             uint16_t deferredPid = 0, uint8_t deferredCc = 0x21) {
  Bytes p(26 + params.size());
  p[0] = 0xcc;
  p[1] = 1;
  p[2] = 24 + params.size();
  store(&p[3], controller);
  store(&p[9], read(pkt.data + 3));
  p[15] = pkt.data[15];
  p[16] = kind;
  p[20] = deferredPid ? deferredCc : pkt.data[20] + 1;
  store(&p[21], deferredPid ? deferredPid : pid(pkt), 2);
  p[23] = params.size();
  if (!params.empty()) memcpy(&p[24], params.data(), params.size());
  seal(p);
  return p;
}

Bytes encoded(uint64_t uid, int preamble = 7) {
  Bytes p(preamble, 0xfe);
  p.push_back(0xaa);
  auto encode = [&](uint8_t byte) {
    p.push_back(byte | 0xaa);
    p.push_back(byte | 0x55);
  };
  uint8_t bytes[6];
  store(bytes, uid);
  for (auto v : bytes) encode(v);
  uint16_t checksum = sum(&p[preamble + 1], 12);
  encode(checksum >> 8);
  encode(uint8_t(checksum));
  return p;
}

struct Light {
  uint64_t uid;
  bool muted = false, silent = false, ignoresMute = false, ignoresWithAck = false;
  bool identifying = false;
  uint16_t start = 12;
  uint8_t personality = 2;
};

struct Bus {
  OmniRdm rdm;
  std::vector<Light> lights;
  uint32_t now = 0;
  uint8_t reply[32] = {};
  uint8_t n = 0;
  unsigned branches = 0, mutes = 0, changes = 0, packets = 0;
  bool lost = false, ghost = false;
  int preamble = 7;

  explicit Bus(int lightCount = 0) {
    rdm.init(0x12345678);
    for (int i = 0; i < lightCount; ++i) lights.push_back({first + i});
  }

  uint8_t request(const DmxRdmMessage &req, DmxState state = DMX_EMPTY, bool bench = false) {
    n = rdm.request(req, state, reply, bench);
    assert(n >= 6 && n <= 32);
    assert(reply[0] == DMX_RDM_REPLY && reply[1] == req.id && reply[2] == req.op);
    return reply[3];
  }

  Bytes respond(const RdmPacket &pkt) {
    ++packets;
    const uint8_t *p = pkt.data;
    assert(pkt.len <= sizeof(pkt.data) && pkt.len >= 26);
    assert(p[0] == 0xcc && p[1] == 1 && p[2] == pkt.len - 2 && p[23] == pkt.len - 26);
    assert(read(p + 9) == controller && p[16] == 1 && read(p + 17, 3) == 0);
    assert(sum(p, p[2]) == read(p + p[2], 2));
    auto destination = read(p + 3);
    if (pid(pkt) == unmute) {
      assert(pkt.broadcast && !pkt.search && destination == broadcast);
      assert(p[20] == 0x10 && p[23] == 0);
      for (auto &light : lights) light.muted = false;
      return {};
    }
    if (pid(pkt) == branch) {
      assert(pkt.search && !pkt.broadcast && destination == broadcast);
      assert(p[20] == 0x10 && p[23] == 12);
      ++branches;
      uint64_t low = read(p + 24), high = read(p + 30);
      assert(low <= high);
      if (lost) { lost = false; return {}; }
      Bytes result;
      for (const auto &light : lights) {
        if (light.silent || light.muted || light.uid < low || light.uid > high) continue;
        if (!result.empty()) {
          if (ghost) { ghost = false; return encoded(first - 1); }
          return {0xfe, 0, 0};  // collision
        }
        result = encoded(light.uid, preamble);
      }
      return result;
    }
    if (pkt.broadcast) {
      assert(pid(pkt) == identify && p[24] == 0 && destination == broadcast);
      for (auto &light : lights) light.identifying = false;
      return {};
    }
    assert(!pkt.search && destination != broadcast);
    if (pid(pkt) == mute) ++mutes;
    for (auto &light : lights) {
      if (light.uid != destination || light.silent) continue;
      switch (pid(pkt)) {
        case mute:
          assert(p[20] == 0x10 && p[23] == 0);
          if (light.ignoresMute) return {};
          light.muted = !light.ignoresWithAck;
          return answer(pkt, {0, 0});
        case info:
          assert(p[20] == 0x20 && p[23] == 0);
          return answer(pkt, {1, 0, 0x12, 0x34, 0xab, 0xcd, 0x82, 2, 3, 4, 0, 18,
                       light.personality, 3, uint8_t(light.start >> 8), uint8_t(light.start),
                       0, 0, 0});
        case address:
          assert(p[20] == 0x30 && p[23] == 2);
          ++changes;
          light.start = read(p + 24, 2);
          return answer(pkt);
        case mode:
          assert(p[20] == 0x30 && p[23] == 1);
          light.personality = p[24];
          return answer(pkt);
        case identify:
          assert(p[20] == 0x30 && p[23] == 1 && p[24] < 2);
          light.identifying = p[24];
          return answer(pkt);
        case maker: return answer(pkt, {0, 6}, 2);
        case model: return answer(pkt, Bytes(32, 'A'));
        case modeName: return answer(pkt, {p[24], 0, 18, 'P', 'a', 'n'});
        default: assert(false);
      }
    }
    return {};
  }

  void receive(const Bytes &response, bool activity = false) {
    rdm.receive(now, response.data(), response.size(), activity || !response.empty());
  }

  RdmPacket exchange() {
    RdmPacket pkt;
    assert(rdm.next(now, pkt));
    receive(respond(pkt));
    now += 20;
    return pkt;
  }

  uint8_t run() {
    for (int i = 0; rdm.busy(); ++i) {
      assert(i < 2000);  // stalled search or unbounded mute retry
      exchange();
    }
    n = rdm.lastReply(reply);
    assert(n >= 6 && reply[3] != RDM_WORKING);
    return reply[3];
  }

  uint8_t find() {
    assert(request(command(0, RDM_FIND)) == RDM_WORKING);
    return run();
  }
};

void discovery() {
  Bus empty;
  assert(empty.find() == RDM_OK && empty.branches == 2 && empty.rdm.count() == 0);
  for (int i = 0; i <= 7; ++i) {
    Bus one(1);
    one.preamble = i;
    one.lost = true;
    assert(one.find() == RDM_OK && one.rdm.count() == 1);
    assert(one.mutes == 1 && one.branches == 4);
  }
  for (int count : {2, 64, 65}) {
    Bus bus(count);
    bus.ghost = true;  // two colliding replies that look like a valid different UID
    assert(bus.find() == (count == 65 ? RDM_LIST_FULL : RDM_OK));
    int n = count > 64 ? 64 : count;
    assert(bus.rdm.count() == n && bus.reply[5] == n);
    for (int i = 0; i < n; ++i) {
      auto light = bus.rdm.light(i);
      assert(read(light->uid) == first + i && light->model == 0x1234);
      assert(light->category == 0xabcd && light->software == 0x82020304);
      assert(light->mode == 2 && light->modes == 3 && light->address == 12);
      assert(light->footprint == 18 && light->flags == 1);
    }
    assert(!bus.rdm.light(n));
  }

  Bus stuck(2);
  stuck.lights[0].ignoresMute = true;
  assert(stuck.find() == RDM_OK && stuck.mutes == 4);
  assert(stuck.rdm.count() == 1 && read(stuck.rdm.light(0)->uid) == first + 1);
  Bus dishonest(1);
  dishonest.lights[0].ignoresWithAck = true;
  assert(dishonest.find() == RDM_OK && dishonest.rdm.count() == 1);
  assert(dishonest.mutes == 1);

  Bus signal;
  assert(signal.request(command(0, RDM_FIND)) == RDM_WORKING);
  signal.exchange();
  RdmPacket pkt;
  assert(signal.rdm.next(0, pkt) && pkt.search);
  signal.receive({}, true); // line activity with no decodable bytes still splits
  assert(signal.run() == RDM_OK && signal.branches == 4);
}

void operations() {
  Bus bus(2);
  assert(bus.find() == RDM_OK);
  auto get = command(1, RDM_LIGHT);
  assert(bus.request(get) == RDM_OK && bus.n == 27);
  DmxRdmLight light;
  memcpy(&light, bus.reply + 6, sizeof(light));
  assert(light.address == 12 && read(light.uid) == first);
  get.id++;
  get.index = 2;
  assert(bus.request(get) == RDM_BAD_REQUEST);
  auto set = command(3, RDM_SET_ADDRESS, first + 1, 400);
  assert(bus.request(set) == RDM_WORKING);
  assert(bus.request(set) == RDM_WORKING);
  assert(bus.request(command(4, RDM_FIND)) == RDM_WORKING);
  assert(pid(bus.exchange()) == address);
  bus.lights[1].start = 390; // fixture reports a different address
  assert(bus.run() == RDM_OK && bus.n == 27 && bus.reply[4] == 1);
  memcpy(&light, bus.reply + 6, sizeof(light));
  assert(light.address == 390 && bus.rdm.light(1)->address == 390);
  assert(bus.request(set) == RDM_OK && !bus.rdm.busy() && bus.changes == 1);
  assert(bus.request(command(4, RDM_FIND)) == RDM_WORKING && !bus.rdm.busy());
  auto personality = command(5, RDM_SET_MODE, first, 1);
  assert(bus.request(personality) == RDM_WORKING && bus.run() == RDM_OK);
  personality.id++;
  assert(bus.rdm.request(personality, DMX_EMPTY, bus.reply) == 27);
  assert(bus.reply[1] == 5 && bus.reply[3] == RDM_OK && !bus.rdm.busy());
  assert(bus.rdm.light(0)->mode == 1);

  auto text = command(7, RDM_TEXT);
  assert(bus.request(text) == RDM_WORKING && bus.run() == RDM_OK);
  assert(bus.n == 32 && bus.reply[6] == 'A');
  text.id++;
  text.offset = 26;
  assert(bus.request(text) == RDM_WORKING && bus.run() == RDM_OK && bus.n == 12);
  text.id++;
  text.offset = 0;
  text.value = 257;
  assert(bus.request(text) == RDM_WORKING && bus.run() == RDM_OK);
  assert(bus.n == 9 && !memcmp(bus.reply + 6, "Pan", 3));
  text.id++;
  text.value = 1;
  assert(bus.request(text) == RDM_WORKING && bus.run() == RDM_REFUSED);
  assert(bus.n == 7 && bus.reply[6] == 6);
  bus.lights[0].silent = true;
  bus.lights[1].start = 10;
  assert(bus.request(command(11, RDM_RECHECK)) == RDM_WORKING);
  assert(bus.run() == RDM_NO_ANSWER && bus.rdm.light(0)->flags == 0);
  assert(bus.rdm.light(1)->address == 10 && bus.rdm.light(1)->flags == 1);
  for (auto invalid : {command(12, 0), command(13, RDM_SET_ADDRESS, first, 513),
                       command(14, RDM_SET_MODE, first, 4), command(15, RDM_IDENTIFY, first, 31),
                       command(16, RDM_SET_ADDRESS, broadcast, 1), command(17, RDM_TEXT, first, 256),
                       command(18, RDM_SET_MODE, 0, 1), command(19, RDM_SET_ADDRESS, first, 0)}) {
    assert(bus.request(invalid) == RDM_BAD_REQUEST && !bus.rdm.busy());
  }

  Bus direct(1); // USB can address a known UID without a prior FIND
  assert(direct.request(command(0, RDM_SET_ADDRESS, first, 5), DMX_EMPTY, true) == RDM_WORKING);
  direct.exchange();
  direct.exchange();
  assert(direct.rdm.lastReply(direct.reply, true) == 27 && direct.reply[3] == RDM_OK);
  assert(direct.lights[0].start == 5 && direct.rdm.lastReply(direct.reply) == 0);
}

void lostAddressReply() {
  Bus bus(1);
  auto original = command(40, RDM_SET_ADDRESS, first, 400);
  assert(bus.request(original) == RDM_WORKING);
  auto poll = original;
  ++poll.id;
  assert(bus.rdm.request(poll, DMX_EMPTY, bus.reply) == 6);
  assert(bus.reply[1] == original.id && bus.reply[3] == RDM_WORKING);
  assert(pid(bus.exchange()) == address);
  bus.lights[0].start = 390;
  assert(bus.run() == RDM_OK);
  ++poll.id;
  // An identical USB line retrieves the final result. Lose its ACK, then
  // retry that poll and the original command without touching the fixture.
  for (const auto &req : {poll, poll, original}) {
    assert(bus.rdm.request(req, DMX_EMPTY, bus.reply) == 27);
    assert(bus.reply[1] == original.id && bus.reply[3] == RDM_OK);
    DmxRdmLight light;
    memcpy(&light, bus.reply + 6, sizeof(light));
    assert(light.address == 390 && !bus.rdm.busy() && bus.changes == 1);
  }
  assert(bus.packets == 2); // one SET and its DEVICE_INFO read-back
}

void integrity() {
  for (int error = 0; error < 9; ++error) {
    Bus bus(1);
    auto text = command(0, RDM_TEXT, first);
    assert(bus.request(text) == RDM_WORKING);
    for (int tries = 0; tries < 3; ++tries) {
      RdmPacket pkt;
      assert(bus.rdm.next(bus.now, pkt));
      Bytes bad = answer(pkt, {'X'});
      switch (error) {
        case 0: bad.back() ^= 1; break;
        case 1: bad[9] ^= 1; seal(bad); break;
        case 2: ++bad[15]; seal(bad); break;
        case 3: bad.resize(3); break;
        case 4: bad[3] ^= 1; seal(bad); break;
        case 5: bad[22] ^= 1; seal(bad); break;
        case 6: bad[23] = 0xff; seal(bad); break;
        case 7: bad[20] = 0x31; seal(bad); break;
        case 8: bad.clear(); break;
      }
      bus.receive(bad);
      assert(bus.rdm.busy() == (tries < 2));
    }
    assert(bus.request(text) == RDM_NO_ANSWER && !bus.rdm.busy());
  }

  Bus deferred(1);
  auto set = command(1, RDM_SET_ADDRESS, first, 40);
  assert(deferred.request(set) == RDM_WORKING);
  RdmPacket pkt;
  deferred.now = 0xffffff80;
  assert(deferred.rdm.next(deferred.now, pkt));
  assert(pid(pkt) == address);
  deferred.receive(answer(pkt, {0, 2}, 1)); // 200 ms
  deferred.now += 199;
  assert(!deferred.rdm.next(deferred.now, pkt));
  assert(deferred.rdm.next(++deferred.now, pkt));
  assert(pid(pkt) == queued && pkt.data[20] == 0x20 && pkt.data[24] == 4);
  deferred.receive(answer(pkt, {}, 0, address, 0x31));
  assert(pid(deferred.exchange()) == info);
  assert(deferred.request(set) == RDM_OK);
  auto longWait = command(2, RDM_TEXT, first);
  assert(deferred.request(longWait) == RDM_WORKING);
  assert(deferred.rdm.next(deferred.now, pkt));
  deferred.receive(answer(pkt, {0, 10}, 1));
  deferred.now += 1000;
  assert(deferred.rdm.next(deferred.now, pkt));
  deferred.receive(answer(pkt, {0, 10}, 1, model));
  assert(deferred.request(longWait) == RDM_NO_ANSWER);
}

void cancellation() {
  for (DmxState state : {DMX_LOADING, DMX_LOADED, DMX_PLAYING, DMX_PAUSED}) {
    Bus bus;
    RdmPacket pkt;
    assert(bus.request(command(1, RDM_FIND), state) == RDM_NOT_NOW);
    assert(!bus.rdm.next(0, pkt, state));
    assert(bus.request(command(2, RDM_FIND)) == RDM_WORKING);
    bus.rdm.cancel(false);
    assert(!bus.rdm.busy() && bus.request(command(2, RDM_FIND)) == RDM_NOT_NOW);
    assert(!bus.rdm.next(0, pkt));
  }
  for (DmxState state : {DMX_EMPTY, DMX_FAILED, DMX_ENDED}) {
    Bus bus;
    assert(bus.request(command(0, RDM_FIND), state) == RDM_WORKING);
    assert(bus.run() == RDM_OK);
    bus.rdm.cancel(true);
    RdmPacket pkt;
    assert(!bus.rdm.next(0, pkt)); // no unsolicited broadcasts
  }

  Bus bus(2);
  assert(bus.find() == RDM_OK);
  auto on = command(1, RDM_IDENTIFY, first, 1);
  bus.now = 0xffffff00;
  assert(bus.request(on) == RDM_WORKING && bus.run() == RDM_OK);
  assert(bus.lights[0].identifying && bus.rdm.light(0)->flags == 3);
  assert(bus.request(on) == RDM_OK);
  RdmPacket pkt;
  bus.now += 979;
  assert(!bus.rdm.next(bus.now, pkt));
  bus.now++;
  assert(pid(bus.exchange()) == identify && !bus.lights[0].identifying);
  assert(bus.rdm.light(0)->flags == 1);

  auto again = command(2, RDM_IDENTIFY, first, 3);
  assert(bus.request(again) == RDM_WORKING && bus.run() == RDM_OK);
  assert(bus.request(command(3, RDM_IDENTIFY, first + 1, 4)) == RDM_WORKING);
  assert(bus.rdm.next(bus.now, pkt));
  auto stale = bus.respond(pkt);
  bus.rdm.cancel(true);
  assert(!bus.rdm.next(bus.now, pkt, DMX_LOADED));
  assert(bus.request(command(4, RDM_FIND)) == RDM_WORKING);
  bus.receive(stale);
  assert(!bus.lights[0].silent && bus.lights[0].identifying && bus.lights[1].identifying);
  assert(bus.exchange().broadcast && !bus.lights[0].identifying && !bus.lights[1].identifying);
  assert(pid(bus.exchange()) == unmute && bus.run() == RDM_OK);
  assert(bus.rdm.light(0)->flags == 1 && bus.rdm.light(1)->flags == 1);
}

}  // namespace

int main() {
  discovery();
  operations();
  lostAddressReply();
  integrity();
  cancellation();
  std::printf("RDM simulations passed (%zu-byte controller)\n", sizeof(OmniRdm));
}
