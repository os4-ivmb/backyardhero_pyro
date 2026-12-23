// Run with run_dmx_engine_tests.sh. zlib is the independent CRC oracle.
#include "omni_dmx_engine.h"

#include <algorithm>
#include <cassert>
#include <cstdio>
#include <cstring>
#include <vector>
#include <zlib.h>

using Bytes = std::vector<uint8_t>;
constexpr uint16_t same = 1 << 9;
constexpr uint16_t pair = 2 << 9;
constexpr uint64_t start = 1'800'000'000'000ull;

static void event(Bytes& out, uint32_t at, uint16_t chanKind, const Bytes& values,
                  uint16_t fade = 0, unsigned count = 0) {
  if (!count) count = values.size();
  out.insert(out.end(), {uint8_t(at), uint8_t(at >> 8), uint8_t(at >> 16), uint8_t(at >> 24),
                         uint8_t(fade), uint8_t(fade >> 8), uint8_t(chanKind),
                         uint8_t(chanKind >> 8), uint8_t(count - 1)});
  out.insert(out.end(), values.begin(), values.end());
}

static DmxLoadBeginMessage header(const Bytes& bytes, uint8_t piece = DMX_PIECE_NRF) {
  return {DMX_LOAD_BEGIN, 1, 0xabcd, 16383, uint32_t(bytes.size()),
          uint32_t(crc32(0, bytes.data(), bytes.size())), piece, 0, 0};
}

struct Bench {
  Bytes bytes = Bytes(DMX_SHOW_MAX_BYTES);
  uint8_t levels[512];
  DmxEngine e;
  uint8_t id = 0;
  explicit Bench(bool memory = true) : e(memory ? bytes.data() : nullptr, levels) {}

  void send(const DmxLoadBeginMessage& h, const Bytes& src) {
    for (size_t at = 0; at < src.size(); at += h.pieceSize) {
      e.data({DMX_LOAD_DATA, uint8_t(h.gen), uint16_t(at / h.pieceSize)},
             src.data() + at, std::min<size_t>(h.pieceSize, src.size() - at));
    }
    e.commit({DMX_LOAD_COMMIT, 0, h.gen, h.crc32});
  }

  void load(const Bytes& src, uint8_t piece = DMX_PIECE_NRF, DmxLoadError error = DMX_LOAD_OK) {
    const auto h = header(src, piece);
    assert(e.begin(h, piece));
    send(h, src);
    assert(e.status().loadError == error);
    assert(e.state() == (error ? DMX_FAILED : DMX_LOADED));
    assert(e.showId() == (error ? 0 : h.showId));
    assert(e.loaded() == !error);
  }

  void set(uint32_t now, uint16_t chanKind, const Bytes& values, uint16_t fade = 0,
           uint16_t hold = 0, unsigned count = 0) {
    if (!count) count = values.size();
    assert(e.set({DMX_SET, ++id, chanKind, fade, hold, uint8_t(count - 1)},
                 values.data(), values.size(), now));
  }

  bool idle(uint32_t now) { return e.tick(now, 0, 0, false, false); }
  bool play(uint64_t elapsed) { return e.tick(uint32_t(elapsed), start + elapsed, start, true, false); }
  uint16_t word(unsigned i) const { return (levels[i] << 8) | levels[i + 1]; }
  bool dark() const { return std::all_of(levels, levels + 512, [](uint8_t b) { return !b; }); }
};

