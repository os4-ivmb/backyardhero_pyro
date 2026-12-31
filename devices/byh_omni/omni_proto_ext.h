#pragma once

// Wire definitions added in byh_omni v45 and later, shared by the receiver
// role (byh_omni.ino) and the dongle role (omni_dongle.cpp). Older
// definitions are still duplicated in those two files; new ones go here so
// the two ends can't drift.

#include <stdint.h>

// ---------------------------------------------------------------------------
// RECEIVER_CONFIG_QUERY, v45 form.
//
// The v44 frame (type, flags, fire_duration_ms, tx_power_dbm, rx_gain) plus
// a power cap. Dongles send this length only when CFG_FLAG_SET_POWER_CAP is
// set; receivers size-check with >= so every older form still works.
// ---------------------------------------------------------------------------
#define CFG_FLAG_SET_POWER_CAP 0x08   // power_cap_dbm: SX1280 TX cap, dBm at the chip
#define CFG_FLAG_STAGE_RF      0x10   // stage_*: pending RF config for a staged switch (T13)

struct ReceiverConfigSetMessageV45 {
  uint8_t  type;              // RECEIVER_CONFIG_QUERY
  uint8_t  flags;             // CFG_FLAG_*
  uint16_t fire_duration_ms;
  int8_t   tx_power_dbm;
  uint8_t  rx_gain;
  int8_t   power_cap_dbm;     // CFG_FLAG_SET_POWER_CAP
  uint8_t  stage_gen;         // CFG_FLAG_STAGE_RF: generation (RF_STAGE_CLEAR drops it)
  uint8_t  stage_channel;     //   channel to switch to
  uint8_t  stage_profile;     //   SX1280 profile to switch to
} __attribute__((packed));
static_assert(sizeof(ReceiverConfigSetMessageV45) == 10, "v45 config query layout changed");
// Shortest query that carries each field, so a dongle sends no more than needed.
#define CFG_V45_PCAP_LEN  7
#define CFG_V45_STAGE_LEN 10

// ---------------------------------------------------------------------------
// Staged RF switch (T13), SX1280 only, on the current link.
//
// 1. The host stages a new channel / profile on each receiver with
//    CFG_FLAG_STAGE_RF; each reports it as rfPendingGen in its config
//    extension.
// 2. The dongle broadcasts RF_SWITCH (repeated) with the time left until
//    the switch; every receiver holding that generation switches then, and
//    so does the dongle.
// 3. A receiver that hears no command from the dongle within
//    RF_SWITCH_PROBATION_MS on the new settings goes back to the old ones
//    and drops the pending config, so it is never stranded; it commits the
//    new settings to NVS only after hearing the dongle on them.
// ---------------------------------------------------------------------------
#define RF_STAGE_CLEAR 0xFF
#define RF_SWITCH 23                  // message type, dongle -> all, no reply
#define RF_SWITCH_PROBATION_MS 8000UL
#define RF_SWITCH_MIN_DELAY_MS 600
#define RF_SWITCH_MAX_DELAY_MS 10000

struct RfSwitchMessage {
  uint8_t  type;       // RF_SWITCH
  uint8_t  gen;        // the staged generation to switch to
  uint8_t  channel;    // repeated so a receiver can check what it holds
  uint8_t  profile;
  uint16_t delayMs;    // from this frame's reception to the switch
} __attribute__((packed));
static_assert(sizeof(RfSwitchMessage) == 6, "RF_SWITCH layout changed");

// ---------------------------------------------------------------------------
// RECEIVER_CONFIG_RESPONSE extension.
//
// The 17-byte config response has no reserved bytes left. A receiver that
// sets RX_CAP_CONFIG_EXT in reserved[3] appends this block (25 bytes in all,
// so it still fits one nRF24 ACK payload). Older dongles ignore the tail.
// ---------------------------------------------------------------------------
#define RX_CAP_CONFIG_EXT 0x80
#define CONFIG_EXT_VERSION 1
#define CONFIG_EXT_NONE 0xFF    // field not applicable / not set

