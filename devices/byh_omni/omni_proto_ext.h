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