static void testLoad() {
  Bench b;
  auto& e = b.e;
  assert(b.dark() && e.state() == DMX_EMPTY && !e.loaded() && !e.showId());
  assert(e.status().version == 1 && !e.status().flags);
  Bytes src;
  event(src, 12, 1, {23, 24});
  event(src, 12, 2, {25});
  event(src, 48, 3, {26});
  auto h = header(src);
  DmxLoadDataMessage part{DMX_LOAD_DATA, uint8_t(h.gen), 0};
  DmxLoadCommitMessage commit{DMX_LOAD_COMMIT, 0, h.gen, h.crc32};
  e.data(part, src.data(), 28);
  e.commit(commit);
  assert(e.state() == DMX_EMPTY);
  assert(e.begin(h, 28) && e.state() == DMX_LOADING && e.showId() == h.showId);
  e.data({DMX_LOAD_DATA, 1, 0}, src.data(), 28);  // wrong generation
  e.data(part, src.data(), 27);                    // short piece
  e.data(part, src.data(), 29);                    // oversized piece
  e.data({DMX_LOAD_DATA, part.genLow, 1}, src.data() + 28, 3);  // gap
  assert(e.status().nextSeq == 0);
  e.data(part, src.data(), 28);
  e.data(part, src.data(), 28);
  assert(!e.begin(h, 28) && e.status().nextSeq == 1);
  e.commit({DMX_LOAD_COMMIT, 1, h.gen, h.crc32});
  e.commit({DMX_LOAD_COMMIT, 0, uint16_t(h.gen + 256), h.crc32});
  e.commit({DMX_LOAD_COMMIT, 0, h.gen, h.crc32 + 1});
  assert(e.status().loadError == DMX_LOAD_OK);
  e.commit(commit);
  assert(e.status().loadError == DMX_INCOMPLETE && e.state() == DMX_LOADING);
  b.set(10, 511, {22});
  assert(b.idle(10) && b.levels[511] == 22);
  assert(e.stop() && b.dark() && e.state() == DMX_LOADING && e.status().nextSeq == 1);
  ++part.seq;
  e.data(part, src.data(), 28);
  assert(e.status().nextSeq == 1);
  e.data(part, src.data() + 28, 3);
  assert(e.status().nextSeq == 2 && e.status().loadError == DMX_LOAD_OK);
  e.commit(commit);
  e.commit(commit);
  assert(!e.begin(h, 28));
  assert(e.state() == DMX_LOADED && e.status().crc32 == h.crc32 &&
         e.status().gen == 0xabcd && e.status().eventCount == 3);
  b.play(12);
  assert(b.levels[1] == 23 && b.levels[2] == 25 && !b.levels[3]);
  assert(!e.begin(h, 28));
  e.commit(commit);
  assert(e.state() == DMX_PLAYING);
  ++h.gen;
  assert(e.begin(h, 28));
  src.back() ^= 1;
  b.send(h, src);
  assert(e.state() == DMX_FAILED && !e.showId() && e.status().loadError == DMX_BAD_CRC);
  assert(!e.status().crc32 && !e.status().eventCount);
  assert(e.begin(h, 28));  // not a duplicate in FAILED
  e.reset();
  assert(!e.showId() && !e.status().nextSeq && e.state() == DMX_EMPTY);
}

static void testRejections() {
  Bytes src;
  event(src, 0, 0, {1});
  auto good = header(src);
  Bench b;
  auto reject = [&](auto change) {
    auto h = good;
    change(h);
    assert(b.e.begin(h, DMX_PIECE_NRF));
    assert(b.e.state() == DMX_FAILED && !b.e.showId() && b.e.status().loadError == DMX_BAD_BEGIN);
  };
  reject([](auto& h) { h.format = 2; });
  reject([](auto& h) { h.gen = 0; });
  reject([](auto& h) { h.showId = 0; });
  reject([](auto& h) { h.showId = 16384; });
  reject([](auto& h) { h.totalBytes = 9; });
  reject([](auto& h) { h.totalBytes = DMX_SHOW_MAX_BYTES + 1; });
  reject([](auto& h) { h.pieceSize = 29; });
  reject([](auto& h) { h.pieceSize = DMX_PIECE_SX; });
  reject([](auto& h) { h.flags = 1; });
  reject([](auto& h) { h.reserved = 1; });
  auto badEvent = [&](const Bytes& malformed) { b.load(malformed, DMX_PIECE_NRF, DMX_BAD_EVENT); };
  for (unsigned i = 0; i < 6; ++i) {
    Bytes malformed;
    if (i == 0) event(malformed, 0, 3 << 9, {1});
    if (i == 1) event(malformed, 0, same | 257, {1}, 0, 256);
    if (i == 2) event(malformed, 0, pair, {1, 2, 3});
    if (i == 3) event(malformed, 0, 0, {1}, 0, 2);
    if (i == 4) { event(malformed, 1, 0, {1}); event(malformed, 0, 1, {2}); }
    if (i == 5) { malformed = src; malformed.push_back(42); }
    badEvent(malformed);
  }
  Bench noMemory(false);
  noMemory.load(src, 28, DMX_NO_MEMORY);
  noMemory.set(2, 0, {66});
  assert(noMemory.idle(2) && noMemory.levels[0] == 66);
}

