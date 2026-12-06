// Host tests for the RF2 link-layer core (omni_rf2.*). Run with
// run_rf2_tests.sh. Plain asserts, no framework.

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>

#include "omni_rf2.h"

using namespace rf2;

static int failures = 0;
#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      std::printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);       \
      failures++;                                                       \
    }                                                                   \
  } while (0)

static void hex(const char* s, uint8_t* out, size_t n) {
  for (size_t i = 0; i < n; i++) {
    unsigned v;
    std::sscanf(s + 2 * i, "%2x", &v);
    out[i] = (uint8_t)v;
  }
}

static Key keyFrom(const char* h) {
  Key k;
  CHECK(parseKeyHex(h, &k));
  return k;
}

// RFC 4493 section 4 test vectors.
static void testCmacVectors() {
  Key k = keyFrom("2b7e151628aed2a6abf7158809cf4f3c");
  uint8_t m[40], want[16], got[16];
  hex("6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411", m, 40);

  const uint8_t* p0[1] = {m};
  size_t l0[1] = {0};
  cmac(k, p0, l0, 1, got);
  hex("bb1d6929e95937287fa37d129b756746", want, 16);
  CHECK(std::memcmp(got, want, 16) == 0);

  size_t l16[1] = {16};
  cmac(k, p0, l16, 1, got);
  hex("070a16b46b4d4144f79bdd9dd04a287c", want, 16);
  CHECK(std::memcmp(got, want, 16) == 0);

  // 40 bytes, split across three parts.
  const uint8_t* p3[3] = {m, m + 7, m + 23};
  size_t l3[3] = {7, 16, 17};
  cmac(k, p3, l3, 3, got);
  hex("dfa66747de9ae63030ca32611497c827", want, 16);
  CHECK(std::memcmp(got, want, 16) == 0);
}

static void testKeyHelpers() {
  Key a = keyFrom("000102030405060708090a0b0c0d0e0f");
  Key b = keyFrom("000102030405060708090A0B0C0D0E0E");
  Key bad;
  CHECK(!parseKeyHex("0001", &bad));
  CHECK(!parseKeyHex("000102030405060708090a0b0c0d0e0fz", &bad));
  CHECK(!parseKeyHex("g00102030405060708090a0b0c0d0e0f", &bad));
  // Same value the host computes (hashlib.sha256(b"byh-rf2-fp" + key)).
  CHECK(keyFingerprint(a) == 0x1e7f);
  CHECK(keyFingerprint(a) != keyFingerprint(b));
  uint8_t s1[4], s2[4], s3[4];
  syncWord(a, 1, s1);
  syncWord(a, 2, s2);
  syncWord(b, 1, s3);
  CHECK(std::memcmp(s1, s2, 4) != 0);
  CHECK(std::memcmp(s1, s3, 4) != 0);
  for (int i = 0; i < 4; i++) CHECK(s1[i] != 0x00 && s1[i] != 0xFF);
}

static void testSealOpen() {
  Key k = keyFrom("00112233445566778899aabbccddeeff");
  uint8_t pl[20], f[MAX_FRAME];
  for (int i = 0; i < 20; i++) pl[i] = (uint8_t)i;
  Header h{FT_REQ, F_MIC_LONG, 42, 0x12345};
  uint8_t n = seal(k, 0xCAFEF00D, 0, h, pl, 20, f);
  CHECK(n == HDR_LEN + 20 + MIC_LONG);
  const uint8_t* got;
  uint8_t gl;
  CHECK(open(k, 0xCAFEF00D, 0, 0x12345, f, n, &got, &gl));
  CHECK(gl == 20 && std::memcmp(got, pl, 20) == 0);
  CHECK(!open(k, 0xCAFEF00E, 0, 0x12345, f, n, &got, &gl));   // other session
  CHECK(!open(k, 0xCAFEF00D, 0, 0x22345, f, n, &got, &gl));   // other counter high half
  uint8_t t[MAX_FRAME];
  std::memcpy(t, f, n);
  t[HDR_LEN + 3] ^= 1;   // payload bit flip
  CHECK(!open(k, 0xCAFEF00D, 0, 0x12345, t, n, &got, &gl));
  std::memcpy(t, f, n);
  t[2] ^= 1;   // destination changed
  CHECK(!open(k, 0xCAFEF00D, 0, 0x12345, t, n, &got, &gl));
  // Too long a payload is refused.
  uint8_t big[MAX_FRAME] = {0};
  CHECK(seal(k, 1, 0, h, big, maxPayload(F_MIC_LONG) + 1, f) == 0);
  CHECK(seal(k, 1, 0, h, big, maxPayload(F_MIC_LONG), f) == MAX_FRAME);
}

