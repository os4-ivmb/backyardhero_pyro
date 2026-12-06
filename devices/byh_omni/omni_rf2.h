#pragma once

// RF2 link-layer core for the SX1280 omni (docs/SX_RF2_PLAN.md, section 4;
// tasks T9 authentication, T10 beacon / slotted replies, T11 time sync).
//
// Pure logic, no radio and no Arduino calls, so it builds and is tested on
// the host (devices/byh_omni/tests/run_rf2_tests.sh). On the ESP32 the CMAC
// is mbedTLS (hardware AES); on the host it is OpenSSL.
//
// Not yet wired into the radio loop: omni_sx still speaks RF1. Integration
// (the beacon scheduler in the dongle, the slot timer in the receiver radio
// task) is the bench step described in the plan.
//
// Frame (4.1):
//   [ver<<4 | type][flags][dst lo][dst hi][ctr lo][ctr hi][payload][MIC 4|8]
// The MIC is AES-CMAC truncated to 4 or 8 bytes over
//   header(6) | ctr32 LE | session LE | [nonce LE if F_NONCE] | payload
// Neither the full counter, the session nor the nonce goes on air.

#include <stddef.h>
#include <stdint.h>

namespace rf2 {

constexpr uint8_t VERSION = 2;
constexpr uint8_t HDR_LEN = 6;
constexpr uint8_t MIC_SHORT = 4;
constexpr uint8_t MIC_LONG = 8;
constexpr uint8_t MAX_FRAME = 127;   // FLRC limit; LoRa uses the same
constexpr uint16_t NODE_BROADCAST = 0xFFFF;
constexpr uint16_t NODE_DONGLE = 0;

enum FrameType : uint8_t {
  FT_BEACON = 1,        // dongle -> all: session, time, control state, slot map
  FT_SLOT_REPLY = 2,    // receiver -> dongle, in its slot after a beacon
  FT_REQ = 3,           // dongle -> receiver, confirmed unicast
  FT_REPLY = 4,         // receiver -> dongle, answer to FT_REQ
  FT_DATA = 5,          // dongle -> receiver(s), unacknowledged
  FT_DISCOVER = 6,      // dongle -> all on rendezvous: who is there (no MIC)
  FT_DISCOVER_REPLY = 7 // receiver -> dongle: ID + key fingerprint (no MIC)
};

// Header flags.
constexpr uint8_t F_MIC_LONG = 0x01;  // 8-byte MIC (fire-class and config)
constexpr uint8_t F_NONCE = 0x02;     // MIC binds the receiver's latest nonce
constexpr uint8_t F_LQ = 0x04;        // link-quality trailer asked for / present

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------
struct Key {
  uint8_t b[16];
};

// AES-CMAC (RFC 4493) over the concatenation of up to 4 parts.
void cmac(const Key& k, const uint8_t* const parts[], const size_t lens[], int nParts,
          uint8_t out[16]);
// Key fingerprint shown by GETID and the UI: first 2 bytes (big-endian) of
// SHA-256("byh-rf2-fp" || key). The host computes the same value.
uint16_t keyFingerprint(const Key& k);
// FLRC sync word derived from the key and system ID, so other systems'
// frames stop in the radio. Never all-0 / all-1 bytes.
void syncWord(const Key& k, uint8_t systemId, uint8_t out[4]);
// Parse 32 hex digits; false on any other input.
bool parseKeyHex(const char* hex, Key* out);

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------
struct Header {
  uint8_t type;
  uint8_t flags;
  uint16_t dst;
  uint32_t ctr;   // full counter (the low 16 bits go on air)
};

// Builds a frame into out (MAX_FRAME bytes). Returns its length, 0 if the
// payload doesn't fit. nonce is used when h.flags has F_NONCE.
uint8_t seal(const Key& k, uint32_t session, uint32_t nonce, const Header& h,
             const uint8_t* payload, uint8_t len, uint8_t* out);

// Reads the header of a received frame without checking it (type, flags,
// dst, ctr low 16). False if it isn't an RF2 frame.
bool peek(const uint8_t* frame, uint8_t len, Header* h);

// Checks a frame's MIC with the full counter `ctr` (already reconstructed,
// see Replay) and the given session / nonce. On success *payload / *plen
// point into frame.
bool open(const Key& k, uint32_t session, uint32_t nonce, uint32_t ctr,
          const uint8_t* frame, uint8_t len, const uint8_t** payload, uint8_t* plen);

// MIC length implied by the flags.
inline uint8_t micLen(uint8_t flags) { return (flags & F_MIC_LONG) ? MIC_LONG : MIC_SHORT; }
// Room left for payload in one frame.
inline uint8_t maxPayload(uint8_t flags) { return MAX_FRAME - HDR_LEN - micLen(flags); }

// ---------------------------------------------------------------------------
// Counters and replay (4.2, 4.4)
// ---------------------------------------------------------------------------
// The newest of the three full counters nearest `hi` whose low 16 bits are
// `low`. Covers a forward gap of up to 32767 frames.
uint32_t expandCounter(uint32_t hi, uint16_t low);

// Per-session receive state for frames from the dongle.
struct Replay {
  uint32_t session = 0;
  uint32_t hi = 0;         // newest accepted counter
  bool     valid = false;  // a frame of this session has been accepted
  enum Verdict : uint8_t { NEW, DUPLICATE, OLD };
  // What a frame with counter ctr would be. DUPLICATE = the newest one
  // again (a retry: answer, don't act). OLD = replay or stale.
  Verdict check(uint32_t ctr) const;
  void accept(uint32_t ctr);
  void reset(uint32_t newSession);
};

// The receiver's nonce for fire-class commands: renewed in every reply,
// the previous one still accepted so a command that crossed a reply works.
struct NonceKeeper {
  uint32_t cur = 0, prev = 0;
  void renew(uint32_t fresh) { prev = cur; cur = fresh; }
};

// ---------------------------------------------------------------------------
// Receiver link state machine (sessions, trust, nonces)
// ---------------------------------------------------------------------------
// A receiver follows the session of an authenticated beacon, but acts on its
// control state (start / play / pause / stop) and on nonce-less unicasts only
// once the session is *trusted*: after an exchange in it that echoed one of
// this receiver's nonces. A replayed beacon from an older session can make
// the receiver listen to that session, never act on it.
class RxLink {
 public:
  RxLink() {}
  void setKey(const Key& k) { key_ = k; haveKey_ = true; }
  bool haveKey() const { return haveKey_; }
  void setNode(uint16_t n) { node_ = n; }