static void testSizeAndCatchUp() {
  Bytes src;
  for (int i = 0; i < 13106; ++i) event(src, 0, 1, {uint8_t(i)});
  event(src, 0, 509, {1, 2, 3});
  assert(src.size() == DMX_SHOW_MAX_BYTES);
  for (uint8_t piece : {DMX_PIECE_SX, DMX_PIECE_NRF}) {
    Bench b;
    b.load(src, piece);
    assert(b.e.status().eventCount == 13107);
    b.set(0, 2, {77});
    assert(b.idle(0));
    for (int i = 0; i < 25; ++i) {
      assert(!b.play(100) && b.levels[1] == 0 && b.levels[2] == 77);
    }
    assert(b.play(100) && b.levels[1] == uint8_t(13105) && !b.levels[2] && b.levels[511] == 3);
    assert(b.e.state() == DMX_ENDED && !b.e.showId() && !b.e.loaded());
    assert(!b.play(10100));  // cannot replay until loaded again
    b.load(src, piece);
    assert(!b.play(200));
    Bytes other;
    event(other, 12, 1, {1});
    b.load(other, piece);  // no partial late-start look leaks out on a replacement
    assert(!b.idle(300) && b.levels[511] == 3);
  }
}

static void testShow() {
  Bytes src;
  event(src, 0, 0, {200, 33}, 100);
  event(src, 100, 2, {12});
  event(src, 300, 0, {0}, 30);  // interrupts 0 -> 200 at 60
  event(src, 300, 2, {77});
  Bench b;
  b.load(src);
  b.set(0, 511, {11});
  assert(b.e.tick(0, start - 100, start, true, false) && b.levels[511] == 11);
  assert(b.e.state() == DMX_LOADED);
  assert(b.play(100) && b.levels[0] == 20 && b.levels[2] == 12 && b.levels[511] == 0);
  assert(b.play(450) && b.levels[0] == 30 && b.levels[2] == 77);
  assert(!b.e.tick(500, start + 50, start, true, false));  // clock step backwards
  assert(b.levels[0] == 30 && b.levels[2] == 77);
  assert(b.play(650) && b.levels[0] == 0 && b.e.state() == DMX_PLAYING);
  b.set(650, 10, {88});
  b.play(680);
  assert(b.levels[10] == 88);
  assert(b.e.tick(700, start + 700, start + 500, true, false));
  assert(!b.levels[10] && b.levels[0] == 40 && b.levels[2] == 12);
  b.e.stop();
  assert(b.dark() && b.e.loaded() && b.e.state() == DMX_LOADED);
  b.play(120);
  assert(b.levels[0] == 24);
  b.set(120, 510, {50}, 10);
  auto replacement = header(src);
  ++replacement.showId; // wrap to an invalid id, still freezes the current look
  assert(b.e.begin(replacement, 28) && b.e.state() == DMX_FAILED);
  b.idle(170);
  assert(b.levels[0] == 24 && b.levels[510] == 25);
  b.load(src);
  b.idle(220);
  assert(b.levels[0] == 24 && b.levels[510] == 50);
  b.play(900);
  b.set(900, 2, {123});
  b.play(1001);
  assert(b.e.state() == DMX_ENDED && b.levels[1] == 33 && b.levels[2] == 123);
  assert(!b.idle(20000) && b.levels[2] == 123);
  assert(b.e.stop() && b.dark() && !b.e.loaded());
}