static void testCounters() {
  CHECK(expandCounter(0x0001FFF0, 0xFFF5) == 0x0001FFF5);
  CHECK(expandCounter(0x0001FFF0, 0x0003) == 0x00020003);    // forward across a wrap
  CHECK(expandCounter(0x00020003, 0xFFF0) == 0x0001FFF0);    // an older one stays older
  CHECK(expandCounter(0, 5) == 5);
  Replay r;
  r.reset(7);
  CHECK(r.check(1) == Replay::NEW);
  r.accept(10);
  CHECK(r.check(10) == Replay::DUPLICATE);
  CHECK(r.check(9) == Replay::OLD);
  CHECK(r.check(11) == Replay::NEW);
}

// Dongle and receiver walking through join, commands, retries and replays.
static void testLinkFlow() {
  Key k = keyFrom("0f0e0d0c0b0a09080706050403020100");
  Key wrong = keyFrom("1f0e0d0c0b0a09080706050403020100");
  TxLink tx;
  tx.setKey(k);
  tx.begin(0xA1B2C3D4);
  RxLink rx;
  rx.setKey(k);
  rx.setNode(163);
  RxLink stranger;   // same node ID, wrong key
  stranger.setKey(wrong);
  stranger.setNode(163);

  auto beacon = [&](uint8_t* f) {
    Beacon b{};
    b.session = tx.session();
    b.slotUs = 1200;
    b.slotMap = 1;
    uint8_t p[BEACON_LEN];
    encodeBeacon(b, p);
    beaconSetCounter(p, tx.lastCounter() + 1);
    return tx.send(FT_BEACON, 0, NODE_BROADCAST, 0, p, BEACON_LEN, f);
  };

  uint8_t f[MAX_FRAME], r[MAX_FRAME];
  Header h;
  const uint8_t* pl;
  uint8_t plen;

  // A unicast before any beacon: no session yet.
  uint8_t cmd[3] = {1, 2, 3};
  uint8_t n = tx.send(FT_REQ, 0, 163, 0, cmd, 3, f);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_DROP);

  // Beacon: adopted, not yet trusted.
  n = beacon(f);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_NEW_SESSION);
  CHECK(stranger.receive(f, n, &h, &pl, &plen) == RxLink::R_DROP);
  CHECK(!rx.trusted());
  Beacon got;
  CHECK(decodeBeacon(pl, plen, &got) && got.session == 0xA1B2C3D4 && got.slotUs == 1200);
  uint32_t beaconCtr = tx.lastCounter();

  // Slot reply carries the receiver's nonce; the dongle checks it.
  uint8_t status[4] = {9, 8, 7, 6};
  uint8_t rn = rx.reply(h, FT_SLOT_REPLY, 0x11111111, status, 4, r);
  uint32_t nonce = 0;
  const uint8_t* app;
  uint8_t appLen;
  CHECK(tx.checkReply(beaconCtr, 163, r, rn, &nonce, &app, &appLen));
  CHECK(nonce == 0x11111111 && appLen == 4 && app[0] == 9);
  CHECK(!tx.checkReply(beaconCtr + 1, 163, r, rn, &nonce, &app, &appLen));   // bound to its request
  CHECK(!tx.checkReply(beaconCtr, 164, r, rn, &nonce, &app, &appLen));       // from someone else

  // A nonce-less command in an untrusted session is ignored.
  n = tx.send(FT_REQ, 0, 163, 0, cmd, 3, f);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_DROP);

  // A fire-class command echoing the nonce: accepted, session now trusted.
  uint8_t fire[2] = {0x02, 5};
  n = tx.send(FT_REQ, F_MIC_LONG | F_NONCE, 163, nonce, fire, 2, f);
  uint8_t fireFrame[MAX_FRAME];
  uint8_t fireLen = n;
  std::memcpy(fireFrame, f, n);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_NEW);
  CHECK(rx.trusted() && plen == 2 && pl[1] == 5);
  // The receiver answers (new nonce); the dongle didn't hear it and retries
  // the same frame: answered again, not acted on.
  rx.reply(h, FT_REPLY, 0x22222222, nullptr, 0, r);
  CHECK(rx.receive(fireFrame, fireLen, &h, &pl, &plen) == RxLink::R_DUPLICATE);

  // Forged: right counter, guessed MIC.
  n = tx.send(FT_REQ, F_MIC_LONG | F_NONCE, 163, 0x22222222, fire, 2, f);
  f[n - 1] ^= 0x80;
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_DROP);
  // Wrong nonce.
  n = tx.send(FT_REQ, F_MIC_LONG | F_NONCE, 163, 0x33333333, fire, 2, f);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_DROP);
  // Nonce-less status poll in the trusted session works now.
  n = tx.send(FT_REQ, 0, 163, 0, cmd, 3, f);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_NEW);
  // Replay of the earlier fire frame: older than the newest counter.
  CHECK(rx.receive(fireFrame, fireLen, &h, &pl, &plen) == RxLink::R_DROP);
  // Another node's frame.
  n = tx.send(FT_REQ, 0, 164, 0, cmd, 3, f);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_DROP);

  // Dongle reboot: new session, counters start again.
  uint8_t oldBeacon[MAX_FRAME];
  uint8_t oldBeaconLen = beacon(oldBeacon);
  CHECK(rx.receive(oldBeacon, oldBeaconLen, &h, &pl, &plen) == RxLink::R_NEW);
  tx.begin(0x0BADBEEF);
  // Replay of the old session's fire frame against the new session.
  n = beacon(f);
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_NEW_SESSION);
  CHECK(!rx.trusted());
  CHECK(rx.receive(fireFrame, fireLen, &h, &pl, &plen) == RxLink::R_DROP);
  // An attacker replays an old-session beacon: the receiver follows it but
  // stays untrusted, and the old fire frame still fails (fresh nonce).
  CHECK(rx.receive(oldBeacon, oldBeaconLen, &h, &pl, &plen) == RxLink::R_NEW_SESSION);
  CHECK(!rx.trusted());
  CHECK(rx.receive(fireFrame, fireLen, &h, &pl, &plen) == RxLink::R_DROP);
}

