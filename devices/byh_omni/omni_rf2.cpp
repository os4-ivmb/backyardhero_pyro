#include "omni_rf2.h"

#include <string.h>

#if defined(ARDUINO) || defined(ESP_PLATFORM)
#include <mbedtls/cipher.h>
#include <mbedtls/cmac.h>
#include <mbedtls/sha256.h>
#define RF2_MBEDTLS 1
#else
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/params.h>
#include <openssl/sha.h>
#endif

namespace rf2 {

// ---------------------------------------------------------------------------
// Little-endian helpers
// ---------------------------------------------------------------------------
static inline void put16(uint8_t* p, uint16_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static inline void put32(uint8_t* p, uint32_t v) {
  for (int i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}
static inline void put48(uint8_t* p, uint64_t v) {
  for (int i = 0; i < 6; i++) p[i] = (uint8_t)(v >> (8 * i));
}
static inline void put64(uint8_t* p, uint64_t v) {
  for (int i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (8 * i));
}
static inline uint16_t get16(const uint8_t* p) { return (uint16_t)(p[0] | (p[1] << 8)); }
static inline uint32_t get32(const uint8_t* p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static inline uint64_t get48(const uint8_t* p) {
  uint64_t v = 0;
  for (int i = 5; i >= 0; i--) v = (v << 8) | p[i];
  return v;
}
static inline uint64_t get64(const uint8_t* p) {
  uint64_t v = 0;
  for (int i = 7; i >= 0; i--) v = (v << 8) | p[i];
  return v;
}

// ---------------------------------------------------------------------------
// CMAC
// ---------------------------------------------------------------------------
void cmac(const Key& k, const uint8_t* const parts[], const size_t lens[], int nParts,
          uint8_t out[16]) {
#if RF2_MBEDTLS
  const mbedtls_cipher_info_t* info = mbedtls_cipher_info_from_type(MBEDTLS_CIPHER_AES_128_ECB);
  mbedtls_cipher_context_t ctx;
  mbedtls_cipher_init(&ctx);
  bool ok = info && mbedtls_cipher_setup(&ctx, info) == 0 &&
            mbedtls_cipher_cmac_starts(&ctx, k.b, 128) == 0;
  for (int i = 0; ok && i < nParts; i++) {
    if (lens[i]) ok = mbedtls_cipher_cmac_update(&ctx, parts[i], lens[i]) == 0;
  }
  if (!ok || mbedtls_cipher_cmac_finish(&ctx, out) != 0) memset(out, 0, 16);
  mbedtls_cipher_free(&ctx);
#else
  EVP_MAC* mac = EVP_MAC_fetch(nullptr, "CMAC", nullptr);
  EVP_MAC_CTX* c = mac ? EVP_MAC_CTX_new(mac) : nullptr;
  char cipher[] = "AES-128-CBC";
  OSSL_PARAM params[] = {
      OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_CIPHER, cipher, 0),
      OSSL_PARAM_construct_end()};
  size_t outl = 0;
  bool ok = c && EVP_MAC_init(c, k.b, 16, params) == 1;
  for (int i = 0; ok && i < nParts; i++) {
    if (lens[i]) ok = EVP_MAC_update(c, parts[i], lens[i]) == 1;
  }
  if (!ok || EVP_MAC_final(c, out, &outl, 16) != 1 || outl != 16) memset(out, 0, 16);
  EVP_MAC_CTX_free(c);
  EVP_MAC_free(mac);
#endif
}

static void cmacLabel(const Key& k, const char* label, uint8_t extra, bool useExtra, uint8_t out[16]) {
  const uint8_t* parts[2] = {(const uint8_t*)label, &extra};
  size_t lens[2] = {strlen(label), useExtra ? (size_t)1 : (size_t)0};
  cmac(k, parts, lens, 2, out);
}

// SHA-256 so the host (Python hashlib, Node crypto) can compute it too.
uint16_t keyFingerprint(const Key& k) {
  static const char label[] = "byh-rf2-fp";
  uint8_t buf[sizeof(label) - 1 + 16];
  memcpy(buf, label, sizeof(label) - 1);
  memcpy(buf + sizeof(label) - 1, k.b, 16);
  uint8_t d[32];
#if RF2_MBEDTLS
  mbedtls_sha256(buf, sizeof(buf), d, 0);
#else
  SHA256(buf, sizeof(buf), d);
#endif
  return (uint16_t)((d[0] << 8) | d[1]);
}

void syncWord(const Key& k, uint8_t systemId, uint8_t out[4]) {
  uint8_t m[16];
  cmacLabel(k, "byh-rf2-sync", systemId, true, m);
  for (int i = 0; i < 4; i++) {
    uint8_t b = m[i];
    // All-0 / all-1 bytes give the correlator long runs without transitions.
    if (b == 0x00 || b == 0xFF) b ^= 0x5A;
    out[i] = b;
  }
}

bool parseKeyHex(const char* hex, Key* out) {
  if (!hex) return false;
  Key k;
  for (int i = 0; i < 32; i++) {
    char c = hex[i];
    uint8_t v;
    if (c >= '0' && c <= '9') v = (uint8_t)(c - '0');
    else if (c >= 'a' && c <= 'f') v = (uint8_t)(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F') v = (uint8_t)(c - 'A' + 10);
    else return false;
    if (i & 1) k.b[i / 2] |= v;
    else k.b[i / 2] = (uint8_t)(v << 4);
  }
  if (hex[32] != '\0') return false;
  *out = k;
  return true;
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------
static void computeMic(const Key& k, uint32_t session, uint32_t nonce, uint32_t ctr,
                       const uint8_t* hdr, const uint8_t* payload, uint8_t len, uint8_t flags,
                       uint8_t mic[16]) {
  uint8_t aux[12];
  put32(aux, ctr);
  put32(aux + 4, session);
  put32(aux + 8, nonce);
  const uint8_t* parts[3] = {hdr, aux, payload};
  size_t lens[3] = {HDR_LEN, (flags & F_NONCE) ? (size_t)12 : (size_t)8, len};
  cmac(k, parts, lens, 3, mic);
}

uint8_t seal(const Key& k, uint32_t session, uint32_t nonce, const Header& h,
             const uint8_t* payload, uint8_t len, uint8_t* out) {
  uint8_t ml = micLen(h.flags);
  if ((unsigned)HDR_LEN + len + ml > MAX_FRAME) return 0;
  out[0] = (uint8_t)((VERSION << 4) | (h.type & 0x0F));
  out[1] = h.flags;
  put16(out + 2, h.dst);
  put16(out + 4, (uint16_t)h.ctr);
  if (len) memmove(out + HDR_LEN, payload, len);
  uint8_t mic[16];
  computeMic(k, session, nonce, h.ctr, out, out + HDR_LEN, len, h.flags, mic);
  memcpy(out + HDR_LEN + len, mic, ml);
  return (uint8_t)(HDR_LEN + len + ml);
}

bool peek(const uint8_t* f, uint8_t len, Header* h) {
  if (len < HDR_LEN || (f[0] >> 4) != VERSION) return false;
  h->type = f[0] & 0x0F;
  h->flags = f[1];
  h->dst = get16(f + 2);
  h->ctr = get16(f + 4);
  return len >= HDR_LEN + micLen(h->flags) ||
         h->type == FT_DISCOVER || h->type == FT_DISCOVER_REPLY;
}

bool open(const Key& k, uint32_t session, uint32_t nonce, uint32_t ctr,
          const uint8_t* f, uint8_t len, const uint8_t** payload, uint8_t* plen) {
  Header h;
  if (!peek(f, len, &h)) return false;
  uint8_t ml = micLen(h.flags);
  if (len < HDR_LEN + ml || (uint16_t)ctr != (uint16_t)h.ctr) return false;
  uint8_t pl = (uint8_t)(len - HDR_LEN - ml);
  uint8_t mic[16];
  computeMic(k, session, nonce, ctr, f, f + HDR_LEN, pl, h.flags, mic);
  uint8_t diff = 0;   // constant time
  for (uint8_t i = 0; i < ml; i++) diff |= (uint8_t)(mic[i] ^ f[HDR_LEN + pl + i]);
  if (diff) return false;
  if (payload) *payload = f + HDR_LEN;
  if (plen) *plen = pl;
  return true;
}

// ---------------------------------------------------------------------------
// Counters
// ---------------------------------------------------------------------------
uint32_t expandCounter(uint32_t hi, uint16_t low) {
  uint32_t c = (hi & 0xFFFF0000u) | low;
  int32_t d = (int32_t)(c - hi);
  if (d > 0x8000) c -= 0x10000u;
  else if (d <= -0x8000) c += 0x10000u;
  return c;
}

Replay::Verdict Replay::check(uint32_t ctr) const {
  if (!valid) return NEW;
  int32_t d = (int32_t)(ctr - hi);
  if (d > 0) return NEW;
  if (d == 0) return DUPLICATE;
  return OLD;
}

void Replay::accept(uint32_t ctr) {
  if (!valid || (int32_t)(ctr - hi) > 0) hi = ctr;
  valid = true;
}

void Replay::reset(uint32_t newSession) {
  session = newSession;
  hi = 0;
  valid = false;
}

// ---------------------------------------------------------------------------
// Receiver link
// ---------------------------------------------------------------------------
// Reply payload: [nonce u32][link flags u8][app...]
constexpr uint8_t LF_TRUSTED = 0x01;
constexpr uint8_t REPLY_HDR = 5;

RxLink::Result RxLink::receive(const uint8_t* f, uint8_t len, Header* h,
                               const uint8_t** payload, uint8_t* plen) {
  if (!haveKey_ || !peek(f, len, h)) return R_DROP;
  if (h->type != FT_BEACON && h->type != FT_REQ && h->type != FT_DATA) return R_DROP;
  if (h->dst != node_ && h->dst != NODE_BROADCAST) return R_DROP;
  uint8_t ml = micLen(h->flags);
  if (len < HDR_LEN + ml) return R_DROP;

  if (h->type == FT_BEACON) {
    // The beacon names its session and the upper counter half in the
    // (authenticated) payload, so a receiver can join a running session.
    if (len < HDR_LEN + ml + 6) return R_DROP;
    uint32_t sess = get32(f + HDR_LEN);
    uint32_t ctr = ((uint32_t)get16(f + HDR_LEN + 4) << 16) | (uint16_t)h->ctr;
    bool same = rx_.valid && sess == rx_.session;
    if (same && rx_.check(ctr) != Replay::NEW) return R_DROP;
    if (!open(key_, sess, 0, ctr, f, len, payload, plen)) return R_DROP;
    h->ctr = ctr;
    if (!same) {
      rx_.reset(sess);
      rx_.accept(ctr);
      trusted_ = false;
      return R_NEW_SESSION;
    }
    rx_.accept(ctr);
    return R_NEW;
  }

  if (!rx_.valid) return R_DROP;   // no session yet: wait for a beacon
  uint32_t ctr = expandCounter(rx_.hi, (uint16_t)h->ctr);
  Replay::Verdict v = rx_.check(ctr);
  if (v == Replay::OLD) return R_DROP;
  bool ok;
  if (h->flags & F_NONCE) {
    ok = open(key_, rx_.session, nonce_.cur, ctr, f, len, payload, plen) ||
         open(key_, rx_.session, nonce_.prev, ctr, f, len, payload, plen);
  } else {
    // Nonce-less unicasts count only in a session already proven live.
    ok = trusted_ && open(key_, rx_.session, 0, ctr, f, len, payload, plen);
  }
  if (!ok) return R_DROP;
  h->ctr = ctr;
  if (h->flags & F_NONCE) trusted_ = true;
  if (v == Replay::DUPLICATE) return R_DUPLICATE;
  rx_.accept(ctr);
  return R_NEW;
}

uint8_t RxLink::reply(const Header& to, uint8_t type, uint32_t freshNonce,
                      const uint8_t* app, uint8_t appLen, uint8_t* out) {
  if (!haveKey_) return 0;
  nonce_.renew(freshNonce);
  uint8_t pl[MAX_FRAME];
  if ((unsigned)REPLY_HDR + appLen > maxPayload(0)) return 0;
  put32(pl, freshNonce);
  pl[4] = trusted_ ? LF_TRUSTED : 0;
  if (appLen) memcpy(pl + REPLY_HDR, app, appLen);
  Header h{type, (uint8_t)(to.flags & F_LQ), node_, to.ctr};
  return seal(key_, rx_.session, 0, h, pl, (uint8_t)(REPLY_HDR + appLen), out);
}

// ---------------------------------------------------------------------------
// Dongle link
// ---------------------------------------------------------------------------
uint8_t TxLink::send(uint8_t type, uint8_t flags, uint16_t dst, uint32_t nonce,
                     const uint8_t* payload, uint8_t len, uint8_t* out) {
  return resend(++ctr_, type, flags, dst, nonce, payload, len, out);
}

uint8_t TxLink::resend(uint32_t ctr, uint8_t type, uint8_t flags, uint16_t dst, uint32_t nonce,
                       const uint8_t* payload, uint8_t len, uint8_t* out) {
  Header h{type, flags, dst, ctr};
  return seal(key_, session_, nonce, h, payload, len, out);
}

bool TxLink::checkReply(uint32_t ctr, uint16_t from, const uint8_t* f, uint8_t len,
                        uint32_t* nonce, const uint8_t** app, uint8_t* appLen) const {
  Header h;
  if (!peek(f, len, &h)) return false;
  if (h.type != FT_REPLY && h.type != FT_SLOT_REPLY) return false;
  if (from != NODE_BROADCAST && h.dst != from) return false;
  const uint8_t* pl;
  uint8_t plen;
  if (!open(key_, session_, 0, ctr, f, len, &pl, &plen) || plen < REPLY_HDR) return false;
  if (nonce) *nonce = get32(pl);
  if (app) *app = pl + REPLY_HDR;
  if (appLen) *appLen = (uint8_t)(plen - REPLY_HDR);
  return true;
}

// ---------------------------------------------------------------------------
// Beacon
// ---------------------------------------------------------------------------
// Layout (LE): session 4 | ctr hi 2 | prevTxUs 4 | prevClockMs 6 | ctlGen 1 |
// op 1 | showId 2 | atMs 6 | rfGen 1 | rfPendingGen 1 | rfSwitchCtr 2 |
// slotUs 2 | contention 1 | slotMap 8 = 41 bytes.
static_assert(BEACON_LEN <= MAX_FRAME - HDR_LEN - MIC_SHORT, "beacon too long");

uint8_t encodeBeacon(const Beacon& b, uint8_t* p) {
  // Bytes 4..5 (counter upper half): beaconSetCounter, just before sealing.
  put32(p, b.session);
  put16(p + 4, 0);
  put32(p + 6, b.prevTxUs);
  put48(p + 10, b.prevClockMs);
  p[16] = b.ctlGen;
  p[17] = b.op;
  put16(p + 18, b.showId);
  put48(p + 20, b.atMs);
  p[26] = b.rfGen;
  p[27] = b.rfPendingGen;
  put16(p + 28, b.rfSwitchCtr);
  put16(p + 30, b.slotUs);
  p[32] = b.contention;
  put64(p + 33, b.slotMap);
  return BEACON_LEN;
}

bool decodeBeacon(const uint8_t* p, uint8_t len, Beacon* b) {
  if (len < BEACON_LEN) return false;
  b->session = get32(p);
  b->prevTxUs = get32(p + 6);
  b->prevClockMs = get48(p + 10);
  b->ctlGen = p[16];
  b->op = p[17];
  b->showId = get16(p + 18);
  b->atMs = get48(p + 20);
  b->rfGen = p[26];
  b->rfPendingGen = p[27];
  b->rfSwitchCtr = get16(p + 28);
  b->slotUs = get16(p + 30);
  b->contention = p[32];
  b->slotMap = get64(p + 33);
  return true;
}

static int popcount64(uint64_t v) {
  int n = 0;
  while (v) { v &= v - 1; n++; }
  return n;
}

int slotRank(uint64_t slotMap, uint8_t slot) {
  if (slot >= 64 || !((slotMap >> slot) & 1)) return -1;
  uint64_t below = slot ? (slotMap & ((1ULL << slot) - 1)) : 0;
  return popcount64(below);
}

uint32_t slotStartUs(uint64_t slotMap, uint8_t slot, uint16_t slotUs, uint16_t guardUs) {
  int r = slotRank(slotMap, slot);
  if (r < 0) return 0;
  return (uint32_t)guardUs + (uint32_t)r * slotUs;
}

uint32_t contentionStartUs(uint64_t slotMap, uint8_t c, uint16_t slotUs, uint16_t guardUs) {
  return (uint32_t)guardUs + (uint32_t)(popcount64(slotMap) + c) * slotUs;
}

// ---------------------------------------------------------------------------
// Time sync
// ---------------------------------------------------------------------------
void TimeSync::reset() {
  n_ = 0;
  winHave_ = false;
  valid_ = false;
  haveSkew_ = false;
  anchored_ = false;
  ancN_ = 0;
  ancHead_ = 0;
  skew_ = 0;
}

uint32_t TimeSync::toDongle(uint32_t localUs) const {
  double off = offset_ + skew_ * (double)(int32_t)(localUs - ref_);
  int64_t o = (int64_t)(off >= 0 ? off + 0.5 : off - 0.5);
  return localUs + (uint32_t)o;
}

void TimeSync::add(uint32_t dongleTxUs, uint32_t localRxUs) {
  // Offset of this sample (dongle - local), as a signed residual against
  // the current model so wrap-around and large boot-time differences don't
  // matter. A delayed RX stamp makes the residual smaller.
  uint32_t trueTx = dongleTxUs + latchUs_;
  if (!valid_) {
    offset_ = (double)(int32_t)(trueTx - localRxUs);
    ref_ = localRxUs;
    valid_ = true;
    winBest_ = 0;
    winRef_ = localRxUs;
    winHave_ = true;
    n_ = 1;
    return;
  }
  double r = (double)(int32_t)(trueTx - toDongle(localRxUs));
  if (!winHave_ || r > winBest_) {
    winBest_ = r;
    winRef_ = localRxUs;
    winHave_ = true;
  }
  if (++n_ < WINDOW) return;

  // Window done: its least-delayed sample becomes the new anchor. The
  // anchor's move relative to the model is the drift the model missed.
  double predicted = offset_ + skew_ * (double)(int32_t)(winRef_ - ref_);
  double anchor = predicted + winBest_;
  // Drift from the oldest kept anchor to this one: over several seconds the
  // few microseconds of delay left in each anchor hardly matter. The very
  // first offset (a single, possibly late sample) is never an anchor.
  ancOff_[ancHead_] = anchor;
  ancRef_[ancHead_] = winRef_;
  ancHead_ = (ancHead_ + 1) % ANCHORS;
  if (ancN_ < ANCHORS) ancN_++;
  // Drift: least-squares slope through the kept anchors (each is late by a
  // little, by a similar amount on average, so the slope stays unbiased).
  if (ancN_ >= 2) {
    double sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (int i = 0; i < ancN_; i++) {
      int j = (ancHead_ - 1 - i + ANCHORS) % ANCHORS;
      double x = (double)(int32_t)(ancRef_[j] - winRef_);
      double y = ancOff_[j] - anchor;
      sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    double den = ancN_ * sxx - sx * sx;
    if (den > 0) {
      skew_ = (ancN_ * sxy - sx * sy) / den;
      haveSkew_ = true;
    }
  }
  // Offset: the least-delayed anchor, carried forward along the drift.
  double best = anchor;
  for (int i = 1; i < ancN_; i++) {
    int j = (ancHead_ - 1 - i + ANCHORS) % ANCHORS;
    double proj = ancOff_[j] + skew_ * (double)(int32_t)(winRef_ - ancRef_[j]);
    if (proj > best) best = proj;
  }
  offset_ = best;
  ref_ = winRef_;
  anchored_ = true;
  n_ = 0;
  winHave_ = false;
}

}  // namespace rf2