static void testPauseAndOwnership() {
  Bytes src;
  event(src, 0, 0, {200}, 100);
  event(src, 500, 1, {200}, 50);
  Bench b;
  b.load(src);
  b.play(100);
  b.set(100, 1, {100}, 20, 100);
  auto pause = [&](uint32_t now) { return b.e.tick(now, start + 200, start, false, true); };
  assert(pause(200) && b.e.state() == DMX_PAUSED && b.levels[0] == 40 && b.levels[1] == 50);
  b.set(200, 2, {240}, 40, 10);
  assert(pause(400) && b.levels[0] == 40 && b.levels[1] == 100 && b.levels[2] == 120);
  assert(pause(600) && b.levels[2] == 240);
  assert(pause(700) && !b.levels[2] && b.levels[0] == 40);
  assert(!b.e.tick(800, start + 200, start, true, false));
  b.e.tick(900, start + 300, start, true, false);
  assert(b.levels[0] == 60 && b.levels[1] == 100);
  b.set(900, 0, {160}, 50);  // manual takes channel 0
  b.e.tick(1350, start + 750, start, true, false); // show takes channel 1 and cancels hold
  assert(b.levels[0] == 150 && b.levels[1] == 150);
  b.e.tick(1700, start + 1100, start, true, false);
  assert(b.levels[0] == 160 && b.levels[1] == 200);
}

static void testManual() {
  Bench b;
  b.set(0, same | 256, {255}, 0, 0, 256);
  assert(b.idle(0) && !b.levels[255] && b.levels[256] == 255 && b.levels[511] == 255);
  assert(!b.idle(1000000) && b.levels[400] == 255);  // no radio
  assert(b.e.reset() && b.dark());
  uint8_t values[] = {20, 33};
  auto& e = b.e;
  assert(!e.set({DMX_SET, 2, 511, 0, 0, 1}, values, 2, 0));
  assert(!e.set({DMX_SET, 2, pair, 0, 0, 0}, values, 1, 0));
  assert(!e.set({DMX_SET, 2, same, 0, 0, 5}, values, 2, 0));
  assert(!e.set({DMX_SET, 2, 3 << 9, 0, 0, 0}, values, 1, 0));
  DmxSetMessage pulse{DMX_SET, ++b.id, 0, 0, 10, 0};
  assert(e.set(pulse, values, 1, 0) && b.idle(0));
  assert(!e.set(pulse, values, 1, 50));
  assert(b.idle(100) && b.dark());  // resend didn't extend the hold
  assert(!e.set(pulse, values, 1, 2000)); // every resend restarts the 2 s window
  assert(e.set(pulse, values, 1, 4000));
  assert(b.idle(4000) && b.levels[0] == 20);
  assert(e.set(pulse, values + 1, 1, 4001, true)); // USB bypasses radio ids
  assert(!b.idle(4011) && b.levels[0] == 20);
  assert(b.idle(4012) && b.levels[0] == 33);
  assert(e.stop() && b.dark() && !e.set(pulse, values, 1, 4050));
  assert(!b.idle(6000));
  b.set(6000, 511, {99}, 0, 30);
  b.set(6100, 511, {88});
  assert(b.idle(7000) && b.levels[511] == 88);
  assert(e.stop() && !e.status().flags);
  const uint32_t origin = uint32_t(0) - 200;
  b.set(origin, 0, {200}, 10, 10);
  assert(b.idle(origin + 50) && b.levels[0] == 100);
  assert(b.idle(origin + 150) && b.levels[0] == 200);
  assert(b.idle(0) && b.dark());  // hold ends exactly at rollover
  b.set(uint32_t(0) - 50, 0, {222}, 10);
  b.idle(25);
  assert(b.levels[0] == 166);
  b.idle(50);
  assert(b.levels[0] == 222);
}