// A receiver joining a session whose counter is already past 16 bits.
static void testJoinLateSession() {
  Key k = keyFrom("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  TxLink tx;
  tx.setKey(k);
  tx.begin(5);
  uint8_t f[MAX_FRAME];
  uint8_t dummy[1] = {0};
  for (int i = 0; i < 70000; i++) tx.send(FT_DATA, 0, NODE_BROADCAST, 0, dummy, 1, f);
  Beacon b{};
  b.session = 5;
  uint8_t p[BEACON_LEN];
  encodeBeacon(b, p);
  beaconSetCounter(p, tx.lastCounter() + 1);
  uint8_t n = tx.send(FT_BEACON, 0, NODE_BROADCAST, 0, p, BEACON_LEN, f);
  RxLink rx;
  rx.setKey(k);
  rx.setNode(3);
  Header h;
  const uint8_t* pl;
  uint8_t plen;
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_NEW_SESSION);
  CHECK(h.ctr == tx.lastCounter() && h.ctr > 0xFFFF);
  // The beacon can't be replayed in the same session.
  CHECK(rx.receive(f, n, &h, &pl, &plen) == RxLink::R_DROP);
}

static void testBeaconAndSlots() {
  Beacon b{};
  b.session = 0x01020304;
  b.prevTxUs = 0xDEADBEEF;
  b.prevClockMs = 0x0000123456789ABCULL;
  b.ctlGen = 7;
  b.op = OP_ARMED_START;
  b.showId = 0xBEEF;
  b.atMs = 0x0000FEDCBA987654ULL;
  b.rfGen = 3;
  b.rfPendingGen = 0xFF;
  b.rfSwitchCtr = 0x4321;
  b.slotUs = 1250;
  b.contention = 2;
  b.slotMap = 0x8000000000000005ULL;
  uint8_t p[BEACON_LEN];
  CHECK(encodeBeacon(b, p) == BEACON_LEN);
  Beacon d{};
  CHECK(decodeBeacon(p, BEACON_LEN, &d));
  CHECK(d.session == b.session && d.prevTxUs == b.prevTxUs && d.prevClockMs == b.prevClockMs);
  CHECK(d.ctlGen == 7 && d.op == OP_ARMED_START && d.showId == 0xBEEF && d.atMs == b.atMs);
  CHECK(d.rfGen == 3 && d.rfPendingGen == 0xFF && d.rfSwitchCtr == 0x4321);
  CHECK(d.slotUs == 1250 && d.contention == 2 && d.slotMap == b.slotMap);
  CHECK(!decodeBeacon(p, BEACON_LEN - 1, &d));

  CHECK(slotRank(b.slotMap, 0) == 0);
  CHECK(slotRank(b.slotMap, 1) == -1);
  CHECK(slotRank(b.slotMap, 2) == 1);
  CHECK(slotRank(b.slotMap, 63) == 2);
  CHECK(slotStartUs(b.slotMap, 63, 1250, 300) == 300 + 2 * 1250);
  CHECK(contentionStartUs(b.slotMap, 1, 1250, 300) == 300 + 4 * 1250);
  // A full 64-receiver round fits in 100 ms at 1.2 ms slots? (plan 4.3)
  CHECK(contentionStartUs(~0ULL, 0, 1200, 300) + 1200 < 100000);
}