struct ReceiverConfigExt {
  uint8_t ver;                // CONFIG_EXT_VERSION
  int8_t  powerCapDbm;        // SX1280 TX cap in force (dBm at the chip); 127 on nRF24
  uint8_t profile;            // SX1280 link profile (omni_sx::Profile); CONFIG_EXT_NONE on nRF24
  uint8_t backupChannel;      // RF2 backup channel; CONFIG_EXT_NONE = none
  uint8_t rfConfigGen;        // generation of the RF config in force (RF2)
  uint8_t rfPendingGen;       // staged RF config generation; CONFIG_EXT_NONE = none
  uint8_t reserved[2];
} __attribute__((packed));
static_assert(sizeof(ReceiverConfigExt) == 8, "config extension layout changed");

#define RECEIVER_CONFIG_RESPONSE_LEN 17
#define RECEIVER_CONFIG_RESPONSE_EXT_LEN (RECEIVER_CONFIG_RESPONSE_LEN + 8)

// DMX expansion. Integers in these packed messages are little-endian. The
// fixture UID and coarse/fine level bytes retain their order on the cable.
#define DMX_LOAD_BEGIN  24
#define DMX_LOAD_DATA   25
#define DMX_LOAD_COMMIT 26
#define DMX_SET         27
#define DMX_RDM         28
#define DMX_RDM_REPLY   29

// Control actions share the v40 wire format with standalone hardware.
// Bits 30 and 31 are the final two slots in the command queue's type mask.
constexpr uint8_t CTRL_LOAD_ID = 30;
constexpr uint8_t CTRL_SET_ID = 31;
#define RX_CAP2_CONTROL 0x02  // ReceiverConfigExt.reserved[0]
#define STATE_FLAG_CTRL 0x40
#define DONGLE_CAPS_CTRL 0x400
// v60: switchless base that holds its own virtual switches (`vsw`).
#define DONGLE_CAPS_VSWITCH 0x800

#define STATE_FLAG_DMX  0x20
#define DONGLE_CAPS_DMX 0x200
#define DMX_SHOW_FORMAT 1
#define DMX_SHOW_MAX_BYTES 131072
#define DMX_PIECE_NRF   28
#define DMX_PIECE_SX    118
#define DMX_SET_MAX_NRF 23
#define DMX_SET_MAX_SX  113

enum DmxState : uint8_t {
  DMX_EMPTY, DMX_LOADING, DMX_LOADED, DMX_PLAYING, DMX_PAUSED, DMX_ENDED, DMX_FAILED
};

struct DmxLoadBeginMessage {
  uint8_t type, format;
  uint16_t gen, showId;
  uint32_t totalBytes, crc32;
  uint8_t pieceSize, flags;
  uint16_t reserved;
} __attribute__((packed));

struct DmxLoadDataMessage { // followed by the piece
  uint8_t type, genLow;
  uint16_t seq;
} __attribute__((packed));

struct DmxLoadCommitMessage {
  uint8_t type, flags;
  uint16_t gen;
  uint32_t crc32;
} __attribute__((packed));

struct DmxSetMessage { // followed by one repeated value or countM1 + 1 values
  uint8_t type, id;
  uint16_t chanKind, fade10ms, hold10ms;
  uint8_t countM1;
} __attribute__((packed));

struct DmxStatus { // replaces both continuity words when STATE_FLAG_DMX is set
  uint8_t state, fault, loadError, fps;
  uint16_t gen, nextSeq;
  uint32_t crc32;
  uint16_t eventCount;
  uint8_t flags, version;
} __attribute__((packed));

struct DmxRdmMessage {
  uint8_t type, id, op, index, uid[6];
  uint16_t value;
  uint8_t offset, reserved;
} __attribute__((packed));

struct DmxRdmReply { // followed by 0..26 bytes of data
  uint8_t type, id, op, result, index, total;
} __attribute__((packed));

struct DmxRdmLight {
  uint8_t uid[6];
  uint16_t model, category, footprint, address;
  uint8_t mode, modes;
  uint32_t software;
  uint8_t flags;
} __attribute__((packed));

static_assert(sizeof(DmxLoadBeginMessage) == 18 && sizeof(DmxLoadDataMessage) == 4 &&
              sizeof(DmxLoadCommitMessage) == 8 && sizeof(DmxSetMessage) == 9,
              "DMX command layout changed");
static_assert(sizeof(DmxStatus) == 16 && sizeof(DmxRdmMessage) == 14 &&
              sizeof(DmxRdmReply) == 6 && sizeof(DmxRdmLight) == 21,
              "DMX status or RDM layout changed");