static void testPairs() {
  Bench b;
  b.set(0, pair | 508, {0xff, 0xff, 0x12, 0x34});
  assert(b.idle(0) && b.word(508) == 65535 && b.word(510) == 0x1234);
  b.set(0, pair | 508, {0, 0, 0xff, 0xff}, 65535);
  for (unsigned t = 15; t <= 655350; t += 15) {
    b.idle(t);
    assert(b.word(508) == 65535 - t / 10);
    assert(b.word(510) == 0x1234 + (65535 - 0x1234) * uint64_t(t) / 655350);
  }
  b.set(655350, pair | 508, {0xff, 0xff}, 65535);
  for (unsigned t = 15; t <= 655350; t += 15) {
    b.idle(655350 + t);
    assert(b.word(508) == t / 10);
  }
  b.e.reset();
  b.set(0, 0, {0x12, 0xff});
  b.set(0, pair, {0x13, 0x01}, 10);
  b.idle(50);
  assert(b.word(0) == 0x1300);
  b.set(50, 0, {0x33, 0xaa}, 10);
  b.idle(100);
  assert(b.word(0) == 0x2355);
  for (uint16_t taken : {0, 1}) {
    b.e.stop();
    b.set(0, pair, {0xff, 0xff}, 10, 10);
    b.set(50, taken, {22});
    b.idle(100);
    assert(b.levels[taken] == 22 && b.levels[1 - taken] == (taken ? 0x7f : 0xff));
    b.idle(200);
    assert(b.levels[taken] == 22 && !b.levels[1 - taken]);
  }
  b.set(200, pair, {1, 2, 3, 4});
  b.set(200, pair | 1, {4, 5}, 10);
  b.idle(250);
  assert(b.levels[0] == 1 && b.word(1) == 0x0304 && b.levels[3] == 4);
}

static void testLateStart() {
  Bytes src;
  event(src, 0, pair, {0xff, 0xff, 0x32, 0x55}, 30);
  event(src, 35, 2, {44}, 10);
  event(src, 42, 7, {45, 55, 255}, 9);
  event(src, 87, pair | 7, {0, 255}, 15);
  event(src, 103, same | 1, {200}, 13, 3);
  event(src, 103, pair | 3, {4, 22}, 9);
  event(src, 128, 0, Bytes(256, 32), 12);
  event(src, 157, pair | 256, Bytes(256, 255), 16);
  Bench steady, late;
  for (unsigned t = 0; t < 355; ++t) {
    steady.e.reset();
    late.e.reset();
    steady.load(src, DMX_PIECE_SX);
    late.load(src);
    for (unsigned u = t % 12; u < t; u += 12) steady.play(u);
    steady.play(t);
    late.play(t);
    assert(std::memcmp(steady.levels, late.levels, 512) == 0);
    assert(steady.e.state() == late.e.state());
  }
  Bytes edge;
  event(edge, UINT32_MAX, 0, {100}, 10);
  late.load(edge);
  late.play(uint64_t(UINT32_MAX) + 50);
  assert(late.levels[0] == 50 && late.e.state() == DMX_PLAYING);
  late.play(uint64_t(UINT32_MAX) + 101);
  assert(late.levels[0] == 100 && late.e.state() == DMX_ENDED);
}

int main() {
  testLoad();
  testRejections();
  testSizeAndCatchUp();
  testShow();
  testPauseAndOwnership();
  testManual();
  testPairs();
  testLateStart();
  std::puts("DMX engine tests passed");
}