// Dongle clock = local * (1 + 40 ppm) + big offset; RX stamps late by
// 0..60 us with the odd 600 us outlier; latch 25 us.
static void testTimeSync() {
  std::mt19937 rng(1234);
  std::uniform_int_distribution<int> jitter(0, 60);
  std::uniform_int_distribution<int> outlier(0, 19);
  const double skew = 40e-6;
  const uint32_t base = 0xF0000000u;   // wraps during the run
  const uint32_t latch = 25;
  TimeSync ts(latch);
  auto dongleAt = [&](double localUs) { return (uint32_t)(uint64_t)(base + localUs * (1 + skew)); };
  double worst = 0;
  for (int i = 0; i < 400; i++) {
    double local = 1000.0 + i * 100000.0;   // a beacon every 100 ms
    uint32_t txUs = dongleAt(local) - latch;   // dongle TX done; RX done is latch later
    int late = jitter(rng) + (outlier(rng) == 0 ? 600 : 0);
    ts.add(txUs, (uint32_t)(uint64_t)local + late);
    if (i >= 40) {
      double probe = local + 50000.0;
      double err = (double)(int32_t)(ts.toDongle((uint32_t)(uint64_t)probe) - dongleAt(probe));
      if (std::fabs(err) > worst) worst = std::fabs(err);
    }
  }
  std::printf("time sync: worst error %.1f us after warm-up, skew %d ppb (true 40000)\n",
              worst, ts.skewPpb());
  CHECK(ts.valid());
  CHECK(worst < 30.0);   // 9-20 us across seeds; plan target is 100 us
  CHECK(std::abs(ts.skewPpb() - 40000) < 2000);
}

static void benchCmac() {
  Key k = keyFrom("00112233445566778899aabbccddeeff");
  uint8_t pl[40] = {0}, f[MAX_FRAME];
  Header h{FT_REQ, F_MIC_LONG, 1, 1};
  const int N = 20000;
  auto t0 = std::chrono::steady_clock::now();
  for (int i = 0; i < N; i++) {
    h.ctr = (uint32_t)i;
    seal(k, 1, 0, h, pl, sizeof(pl), f);
  }
  auto us = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - t0).count();
  std::printf("seal (40-byte payload, host): %.2f us/frame\n", us / N);
}

int main() {
  testCmacVectors();
  testKeyHelpers();
  testSealOpen();
  testCounters();
  testLinkFlow();
  testJoinLateSession();
  testBeaconAndSlots();
  testTimeSync();
  benchCmac();
  if (failures) {
    std::printf("%d check(s) failed\n", failures);
    return 1;
  }
  std::printf("all RF2 tests passed\n");
  return 0;
}