  enum Result : uint8_t {
    R_DROP,        // not for us, bad MIC, replay or no key
    R_NEW,         // deliver
    R_DUPLICATE,   // a retry: answer again, don't deliver
    R_NEW_SESSION  // a beacon of a new session was adopted (deliver as a beacon)
  };
  // Authenticates an incoming dongle frame. *payload / *plen are set on
  // R_NEW / R_NEW_SESSION / R_DUPLICATE. For beacons the session is read
  // from the payload's first 4 bytes.
  Result receive(const uint8_t* frame, uint8_t len, Header* h,
                 const uint8_t** payload, uint8_t* plen);
  // Builds the answer to the frame just received (FT_REPLY to a request,
  // FT_SLOT_REPLY to a beacon). freshNonce becomes the current nonce and is
  // put first in the payload, ahead of app.
  uint8_t reply(const Header& to, uint8_t type, uint32_t freshNonce,
                const uint8_t* app, uint8_t appLen, uint8_t* out);

  bool trusted() const { return trusted_; }
  uint32_t session() const { return rx_.session; }
  const NonceKeeper& nonces() const { return nonce_; }

 private:
  Key key_{};
  bool haveKey_ = false;
  uint16_t node_ = 0;
  Replay rx_;
  NonceKeeper nonce_;
  bool trusted_ = false;
};

// Dongle side: counter / session for frames it sends, and the check of a
// receiver's reply. A reply's MIC binds the counter of the frame it answers.
class TxLink {
 public:
  void setKey(const Key& k) { key_ = k; }
  void begin(uint32_t session) { session_ = session; ctr_ = 0; }
  uint32_t session() const { return session_; }
  uint32_t lastCounter() const { return ctr_; }
  // New frame with the next counter. nonce: the target's latest nonce for
  // F_NONCE frames.
  uint8_t send(uint8_t type, uint8_t flags, uint16_t dst, uint32_t nonce,
               const uint8_t* payload, uint8_t len, uint8_t* out);
  // The same frame again (a retry) reuses the counter: rebuild with
  // `resend` and the counter from lastCounter().
  uint8_t resend(uint32_t ctr, uint8_t type, uint8_t flags, uint16_t dst, uint32_t nonce,
                 const uint8_t* payload, uint8_t len, uint8_t* out);
  // Checks a reply to the frame with counter `ctr` from node `from`. On
  // success *nonce is the receiver's fresh nonce and *app / *appLen the rest.
  bool checkReply(uint32_t ctr, uint16_t from, const uint8_t* frame, uint8_t len,
                  uint32_t* nonce, const uint8_t** app, uint8_t* appLen) const;

 private:
  Key key_{};
  uint32_t session_ = 0;
  uint32_t ctr_ = 0;
};

// ---------------------------------------------------------------------------
// Beacon (4.3) and slots
// ---------------------------------------------------------------------------
enum ControlOp : uint8_t {
  OP_IDLE = 0,
  OP_ARMED_START = 1,   // start show `showId` at `atMs`
  OP_PLAYING = 2,
  OP_PAUSED = 3,        // paused at `atMs`
  OP_STOPPED = 4
};

struct Beacon {
  uint32_t session;
  uint32_t prevTxUs;     // dongle microsecond clock at TX done of the previous beacon
  uint64_t prevClockMs;  // show clock (host epoch ms) at that instant; 48 bits on air
  uint8_t  ctlGen;       // bumps on every control change
  uint8_t  op;           // ControlOp
  uint16_t showId;
  uint64_t atMs;         // 48 bits on air
  uint8_t  rfGen;        // RF config generation in force
  uint8_t  rfPendingGen; // staged generation (0xFF none)
  uint16_t rfSwitchCtr;  // low 16 bits of the beacon counter to switch at (0 none)
  uint16_t slotUs;       // slot length
  uint8_t  contention;   // contention slots after the listed ones
  uint64_t slotMap;      // bit i: slot index i replies this round
};
// session 4 | counter upper half 2 | prevTxUs 4 | prevClockMs 6 | ctlGen 1 |
// op 1 | showId 2 | atMs 6 | rfGen 1 | rfPendingGen 1 | rfSwitchCtr 2 |
// slotUs 2 | contention 1 | slotMap 8
constexpr uint8_t BEACON_LEN = 4 + 2 + 4 + 6 + 1 + 1 + 2 + 6 + 1 + 1 + 2 + 2 + 1 + 8;  // 41

// Encodes b; the counter half is filled in by beaconSetCounter right before
// the beacon is sealed with that counter.
uint8_t encodeBeacon(const Beacon& b, uint8_t* out);
inline void beaconSetCounter(uint8_t* p, uint32_t ctr) {
  p[4] = (uint8_t)(ctr >> 16);
  p[5] = (uint8_t)(ctr >> 24);
}
bool decodeBeacon(const uint8_t* p, uint8_t len, Beacon* b);

// Reply order of slot index `slot` in the map: 0 for the lowest set bit.
// -1 if it isn't listed.
int slotRank(uint64_t slotMap, uint8_t slot);
// Start of a listed receiver's reply, microseconds after the beacon's RX
// done: guard + rank * slotUs.
uint32_t slotStartUs(uint64_t slotMap, uint8_t slot, uint16_t slotUs, uint16_t guardUs);
// Start of contention slot c (after all listed ones).
uint32_t contentionStartUs(uint64_t slotMap, uint8_t c, uint16_t slotUs, uint16_t guardUs);

// ---------------------------------------------------------------------------
// Time sync (4.5)
// ---------------------------------------------------------------------------
// Receiver-side filter. Feed each beacon's (prevTxUs from the dongle,
// local RX-done stamp of that previous beacon). The local stamp is late by
// the propagation + latch time (a profile constant, subtracted) and by a
// variable interrupt latency (never negative), so within a window the
// sample with the largest offset is the least delayed. Drift between the
// two crystals is tracked from successive window maxima.
class TimeSync {
 public:
  explicit TimeSync(uint32_t latchUs = 0) : latchUs_(latchUs) {}
  void setLatch(uint32_t us) { latchUs_ = us; }
  void reset();
  // dongleTxUs: dongle clock at TX done; localRxUs: our clock at RX done.
  void add(uint32_t dongleTxUs, uint32_t localRxUs);
  bool valid() const { return valid_; }
  // Dongle microsecond clock at local time `localUs`.
  uint32_t toDongle(uint32_t localUs) const;
  // Estimated drift, parts per billion (dongle relative to local).
  int32_t skewPpb() const { return (int32_t)(skew_ * 1e9); }

  static constexpr int WINDOW = 8;    // beacons per anchor (0.8 s at 100 ms)
  static constexpr int ANCHORS = 8;   // drift is measured across this many anchors

 private:
  uint32_t latchUs_;
  int n_ = 0;
  double winBest_ = 0;      // best offset in the current window, at winRef_
  uint32_t winRef_ = 0;     // local time the window best refers to
  bool winHave_ = false;
  double offset_ = 0;       // dongle - local at ref_
  uint32_t ref_ = 0;
  double skew_ = 0;         // d(offset)/d(local)
  bool valid_ = false;
  bool haveSkew_ = false;
  bool anchored_ = false;   // offset_ comes from a full window, not one sample
  // Recent window anchors (offset at local time), oldest first once full.
  double ancOff_[ANCHORS] = {};
  uint32_t ancRef_[ANCHORS] = {};
  int ancN_ = 0, ancHead_ = 0;
};

}  // namespace rf2
