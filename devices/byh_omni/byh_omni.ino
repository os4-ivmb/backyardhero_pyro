#include <SPI.h>
#include <RF24.h>
#include <Adafruit_NeoPixel.h>
#include <Preferences.h>
#include <Update.h>
#include "esp_ota_ops.h"   // H2.2: boot self-test / rollback confirmation
#include "omni_pins.h"
#include "omni_hw.h"
#include "omni_sx.h"
#include "omni_version.h"
#include "omni_dmx.h"
#include "control_cues.h"
#include "omni_dongle.h"
#include "omni_hub.h"
#include "omni_radio_power.h"
#include "omni_link.h"       // v53: backup channel, clock path delay
#include "omni_proto_ext.h"  // v45 wire additions shared with omni_dongle.cpp
#include "omni_rf2.h"        // v45: RF2 network key (T9)

// BYH Omni firmware.
//
// The omni runs on receiver hardware and selects its role at boot:
//
//   * Receiver (default): full parity with os4_receiver.ino FW v30. The
//     vNN / H# tags referenced in comments below are documented in that
//     file's FW_VERSION history.
//   * DMX receiver: a 470 ohm board identifier reserves the cue pins for
//     UART1 and RS-485. Cue output-enable stays off for the whole boot.
//   * Dongle: the host promoter (200k to ground on BOARD_CT) and an open
//     sense line both select this role at DONGLE_SENSE_ADC_MIN or above.
//     An unterminated cue chain also leaves the sense line open.
//     Behaves like os4_dongle.ino over USB serial; see omni_dongle.cpp.
//   * Switchless base: a directly attached end cap grounds BOARD_CT. No
//     promoter inputs or expansion outputs. A USB base when a computer is
//     connected at boot, else a WiFi hub.
//   * Hub dongle: dongle mode with the base expansion board's hub switch closed at
//     boot. Starts a WiFi AP and serves the dongle protocol over a
//     WebSocket instead of waiting for USB serial; see omni_hub.cpp.
//
// v60: 2026-12-30 - Switchless base over WiFi, with virtual switches.
//   * With no computer on USB about 3 s after power-up, a capped Omni starts
//     its WiFi hub instead of waiting for USB. A computer that appears before
//     any device has joined restarts it as a USB base. After the first join
//     it stays on WiFi until the next power cycle.
//   * The base holds virtual Arm / Start / Manual fire switches (`vsw`, caps
//     bit 0x800) and reports them in gpio_status. One device controls them at
//     a time. They all turn off when it disconnects or is silent for 8 s.
//     Any device can turn Arm off. Over WiFi nothing turns on while the
//     default password is in use.
//   * On WiFi, an update to a switchless base is confirmed once a device
//     connects. Until then a power cycle returns to the previous version.
//
// v59: Control actions on USB and hub bases and cue receivers. Compatible
//   with standalone v40. DMX receivers do not accept control commands.
//
// v58: Rebuild of v57 with the same BOARD_CT, DMX and RDM behavior.
//
// v57: Detect up to 12 cue boards, with only the first eight addressable.
//   DMX expansion. A stable 470 ohm board ID selects the DMX receiver
//   with cue outputs inhibited. UART1 streams all 512 levels. Shows,
//   manual fades, read-back faults and RDM use the same radio link as
//   clock and playback controls. Host Omni advertises caps bit 0x200
//   and reports dmxupd and dmxrdm separately from cue continuity.
//
// v56: A consistently grounded BOARD_CT selects a switchless USB base.
//   Report switchless_base independently of the current board_sense_hint.
//
// v55: Dongle status and host_inputs report the boot average (bcadc_boot)
//   and current sample (bcadc) of BOARD_CT. board_sense_hint is a diagnostic
//   estimate only. An open line and the 200k promoter can both clip.
//
// v54: 2026-12-22 - Dongle roles: USB output never waits on a host that has
//   stopped reading (omni_usb_tx.h).
//   * A host that left the port open without reading it used to hang the
//     loop until the watchdog rebooted the base, losing its clock and
//     receiver table. Whole lines are now queued, or dropped if the queue
//     is full, with room kept for command acks and switch reports.
//   * The base tells a live USB session from a pulled cable, a sleeping
//     computer or a host that stopped reading (3 s). The status LEDs go
//     back to pulsing blue, and `INFO: USB link back after ...` is sent
//     when it returns.
//   * Switch changes the host didn't get are reported again.
//   * Hub role mirrors lines longer than 63 bytes (status JSON) to USB.
//
// v53: 2026-12-22 - STOP / fire ordering, backup channel, timing. Update the
//   dongle and the receivers together.
//   * STOP switches off cues that are already energised.
//   * Dongle: a STOP (unicast or broadcast) also drops queued MANUAL_FIREs
//     and unsent 433 repeats. Unanswered commands take turns, one exchange
//     at a time, so dead receivers don't delay a STOP for live ones.
//   * Dongle: 433 cues send one repeat per loop pass; `433stop` cancels
//     them (caps bit 0x100).
//   * SX1280 backup channel, 35 MHz from the primary (omni_link.h): retries
//     alternate, a receiver that hears nothing for ~3 s searches both.
//     Config extension backupChannel; rxcfg / status `bch`, entry `bk`.
//   * SX1280 receiver no longer acknowledges a command its queue has no
//     room for.
//   * SX1280 show loads merge into 24-cue frames again; FLRC preamble 32
//     bits; bulk SPI transfers; CLOCK_SYNC delay follows the link profile.
// v52: Board v12 GPIOs in all three roles. Blank boards wait for the
//   PCB revision over USB before driving revision-dependent pins.
// v51: Preserve nRF24 ACK payloads during retries. Receiver traces report
//   queue state and write failures. The base reports what arrived.
// v50: USB dongle role recovers a stalled CDC link during receiver OTA
//   and reports the cause if the fallback still needs a full restart.
// v49: One dual-radio app for all Omni boards and roles.
//
// v48: 2026-12-11 - Default fire pulse 250 ms (was 1000 ms) on receivers
//   with no fire_duration_ms stored. Receivers set from the host keep their
//   stored value.
//
// v47: 2026-12-11 - RF trace for diagnosing receivers the dongle hears
//   badly (e.g. message LED flashing but the host never sees contact).
//   * Receiver: `TRACE <0|1|2>` on USB serial. 1 = a `TR S` line a second
//     (frames received, what each ACK carried: sent / empty / stuck, reply
//     loads, longest loop gap / buildStatus / frame processing, poll-gap
//     estimate, disconnect threshold, board count) and `TR D` on a
//     disconnect; 2 = also `TR r` per addressed frame, `TR b` per broadcast.
//   * Dongle roles: host line `trace <0|1|2>` (or USB `TRACE`): `TR x` per
//     radio exchange (ok, retries, time, ACK payload count / type / length),
//     `TR s` per-receiver summary a second (empty ACKs, status replies, ms
//     since the last status), `TR e` on poll backoff / soft recovery. Status
//     tick carries `trc`. Same as os4_dongle v37.
//   RAM only: a reboot turns tracing off. No wire change.
// v46: 2026-12-08 - Receiver: cue outputs are enabled only while a cue is
//   energised (OE off at idle, set after each latch), so a cue board
//   hot-plugged into a running receiver no longer fires its random 595
//   power-up state. Every write clocks the full 8-board chain so boards
//   added after boot are cleared too. Dongle roles keep OE on.
// v45: 2026-12-05 - SX1280 groundwork for RF2 (docs/SX_RF2_PLAN.md).
//   * Image: SX1280-only by default (omni_build.h OMNI_FW_NRF24=0, ~8 KB
//     smaller); build_omni.sh --dual builds the old dual-radio image. The
//     app descriptor names the radios ("byh-omni 45 sx1280"). An SX-only
//     image on an nRF24 board enters wrong-radio safe mode (red/blue LEDs,
//     provisioning only, never marked valid so OTA rolls back).
//   * Broadcast control seqs expire after 2 s; the dongle seeds its seq at
//     random (T1).
//   * Link quality (T2): smoothed RSSI both directions, SNR on LoRa;
//     rxupd / status keys rsd / rsu / snd / snu.
//   * Scan (T3): SX1280 reports dBm per channel, clamped to tunable channels.
//   * Power cap (T4): rxcfg `pcap`, config flag 0x08, persisted on
//     both sides; config response extension (RX_CAP_CONFIG_EXT 0x80, 8 more
//     bytes: cap, profile, rf gen, pending gen). Dongle persists JSON
//     rf_channel / rf_system_id / rf_profile / rf_pwr_cap; caps bit 0x40.
//   * Fast SX path (T8, SX_FAST_PATH): direct buffer / TX / RX opcodes and
//     continuous RX; status tick xus / xmx / lgx timing. Bench A/B pending.
//   * RF2 network key (T9): `SETKEY <32 hex>` / `SETKEY -` over USB, NVS
//     rf_key; GETID ` KEYFP=xxxx|none`; dongle status `kfp`. omni_rf2.*
//     (frames, CMAC, replay, beacon, time sync) is built and unit tested
//     but not yet used on air.
//   * Staged RF switch (T13): config flag 0x10 stages channel + profile
//     under a generation; RF_SWITCH (23) broadcast switches everyone at
//     once; a receiver that doesn't hear the dongle within 8 s goes back.
//     Dongle `rfswitch <gen> <ch> <prof> <delayMs>` / `rfswitch cancel`,
//     JSON event rf_switch, rxcfg rg / rpg, caps bit 0x80.
//   * Hub: a staged RF switch also records the new channel for the next
//     boot's AP placement and runs the hub_warn overlap check.
// v44: 2026-12-04 - Radio TX power / RX gain set from the host (both radios,
//   both roles; omni_radio_power.h). TX power is dBm at the chip: nRF24
//   PA levels -18 / -12 / -6 / 0 (pre-v6 boards stop at -6), SX1280
//   -18..-3 under the existing cap. RX gain byte: bits 0-3 SX1280 LNA gain
//   (0 AGC, 1..13 manual), bit 4 boost (SX1280 high-sensitivity mode,
//   nRF24 LNA_HCURR). Defaults are unchanged; values persist in NVS
//   (sx_pwr, new nrf_pwr / rf_rxg).
//   * Receiver: RECEIVER_CONFIG_QUERY flags 0x02 / 0x04 with a 6-byte frame
//     (tx_power_dbm, rx_gain) apply and persist them; the config response
//     reports the applied values in reserved[2] / [7], capability bit 0x40.
//   * Dongle: `rxcfg IDENT txp <dBm> rxg <byte>` forwards them. JSON
//     `rf_pwr` now covers the nRF24 too, `rf_rxg` is new, and both persist.
//     Status tick `pwr` / `pcap` / `rxg` on both radios, caps bit 0x20;
//     rxcfg `txp` / `rxg`.
//   * GETRF prints TX_POWER_DBM and RX_GAIN.
// v43: 2026-12-05 - SX1280 replies still never reached the dongle: in FLRC
//   variable-length mode the chip rejects frames longer than the last
//   SetPacketParams length, which RadioLib leaves at the last TX length.
//   The dongle (after a short request) discarded every status reply, and a
//   receiver (after a reply) dropped longer requests such as show loads.
//   omni_sx now restores the 255-byte RX limit before every receive.
//   Both roles; no protocol change.
// v42: 2026-12-04 - SX1280 replies never reached the dongle (TX FAIL on
//   every exchange while the receiver's message LED still flashed). The
//   reply window came from RadioLib's getTimeOnAir(), which returns an
//   error code for FLRC; read as an unsigned time it wrapped the window to
//   ~1.2 ms, shorter than any reply. omni_sx now computes FLRC time on air
//   itself and allows 2 ms of receiver turnaround (~2.9 ms window on the
//   default FLRC 650k profile). Dongle-side fix; no protocol change.
// v41: 2026-12-04 - Merge of main's nRF24 omni v39 / v40 into the SX1280
//   line, so one image again carries everything for both radios:
//   * Dongle: OTA lockup fixes from os4_dongle v34 (task WDT now resets,
//     USB-mode TX stall restart during OTA, boot prints reset_reason on
//     either radio).
//   * Faster boot LEDs (v40 below).
//   * Beat sync flashes were already here as v38 with the same numbers main
//     settled on in v39 (type 23, receiver cap 0x20, dongle caps 0x10), so
//     nothing changes on the wire.
// v40 (main, nRF24-only build): 2026-12-04 - Faster boot LEDs, same as
//   os4_receiver v35. One green cue sweep (the blue second sweep is gone);
//   status-LED breaths ~0.8s (were ~1.5s) and the battery bars hold 0.6s
//   (was 1.5s), so the 3-light sequence is ~2.5s (was ~4.8s; the dongle
//   roles' yellow flash speeds up too); the radio-up green pulse is ~0.95s
//   (was ~2s). No protocol change.
// v39 (main, nRF24-only build): 2026-12-04 - Beat sync flashes (receiver and
//   dongle roles), same as os4_receiver v34 / os4_dongle v34, plus the
//   dongle OTA lockup fixes from os4_dongle v34. Main skipped v38, which is
//   this branch's build of the same feature.
// v38: 2026-12-04 - Beat sync flashes (receiver and dongle roles), port of
//   main's nRF24 omni v37 / os4_receiver v33 / os4_dongle v33 feature. On
//   this branch RF type 21 is OTA_DATA2 and cap bit 0x08 is taken in both
//   capability bytes, so the SX1280 line uses different numbers:
//   * Receiver: BEAT_FLASH frame (type 23) flashes the first 8 cue LEDs
//     white on the scheduled beats once the loaded show is playing; config
//     response reserved[3] bit 0x20.
//   * Dongle: `beatflash IDENT <showId> <firstMs> <intervalMs> <count>
//     <rep>` forwards it (either radio; the 10-byte frame fits both);
//     status `caps` bit 0x10.
// v37: 2026-11-26 - Omni v11 (SX1280 + RFX2401C) support in the same image.
//   * Hardware revision is chosen before any pin is driven: NVS board
//     version >= 11 -> v11 pins, < 6 -> pre-v6 pins, otherwise an SX1280
//     probe on the v11 pins (omni_hw.cpp) picks v11 or v6-v10. BOARD_CT /
//     BATT follow the revision (v11: GPIO3 / GPIO4). NVS "radio" overrides
//     (SETRADIO 0 auto / 1 nRF24 / 2 SX1280).
//   * SX1280 link (omni_sx.cpp): software request/reply carrying the same
//     status / config / OTA payloads the nRF ACK carried, duplicate
//     suppression, interrupt-driven RX task. FLRC 650k by default
//     (SETSX <profile> <power_dbm> <cap_dbm>). TX power clamped to
//     <= -3 dBm at the SX1280 (RFX2401C input limit), default -10 dBm.
//   * SX1280 receivers accept SHOW_LOADN frames with up to 24 cues and
//     windowed OTA (OTA_DATA2 frames with a byte offset, OTA_QUERY).
//   * Config response reserved[6] = radio (0 nRF24, 1 SX1280) with
//     capability bits 0x08 (radio kind valid) and 0x10 (big frames).
//   * App descriptor version is "byh-omni 37 nrf24,sx1280" (omni_version.h).
//   * WIPEID keeps the board version and radio override.
// v36: 2026-11-13 - Communication speed / reliability pass (receiver and
//   dongle roles):
//   * Receiver: START_LOAD / RESET / RESET_DVC return to a fully idle state
//     (isPlaying, pause state and the pause accumulator cleared, outputs
//     de-energised). STOP clears pause state and startReady; PLAY needs a
//     confirmed SHOW_START or a pause; a duplicate PAUSE is ignored; the
//     play loop never runs without a SHOW_START time.
//   * Dongle: STOP and PAUSE are queued with priority. STOP scrubs queued
//     PLAY / SHOW_START / load frames for its node; PAUSE scrubs queued PLAY.
//     A full queue evicts the newest non-priority command instead of
//     dropping a priority one.
//   * Dongle: auto-retry delay 2ms (was 4ms); polls get 2 retries, other
//     frames 8. JSON config `rf_ard`, `rf_arc_poll`, `rf_arc_cmd`.
//   * Dongle: stays in TX mode between frames (no stopListening() settle
//     per frame); isChipConnected() once a second or after a failed write;
//     latency measured around radio.write only.
//   * Dongle: host-module pixels are pushed only on change or an active
//     blink / pulse tick, at most every 20ms.
//   * Dongle: receivers that miss 3 polls in a row are polled every 2nd /
//     3rd / 5th round; poll spacing counts only answering receivers; an
//     explicit `sync` ends the backoff. Soft radio recovery needs 20 failed
//     frames in a row across 2+ receivers (one dead receiver no longer
//     triggers it).
//   * Dongle: follow-up poll 10ms after a state-changing command so
//     loadComplete / startReady reach the host promptly; rxcfg uses the same
//     follow-up instead of a blocking delay(8).
//   * Dongle: the per-second status line carries a rotating slice of at
//     most 8 receivers (`rn` registered, `ro` slice offset) from one static
//     document serialised straight to the host link; `off` counts receivers
//     in poll backoff.
//   * Dongle: receiver table holds 128 (ident stored inline, success
//     history as a 64-bit mask, 16-bit latency samples); queue holds 256.
//     Boot prints the table / queue sizes and free heap.
//   * Dongle: reads the receiver status flags byte and the config-response
//     capability byte (reserved[3]); emits `pf` (bit0 playing, bit1 paused)
//     only for receivers that advertise it, and `rt` (average auto-retries
//     per delivered frame x10) in rxupd and the status slice.
//   * Dongle: command acks. A host line may start with `#<seq> `; each such
//     line gets exactly one `K <seq> <result> <q>` (1 delivered / handled,
//     0 not delivered, 2 dropped or scrubbed, 3 rejected). Advertised as
//     `caps` bit 0 in the status tick. Unprefixed lines are unchanged.
//   * Dongle: CLOCK_SYNC polls are stamped immediately before radio.write
//     from the microsecond timer; CLOCK_SYNC carries an `epoch` byte bumped
//     on every msync.
//   * Dongle: `play|pause IDENT <at> <rep>` forwards a non-zero <at> as a
//     9-byte timed PLAY / PAUSE (caps bit 1); rxcfg and the status slice
//     carry the receiver capability byte as `rc`.
//   * Receiver: min-delay clock filter (largest of the last 8 offsets from
//     the last 20s; a 50ms jump or a new sync epoch restarts it);
//     ADDITIONAL_CLOCK_TX_OFFSET now 1ms (minimum path delay, re-tune).
//   * Receiver: timed PLAY / PAUSE (pause point and resume point taken from
//     the frame, capability bit 1 in reserved[3]).
//   * Receiver: shorter continuity shift-in delays (2us clock, 5us latch),
//     battery sampled every 500ms (4-sample average), status LEDs at most
//     50Hz and pushed only on change, cue LEDs pushed only on change,
//     periodic ACK refresh skipped when the status is unchanged.
//     LOOP_TIMING_PRINT prints the longest loop pass once a second.
//   * Dongle: rxcfg carries the receiver's stored `ch` / `sid` when it
//     reports them.
//   * Receiver: RF channel and system ID are stored in NVS (SETRF <ch> <sid>
//     / GETRF over USB serial; default 85 / 0) and reported in the config
//     response reserved[4] / [5] (capability bit 2).
//   * Dongle: `bcast <op> <showId> <at>` sends a BCAST_CONTROL frame to the
//     broadcast address without auto-ACK (5x at 3ms, again after 100ms);
//     caps bit 2. Needs a bench test with every nRF24 module type in the
//     fleet before the host turns it on.
//   * Receiver: also listens on a shared broadcast address (pipe 1) for
//     BCAST_CONTROL frames (stop / pause / play / show start, applied once
//     per seq, optional show filter, no ACK payload work).
//   * Hub: host lines are batched into one WebSocket message (flushed at
//     1400 bytes, after 20ms, or at once for acks / gpio_status / ERR); an
//     inbound line that is too long gets `ERR: line too long` instead of
//     being dropped silently. The AP runs at 20MHz with a stored transmit
//     power (default 8.5dBm, `wifi_set {"txpower":dBm}`), reported as
//     `txpower_dbm` in wifi_cfg and /api/info.
//   * Receiver: the status frame's 10th ident byte now carries state flags
//     (bit0 playing, bit1 paused); idents are limited to 8 characters
//     (SETID rejects longer ones). Config response reserved[3] bit0
//     advertises the flags. The ACK payload is refreshed as soon as the
//     flags change.
// v35: 2026-11-13 - Report board type (BOARD_TYPE_OMNI) in config response
//   reserved[1] and as `bt` in the dongle-mode rxcfg / status JSON, so the
//   host can pick the byh_omni image for OTA and USB flashing instead of
//   os4_receiver / os4_dongle.
// v34: 2026-11-12 - gpio_status includes the host header's inputs 5–8
//   (shift-register indexes 4–7), debounced, so a momentary button there
//   can be bound to sequence step fire.
// v33: 2026-11-11 - Hub AP address is 192.17.76.1/24 (was the ESP32
//   default 192.168.4.1/24). The Android app probes this same host.
// v32: 2026-11-11 - Hub kept a new WebSocket open. The idle check subtracted
//   a stale clock from a newer stamp, wrapped, and closed every socket
//   (code 1001) in the same loop that accepted it.
// v31: 2026-11-XX - Receiver parity with os4_receiver v30 (16-bit IDs, NVS
//   board version, v10 battery calibration) plus dongle / hub dongle modes.
// FW_VERSION lives in omni_version.h (shared with ver.c).

// Board type (product family), reported in RECEIVER_CONFIG_RESPONSE
// reserved[1] and as `bt` in host JSON. The host keys its firmware catalog
// on it: 0 = dedicated os4_receiver / os4_dongle, 1 = byh_omni. Older
// firmware zero-fills reserved[], which reads as 0 (dedicated).
#define BOARD_TYPE_DEDICATED 0
#define BOARD_TYPE_OMNI      1
#define BOARD_TYPE           BOARD_TYPE_OMNI

// Pre-v12 installations with a node ID but no board_ver used v10 + probe.
#define LEGACY_BOARD_VERSION 10
uint8_t boardVersion = 0;

// Base expansion board wiring. Inputs are bit indexes on the module's 74HC165
// (index 0 = input A). They have pulldowns, so a closed switch reads high.
#define HOST_IN_ARM_INDEX    0
#define HOST_IN_START_INDEX  1
#define HOST_IN_MANUAL_INDEX 2
// Closed at boot -> hub dongle (WiFi AP + WebSocket) instead of USB serial.
#define HOST_IN_HUB_INDEX    3
// Bit index on the module's 74HC595 that keys the 433MHz transmitter
// (index 0 = output QA, wired to RFSIG).
#define HOST_OUT_RF433_INDEX 0
// Status pixels on the module, driven from the cue LED data pin.
#define HOST_STATUS_PIXEL_COUNT 7

// v60: how long after power-up a switchless base waits for a computer. The
// LED startup sequence runs in this time.
#define USB_HOST_WAIT_MS 3500

enum OmniRole : uint8_t {
  OMNI_ROLE_RECEIVER = 0,
  OMNI_ROLE_DONGLE,
  OMNI_ROLE_HUB_DONGLE,
  OMNI_ROLE_SWITCHLESS_BASE,
  OMNI_ROLE_DMX_RECEIVER
};
OmniRole omniRole = OMNI_ROLE_RECEIVER;

// Runtime identity, populated from NVS in setup(). 0 / "RX???" are the
// unprovisioned sentinels -- see loadIdentityFromNVS(). Treat these as
// read-only outside of the provisioning helpers.
uint16_t NODE_ID = 0;
char    RECEIVER_IDENT[16] = "RX???";

// True until loadIdentityFromNVS() finds a non-zero NODE_ID. Drives the
// "skip radio init + flash magenta + serial-only" provisioning loop.
bool isProvisioned = false;

Preferences identityPrefs;
static const char* IDENTITY_NS       = OMNI_NVS_NAMESPACE;
static const char* IDENTITY_KEY_ID   = "node_id";    // legacy uint8_t key
static const char* IDENTITY_KEY_ID16 = "node_id16";  // v30 uint16_t key
static const char* IDENTITY_KEY_IDENT = "ident";
static const char* CONFIG_KEY_BOARD_VERSION = "board_ver";
// FW v22: persisted runtime config lives in the same NVS namespace so
// existing flash/wipe tooling keeps working. Add new keys here as more
// per-receiver knobs land (kept short -- NVS keys cap at 15 chars).
static const char* CONFIG_KEY_FIRE_DUR = "fire_dur";
static const char* CONFIG_KEY_RF_CH     = "rf_ch";
static const char* CONFIG_KEY_RF_SID    = "rf_sid";
// v37: radio override (0 auto, 1 nRF24, 2 SX1280) and SX1280 link settings.
static const char* CONFIG_KEY_RADIO     = "radio";
static const char* CONFIG_KEY_SX_PROF   = "sx_prof";
static const char* CONFIG_KEY_SX_PWR    = "sx_pwr";
static const char* CONFIG_KEY_SX_PCAP   = "sx_pcap";
static const char* CONFIG_KEY_RF_KEY    = "rf_key";   // v45: RF2 network key (16 bytes)

// Default fire-pulse width if NVS is empty. 1000 ms (the legacy
// FIRE_MS_DURATION) until v48; e-matches fire in a few ms at rated
// current, so 250 ms still leaves wide margin for long leads or a sagging
// battery while holding a shorted match on the supply for a quarter as
// long. A receiver given a value from the host keeps it.
#define DEFAULT_FIRE_DURATION_MS 250
// Sanity bounds for incoming fire_duration_ms set requests. Anything
// shorter than 50ms is unlikely to reliably fire an e-match; anything
// longer than 5s holds the cue line in the firing state long enough
// that subsequent cues on the same module won't see it as "available
// for the next shot" within a typical show. Out-of-range values get
// clamped before NVS.
#define FIRE_DURATION_MS_MIN  50
#define FIRE_DURATION_MS_MAX  5000

// Runtime fire-pulse width. Loaded from NVS in setup(); writable via
// the RECEIVER_CONFIG_QUERY message (receiver v22).
uint16_t fireDurationMs = DEFAULT_FIRE_DURATION_MS;

const bool RECEIVER_USES_V1_CUES = false;

// Set to 1 for verbose serial logging (helpful for bringup, costs ms per cmd).
// 1 = print the longest loop pass (us) once a second over USB serial.
#define LOOP_TIMING_PRINT 0
#define DEBUG_PRINT 0
#define DBG_PRINT(x)   do { if (DEBUG_PRINT) Serial.print(x);   } while (0)
#define DBG_PRINTLN(x) do { if (DEBUG_PRINT) Serial.println(x); } while (0)

// USB CDC can block when a connected host stops reading. Opt in on the bench.
#define OTA_DEBUG 0
#define OTA_LOG(x)   do { if (OTA_DEBUG) Serial.print(x);   } while (0)
#define OTA_LOGLN(x) do { if (OTA_DEBUG) Serial.println(x); } while (0)

// Pin assignments live in omni_pins.h (shared with the dongle mode).

// FIRE pulse width is now a runtime value (`fireDurationMs`) backed by NVS
// instead of the old compile-time #define FIRE_MS_DURATION 1000 (receiver v22).

uint8_t detectedBoards = 0;  // physical count for diagnostics and config
int NUM_BOARDS = 1;         // usable count, with a one-board storage fallback
int NUM_LEDS = (8 * NUM_BOARDS);
bool noBoardsDetected = false;

const uint16_t INPUT_MODE_INTERVAL = 100;
const uint16_t RX_MESSAGE_FADE_TIME_MS = 1500;
const uint16_t SYNC_LED_FADE_TIME_MS = 1250;

// How often to refresh the ACK payload even without a command, so battery /
// continuity samples stay reasonably fresh. The post-command refresh always
// runs immediately too.
const uint32_t ACK_PAYLOAD_REFRESH_MS = 250;

bool targetFiring[128] = { false };
uint32_t fireStartTime[128] = { 0 };
bool targetFired[128] = { false };

bool gotCommand = false;
bool everConnected = false;
// Raw millis() at the time of the most recent inbound command. Stays in
// the monotonic millis domain so the disconnect math doesn't depend on
// clock_offset. (Previously this was stored in synchronized-clock units
// and a CLOCK_SYNC arrival could shift it relative to `now` by the
// clock-offset delta -- which trips the 5s threshold on clock jumps.)
uint32_t lastCmdReceivedMs = 0;
uint32_t lastInputModeRunTime = 0;
uint32_t lastMessageReceivedTime = 0;
uint32_t lastAckPayloadRefresh = 0;

// Rolling estimate of the inter-poll gap so the disconnect threshold can
// adapt to the dongle's clockSyncIntervalMs without us being told. We
// keep the last few gap samples and use the median for stability against
// occasional "dropped one ACK then got the next" outliers (which would
// otherwise double the apparent gap and slow detection of real failures).
//
// Gap is measured between successive *commands of any kind* arriving;
// the dongle's TDMA poller guarantees at least one CLOCK_SYNC per slot,
// so command arrivals are a faithful proxy for "i am still being seen".
#define POLL_GAP_SAMPLES 8
uint32_t pollGapSamples[POLL_GAP_SAMPLES] = { 0 };
uint8_t  pollGapNextIdx = 0;
uint8_t  pollGapCount   = 0;
uint32_t prevPollMs     = 0;

// Floor / ceiling around the adaptive disconnect threshold. The floor
// keeps fast pollers from triggering a false disconnect after a single
// dropped ACK; the ceiling prevents a slow poller (or a one-off long
// gap from a queue stall on the dongle) from making us blind to a real
// outage for minutes.
#define DISCONNECT_MIN_MS 8000UL
#define DISCONNECT_MAX_MS 90000UL
#define DISCONNECT_GAP_MULTIPLIER 6UL

Adafruit_NeoPixel strip(NUM_LEDS, LED_PIN, NEO_GRB + NEO_KHZ800);
// GPIO17 is an input on v12. Bind the strip only after hardware selection.
Adafruit_NeoPixel statusStrip(STATUS_LED_COUNT, -1, NEO_GRB + NEO_KHZ800);

uint32_t COLOR_CONT_NEEDED = strip.Color(180, 0, 0);
uint32_t COLOR_CONT_ACHIEVED = strip.Color(0, 175, 0);
uint32_t COLOR_CONT_AVAIL = strip.Color(0, 0, 175);
uint32_t COLOR_FIRING = strip.Color(200, 200, 0);
uint32_t COLOR_FIRED = strip.Color(0, 0, 255);

uint32_t COLOR_CTRL_NEEDED = strip.Color(110, 0, 180);
uint32_t COLOR_CTRL_ACHIEVED = strip.Color(0, 150, 150);
uint32_t COLOR_CTRL_ACTIVE = strip.Color(255, 40, 110);

enum MessageType {
  MANUAL_FIRE              = 1,
  CLOCK_SYNC               = 2,
  START_LOAD               = 3,
  SHOW_LOAD                = 4,
  GENERIC_PLAY             = 5,
  GENERIC_STOP             = 6,
  GENERIC_RESET            = 7,
  GENERIC_PAUSE            = 8,
  SHOW_START               = 9,
  RECEIVER_STATUS          = 10,
  SHOW_LOADN               = 11,
  RESET_DVC                = 12,
  OTA_BEGIN                = 13,
  OTA_DATA                 = 14,
  OTA_END                  = 15,
  OTA_ABORT                = 16,
  RECEIVER_OTA_STATUS      = 17,
  RECEIVER_CONFIG_QUERY    = 18,
  RECEIVER_CONFIG_RESPONSE = 19,
  BCAST_CONTROL            = 20,  // T27: dongle -> every receiver, pipe 1, no ACK
  OTA_DATA2                = 21,  // v37 SX1280: windowed OTA data at a byte offset, no reply
  OTA_QUERY                = 22,  // v37 SX1280: no-op request; its reply is the OTA status
  BEAT_FLASH               = 23,  // v38: beat sync flash schedule for the loaded show
  CTRL_LOAD                = CTRL_LOAD_ID,
  CTRL_SET                 = CTRL_SET_ID
};

// Bit flags for ReceiverConfigSetMessage.flags. flags == 0 is the
// "pure fetch" case -- the receiver applies nothing and only emits a
// CONFIG_RESPONSE on the next ACK. New knobs go here as new bit slots so
// the host can update an arbitrary subset in one frame.
#define CFG_FLAG_SET_FIRE_DURATION 0x01
// v44: radio power (ReceiverConfigSetMessageV44 fields).
#define CFG_FLAG_SET_TX_POWER      0x02
#define CFG_FLAG_SET_RX_GAIN       0x04

// ---------------------------------------------------------------------------
// OTA flash protocol structs. All wire payloads sit comfortably under the
// 32-byte nRF24 max so they fit a single radio frame. Both sides must
// match the dongle copy of these structs (see os4_dongle.ino).
// ---------------------------------------------------------------------------

// dongle -> receiver: enter flash mode. Switching the radio to the
// requested data rate is deferred until *after* we send the ACK for this
// frame (the ACK still goes out at the previous rate so the dongle hears
// it cleanly). dataRate is encoded as: 0 = stay at 250kbps,
// 1 = RF24_1MBPS, 2 = RF24_2MBPS.
struct OtaBeginMessage {
  uint8_t  type;         // OTA_BEGIN
  uint32_t totalSize;    // bytes in firmware image (Update.begin gets this)
  uint16_t totalChunks;  // number of OTA_DATA frames the dongle plans to send
  uint8_t  dataRate;     // 0=250k, 1=1M, 2=2M
  uint32_t crc32;        // expected CRC32 of the entire image (end-to-end check)
} __attribute__((packed));

// dongle -> receiver: one slice of firmware. Followed by `len` raw payload
// bytes (where len = msgSize - sizeof(OtaDataMessage)). chunkIdx is
// monotonic-increasing across the transfer; receivers reject anything that
// isn't strictly the next slot to keep the OTA partition write order
// deterministic (Update.write() is append-only, no seek).
struct OtaDataMessage {
  uint8_t  type;       // OTA_DATA
  uint16_t chunkIdx;   // 0-based index of this chunk within the transfer
  // Followed by up to (32 - sizeof(this)) bytes of raw firmware data.
} __attribute__((packed));

struct OtaEndMessage {
  uint8_t type;        // OTA_END
} __attribute__((packed));

struct OtaAbortMessage {
  uint8_t type;        // OTA_ABORT
} __attribute__((packed));

// receiver -> dongle: fits in the same ACK FIFO as the normal status
// payload (see refreshAckPayload). The dongle picks the parser based on
// the leading type byte, so OTA mode and normal mode can interleave
// without a separate transport.
struct ReceiverOtaStatusMessage {
  uint8_t  type;             // RECEIVER_OTA_STATUS
  uint8_t  state;            // OtaState below
  uint16_t lastChunk;        // last chunkIdx successfully written
  uint32_t bytesReceived;    // running total of bytes accepted by Update.write
  uint8_t  errorCode;        // OtaError below; 0 = none
  uint8_t  nodeID;           // low byte; legacy offset preserved
  uint8_t  nodeIDHigh;       // v30 append-only high byte
} __attribute__((packed));

static_assert(sizeof(ReceiverOtaStatusMessage) == 11, "OTA status wire layout changed");

enum OtaState : uint8_t {
  OTA_STATE_IDLE     = 0,  // not in flash mode
  OTA_STATE_PREP_OK  = 1,  // OTA_BEGIN accepted, ready to receive chunks
  OTA_STATE_RUNNING  = 2,  // streaming chunks
  OTA_STATE_DONE     = 3,  // OTA_END accepted, will reboot
  OTA_STATE_ERROR    = 4   // aborted, see errorCode
};

enum OtaError : uint8_t {
  OTA_ERR_NONE             = 0,
  OTA_ERR_BEGIN_FAILED     = 1,  // Update.begin() rejected (e.g. no partition / oversize)
  OTA_ERR_WRITE_FAILED     = 2,  // Update.write() returned short
  OTA_ERR_OVERSIZE         = 3,  // chunk pushed bytesReceived past totalSize
  OTA_ERR_END_FAILED       = 4,  // Update.end(true) failed (CRC / signature)
  OTA_ERR_OOB_CHUNK        = 5,  // chunkIdx not the expected next slot
  OTA_ERR_HOST_ABORT       = 6,  // host sent OTA_ABORT
  OTA_ERR_BAD_BEGIN        = 7,  // OTA_BEGIN was malformed (bad size / rate)
  OTA_ERR_CRC              = 8   // end-to-end CRC32 mismatch (H1)
};

struct ManualFireMessage {
  uint8_t type;
  uint8_t position;
} __attribute__((packed));

struct ClockSyncMessage {
  uint8_t type;
  uint64_t timestamp;
} __attribute__((packed));

struct StartLoadMessage {
  uint8_t type;
  uint8_t numTargetsToFire;
  uint16_t showId;
} __attribute__((packed));

struct ShowLoadMessage {
  uint8_t type;
  uint32_t time_1;
  uint8_t position_1;
  uint32_t time_2;
  uint8_t position_2;
} __attribute__((packed));

#define SHOW_LOADN_MAX_CUES 6
// v37: an SX1280 frame carries up to 24 cues ((122 - 2) / 5).
#define SHOW_LOADN_MAX_CUES_BIG 24
struct ShowLoadNCue {
  uint32_t time;
  uint8_t position;
} __attribute__((packed));

struct ShowLoadNMessage {
  uint8_t type;
  uint8_t count;
  ShowLoadNCue cues[SHOW_LOADN_MAX_CUES];
} __attribute__((packed));

struct GenericMessage {
  uint8_t type;
} __attribute__((packed));

// T25: PLAY / PAUSE may carry the synchronized time they take effect at, so
// every receiver pauses and resumes at the same show instant whatever its
// delivery delay. The 1-byte form keeps the arrival-time behaviour.
struct GenericTimedMessage {
  uint8_t  type;
  uint64_t at;   // synchronized epoch ms
} __attribute__((packed));

// T27 broadcast control frame. Received on pipe 1 at broadcastAddress(),
// sent by the dongle without auto-ACK and repeated; `seq` is the same on
// every repeat of one command, so repeats are applied once.
#define BCAST_OP_STOP       1
#define BCAST_OP_PAUSE      2
#define BCAST_OP_PLAY       3
#define BCAST_OP_SHOW_START 4
struct BroadcastControlMessage {
  uint8_t  type;     // BCAST_CONTROL
  uint8_t  op;       // BCAST_OP_*
  uint8_t  seq;
  uint16_t showId;   // 0 = every receiver
  uint64_t at;       // pause time, resume time, or show start time
} __attribute__((packed));

struct ShowStartMessage {
  uint8_t type;
  uint64_t targetStartTime;
  uint8_t numTargetsToFire;
  uint16_t showId;
} __attribute__((packed));

// v38 beat sync flashes: once the show is running, flash the first 8 cue
// LEDs white `count` times, the first `firstBeatMs` after show start and
// then every `intervalMs` (show time, so pauses hold the schedule). Sent
// once per start alongside SHOW_START; firmware without it drops the
// unknown type.
struct BeatFlashMessage {
  uint8_t  type;         // BEAT_FLASH
  uint16_t showId;       // must match the loaded show
  uint32_t firstBeatMs;  // first flash, ms after show start
  uint16_t intervalMs;   // ms between flashes
  uint8_t  count;        // number of flashes; 0 clears
} __attribute__((packed));

static_assert(sizeof(BeatFlashMessage) == 10, "beat flash wire layout changed");

struct ReceiverStatusMessage {
  uint8_t type;
  uint8_t nodeID;            // low byte; legacy offset preserved
  uint8_t batteryLevel;
  uint16_t showState;
  // Was char ident[10] with ident[9] always '\0'. Idents are at most 8
  // characters, so the 10th byte now carries state flags (T12). An older
  // dongle reads the ident as a C string and stops at ident[8]'s NUL.
  char ident[9];             // NUL-terminated, max 8 characters
  uint8_t stateFlags;        // STATE_FLAG_*
  uint64_t cont64_0;
  uint64_t cont64_1;
  uint8_t nodeIDHigh;        // v30 append-only byte; payload is exactly 32 bytes
} __attribute__((packed));

#define STATE_FLAG_PLAYING 0x01
#define STATE_FLAG_PAUSED  0x02
// ReceiverConfigResponseMessage.reserved[3] capability bits.
#define RX_CAP_STATUS_FLAGS 0x01   // stateFlags in the status frame is valid
#define RX_CAP_TIMED_PAUSE  0x02   // honours GenericTimedMessage for PLAY / PAUSE
#define RX_CAP_RF_CONFIG    0x04   // reserved[4] = RF channel, reserved[5] = system ID
#define RX_CAP_RADIO_KIND   0x08   // reserved[6] = radio (0 nRF24, 1 SX1280)
#define RX_CAP_BIG_FRAMES   0x10   // SHOW_LOADN up to 24 cues, OTA_DATA2 / OTA_QUERY
#define RX_CAP_BEAT_FLASH   0x20   // v38: handles BEAT_FLASH (0x08 on main's nRF24 omni)
#define RX_CAP_RADIO_POWER  0x40   // v44: settable TX power / RX gain; reserved[2] / [7]

static_assert(sizeof(ReceiverStatusMessage) == 32, "receiver status must fit one nRF24 payload");

// dongle -> receiver: fetch config (and optionally set values). flags == 0
// is a no-op write, response-only fetch; bits in `flags` request specific
// per-field writes. New writable knobs add new flag bits and new field
// slots; the wire layout stays append-only so older firmware just ignores
// trailing bytes (msgSize-checked at dispatch time).
struct ReceiverConfigSetMessage {
  uint8_t  type;              // RECEIVER_CONFIG_QUERY
  uint8_t  flags;             // bit 0: SET_FIRE_DURATION (apply fire_duration_ms)
  uint16_t fire_duration_ms;  // applied when flags & CFG_FLAG_SET_FIRE_DURATION
} __attribute__((packed));

// v44: the same, plus radio power. Dongles send it only when a power flag is
// set, so older dongles' 4-byte queries still work.
struct ReceiverConfigSetMessageV44 {
  ReceiverConfigSetMessage base;
  int8_t   tx_power_dbm;      // CFG_FLAG_SET_TX_POWER: dBm at the chip (omni_radio_power.h)
  uint8_t  rx_gain;           // CFG_FLAG_SET_RX_GAIN: RX gain byte (omni_radio_power.h)
} __attribute__((packed));

// receiver -> dongle: piggybacks in the same ACK FIFO as RECEIVER_STATUS.
// The dongle parses on the leading type byte (RECEIVER_STATUS vs.
// RECEIVER_CONFIG_RESPONSE) and routes to the right ingestor. `reserved`
// is intentionally zero-padded for future fields without a wire bump.
struct ReceiverConfigResponseMessage {
  uint8_t  type;              // RECEIVER_CONFIG_RESPONSE
  uint8_t  nodeID;            // low byte; legacy offset preserved
  uint8_t  fwVersion;         // FW_VERSION
  uint8_t  boardVersion;      // Runtime boardVersion loaded from NVS
  uint8_t  numBoards;         // physical count, 0..12
  uint8_t  noBoardsDetected;  // 0 or 1
  uint8_t  cuesAvailable;     // 0 if noBoardsDetected, else NUM_BOARDS * 8
  uint16_t fireDurationMs;    // currently-effective fire pulse width (ms)
  uint8_t  reserved[8];       // reserved[0] = v30 nodeID high byte
                              // reserved[1] = v35 board type (BOARD_TYPE)
                              // reserved[2] = v44 TX power, int8 dBm at the chip
                              // reserved[3] = capability bits (RX_CAP_*)
                              // reserved[4] / [5] = RF channel / system ID
                              // reserved[6] = v37 radio (OmniRadioKind)
                              // reserved[7] = v44 RX gain byte
} __attribute__((packed));

// v37 OTA_DATA2 (SX1280): firmware bytes at an absolute offset. Sent in
// windows without a reply; the receiver applies a frame only when offset
// equals the bytes written so far, and the dongle reads progress from the
// OTA status reply to an OTA_QUERY.
struct OtaData2Message {
  uint8_t  type;      // OTA_DATA2
  uint32_t offset;
  // Followed by the data bytes.
} __attribute__((packed));

static_assert(sizeof(ReceiverConfigResponseMessage) == 17, "config response wire layout changed");

// Non-blocking show-time LED animation state machine. Declared near the top
// of the file so Arduino's auto-prototype generator sees the enum before it
// emits prototypes for functions that reference it.
enum AnimType { ANIM_NONE = 0, ANIM_PULSING_YELLOW, ANIM_FLASHING_PURPLE, ANIM_SMOOTH_WAVE, ANIM_SMOOTHER_SWEEP };
AnimType currentAnim = ANIM_NONE;
uint32_t animStartMs = 0;
uint32_t lastAnimStep = UINT32_MAX;

// ---------------------------------------------------------------------------
// OTA runtime state. Populated on OTA_BEGIN, consumed by OTA_DATA / OTA_END.
// Only PREP_OK/RUNNING/DONE are active flash-mode states. ERROR is just the
// last failure we report in logs/ACK payloads before returning to normal
// 250kbps polling.
// ---------------------------------------------------------------------------
uint8_t  otaState        = OTA_STATE_IDLE;
uint8_t  otaError        = OTA_ERR_NONE;
uint32_t otaTotalSize    = 0;
uint16_t otaTotalChunks  = 0;
uint16_t otaLastChunk    = 0xFFFF;     // 0xFFFF = no chunk yet
uint32_t otaBytesReceived = 0;
uint32_t otaCrc32Expected = 0;
// Running end-to-end CRC32 over the bytes we've actually written, held in
// its INTERNAL (pre-final-inversion) form. Finalized + compared against
// otaCrc32Expected in handleOtaEnd (H1). The host computes the expected
// value with Python binascii.crc32 (standard zlib/IEEE CRC-32), so the
// polynomial / init / final-XOR below must match it exactly.
uint32_t otaCrc32Running = 0xFFFFFFFF;
uint8_t  otaPendingDataRate = 0;       // applied after we ACK OTA_BEGIN
uint32_t otaStartedMs = 0;
uint32_t otaProgressMs = 0;

// Hold an accepted config or RDM reply through idle refreshes until the next
// unicast (normally the base's follow-up CLOCK_SYNC) or a radio reset.
bool configResponsePending = false;
// v47: RF trace, set with `TRACE <0|1|2>` on USB serial (RAM only; a
// reboot turns it off). Lines start with "TR " so a log viewer can pick
// them out of the rest of the serial output.
//   1: one `TR S` summary line a second, plus `TR D` on a disconnect.
//   2: also one `TR r` line per addressed frame and `TR b` per broadcast.
// rt = last reply type loaded, fifo = TX queue state at read time.
// A retained payload can be retransmitted. Only the base can report
// whether a particular exchange actually returned data (TR x ack=...).
uint8_t rfTraceLevel = 0;
struct RfTraceCounters {
  uint16_t rx, bcast, fifoEmpty, fifoFull, cfgLoads;
  uint16_t loads, loadFail, loadsSame, cfgHold, disconnects;
  uint32_t loopMaxUs, buildMaxUs, procMaxUs;
};
static RfTraceCounters rft;
static uint8_t rftReplyType = 0;
static uint32_t rftLastFrameMs = 0;
// Last RECEIVER_STATUS written to the ACK FIFO (refreshAckPayload).
ReceiverStatusMessage lastAckPayload;
bool lastAckPayloadValid = false;
// Only successfully appended bytes extend the inactivity window.
#define OTA_INACTIVITY_TIMEOUT_MS 30000UL
#define OTA_MAX_DURATION_MS (30UL * 60 * 1000)

RF24 radio;
// v37: which radio this board has (from omniSelectHardware()).
OmniRadioKind radioKind = OMNI_RADIO_NRF24;
bool isDmxReceiver() {
  return omniRole == OMNI_ROLE_DMX_RECEIVER;
}

bool isReceiverRole() {
  return omniRole == OMNI_ROLE_RECEIVER || isDmxReceiver();
}

static inline bool isSx() { return radioKind == OMNI_RADIO_SX1280; }
// v45 (T13) staged RF switch state; see serviceRfSwitch().
uint8_t  rfGen = 0;
uint8_t  rfPendingGen = RF_STAGE_CLEAR, rfPendingCh = 0, rfPendingProf = 0;
bool     rfSwitchScheduled = false;
uint32_t rfSwitchAtMs = 0;
bool     rfProbation = false;
uint32_t rfProbationStartMs = 0;
uint8_t  rfPrevCh = 0, rfPrevProf = 0;
uint8_t radioOverride = 0;     // NVS "radio": 0 auto, 1 nRF24, 2 SX1280
bool    radioProbeRan = false;
bool    radioProbeFound = false;
uint8_t sxProfile     = SX_PROFILE_DEFAULT;
int8_t  sxPowerDbm    = SX_PWR_DEFAULT_DBM;
int8_t  sxPowerCapDbm = SX_PWR_HARD_MAX_DBM;
// v44: nRF24 TX power (dBm at the chip, NRF_PWR_UNSET = board default) and
// the RX gain byte (RF_RXG_UNSET = the radio's default), as stored in NVS.
// See omni_radio_power.h.
int8_t  nrfPowerDbm   = NRF_PWR_UNSET;
uint8_t rfRxGainRaw   = RF_RXG_UNSET;

// Must match the dongle scheme. v10 fixed a long-standing bug where
// RECEIVER_BASE was bitwise-OR'd with NODE_ID instead of arithmetically
// added; that aliased every (even N, odd N+1) pair onto the same radio
// address. v10 receivers MUST be paired with v8+ dongle firmware -- a
// v10 receiver with NODE_ID=153 listens on 154, while a v9 receiver
// with NODE_ID=153 listens on 153. Mixing the two on the same fleet
// silently breaks polling.
// RF channel and system ID (T26). Stored in NVS (SETRF over USB serial) and
// loaded at boot; defaults reproduce the old compiled-in values. Must match
// the dongle, or the receiver is unreachable.
#define DEFAULT_RF_CHANNEL   85
#define DEFAULT_RF_SYSTEM_ID 0
uint8_t rfChannel = DEFAULT_RF_CHANNEL;
uint8_t rfSystemId = DEFAULT_RF_SYSTEM_ID;
#define MASTER_WRITE_BASE 0x0000000000ULL
#define RECEIVER_BASE     0x0000000001ULL

// H8: high-entropy address mask. MUST be identical to the dongle's
// RF_ADDR_ENTROPY_MASK (os4_dongle.ino) -- it scatters the otherwise
// near-all-zero address bytes to cut nRF24 false-match packet loss. This
// is a BREAKING RF change: a v24+ receiver only talks to a v20+ dongle.
#define RF_ADDR_ENTROPY_MASK 0xA3C5E1B400ULL

static inline uint64_t systemSalt() {
  return ((uint64_t)rfSystemId) << 32;
}
static inline uint64_t masterWriteAddress() {
  // MASTER_WRITE_BASE is 0 so `|` and `+` are equivalent; `|` is kept to
  // make the salt-merge intent explicit.
  return MASTER_WRITE_BASE | systemSalt();
}
// T27: shared address every receiver also listens on (pipe 1). Mixed-bit
// constant salted like the receiver addresses; its byte 4 (0x7E ^ sid)
// never equals a receiver address's (0xA3 ^ sid), so it can't collide.
#define BROADCAST_BASE 0x7EB14CD39AULL
static inline uint64_t broadcastAddress() {
  return BROADCAST_BASE ^ systemSalt();
}
static inline uint64_t receiverReadAddress() {
  // Arithmetic add (not OR) so each NODE_ID maps to a unique address; XOR
  // RF_ADDR_ENTROPY_MASK for H8 (applied identically on the dongle).
  return RF_ADDR_ENTROPY_MASK ^ (systemSalt() + RECEIVER_BASE + (uint64_t)NODE_ID);
}

// clockTxOffsetMs() (ms): empirical compensation for the time between
// the dongle stamping the timestamp and the receiver applying it. Tune by
// observing show-firing alignment between receivers.
// With the min-delay clock filter (T23) this is the MINIMUM path delay
// (stamp-to-apply on a first-attempt frame), not the average: ~1ms. Re-tune
// on the bench with two receivers on a scope.
// v53: on the SX1280 it follows the link profile (LoRa frames take ~9 ms on
// air); 1 ms on the nRF24 and FLRC as before.
static inline int64_t clockTxOffsetMs() { return isSx() ? omni_sx::clockPathMs() : 1; }

int64_t clock_offset = 0;
uint32_t targetTimes[257];
bool targetLoaded[257];
uint8_t expectedTargets = 0;
uint16_t currentShowId = 0;
bool loadComplete = false;
bool startReady = false;
uint64_t showStartTime = 0;
uint64_t showPauseTimeAcc = 0;

bool isPlaying = false;
bool isPaused = false;
uint64_t timePaused = 0;

uint64_t syncFlashStartTime = 0;
bool fireChanged = false;

ControlCues controlCues;
// Least time between output writes that only change control cues. Each write
// takes up to ~1.5ms, and a fire pulse must not wait for a run of them.
#define CTRL_WRITE_INTERVAL_US 4000UL
uint32_t lastOutputWriteUs = 0;

// Beat sync flash schedule (BEAT_FLASH). beatFlashCount == 0 = none.
#define BEAT_FLASH_LEDS  8
#define BEAT_FLASH_ON_MS 100
#define BEAT_FLASH_MIN_INTERVAL_MS 50
uint32_t COLOR_BEAT_FLASH = strip.Color(200, 200, 200);
uint8_t  beatFlashCount = 0;
uint32_t beatFlashFirstMs = 0;
uint16_t beatFlashIntervalMs = 0;
bool     beatFlashLit = false;

// (AnimType enum + state declared near the top of the file so Arduino's
// auto-prototype generator sees it. The boot-time animations testLEDStrip*
// are still blocking — that's fine, they only run once at power-up. The
// runtime ones used to block 1–2 seconds inside the radio loop; now they're
// frame-driven by updateNonBlockingAnim() which the main loop calls every
// iteration.)

void zeroTargets() {
  memset(targetTimes, 0, sizeof(targetTimes));
  memset(targetLoaded, 0, sizeof(targetLoaded));
  memset(targetFiring, 0, sizeof(targetFiring));
  memset(fireStartTime, 0, sizeof(fireStartTime));
  memset(targetFired, 0, sizeof(targetFired));
}

uint64_t getSynchronizedTime() {
  return ((uint64_t)millis()) + clock_offset;
}

void requestAnim(AnimType a) {
  currentAnim = a;
  animStartMs = millis();
  lastAnimStep = UINT32_MAX;
}

// Non-blocking animation tick. Returns true if it touched the strip this frame
// (caller already calls strip.show() at end if needed).
bool updateNonBlockingAnim() {
  if (currentAnim == ANIM_NONE) return false;
  uint32_t elapsed = millis() - animStartMs;
  // Skip identical strip transfers. All animation durations end on a step.
  uint32_t interval = currentAnim == ANIM_PULSING_YELLOW ? 10 :
                      currentAnim == ANIM_SMOOTHER_SWEEP ? 15 : 50;
  uint32_t frame = elapsed / interval;
  if (frame == lastAnimStep) return false;
  lastAnimStep = frame;

  switch (currentAnim) {
    case ANIM_PULSING_YELLOW: {
      // Three pulses, ~200ms each (in/out together = 200ms), total 600ms.
      const uint32_t TOTAL = 600;
      if (elapsed >= TOTAL) { strip.clear(); strip.show(); currentAnim = ANIM_NONE; return true; }
      uint32_t cyc = elapsed % 200;
      uint8_t b = (cyc < 100) ? (uint8_t)((cyc * 255) / 100) : (uint8_t)(((200 - cyc) * 255) / 100);
      for (int i = 0; i < NUM_LEDS; i++) strip.setPixelColor(i, strip.Color(b, b, 0));
      strip.show();
      return true;
    }
    case ANIM_FLASHING_PURPLE: {
      // 1 second of 50ms-on / 50ms-off purple.
      const uint32_t TOTAL = 1000;
      if (elapsed >= TOTAL) { strip.clear(); strip.show(); currentAnim = ANIM_NONE; return true; }
      bool on = ((elapsed / 50) % 2) == 0;
      uint32_t color = on ? strip.Color(128, 0, 128) : 0;
      for (int i = 0; i < NUM_LEDS; i++) strip.setPixelColor(i, color);
      strip.show();
      return true;
    }
    case ANIM_SMOOTH_WAVE: {
      // Sky-blue wave sweep. 50ms per "centerLed" step. NUM_LEDS + 2*GRADIENT_STEPS steps.
      const int GRADIENT_STEPS = 5;
      const uint32_t STEP_MS = 50;
      int totalSteps = NUM_LEDS + 2 * GRADIENT_STEPS;
      uint32_t step = elapsed / STEP_MS;
      if ((int)step >= totalSteps) { strip.clear(); strip.show(); currentAnim = ANIM_NONE; return true; }
      int centerLed = -GRADIENT_STEPS + (int)step;
      strip.clear();
      uint32_t skyBlue = strip.Color(0, 100, 255);
      if (centerLed >= 0 && centerLed < NUM_LEDS) strip.setPixelColor(centerLed, skyBlue);
      for (int i = 1; i <= GRADIENT_STEPS; i++) {
        int li = centerLed - i;
        if (li >= 0 && li < NUM_LEDS) {
          uint8_t br = 255 * (GRADIENT_STEPS - i) / GRADIENT_STEPS;
          strip.setPixelColor(li, strip.Color(0, (100 * br) / 255, br));
        }
        int ri = centerLed + i;
        if (ri >= 0 && ri < NUM_LEDS) {
          uint8_t br = 255 * (GRADIENT_STEPS - i) / GRADIENT_STEPS;
          strip.setPixelColor(ri, strip.Color(0, (100 * br) / 255, br));
        }
      }
      strip.show();
      return true;
    }
    case ANIM_SMOOTHER_SWEEP: {
      // Two sweeps (green then blue), 15ms per step, NUM_LEDS+TAIL steps each.
      const int TAIL = 4;
      const uint32_t STEP_MS = 15;
      int stepsPerSweep = NUM_LEDS + TAIL;
      uint32_t step = elapsed / STEP_MS;
      if ((int)step >= stepsPerSweep * 2) { strip.clear(); strip.show(); currentAnim = ANIM_NONE; return true; }
      bool secondHalf = (int)step >= stepsPerSweep;
      int local = secondHalf ? ((int)step - stepsPerSweep) : (int)step;
      int head = -TAIL + local;
      strip.clear();
      for (int t = 0; t <= TAIL; t++) {
        int li = head - t;
        if (li >= 0 && li < NUM_LEDS) {
          uint8_t br = 255 * (TAIL - t) / TAIL;
          if (secondHalf) strip.setPixelColor(li, strip.Color(0, 0, (210 * br) / 255));
          else            strip.setPixelColor(li, strip.Color(0, (210 * br) / 255, 0));
        }
      }
      strip.show();
      return true;
    }
    default: currentAnim = ANIM_NONE; return false;
  }
}

void handleManualFire(ManualFireMessage* msg) {
  DBG_PRINT("Manual Fire: position ");
  DBG_PRINTLN(msg->position);
  if (controlCues.uses(msg->position) || controlCues.active(msg->position)) return;
  fireTarget(msg->position);
}

// Min-delay clock filter (T23). Each sync gives a candidate offset
// cand = masterTimestamp - localMillis; the true offset is cand + pathDelay,
// and delay (a frame that got through on an auto-retry, loop latency) only
// ever makes a candidate smaller. So the LARGEST recent candidate is the one
// with the least delay. clock_offset = max(candidates younger than
// SYNC_MAX_AGE_MS) + clockTxOffsetMs(). Relative crystal drift is
// ~1ms over the 20s window, so don't lengthen it.
#define SYNC_WIN 8
#define SYNC_MAX_AGE_MS 20000UL
// A candidate this far from the current best (either way) means the master
// clock was re-set: start over from it.
#define SYNC_STEP_RESET_MS 50
int64_t  syncCand[SYNC_WIN];
uint32_t syncCandAtMs[SYNC_WIN];
uint8_t  syncCandCount = 0;
uint8_t  syncCandNext = 0;
int16_t  syncEpoch = -1;   // last ClockSyncMessage epoch byte seen; -1 = none

bool bestSyncCandidate(uint32_t nowMs, int64_t* best) {
  bool have = false;
  for (uint8_t i = 0; i < syncCandCount; i++) {
    if (nowMs - syncCandAtMs[i] > SYNC_MAX_AGE_MS) continue;
    if (!have || syncCand[i] > *best) { *best = syncCand[i]; have = true; }
  }
  return have;
}

// rxMs is when the frame arrived (the SX1280 radio task stamps it at RX
// done, before the main loop gets to it).
void handleClockSync(ClockSyncMessage* msg, uint8_t msgSize, uint32_t rxMs) {
  uint32_t nowMs = rxMs;
  int64_t cand = (int64_t)msg->timestamp - (int64_t)nowMs;
  // Dongles with the epoch byte bump it on every msync, so a host clock
  // step clears the window at once instead of after up to 20s. A legacy
  // 9-byte frame has no epoch.
  if (msgSize >= sizeof(ClockSyncMessage) + 1) {
    uint8_t epoch = ((const uint8_t*)msg)[sizeof(ClockSyncMessage)];
    if (syncEpoch >= 0 && epoch != (uint8_t)syncEpoch) syncCandCount = 0;
    syncEpoch = epoch;
  }
  int64_t best;
  if (bestSyncCandidate(nowMs, &best) &&
      (cand - best > SYNC_STEP_RESET_MS || best - cand > SYNC_STEP_RESET_MS)) {
    syncCandCount = 0;
  }
  if (syncCandCount == 0) syncCandNext = 0;
  syncCand[syncCandNext] = cand;
  syncCandAtMs[syncCandNext] = nowMs;
  syncCandNext = (syncCandNext + 1) % SYNC_WIN;
  if (syncCandCount < SYNC_WIN) syncCandCount++;
  if (!bestSyncCandidate(nowMs, &best)) best = cand;
  clock_offset = best + clockTxOffsetMs();
}

void handleStartLoad(StartLoadMessage* msg) {
  resetSystem();
  expectedTargets = msg->numTargetsToFire;
  currentShowId = msg->showId;
  zeroTargets();
  DBG_PRINT("Begin show load: show ");
  DBG_PRINT(currentShowId);
  DBG_PRINT(", expecting ");
  DBG_PRINT(expectedTargets);
  DBG_PRINTLN(" targets.");
}

// NUM_BOARDS includes a storage fallback when detection finds no hardware.
bool validPosition(uint8_t position) {
  return !noBoardsDetected && position < sizeof(targetFiring) / sizeof(targetFiring[0])
      && position < NUM_BOARDS * 8;
}

void loadOneCue(uint32_t time, uint8_t position) {
  if (!validPosition(position)) {
    DBG_PRINTLN("LOAD ERR: TARGET EXCEEDS AVAILABLE.");
    return;
  }
  if (time == 0 || controlCues.uses(position) || controlCues.active(position)) return;
  targetTimes[position] = time;
  targetLoaded[position] = true;
}

void recheckLoadComplete() {
  uint8_t cnt = 0;
  for (uint8_t i = 0; i < 128; i++) if (targetLoaded[i]) cnt++;
  if ((expectedTargets || controlCues.hasEvents()) && cnt >= expectedTargets && controlCues.ready()) {
    if (!loadComplete) DBG_PRINTLN("Show load complete.");
    loadComplete = true;
  }
}

void handleShowLoad(ShowLoadMessage* msg) {
  loadOneCue(msg->time_1, msg->position_1);
  loadOneCue(msg->time_2, msg->position_2);
  recheckLoadComplete();
}

void handleShowLoadN(ShowLoadNMessage* msg, uint8_t msgSize) {
  uint8_t count = msg->count;
  // v37: an SX1280 frame can carry more than the nRF24's 6 cues.
  uint8_t maxCues = isSx() ? SHOW_LOADN_MAX_CUES_BIG : SHOW_LOADN_MAX_CUES;
  if (!count || count > maxCues) return;
  // Each cue is sizeof(ShowLoadNCue); the wire size is 2 + count*sizeof(cue).
  uint16_t expected = 2 + (uint16_t)count * sizeof(ShowLoadNCue);
  if (msgSize < expected) {
    DBG_PRINTLN("ShowLoadN: short payload");
    return;
  }
  const ShowLoadNCue* cues = (const ShowLoadNCue*)((const uint8_t*)msg + 2);
  for (uint8_t i = 0; i < count; i++) {
    loadOneCue(cues[i].time, cues[i].position);
  }
  recheckLoadComplete();
}

// Where the show is, playing or paused. False before it starts or without one.
bool showPosition(uint64_t* showMs) {
  if (showStartTime == 0 || !(isPlaying || isPaused)) return false;
  uint64_t now = isPaused ? timePaused : getSynchronizedTime();
  if (now < showPauseTimeAcc) return false;
  now -= showPauseTimeAcc;
  if (now < showStartTime) return false;
  *showMs = now - showStartTime;
  return true;
}

uint8_t positionCount() { return noBoardsDetected ? 0 : NUM_BOARDS * 8; }

// Work out which control outputs should be on now. writeControlCues() or the
// next refreshFiring() puts them on the pins.
void updateControlCues() {
  // A timed PLAY can arrive before its resume time, which leaves show time
  // behind the pause point until then. Nothing that ran before the pause may
  // run again.
  static uint64_t resumeFromMs = 0;
  uint64_t showMs = 0;
  bool inShow = showPosition(&showMs);
  if (!inShow) resumeFromMs = 0;
  else if (isPaused) resumeFromMs = showMs;
  else if (showMs >= resumeFromMs) resumeFromMs = 0;
  controlCues.update(millis(), inShow && isPlaying && resumeFromMs == 0, showMs);
}

void writeControlCues() {
  if (controlCues.changed() && micros() - lastOutputWriteUs >= CTRL_WRITE_INTERVAL_US) refreshFiring();
}

void handleCtrlLoad(const uint8_t* buf, uint8_t msgSize) {
  if (msgSize < 2) return;
  if (buf[1] == CTRL_LOAD_BEGIN) {
    const CtrlLoadBegin* m = (const CtrlLoadBegin*)buf;
    if (msgSize != sizeof(CtrlLoadBegin) || m->numEvents == 0) return;
    resetSystem();
    expectedTargets = m->numCues;
    currentShowId = m->showId;
    controlCues.begin(m->numEvents, m->crc32);
  } else if (buf[1] == CTRL_LOAD_DATA) {
    controlCues.addData(buf, msgSize, targetLoaded, positionCount());
    recheckLoadComplete();
  }
}

void handleCtrlSet(const CtrlSet* msg) {
  uint64_t showMs = 0;
  bool inShow = showPosition(&showMs);
  if (msg->onMs && msg->position < positionCount() && targetFiring[msg->position]) return;
  controlCues.set(msg, millis(), inShow, showMs, targetLoaded, positionCount());
  updateControlCues();   // so the status that answers this is current
}

// T27: apply a broadcast control frame with the same state changes as the
// unicast handlers (T01 guards, T25 timestamps). No ACK payload work: no
// ACK is sent for these frames.
uint8_t lastBroadcastSeq = 0;
bool    haveBroadcastSeq = false;
// A repeat is the same seq inside this window. Past it the seq is taken as a
// new command: the dongle's counter restarts on reboot and wraps at 256, and
// without the window a STOP that reused the last seq was dropped (T1).
#define BCAST_DEDUP_WINDOW_MS 2000UL
uint32_t lastBroadcastMs = 0;

void handleBroadcast(const uint8_t* buf, uint8_t msgSize) {
  if (msgSize < sizeof(BroadcastControlMessage)) return;
  const BroadcastControlMessage* m = (const BroadcastControlMessage*)buf;
  uint32_t nowMs = millis();
  if (haveBroadcastSeq && m->seq == lastBroadcastSeq &&
      nowMs - lastBroadcastMs < BCAST_DEDUP_WINDOW_MS) {
    lastBroadcastMs = nowMs;   // a repeat; the burst is still going
    return;
  }
  lastBroadcastSeq = m->seq;
  lastBroadcastMs = nowMs;
  haveBroadcastSeq = true;
  if (m->showId != 0 && m->showId != currentShowId) return;
  GenericTimedMessage g;
  g.at = m->at;
  switch (m->op) {
    case BCAST_OP_STOP:  g.type = GENERIC_STOP;  handleGeneric((GenericMessage*)&g, sizeof(g)); break;
    case BCAST_OP_PAUSE: g.type = GENERIC_PAUSE; handleGeneric((GenericMessage*)&g, sizeof(g)); break;
    case BCAST_OP_PLAY:  g.type = GENERIC_PLAY;  handleGeneric((GenericMessage*)&g, sizeof(g)); break;
    case BCAST_OP_SHOW_START: {
      ShowStartMessage s;
      s.type = SHOW_START;
      s.targetStartTime = m->at;
      s.numTargetsToFire = 0;
      s.showId = m->showId;
      handleShowStart(&s);
      break;
    }
    default:
      break;
  }
}

void handleBeatFlash(BeatFlashMessage* msg) {
  // Only for the show this receiver holds; the schedule is relative to its
  // SHOW_START, which may arrive before or after this frame.
  if (msg->showId != currentShowId || currentShowId == 0) {
    DBG_PRINTLN("Beat flash rejected: show mismatch.");
    return;
  }
  if (msg->count > 0 && msg->intervalMs < BEAT_FLASH_MIN_INTERVAL_MS) {
    DBG_PRINTLN("Beat flash rejected: interval too short.");
    return;
  }
  beatFlashCount = msg->count;
  beatFlashFirstMs = msg->firstBeatMs;
  beatFlashIntervalMs = msg->intervalMs;
  DBG_PRINT("Beat flash: ");
  DBG_PRINT(beatFlashCount);
  DBG_PRINT(" x ");
  DBG_PRINT(beatFlashIntervalMs);
  DBG_PRINT("ms from +");
  DBG_PRINTLN(beatFlashFirstMs);
}

// Whether a beat flash should be showing right now. Uses the same show
// clock as runPlayLoop (synchronized time minus pauses), so the flashes
// land where a cue placed on that beat would fire. Clears the schedule once
// the last flash is over.
bool beatFlashDue() {
  if (beatFlashCount == 0 || beatFlashIntervalMs == 0) return false;
  if (!isPlaying || isPaused || showStartTime == 0) return false;
  uint64_t now = getSynchronizedTime() - showPauseTimeAcc;
  uint64_t firstAt = showStartTime + beatFlashFirstMs;
  if (now < firstAt) return false;
  uint64_t since = now - firstAt;
  uint64_t beat = since / beatFlashIntervalMs;
  uint32_t onMs = BEAT_FLASH_ON_MS;
  if (onMs > beatFlashIntervalMs / 2U) onMs = beatFlashIntervalMs / 2U;
  if (beat >= beatFlashCount) {
    beatFlashCount = 0;   // done
    return false;
  }
  return (since % beatFlashIntervalMs) < onMs;
}

// Paint / clear the flash on the first 8 cue LEDs. Only touches the strip on
// an on/off edge; a cue that is firing keeps its own colour. While lit,
// handleInputMode leaves the strip alone; on the falling edge the normal
// continuity view is repainted at once.
void serviceBeatFlash() {
  bool due = beatFlashDue();
  if (due == beatFlashLit) return;
  beatFlashLit = due;
  if (due) {
    currentAnim = ANIM_NONE;   // the flash wins over a decorative animation
    int n = NUM_LEDS < BEAT_FLASH_LEDS ? NUM_LEDS : BEAT_FLASH_LEDS;
    for (int i = 0; i < n; i++) {
      if (!targetFiring[i]) strip.setPixelColor(i, COLOR_BEAT_FLASH);
    }
    strip.show();
  } else {
    handleInputMode();
    lastInputModeRunTime = millis();
  }
}

void handleShowStart(ShowStartMessage* msg) {
  if (isDmxReceiver()) omni_dmx::cancelRdm();
  if (msg->showId == currentShowId && loadComplete) {
    if (isDmxReceiver() && showStartTime != msg->targetStartTime) {
      showPauseTimeAcc = 0;
      if (isPaused) timePaused = getSynchronizedTime();
    }
    startReady = true;
    showStartTime = msg->targetStartTime;
    DBG_PRINT("Show Start confirmed. start=");
    DBG_PRINTLN((uint32_t)showStartTime);
  } else {
    DBG_PRINTLN("Show Start rejected.");
  }
}

// A new DMX load disarms the old timeline without changing the published
// levels. Keep its status and the legacy control/OTA gates in sync.
void syncDmxShow(bool disarm) {
  if (disarm) {
    isPlaying = isPaused = startReady = false;
    timePaused = showPauseTimeAcc = showStartTime = 0;
  }
  currentShowId = omni_dmx::showId();
  loadComplete = omni_dmx::loaded();
}

void runDmxLoop() {
  uint64_t base = isPaused ? timePaused : getSynchronizedTime();
  omni_dmx::tick(base < showPauseTimeAcc ? 0 : base - showPauseTimeAcc,
                 showStartTime, isPlaying, isPaused);
  if (loadComplete && !omni_dmx::loaded()) syncDmxShow(true); // natural end
}

// Return the receiver to a fully idle state. START_LOAD, GENERIC_RESET and
// RESET_DVC all come through here, so a receiver that missed a STOP cannot
// carry isPlaying (or an old pause offset) into the next show.
void resetSystem() {
  if (isDmxReceiver()) {
    omni_dmx::reset();
    syncDmxShow(true);
    return;
  }
  isPlaying = false;
  isPaused = false;
  timePaused = 0;
  showPauseTimeAcc = 0;
  expectedTargets = 0;
  currentShowId = 0;
  loadComplete = false;
  startReady = false;
  showStartTime = 0;
  beatFlashCount = 0;
  zeroTargets();
  controlCues.reset();
  refreshFiring();   // targetFiring[] is now all false: de-energise every output
}

void fireTarget(uint8_t target_pos) {
  if (!validPosition(target_pos)) return;
  targetFiring[target_pos] = true;
  fireStartTime[target_pos] = millis();
  refreshFiring();
}

void handleGeneric(GenericMessage* msg, uint8_t msgSize) {
  // Timestamped PLAY / PAUSE (T25); 0 or a short frame = "now".
  uint64_t at = 0;
  if (msgSize >= sizeof(GenericTimedMessage)) at = ((GenericTimedMessage*)msg)->at;
  switch (msg->type) {
    case GENERIC_PLAY:
      if (isPlaying) { DBG_PRINTLN("dup play"); break; }
      // Both initial PLAY and resume require a still-valid SHOW_START.
      if (!startReady || showStartTime == 0) { DBG_PRINTLN("play ignored: not armed"); break; }
      isPlaying = true;
      if (isPaused) {
        // Resume at `at` when given. If it is still in the future the
        // adjusted show time stays before the pause point until then, and
        // those cues have already fired, so nothing more is needed.
        uint64_t resumeAt = at ? at : getSynchronizedTime();
        if (resumeAt > timePaused) showPauseTimeAcc += resumeAt - timePaused;
        timePaused = 0;
      }
      isPaused = false;
      break;
    case GENERIC_STOP:
      if (isDmxReceiver()) {
        omni_dmx::stop();
        syncDmxShow(true);
        break;
      }
      isPlaying = false;
      isPaused = false;
      timePaused = 0;
      startReady = false;
      showStartTime = 0;
      showPauseTimeAcc = 0;
      beatFlashCount = 0;
      // v53: end pulses already running instead of letting them time out.
      memset(targetFiring, 0, sizeof(targetFiring));
      fireChanged = false;
      controlCues.stop();
      refreshFiring();
      break;
    case GENERIC_RESET:
      resetSystem();
      break;
    case GENERIC_PAUSE:
      // A duplicate PAUSE must not move the pause point later.
      if (!isPlaying || isPaused || !startReady || showStartTime == 0) break;
      isPlaying = false;
      isPaused = true;
      timePaused = at ? at : getSynchronizedTime();
      break;
    default:
      DBG_PRINTLN("Unknown Generic Cmd");
      break;
  }
}

// Calculate battery level (returns 5-253).
//
// H7: this math assumes a 13-bit ADC (raw 0..8191). setup() now pins that
// with analogReadResolution(13) so it no longer silently depends on the
// arduino-esp32 core default (12-bit on most cores -> raw maxes at 4095,
// which would clamp every reading below the empty floor and report a flat
// minimum battery). `bval` is the raw reading halved in software; the
// BATT_EMPTY_BVAL/BATT_FULL_BVAL thresholds correspond to the empty/full pack
// voltages through the on-board resistor divider (tune against a multimeter if
// the divider changes).
//
// H9: empty point recalibrated. The old empty reference (~2320/2350) sat below
// the pack's real cutoff, so a dead pack still read ~raw 60 -- which the host
// (floor(raw/256*100)) showed as ~23% instead of empty. Field-measuring a flat
// pack put the true empty at bval ~= 2685, so empty is moved there and the
// linear region [BATT_EMPTY_BVAL, BATT_FULL_BVAL] is remapped onto the same
// [5, 253] output byte (raw 5 -> host ~0%, raw 253 -> host ~99%). 5 stays the
// floor because getBatteryColorRGB() does `batteryLevel - 5` and would
// underflow below it.
uint8_t calculateLegacyBatteryLevelFromRaw(int rawAnalogValue) {
  const int BATT_EMPTY_BVAL = 2685;
  const int BATT_FULL_BVAL  = 3700;
  int bval = rawAnalogValue / 2;
  if (bval > BATT_FULL_BVAL)       return 253;
  else if (bval < BATT_EMPTY_BVAL) return 5;
  else return (uint8_t)(5 + ((uint32_t)(bval - BATT_EMPTY_BVAL) * 248) /
                            (BATT_FULL_BVAL - BATT_EMPTY_BVAL));
}

uint8_t calculateV10BatteryLevelFromRaw(int rawAnalogValue) {
  // Measured board-v10 divider calibration, ADC counts -> pack millivolts:
  //   2000=5.0V, 2200=5.5V, 2390=6.0V, 2770=6.9V,
  //   3200=8.0V, 3390=8.5V.
  static const uint16_t adcPoints[] = { 2000, 2200, 2390, 2770, 3200, 3390 };
  static const uint16_t millivoltPoints[] = { 5000, 5500, 6000, 6900, 8000, 8500 };
  const uint8_t pointCount = sizeof(adcPoints) / sizeof(adcPoints[0]);

  if (rawAnalogValue <= adcPoints[0]) return 5;
  if (rawAnalogValue >= adcPoints[pointCount - 1]) return 253;

  uint16_t packMillivolts = millivoltPoints[0];
  for (uint8_t i = 1; i < pointCount; i++) {
    if (rawAnalogValue <= adcPoints[i]) {
      uint16_t adcOffset = (uint16_t)(rawAnalogValue - adcPoints[i - 1]);
      uint16_t adcSpan = adcPoints[i] - adcPoints[i - 1];
      uint16_t millivoltSpan = millivoltPoints[i] - millivoltPoints[i - 1];
      packMillivolts = millivoltPoints[i - 1] +
          ((uint32_t)adcOffset * millivoltSpan) / adcSpan;
      break;
    }
  }

  return (uint8_t)(5 + ((uint32_t)(packMillivolts - 5000) * 248U) / 3500U);
}

uint8_t calculateBatteryLevelFromRaw(int rawAnalogValue) {
  if (boardVersion >= 10) {
    return calculateV10BatteryLevelFromRaw(rawAnalogValue);
  }
  return calculateLegacyBatteryLevelFromRaw(rawAnalogValue);
}

// Battery level is sampled every BATT_SAMPLE_INTERVAL_MS (4 readings
// averaged) and cached (T24); it was an ADC read on every loop pass and in
// every status build.
#define BATT_SAMPLE_INTERVAL_MS 500
#define BATT_SAMPLE_COUNT 4
uint8_t  cachedBatteryLevel = 0;
bool     batteryLevelValid = false;
uint32_t lastBatterySampleMs = 0;

uint8_t calculateBatteryLevel() {
  uint32_t nowMs = millis();
  if (!batteryLevelValid || nowMs - lastBatterySampleMs >= BATT_SAMPLE_INTERVAL_MS) {
    int32_t sum = 0;
    for (uint8_t i = 0; i < BATT_SAMPLE_COUNT; i++) sum += analogRead(BATT_VOLTAGE_PIN);
    cachedBatteryLevel = calculateBatteryLevelFromRaw((int)(sum / BATT_SAMPLE_COUNT));
    batteryLevelValid = true;
    lastBatterySampleMs = nowMs;
  }
  return cachedBatteryLevel;
}

void getBatteryColorRGB(uint8_t batteryLevel, uint8_t *r, uint8_t *g, uint8_t *b) {
  uint16_t level = batteryLevel - 5;
  if (level < 124) {
    *r = 255;
    *g = (level * 255) / 124;
    *b = 0;
  } else {
    *r = 255 - ((level - 124) * 255) / 124;
    *g = 255;
    *b = 0;
  }
}

// ---------------------------------------------------------------------------
// OTA helpers.
// ---------------------------------------------------------------------------

// Forward declarations so the inter-OTA-helper call graph compiles in any
// order Arduino's auto-prototype generator picks. (The serviceOtaLoopIteration
// driver calls back into updateOtaStatusLEDs which is defined further down.)
void updateOtaStatusLEDs();
void serviceOtaLoopIteration();

// ---------------------------------------------------------------------------
// v37 radio glue: every place the receiver touches the radio goes through
// these, so the protocol code is the same for the nRF24 and the SX1280.
// ---------------------------------------------------------------------------
// The nRF24 retains the current ACK for duplicates until a new request
// arrives (nRF24L01+ spec, figs. 21, 23). Append one reply per request.
// Flushing here can destroy the ACK still on the air at 250 kbps.
bool radioLoadReply(const void* buf, uint8_t len) {
  if (isSx()) {
    omni_sx::setReply(buf, len);
  } else if (!radio.writeAckPayload(0, buf, len)) {
    rft.loadFail++;
    return false;
  }
  rft.loads++;
  rftReplyType = len ? ((const uint8_t*)buf)[0] : 0;
  if (rftReplyType == RECEIVER_CONFIG_RESPONSE) rft.cfgLoads++;
  return true;
}

// Next inbound frame, if any. *bcast: it came to the broadcast address (no
// reply was sent); *rxMs: millis() when it arrived.
bool radioNextFrame(uint8_t* buf, uint8_t cap, uint8_t* len, bool* bcast, uint32_t* rxMs) {
  if (isSx()) {
    static omni_sx::RxFrame fr;   // 128 B, kept off the loop stack
    if (!omni_sx::pop(fr)) return false;
    uint8_t n = fr.len > cap ? cap : fr.len;
    memcpy(buf, fr.data, n);
    *len = n;
    *bcast = fr.broadcast;
    *rxMs = fr.rxMs;
    return true;
  }
  uint8_t pipe = 0;
  if (!radio.available(&pipe)) return false;
  uint8_t n = radio.getDynamicPayloadSize();
  if (n == 0 || n > 32 || n > cap) {
    // Corrupted dynamic payload size -- flush and bail.
    radio.flush_rx();
    return false;
  }
  radio.read(buf, n);
  *len = n;
  *bcast = (pipe == 1);
  *rxMs = millis();
  return true;
}

// Re-arm reception after a disconnect.
void radioRearm() {
  if (isSx()) { omni_sx::rearm(); return; }
  radio.flush_tx();
  radio.flush_rx();
  radio.openReadingPipe(0, receiverReadAddress());
  radio.openReadingPipe(1, broadcastAddress());
  radio.startListening();
}

rf24_datarate_e otaWireRate(uint8_t b);
// OTA data-rate hop (nRF24 only; the SX1280 link keeps its profile).
void radioSetOtaRate(uint8_t wireRate) {
  if (isSx()) return;
  radio.setDataRate(otaWireRate(wireRate));
}
void radioNormalRate() {
  if (isSx()) return;
  radio.setDataRate(RF24_250KBPS);
}

// Largest inbound frame either radio delivers.
#define RX_FRAME_CAP SX_MAX_PAYLOAD

// Map a wire dataRate byte to the RF24 enum. 0 / unknown -> 250kbps so a
// malformed OTA_BEGIN can't push the radio into a state we can't recover
// from over the air.
rf24_datarate_e otaWireRate(uint8_t b) {
  if (b == 1) return RF24_1MBPS;
  if (b == 2) return RF24_2MBPS;
  return RF24_250KBPS;
}

// Incremental zlib/IEEE CRC-32 (reflected, poly 0xEDB88320). `crc` is the
// running INTERNAL state (NOT yet final-inverted); seed with 0xFFFFFFFF and
// XOR the result with 0xFFFFFFFF once at the end to get the value that
// matches Python's binascii.crc32 (H1). Bitwise (no table) keeps flash
// small; at OTA's stop-and-wait cadence the RF round-trip dominates, so the
// per-byte cost here is negligible.
uint32_t otaCrc32Update(uint32_t crc, const uint8_t* data, size_t len) {
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (uint8_t b = 0; b < 8; b++) {
      uint32_t mask = (crc & 1u) ? 0xEDB88320u : 0u;
      crc = (crc >> 1) ^ mask;
    }
  }
  return crc;
}

bool otaIsActive() {
  return otaState == OTA_STATE_PREP_OK
      || otaState == OTA_STATE_RUNNING
      || otaState == OTA_STATE_DONE;
}

// Build the OTA-mode ACK payload. Same FIFO slot as buildStatus(), but
// with a different leading type byte so the dongle's status parser can
// dispatch on it. We deliberately do not include any of the normal
// telemetry here; the dongle is operator-pinned to this receiver during
// OTA and only cares about transfer progress.
void buildOtaStatus(ReceiverOtaStatusMessage* msg) {
  msg->type          = RECEIVER_OTA_STATUS;
  msg->state         = otaState;
  msg->lastChunk     = otaLastChunk;
  msg->bytesReceived = otaBytesReceived;
  msg->errorCode     = otaError;
  msg->nodeID        = (uint8_t)(NODE_ID & 0xFF);
  msg->nodeIDHigh    = (uint8_t)(NODE_ID >> 8);
}

// Append the new progress once per request. If additional chunks have
// already arrived while writing flash, queue only the latest progress.
void refreshOtaAckPayload() {
  lastAckPayloadValid = false;
  uint8_t pipe;
  if (!isSx() && otaState == OTA_STATE_RUNNING && radio.available(&pipe) && pipe == 0) return;
  ReceiverOtaStatusMessage msg;
  buildOtaStatus(&msg);
  radioLoadReply(&msg, sizeof(msg));
  lastAckPayloadRefresh = millis();
}

// Tear down OTA state on either explicit OTA_ABORT or a local error. We
// switch the radio back to 250kbps so the receiver re-joins the normal
// fleet polling without needing a reboot. Update.abort() rolls back the
// in-progress write so the OTA partition stays in a known state.
// The caller queues the error once, just like a successful response.
void otaTeardown(uint8_t err) {
  // Log BEFORE we tear down so the operator can see WHY a transfer
  // suddenly stopped working from the receiver's side. The dongle has
  // no visibility into receiver-side errors -- by the time it sees
  // no_rf_ack, the receiver has already hopped back to 250kbps and
  // the dongle is stranded.
  OTA_LOG(F("[OTA] teardown err="));
  OTA_LOG(err);
  OTA_LOG(F(" state="));
  OTA_LOG(otaState);
  OTA_LOG(F(" lastChunk="));
  OTA_LOG(otaLastChunk);
  OTA_LOG(F(" bytes="));
  OTA_LOGLN(otaBytesReceived);

  if (otaState == OTA_STATE_RUNNING || otaState == OTA_STATE_PREP_OK) {
    Update.abort();
  }
  // Do not leave the receiver parked in OTA_STATE_ERROR. The main loop gates
  // normal show/radio handling on "active OTA", and if ERROR remains active
  // the unit never rejoins normal fleet polling. Preserve otaError for logs /
  // the next ACK payload, but return to IDLE immediately.
  otaState = OTA_STATE_IDLE;
  otaError = err;
  // Restore the standard data rate. The dongle does the same on its
  // side after timing out / aborting, so the channel is symmetric again.
  radioNormalRate();
}

// OTA_BEGIN: configure Update for `totalSize` bytes and ready the receiver
// to ingest chunks. We DO NOT switch the radio data rate here -- the ACK
// for this very command still has to ride the previous rate so the dongle
// hears it. Caller (the dispatch loop) hops the rate after refreshing the
// ACK payload.
void handleOtaBegin(OtaBeginMessage* msg) {
  // Reject blatantly bad inputs early. Update.begin() will catch oversize
  // separately, but a totalSize=0 or totalChunks=0 means the host wire
  // protocol is wrong and there's nothing to do.
  if (msg->totalSize == 0 || msg->totalChunks == 0) {
    otaTeardown(OTA_ERR_BAD_BEGIN);
    return;
  }
  // BEGIN is repeated during rate negotiation. Never reset a transfer or
  // extend its deadline on a retry. A different image requires ABORT first.
  if (otaIsActive()) {
    if (otaState == OTA_STATE_PREP_OK && otaTotalSize == msg->totalSize &&
        otaTotalChunks == msg->totalChunks && otaCrc32Expected == msg->crc32) {
      otaPendingDataRate = msg->dataRate;
    }
    return;
  }
  otaTotalSize     = msg->totalSize;
  otaTotalChunks   = msg->totalChunks;
  otaCrc32Expected = msg->crc32;
  otaPendingDataRate = msg->dataRate;
  otaLastChunk     = 0xFFFF;
  otaBytesReceived = 0;
  otaCrc32Running  = 0xFFFFFFFF;   // reset running end-to-end CRC (H1)
  otaError         = OTA_ERR_NONE;

  if (!Update.begin(otaTotalSize)) {
    OTA_LOG(F("[OTA] Update.begin FAILED size="));
    OTA_LOG(otaTotalSize);
    OTA_LOG(F(" UpdateErr="));
    OTA_LOGLN(Update.getError());
    otaTeardown(OTA_ERR_BEGIN_FAILED);
    return;
  }
  // We don't have an MD5 to hand to Update.setMD5, so end-to-end
  // integrity is enforced by the software CRC32 we accumulate over every
  // written chunk (otaCrc32Running) and compare against otaCrc32Expected
  // in handleOtaEnd before committing the image (H1).
  if (isDmxReceiver()) omni_dmx::reset();  // keep sending zero through the update
  otaState = OTA_STATE_PREP_OK;
  otaStartedMs = otaProgressMs = millis();
  OTA_LOG(F("[OTA] BEGIN ok size="));
  OTA_LOG(otaTotalSize);
  OTA_LOG(F(" chunks="));
  OTA_LOG(otaTotalChunks);
  OTA_LOG(F(" rate="));
  OTA_LOGLN(otaPendingDataRate);
}

// OTA_DATA: append `dataLen` bytes from `data` to the OTA partition.
// dataLen = msgSize - sizeof(OtaDataMessage). We require chunks to arrive
// strictly in order (Update.write is append-only); the dongle's RF auto-
// retry plus its own flash-mode bookkeeping make in-order delivery the
// natural happy path.
void handleOtaData(OtaDataMessage* hdr, uint8_t* data, uint8_t dataLen) {
  if (otaState != OTA_STATE_PREP_OK && otaState != OTA_STATE_RUNNING) {
    // Got data without a BEGIN -- stale frame, ignore.
    OTA_LOG(F("[OTA] DATA in wrong state idx="));
    OTA_LOG(hdr->chunkIdx);
    OTA_LOG(F(" state="));
    OTA_LOGLN(otaState);
    return;
  }

  uint16_t expectedIdx = (otaLastChunk == 0xFFFF) ? 0 : (uint16_t)(otaLastChunk + 1);
  if (hdr->chunkIdx != expectedIdx) {
    // H3: be tolerant of reordering instead of brittle. The ACK payload
    // (refreshed by the caller after this returns) always carries
    // otaLastChunk + otaBytesReceived, so the host can rewind to
    // otaLastChunk+1 and resume -- we never need to scrap the whole
    // transfer over a single misordered frame.
    if (otaLastChunk != 0xFFFF && hdr->chunkIdx <= otaLastChunk) {
      // Already-applied chunk (a duplicate from a retry whose ACK we
      // lost, OR a stale frame from the radio FIFO). Re-ack with current
      // state and ignore -- writing it again would corrupt the
      // append-only Update stream.
      return;
    }
    // Future gap (chunkIdx > expectedIdx): we missed one or more chunks.
    // Do NOT teardown -- just decline to apply this out-of-sequence frame.
    // The host reads lastChunk from our ACK and resends from lastChunk+1.
    OTA_LOG(F("[OTA] GAP got="));
    OTA_LOG(hdr->chunkIdx);
    OTA_LOG(F(" expected="));
    OTA_LOG(expectedIdx);
    OTA_LOG(F(" lastApplied="));
    OTA_LOGLN(otaLastChunk);
    return;
  }

  if ((uint32_t)otaBytesReceived + dataLen > otaTotalSize) {
    OTA_LOG(F("[OTA] OVERSIZE bytes="));
    OTA_LOG(otaBytesReceived);
    OTA_LOG(F(" + dataLen="));
    OTA_LOG(dataLen);
    OTA_LOG(F(" > totalSize="));
    OTA_LOGLN(otaTotalSize);
    otaTeardown(OTA_ERR_OVERSIZE);
    return;
  }

  size_t wrote = Update.write(data, dataLen);
  if (wrote != dataLen) {
    OTA_LOG(F("[OTA] WRITE_FAILED idx="));
    OTA_LOG(hdr->chunkIdx);
    OTA_LOG(F(" wrote="));
    OTA_LOG((uint32_t)wrote);
    OTA_LOG(F(" want="));
    OTA_LOG(dataLen);
    OTA_LOG(F(" UpdateErr="));
    OTA_LOGLN(Update.getError());
    otaTeardown(OTA_ERR_WRITE_FAILED);
    return;
  }

  // Fold the just-written bytes into the running end-to-end CRC32 (H1).
  // Done AFTER a successful Update.write so the CRC reflects exactly what
  // landed in flash.
  otaCrc32Running = otaCrc32Update(otaCrc32Running, data, dataLen);

  otaBytesReceived += dataLen;
  otaProgressMs = millis();
  otaLastChunk = hdr->chunkIdx;
  otaState = OTA_STATE_RUNNING;

  // Periodic progress. Every 256 chunks (~7KB) is light enough not to
  // dominate the serial bandwidth even at 2Mbps OTA throughput.
  if ((hdr->chunkIdx & 0xFF) == 0) {
    OTA_LOG(F("[OTA] progress idx="));
    OTA_LOG(hdr->chunkIdx);
    OTA_LOG(F(" bytes="));
    OTA_LOG(otaBytesReceived);
    OTA_LOG(F("/"));
    OTA_LOGLN(otaTotalSize);
  }
}

// v37 OTA_DATA2 (SX1280 windowed OTA): append `dataLen` bytes when
// `offset` is exactly where the image ends so far. Earlier offsets are
// duplicates from a resent window and later ones follow a lost frame; both
// are ignored, and the dongle resends from bytesReceived (reported in the
// OTA status reply).
void handleOtaData2(OtaData2Message* hdr, uint8_t* data, uint8_t dataLen) {
  if (otaState != OTA_STATE_PREP_OK && otaState != OTA_STATE_RUNNING) return;
  if (hdr->offset != otaBytesReceived) return;
  if ((uint32_t)otaBytesReceived + dataLen > otaTotalSize) {
    otaTeardown(OTA_ERR_OVERSIZE);
    return;
  }
  size_t wrote = Update.write(data, dataLen);
  if (wrote != dataLen) {
    OTA_LOG(F("[OTA] WRITE_FAILED off="));
    OTA_LOG(hdr->offset);
    OTA_LOG(F(" UpdateErr="));
    OTA_LOGLN(Update.getError());
    otaTeardown(OTA_ERR_WRITE_FAILED);
    return;
  }
  otaCrc32Running = otaCrc32Update(otaCrc32Running, data, dataLen);
  otaBytesReceived += dataLen;
  otaProgressMs = millis();
  // lastChunk counts frames applied; the SX1280 dongle tracks bytes.
  otaLastChunk = (otaLastChunk == 0xFFFF) ? 0 : (uint16_t)(otaLastChunk + 1);
  otaState = OTA_STATE_RUNNING;
  if ((otaBytesReceived & 0xFFFF) < dataLen) {
    OTA_LOG(F("[OTA] progress bytes="));
    OTA_LOG(otaBytesReceived);
    OTA_LOG(F("/"));
    OTA_LOGLN(otaTotalSize);
  }
}

// OTA_END: commit the image and reboot. After ESP.restart() the bootloader
// jumps to the freshly-written app partition (Update.end(true) flips the
// OTA-data sector to point at it). NVS is untouched, so identity carries
// across the boot.
void handleOtaEnd() {
  if (otaState != OTA_STATE_RUNNING && otaState != OTA_STATE_PREP_OK) {
    OTA_LOG(F("[OTA] END in wrong state state="));
    OTA_LOGLN(otaState);
    return;
  }
  if (otaBytesReceived != otaTotalSize) {
    OTA_LOG(F("[OTA] END short bytes="));
    OTA_LOG(otaBytesReceived);
    OTA_LOG(F(" want="));
    OTA_LOGLN(otaTotalSize);
    otaTeardown(OTA_ERR_END_FAILED);
    return;
  }
  // End-to-end CRC32 check BEFORE committing the image (H1). Finalize the
  // running internal CRC (XOR with 0xFFFFFFFF) and compare to the value
  // the host computed over the source .bin. A mismatch means the image is
  // corrupt despite arriving in order with the right byte count -- refuse
  // to flip the boot partition to it.
  uint32_t otaCrc32Final = otaCrc32Running ^ 0xFFFFFFFFu;
  if (otaCrc32Final != otaCrc32Expected) {
    OTA_LOG(F("[OTA] CRC MISMATCH got=0x"));
    OTA_LOG(otaCrc32Final);
    OTA_LOG(F(" want=0x"));
    OTA_LOGLN(otaCrc32Expected);
    otaTeardown(OTA_ERR_CRC);
    return;
  }
  if (!Update.end(true)) {
    OTA_LOG(F("[OTA] Update.end FAILED UpdateErr="));
    OTA_LOGLN(Update.getError());
    otaTeardown(OTA_ERR_END_FAILED);
    return;
  }
  OTA_LOGLN(F("[OTA] END ok -- rebooting"));
  otaState = OTA_STATE_DONE;
  otaError = OTA_ERR_NONE;
  // Refresh the ACK payload so the dongle sees state=DONE on its next
  // poll, then reboot. We give the radio a beat to drain the in-flight
  // ACK before pulling the trigger.
  refreshOtaAckPayload();
  delay(80);
  ESP.restart();
}

// Operator-initiated abort: tear down and resume normal polling at 250kbps
// without rebooting.
void handleOtaAbort() {
  otaTeardown(OTA_ERR_HOST_ABORT);
}

void rollbackPendingOnRadioFailure() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  esp_ota_img_states_t state;
  if (running && esp_ota_get_state_partition(running, &state) == ESP_OK &&
      state == ESP_OTA_IMG_PENDING_VERIFY) {
    esp_ota_mark_app_invalid_rollback_and_reboot();
  }
}

bool otaImagePending() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  esp_ota_img_states_t state;
  return running && esp_ota_get_state_partition(running, &state) == ESP_OK &&
         state == ESP_OTA_IMG_PENDING_VERIFY;
}

// v60: a switchless base on WiFi confirms a new image only once a device has
// connected to it. A receiver whose BOARD_CT is grounded by mistake comes up
// in that role too, and must still roll back on its next power cycle.
static bool confirmImageOnClient = false;
bool otaAwaitingClient() { return confirmImageOnClient; }

// H2.2: boot self-test / rollback confirmation. When the bootloader is built
// with CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE, a freshly-flashed OTA image
// boots in ESP_OTA_IMG_PENDING_VERIFY. If the app never marks itself valid,
// the bootloader rolls back to the previous (known-good) app on the next
// reset -- so a bricked OTA image (panic/WDT during boot) self-heals.
//
// We only call this AFTER setup() has proven the unit is healthy: radio
// hardware responded and a valid NVS identity is present. That is precisely
// the "boot self-test passed" signal the review (H2.2) asks for. If the new
// image crashes before reaching this point, it is never marked valid and the
// bootloader reverts.
//
// On cores built WITHOUT rollback the running partition is simply never in
// PENDING_VERIFY, so this is a harmless no-op.
void otaMarkAppValidIfPending() {
  const esp_partition_t* running = esp_ota_get_running_partition();
  if (running == nullptr) return;
  esp_ota_img_states_t state;
  if (esp_ota_get_state_partition(running, &state) != ESP_OK) return;
  if (state != ESP_OTA_IMG_PENDING_VERIFY) return;
  esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
  if (err == ESP_OK) {
    Serial.println(F("[OTA] boot self-test passed -- image marked valid"));
  } else {
    Serial.print(F("[OTA] mark_app_valid FAILED err="));
    Serial.println((int)err);
  }
}

bool otaTimedOut(uint32_t now) {
  return now - otaProgressMs >= OTA_INACTIVITY_TIMEOUT_MS ||
         now - otaStartedMs >= OTA_MAX_DURATION_MS;
}

bool receiverIdleForOta() {
  if (isPlaying || isPaused || startReady || currentShowId || expectedTargets || loadComplete) return false;
  for (bool active : targetFiring) if (active) return false;
  return !controlCues.anyActive() && !controlCues.changed() && !controlCues.hasEvents();
}

// Hot-path tick called from loop() while otaState != IDLE. We service
// the radio aggressively (most frames are OTA_DATA), refresh the OTA
// ACK after each one, and skip every other expensive thing the normal
// loop does.
void serviceOtaLoopIteration() {
  // Bound each pass even if traffic never stops.
  uint8_t budget = 8;
  if (otaTimedOut(millis())) {
    otaTeardown(OTA_ERR_HOST_ABORT);
    // No request consumed the queued progress on a timeout.
    if (isSx() || !radio.available()) {
      if (!isSx()) radio.flush_tx();
      refreshOtaAckPayload();
    }
    return;
  }
  uint8_t buf[RX_FRAME_CAP];
  uint8_t msgSize = 0;
  bool isBcast = false;
  uint32_t rxMs = 0;
  while (otaIsActive() && budget-- && radioNextFrame(buf, sizeof(buf), &msgSize, &isBcast, &rxMs)) {
    if (isBcast) continue;
    uint8_t mType = buf[0];
    switch (mType) {
      case OTA_BEGIN:
        if (msgSize >= sizeof(OtaBeginMessage)) {
          handleOtaBegin((OtaBeginMessage*)buf);
          refreshOtaAckPayload();
          if (otaState == OTA_STATE_PREP_OK) {
            delay(2);
            radioSetOtaRate(otaPendingDataRate);
          }
        }
        break;
      case OTA_DATA2:
        if (msgSize > sizeof(OtaData2Message)) {
          handleOtaData2((OtaData2Message*)buf, buf + sizeof(OtaData2Message),
                         (uint8_t)(msgSize - sizeof(OtaData2Message)));
          refreshOtaAckPayload();
        }
        break;
      case OTA_QUERY:
        // Its reply (the OTA status) already went out; nothing to apply.
        break;
      case OTA_DATA: {
        if (msgSize > sizeof(OtaDataMessage)) {
          uint8_t dataLen = msgSize - sizeof(OtaDataMessage);
          handleOtaData((OtaDataMessage*)buf,
                        buf + sizeof(OtaDataMessage),
                        dataLen);
          refreshOtaAckPayload();
        }
        break;
      }
      case OTA_END:
        // handleOtaEnd refreshes the ACK and reboots if successful.
        // If it fails we drop into the error branch and resume normal
        // operation on the next iteration.
        handleOtaEnd();
        if (otaState != OTA_STATE_DONE) {
          // Update.end failed -- restore radio so we can be polled
          // normally and the operator can see the failure code.
          radioNormalRate();
        }
        refreshOtaAckPayload();
        break;
      case OTA_ABORT:
        handleOtaAbort();
        refreshOtaAckPayload();
        break;
      default:
        // While OTA is active we ignore non-OTA frames to avoid
        // half-applying a normal command in the middle of a flash.
        // The dongle is operator-pinned to us during this window
        // anyway, so nothing else should be coming in.
        break;
    }
  }
  updateOtaStatusLEDs();
  // Tight wait so we don't busy-spin the CPU while idle between chunks.
  delay(1);
}

// Driven from the main loop while otaState != IDLE: paints all three
// status LEDs at a low pulsing white so the operator can see the unit
// is being reflashed, with a green tinge once we've committed.
void updateOtaStatusLEDs() {
  uint32_t cyc = millis() % 1500;
  uint8_t b = (cyc < 750) ? (uint8_t)((cyc * 90) / 750)
                          : (uint8_t)(((1500 - cyc) * 90) / 750);
  uint32_t color = statusStrip.Color(b, b, b);
  if (otaState == OTA_STATE_DONE) {
    color = statusStrip.Color(0, b, 0);
  } else if (otaState == OTA_STATE_ERROR) {
    color = statusStrip.Color(b, 0, 0);
  }
  for (int i = 0; i < STATUS_LED_COUNT; i++) {
    statusStrip.setPixelColor(i, color);
  }
  statusStrip.show();
}

// Build a fresh ReceiverStatusMessage capturing current state. This is the
// payload that piggybacks in the next auto-ACK back to the dongle.
uint8_t currentStateFlags() {
  uint8_t f = 0;
  if (isPlaying) f |= STATE_FLAG_PLAYING;
  if (isPaused)  f |= STATE_FLAG_PAUSED;
  if (isDmxReceiver()) f |= STATE_FLAG_DMX;
  else if (controlCues.anyActive()) f |= STATE_FLAG_CTRL;
  return f;
}

// Share only the physical input scan across closely spaced status/display
// updates. Rebuild all software state flags for every response.
uint8_t* inputSnapshot() {
  static uint8_t inputs[sizeof(targetFiring) / sizeof(targetFiring[0]) / 8];
  static bool sampled = false;
  static uint32_t sampledAt = 0;
  uint32_t now = micros();
  if (!sampled || now - sampledAt >= 1000) {
    readInputShiftRegister(inputs, NUM_BOARDS);
    sampledAt = now;
    sampled = true;
  }
  return inputs;
}

void buildStatus(ReceiverStatusMessage* msg) {
  uint32_t buildStartUs = micros();
  uint8_t bval = calculateBatteryLevel();
  msg->type = RECEIVER_STATUS;
  msg->nodeID = (uint8_t)(NODE_ID & 0xFF);
  msg->batteryLevel = bval;

  uint16_t s = currentShowId & 0x3FFF;
  if (loadComplete) s |= (1 << 14);
  if (startReady)   s |= (1 << 15);
  msg->showState = s;
  strncpy(msg->ident, RECEIVER_IDENT, sizeof(msg->ident));
  msg->ident[sizeof(msg->ident) - 1] = '\0';
  msg->stateFlags = currentStateFlags();

  if (isDmxReceiver()) {
    static_assert(sizeof(ReceiverStatusMessage) == 32, "receiver status wire layout changed");
    DmxStatus d = omni_dmx::status();
    memcpy((uint8_t*)msg + offsetof(ReceiverStatusMessage, cont64_0), &d, sizeof(d));
  } else {
    uint8_t* shiftInput = inputSnapshot();
    msg->cont64_0 = 0;
    msg->cont64_1 = 0;
    for (uint8_t i = 0; i < 8; i++) {
      if (i < NUM_BOARDS) msg->cont64_0 |= ((uint64_t)shiftInput[i]) << (i * 8);
    }
    for (uint8_t i = 0; i < 8; i++) {
      uint8_t boardIdx = i + 8;
      if (boardIdx < NUM_BOARDS) msg->cont64_1 |= ((uint64_t)shiftInput[boardIdx]) << (i * 8);
    }
  }
  msg->nodeIDHigh = (uint8_t)(NODE_ID >> 8);
  uint32_t buildUs = micros() - buildStartUs;
  if (buildUs > rft.buildMaxUs) rft.buildMaxUs = buildUs;
}

// Append once at startup and once per addressed command. The radio may
// still need the previous payload to finish the ACK or answer a duplicate.
// Only an idle refresh replaces a queued status, so repeated samples don't
// fill the three slots with stale battery / continuity readings.
void refreshAckPayload(bool idleRefresh) {
  if (configResponsePending) {
    rft.cfgHold++;
    lastAckPayloadRefresh = millis();
    return;
  }
  ReceiverStatusMessage msg;
  buildStatus(&msg);
  if (!isSx()) {
    // A request may have arrived while sampling. Let the last unicast in
    // a burst queue its own updated status, and never flush over an RX.
    uint8_t pipe;
    if (radio.available(&pipe) && (idleRefresh || pipe == 0)) return;
  }
  if (idleRefresh) {
    // An unchanged sample can be skipped only if a reply is still loaded.
    if (lastAckPayloadValid && memcmp(&msg, &lastAckPayload, sizeof(msg)) == 0 &&
        (isSx() || radio.isFifo(true) != RF24_FIFO_EMPTY)) {
      rft.loadsSame++;
      lastAckPayloadRefresh = millis();
      return;
    }
    if (!isSx()) radio.flush_tx();
  }
  lastAckPayloadValid = radioLoadReply(&msg, sizeof(msg));
  if (lastAckPayloadValid) lastAckPayload = msg;
  lastAckPayloadRefresh = millis();
}

// The level renderer and RDM task can finish after the command ACK was
// queued. Make those changes visible to the follow-up poll. Leave frame
// counts to the periodic refresh and never replace a dedicated reply.
bool dmxStatusChanged() {
  if (!isDmxReceiver()) return false;
  DmxStatus prev;
  memcpy(&prev, (const uint8_t*)&lastAckPayload + offsetof(ReceiverStatusMessage, cont64_0),
         sizeof(prev));
  DmxStatus next = omni_dmx::status();
  return prev.state != next.state || prev.flags != next.flags || prev.fault != next.fault;
}

// Allow the current ACK to finish first (130 us + 329 bits at 250 kbps).
void serviceAckRefresh() {
  uint32_t age = millis() - lastAckPayloadRefresh;
  if (age > ACK_PAYLOAD_REFRESH_MS ||
      (lastAckPayloadValid && (isSx() || age >= 3) &&
       (lastAckPayload.stateFlags != currentStateFlags() || dmxStatusChanged()))) {
    refreshAckPayload(true);
  }
}

// nb reports the physical count. ca is the addressable capacity and never
// includes boards beyond eight or the one-board storage fallback.
void buildConfigResponse(ReceiverConfigResponseMessage* msg) {
  memset(msg, 0, sizeof(*msg));
  msg->type             = RECEIVER_CONFIG_RESPONSE;
  msg->nodeID           = (uint8_t)(NODE_ID & 0xFF);
  msg->fwVersion        = FW_VERSION;
  msg->boardVersion     = boardVersion;
  msg->numBoards        = detectedBoards;
  msg->noBoardsDetected = noBoardsDetected ? 1 : 0;
  msg->cuesAvailable    = noBoardsDetected ? 0 : (uint8_t)(NUM_BOARDS * 8);
  msg->fireDurationMs   = fireDurationMs;
  msg->reserved[0]      = (uint8_t)(NODE_ID >> 8);
  msg->reserved[1]      = BOARD_TYPE;
  msg->reserved[3]      = RX_CAP_STATUS_FLAGS | RX_CAP_TIMED_PAUSE | RX_CAP_RF_CONFIG |
                          RX_CAP_RADIO_KIND | RX_CAP_BEAT_FLASH | RX_CAP_RADIO_POWER |
                          (isSx() ? RX_CAP_BIG_FRAMES : 0);
  // reserved[1] is the board type, so channel / system ID use [4] / [5].
  // On the SX1280 the channel is the one actually in use (values it can't
  // tune map to SX_CH_DEFAULT).
  msg->reserved[4]      = isSx() ? omni_sx::effectiveChannel(rfChannel) : rfChannel;
  msg->reserved[5]      = rfSystemId;
  msg->reserved[6]      = (uint8_t)radioKind;
  // v44: radio power as applied (RX_CAP_RADIO_POWER).
  msg->reserved[2]      = (uint8_t)txPowerAppliedDbm();
  msg->reserved[7]      = rfRxGainNow();
  msg->reserved[3]     |= RX_CAP_CONFIG_EXT;
  if (isDmxReceiver()) msg->reserved[3] &= ~RX_CAP_BEAT_FLASH;
}

// v45: the extension block that follows the 17-byte response
// (RX_CAP_CONFIG_EXT).
void buildConfigExt(ReceiverConfigExt* ext) {
  memset(ext, 0, sizeof(*ext));
  ext->ver           = CONFIG_EXT_VERSION;
  ext->powerCapDbm   = isSx() ? sxPowerCapDbm : 127;
  ext->profile       = isSx() ? sxProfile : CONFIG_EXT_NONE;
  ext->backupChannel = isSx() ? omni_sx::backupChannel() : CONFIG_EXT_NONE;   // v53
  ext->rfConfigGen   = rfGen;
  ext->rfPendingGen  = rfPendingGen;
  if (!isDmxReceiver()) ext->reserved[0] = RX_CAP2_CONTROL;
}

// FW v22: load the CONFIG_RESPONSE into the ACK TX FIFO so the dongle's
// next inbound command (it deliberately queues a CLOCK_SYNC right after
// the query) carries the response in its auto-ACK. Sets
// configResponsePending so refreshAckPayload() / the periodic 250ms
// refresh won't clobber it before the dongle pulls it.
void loadConfigResponseIntoAck() {
  uint8_t buf[RECEIVER_CONFIG_RESPONSE_EXT_LEN];
  buildConfigResponse((ReceiverConfigResponseMessage*)buf);
  buildConfigExt((ReceiverConfigExt*)(buf + RECEIVER_CONFIG_RESPONSE_LEN));
  configResponsePending = radioLoadReply(buf, sizeof(buf));
  lastAckPayloadValid = false;
  lastAckPayloadRefresh = millis();
}

// An RDM reply occupies the same protected ACK slot as a config response.
// Return true if this request installed a dedicated reply for the next poll.
bool handleDmxFrame(const uint8_t *buf, uint8_t len) {
  bool newLoad = false;
  uint8_t reply[32];
  uint8_t replyLen = omni_dmx::handleFrame(buf, len, isSx(), newLoad, reply);
  syncDmxShow(newLoad);
  if (!replyLen) return false;
  configResponsePending = radioLoadReply(reply, replyLen);
  lastAckPayloadValid = false;
  lastAckPayloadRefresh = lastCmdReceivedMs = millis();
  return true;
}

// FW v22: handle an incoming RECEIVER_CONFIG_QUERY. flags == 0 is a
// pure fetch -- we apply nothing and only emit the response. Each set
// bit in flags requests a corresponding write; today the only knob is
// SET_FIRE_DURATION. saveFireDurationToNVS() clamps to
// [FIRE_DURATION_MS_MIN, FIRE_DURATION_MS_MAX] before persisting, so
// the response always reports the actually-applied (clamped) value
// rather than what the host requested.
//
// v44: CFG_FLAG_SET_TX_POWER / CFG_FLAG_SET_RX_GAIN (in the longer
// ReceiverConfigSetMessageV44) set the radio power, applied at once and
// persisted. A duplicate query (dongle retry) re-applies the same values.
// The response reports what was applied after clamping.
void handleConfigQuery(const uint8_t* buf, uint8_t len) {
  const ReceiverConfigSetMessage* m = (const ReceiverConfigSetMessage*)buf;
  if (m->flags & CFG_FLAG_SET_FIRE_DURATION) {
    saveFireDurationToNVS(m->fire_duration_ms);
    DBG_PRINT(F("Config: fire_duration_ms set to "));
    DBG_PRINTLN(fireDurationMs);
  }
  if (len >= sizeof(ReceiverConfigSetMessageV44) &&
      (m->flags & (CFG_FLAG_SET_TX_POWER | CFG_FLAG_SET_RX_GAIN))) {
    const ReceiverConfigSetMessageV44* p = (const ReceiverConfigSetMessageV44*)buf;
    bool setTx = (m->flags & CFG_FLAG_SET_TX_POWER) != 0;
    bool setRx = (m->flags & CFG_FLAG_SET_RX_GAIN) != 0;
    int8_t txStore = 0;
    if (setTx) {
      if (isSx()) {
        sxPowerDbm = omni_sx::clampPower(p->tx_power_dbm, sxPowerCapDbm);
        txStore = sxPowerDbm;
      } else {
        nrfPowerDbm = omniNrfLevelDbm(omniNrfLevel(p->tx_power_dbm, boardVersion));
        txStore = nrfPowerDbm;
      }
    }
    if (setRx) rfRxGainRaw = omniSanitizeRxGain(p->rx_gain, isSx());
    if (isSx()) {
      omni_sx::Config sc;
      fillSxConfig(sc);
      omni_sx::reconfigure(sc);
    } else {
      applyNrfRadioPower(true);
    }
    saveRadioPowerToNVS(setTx, txStore, setRx, rfRxGainRaw);
    if (DEBUG_PRINT) Serial.printf("Config: tx_power_dbm=%d rx_gain=0x%X\n",
                                   txPowerAppliedDbm(), rfRxGainNow());
  }
  // v45: SX1280 regional power cap (CFG_FLAG_SET_POWER_CAP). The cap is
  // clamped to the hardware limit, the TX power to the new cap, and both are
  // persisted. nRF24 receivers ignore it.
  // v45 (T13): stage (or drop) an RF config for a later RF_SWITCH. Not
  // during probation: the staged generation is what gets committed then.
  if (len >= CFG_V45_STAGE_LEN && (m->flags & CFG_FLAG_STAGE_RF) && isSx() && !rfProbation) {
    const ReceiverConfigSetMessageV45* p = (const ReceiverConfigSetMessageV45*)buf;
    if (p->stage_gen == RF_STAGE_CLEAR) {
      rfStageClear();
      Serial.println(F("Config: staged RF config dropped"));
    } else if (p->stage_channel <= 125 && p->stage_profile < omni_sx::PROFILE_COUNT) {
      rfPendingGen = p->stage_gen;
      rfPendingCh = p->stage_channel;
      rfPendingProf = p->stage_profile;
      Serial.printf("Config: staged RF gen %u ch %u profile %u\n",
                    rfPendingGen, rfPendingCh, rfPendingProf);
    }
  }
  if (len >= CFG_V45_PCAP_LEN &&
      (m->flags & CFG_FLAG_SET_POWER_CAP) && isSx()) {
    const ReceiverConfigSetMessageV45* p = (const ReceiverConfigSetMessageV45*)buf;
    sxPowerCapDbm = omni_sx::clampPower(p->power_cap_dbm, SX_PWR_HARD_MAX_DBM);
    sxPowerDbm    = omni_sx::clampPower(sxPowerDbm, sxPowerCapDbm);
    omni_sx::Config sc;
    fillSxConfig(sc);
    omni_sx::reconfigure(sc);
    saveSxConfigToNVS(sxProfile, sxPowerDbm, sxPowerCapDbm);
    Serial.print(F("Config: power_cap_dbm="));
    Serial.print(sxPowerCapDbm);
    Serial.print(F(" tx_power_dbm="));
    Serial.println(sxPowerDbm);
  }
  loadConfigResponseIntoAck();
}

// Push one inter-poll gap sample into the ring and return a stability-
// preferring estimator (median for >= 3 samples, mean otherwise). Median
// keeps a single huge outlier from doubling our disconnect threshold.
uint32_t pollGapEstimateMs() {
  if (pollGapCount == 0) return 0;
  uint32_t copy[POLL_GAP_SAMPLES];
  for (uint8_t i = 0; i < pollGapCount; i++) copy[i] = pollGapSamples[i];
  // tiny insertion sort (n <= 8)
  for (uint8_t i = 1; i < pollGapCount; i++) {
    uint32_t v = copy[i];
    int8_t j = i - 1;
    while (j >= 0 && copy[j] > v) { copy[j + 1] = copy[j]; j--; }
    copy[j + 1] = v;
  }
  if (pollGapCount >= 3) return copy[pollGapCount / 2];
  uint32_t sum = 0;
  for (uint8_t i = 0; i < pollGapCount; i++) sum += copy[i];
  return sum / pollGapCount;
}

// Recompute the adaptive disconnect threshold from the current gap
// estimate. Returns ms.
uint32_t adaptiveDisconnectMs() {
  uint32_t gap = pollGapEstimateMs();
  if (gap == 0) return DISCONNECT_MIN_MS;
  uint64_t scaled = (uint64_t)gap * DISCONNECT_GAP_MULTIPLIER;
  if (scaled < DISCONNECT_MIN_MS) return DISCONNECT_MIN_MS;
  if (scaled > DISCONNECT_MAX_MS) return DISCONNECT_MAX_MS;
  return (uint32_t)scaled;
}

// Record that we just heard a command from the dongle. Updates the
// rolling gap estimate so adaptiveDisconnectMs() tracks the dongle's
// current poll cadence.
void notePollContact(uint32_t nowMs) {
  if (prevPollMs != 0) {
    uint32_t delta = nowMs - prevPollMs;
    // Guard against a >1 minute gap (we were probably actually
    // disconnected) corrupting the estimate. Anything beyond the cap
    // is itself a sign of trouble; we just don't let it skew the
    // baseline.
    if (delta > DISCONNECT_MAX_MS) delta = DISCONNECT_MAX_MS;
    pollGapSamples[pollGapNextIdx] = (uint32_t)delta;
    pollGapNextIdx = (pollGapNextIdx + 1) % POLL_GAP_SAMPLES;
    if (pollGapCount < POLL_GAP_SAMPLES) pollGapCount++;
  }
  prevPollMs = nowMs;
  // v53: how long to wait before searching the backup channel.
  if (isSx()) omni_sx::setHuntSilence(omniHuntSilenceMs(pollGapEstimateMs()));
}

// ---------------------------------------------------------------------------
// Identity (NODE_ID + RECEIVER_IDENT) NVS helpers + serial provisioning.
// ---------------------------------------------------------------------------
//
// Pre-v14, NODE_ID and RECEIVER_IDENT were #define / const baked into the
// firmware -- so every receiver in the fleet needed its own custom build.
// v14 moves identity into the NVS partition (flash-backed key/value store
// via the Arduino Preferences wrapper) so one binary serves all units;
// commissioning is done after-the-fact over USB serial (receiver v14).

bool saveBoardVersionToNVS(uint8_t newBoardVersion) {
  if (newBoardVersion == 0 || newBoardVersion > OMNI_PINS_V12.rev) return false;
  identityPrefs.begin(IDENTITY_NS, false);  // read/write
  size_t wrote = identityPrefs.putUChar(CONFIG_KEY_BOARD_VERSION, newBoardVersion);
  identityPrefs.end();
  if (wrote == 0) return false;
  boardVersion = newBoardVersion;
  return true;
}

void loadIdentityFromNVS() {
  identityPrefs.begin(IDENTITY_NS, true);  // read-only
  NODE_ID = identityPrefs.getUShort(IDENTITY_KEY_ID16, 0);
  if (NODE_ID == 0) {
    NODE_ID = identityPrefs.getUChar(IDENTITY_KEY_ID, 0);
  }
  boardVersion = identityPrefs.getUChar(CONFIG_KEY_BOARD_VERSION, 0);
  if (!boardVersion && NODE_ID) boardVersion = LEGACY_BOARD_VERSION;
  size_t got = identityPrefs.getString(IDENTITY_KEY_IDENT, RECEIVER_IDENT, sizeof(RECEIVER_IDENT));
  if (got == 0) {
    strncpy(RECEIVER_IDENT, "RX???", sizeof(RECEIVER_IDENT));
  }
  RECEIVER_IDENT[sizeof(RECEIVER_IDENT) - 1] = '\0';
  identityPrefs.end();
  isProvisioned = (NODE_ID != 0);
}

bool saveIdentityToNVS(uint16_t newId, const char* newIdent) {
  if (newId == 0) return false;
  if (newIdent == nullptr) return false;
  size_t identLen = strnlen(newIdent, sizeof(RECEIVER_IDENT));
  if (identLen == 0 || identLen >= sizeof(RECEIVER_IDENT)) return false;

  identityPrefs.begin(IDENTITY_NS, false);  // read/write
  size_t wroteId = identityPrefs.putUShort(IDENTITY_KEY_ID16, newId);
  if (newId <= 255) {
    identityPrefs.putUChar(IDENTITY_KEY_ID, (uint8_t)newId);
  } else {
    identityPrefs.remove(IDENTITY_KEY_ID);
  }
  size_t wroteIdent = identityPrefs.putString(IDENTITY_KEY_IDENT, newIdent);
  identityPrefs.end();
  return wroteId != 0 && wroteIdent != 0;
}

// v37: the hardware facts (board version, radio override) survive a
// factory reset; only identity and runtime config are cleared. A wiped v11
// board used to fall back to board version 10.
void wipeIdentityFromNVS() {
  identityPrefs.begin(IDENTITY_NS, false);
  bool hadBoard = identityPrefs.isKey(CONFIG_KEY_BOARD_VERSION);
  uint8_t board = identityPrefs.getUChar(CONFIG_KEY_BOARD_VERSION, 0);
  bool hadRadio = identityPrefs.isKey(CONFIG_KEY_RADIO);
  uint8_t radioOv = identityPrefs.getUChar(CONFIG_KEY_RADIO, 0);
  identityPrefs.clear();
  if (hadBoard && board != 0) identityPrefs.putUChar(CONFIG_KEY_BOARD_VERSION, board);
  if (hadRadio) identityPrefs.putUChar(CONFIG_KEY_RADIO, radioOv);
  identityPrefs.end();
}

// FW v22: persisted runtime config. Lives in the same IDENTITY_NS so
// `flash_omni.py` and the WIPEID serial helper continue to work
// without surgery -- WIPEID intentionally clears these too, matching
// the existing "factory reset" semantics for a unit. Defaults are
// applied (in setup()) when the key is missing, so legacy units that
// have never been configured behave exactly like the old #define.

void loadFireDurationFromNVS() {
  identityPrefs.begin(IDENTITY_NS, true);  // read-only
  uint16_t fromNvs = identityPrefs.getUShort(CONFIG_KEY_FIRE_DUR, 0);
  identityPrefs.end();
  if (fromNvs >= FIRE_DURATION_MS_MIN && fromNvs <= FIRE_DURATION_MS_MAX) {
    fireDurationMs = fromNvs;
  } else {
    fireDurationMs = DEFAULT_FIRE_DURATION_MS;
  }
}

// v45 (T13): staged RF switch (omni_proto_ext.h). rfGen is the generation
// of the RF config in force (NVS rf_gen); the pending one waits for
// RF_SWITCH; after a switch the old settings are kept until the dongle is
// heard on the new ones (probation), and restored if it isn't.
static const char* CONFIG_KEY_RF_GEN = "rf_gen";

void rfStageClear() {
  rfPendingGen = RF_STAGE_CLEAR;
  rfSwitchScheduled = false;
}

void applyRadioChannelProfile(uint8_t ch, uint8_t prof) {
  rfChannel = ch;
  sxProfile = prof;
  omni_sx::Config sc;
  fillSxConfig(sc);
  omni_sx::reconfigure(sc);
}

// RF_SWITCH broadcast: schedule the switch if it names what we hold.
void handleRfSwitch(const uint8_t* buf, uint8_t len, uint32_t rxMs) {
  if (len < sizeof(RfSwitchMessage) || !isSx()) return;
  const RfSwitchMessage* m = (const RfSwitchMessage*)buf;
  if (m->gen != rfPendingGen || m->channel != rfPendingCh || m->profile != rfPendingProf) return;
  if (m->delayMs > RF_SWITCH_MAX_DELAY_MS) return;
  if (rfSwitchScheduled) return;   // the first copy we heard sets the time
  rfSwitchScheduled = true;
  rfSwitchAtMs = rxMs + m->delayMs;
  Serial.printf("RF switch to gen %u scheduled in %u ms\n", m->gen, m->delayMs);
}

// Called every receiver loop pass.
void serviceRfSwitch() {
  uint32_t now = millis();
  if (rfSwitchScheduled && (int32_t)(now - rfSwitchAtMs) >= 0) {
    rfSwitchScheduled = false;
    rfPrevCh = rfChannel;
    rfPrevProf = sxProfile;
    applyRadioChannelProfile(rfPendingCh, rfPendingProf);
    rfProbation = true;
    rfProbationStartMs = now;
    Serial.printf("RF switched to ch %u profile %u (probation)\n", rfChannel, sxProfile);
    return;
  }
  if (!rfProbation) return;
  if (lastMessageReceivedTime != 0 &&
      (int32_t)((uint32_t)lastMessageReceivedTime - rfProbationStartMs) > 0) {
    // Heard the dongle on the new settings: keep them.
    rfProbation = false;
    rfGen = rfPendingGen;
    saveRfConfigToNVS(rfChannel, rfSystemId);
    saveSxConfigToNVS(sxProfile, sxPowerDbm, sxPowerCapDbm);
    identityPrefs.begin(IDENTITY_NS, false);
    identityPrefs.putUChar(CONFIG_KEY_RF_GEN, rfGen);
    identityPrefs.end();
    rfStageClear();
    Serial.printf("RF gen %u committed\n", rfGen);
  } else if (now - rfProbationStartMs > RF_SWITCH_PROBATION_MS) {
    rfProbation = false;
    applyRadioChannelProfile(rfPrevCh, rfPrevProf);
    rfStageClear();
    Serial.println(F("RF switch: dongle not heard on the new settings; reverted"));
  }
}

void loadRfGenFromNVS() {
  identityPrefs.begin(IDENTITY_NS, true);
  rfGen = identityPrefs.getUChar(CONFIG_KEY_RF_GEN, 0);
  identityPrefs.end();
}

// v45 (T9): RF2 network key (SETKEY).
rf2::Key rfKey;
bool haveRfKey = false;
void loadRfKeyFromNVS() {
  identityPrefs.begin(IDENTITY_NS, true);
  haveRfKey = identityPrefs.getBytes(CONFIG_KEY_RF_KEY, rfKey.b, sizeof(rfKey.b)) == sizeof(rfKey.b);
  identityPrefs.end();
}
// For the dongle role's status tick: fingerprint, or -1 without a key.
int32_t rfKeyFingerprintOrNone() {
  return haveRfKey ? (int32_t)rf2::keyFingerprint(rfKey) : -1;
}

void loadRfConfigFromNVS() {
  identityPrefs.begin(IDENTITY_NS, true);  // read-only
  uint8_t ch  = identityPrefs.getUChar(CONFIG_KEY_RF_CH, DEFAULT_RF_CHANNEL);
  uint8_t sid = identityPrefs.getUChar(CONFIG_KEY_RF_SID, DEFAULT_RF_SYSTEM_ID);
  identityPrefs.end();
  rfChannel  = (ch <= 125) ? ch : DEFAULT_RF_CHANNEL;
  rfSystemId = sid;
}

// v37: radio override and SX1280 link settings.
void loadRadioConfigFromNVS() {
  identityPrefs.begin(IDENTITY_NS, true);  // read-only
  radioOverride = identityPrefs.getUChar(CONFIG_KEY_RADIO, 0);
  sxProfile     = identityPrefs.getUChar(CONFIG_KEY_SX_PROF, SX_PROFILE_DEFAULT);
  sxPowerDbm    = identityPrefs.getChar(CONFIG_KEY_SX_PWR, SX_PWR_DEFAULT_DBM);
  sxPowerCapDbm = identityPrefs.getChar(CONFIG_KEY_SX_PCAP, SX_PWR_HARD_MAX_DBM);
  nrfPowerDbm   = identityPrefs.getChar(OMNI_NVS_KEY_NRF_PWR, NRF_PWR_UNSET);
  rfRxGainRaw   = identityPrefs.getUChar(OMNI_NVS_KEY_RF_RXG, RF_RXG_UNSET);
  identityPrefs.end();
  if (radioOverride > 2) radioOverride = 0;
  if (sxProfile >= omni_sx::PROFILE_COUNT) sxProfile = SX_PROFILE_DEFAULT;
  sxPowerCapDbm = omni_sx::clampPower(sxPowerCapDbm, SX_PWR_HARD_MAX_DBM);
  sxPowerDbm = omni_sx::clampPower(sxPowerDbm, sxPowerCapDbm);
}

bool saveRadioOverrideToNVS(uint8_t v) {
  identityPrefs.begin(IDENTITY_NS, false);
  bool ok = identityPrefs.putUChar(CONFIG_KEY_RADIO, v) > 0;
  identityPrefs.end();
  return ok;
}

// v44: TX power / RX gain as applied now (omni_radio_power.h).
uint8_t rfRxGainNow() { return omniSanitizeRxGain(rfRxGainRaw, isSx()); }

int8_t txPowerAppliedDbm() {
  if (isSx()) return omni_sx::appliedPowerDbm();
  return omniNrfLevelDbm(omniNrfLevel(nrfPowerDbm, boardVersion));
}

void fillSxConfig(omni_sx::Config& sc) {
  sc.channel     = rfChannel;
  sc.systemId    = rfSystemId;
  sc.profile     = sxProfile;
  sc.powerDbm    = sxPowerDbm;
  sc.powerCapDbm = sxPowerCapDbm;
  sc.rxGain      = rfRxGainNow();
}

// nRF24 only. The nRF24 takes register writes only in standby or power
// down, so leave RX around the write. stopListening() flushes the ACK
// FIFO; callers load the next ACK payload afterwards.
void applyNrfRadioPower(bool listening) {
  if (listening) radio.stopListening();
  radio.setPALevel(omniNrfLevel(nrfPowerDbm, boardVersion),
                   (rfRxGainNow() & RF_RXG_BOOST) != 0);
  if (listening) radio.startListening();
}

bool saveRadioPowerToNVS(bool setTx, int8_t txDbm, bool setRx, uint8_t rxGain) {
  identityPrefs.begin(IDENTITY_NS, false);
  bool ok = true;
  if (setTx) {
    const char* key = isSx() ? OMNI_NVS_KEY_SX_PWR : OMNI_NVS_KEY_NRF_PWR;
    ok = (identityPrefs.putChar(key, txDbm) > 0) && ok;
  }
  if (setRx) ok = (identityPrefs.putUChar(OMNI_NVS_KEY_RF_RXG, rxGain) > 0) && ok;
  identityPrefs.end();
  return ok;
}

bool saveSxConfigToNVS(uint8_t profile, int8_t powerDbm, int8_t capDbm) {
  identityPrefs.begin(IDENTITY_NS, false);
  bool ok = identityPrefs.putUChar(CONFIG_KEY_SX_PROF, profile) > 0;
  ok = (identityPrefs.putChar(CONFIG_KEY_SX_PWR, powerDbm) > 0) && ok;
  ok = (identityPrefs.putChar(CONFIG_KEY_SX_PCAP, capDbm) > 0) && ok;
  identityPrefs.end();
  return ok;
}

bool saveRfConfigToNVS(uint8_t ch, uint8_t sid) {
  if (ch > 125) return false;
  identityPrefs.begin(IDENTITY_NS, false);
  bool ok = identityPrefs.putUChar(CONFIG_KEY_RF_CH, ch) > 0;
  ok = (identityPrefs.putUChar(CONFIG_KEY_RF_SID, sid) > 0) && ok;
  identityPrefs.end();
  return ok;
}

bool saveFireDurationToNVS(uint16_t value) {
  if (value < FIRE_DURATION_MS_MIN) value = FIRE_DURATION_MS_MIN;
  if (value > FIRE_DURATION_MS_MAX) value = FIRE_DURATION_MS_MAX;
  identityPrefs.begin(IDENTITY_NS, false);
  size_t wrote = identityPrefs.putUShort(CONFIG_KEY_FIRE_DUR, value);
  identityPrefs.end();
  if (wrote == 0) return false;
  fireDurationMs = value;
  return true;
}

// The caller retains the storage between passes. Discard an entire
// oversized line so a suffix cannot be interpreted as another command.
bool readSerialLine(char* buf, size_t capacity) {
  static size_t len = 0;
  while (Serial.available()) {
    int c = Serial.read();
    if (c < 0) break;
    if (c == '\r') continue;
    if (c == '\n') {
      bool valid = len < capacity;
      if (valid) buf[len] = '\0';
      len = 0;
      return valid;
    }
    if (!c || len + 1 >= capacity) len = capacity;
    else buf[len++] = (char)c;
  }
  return false;
}

// Handle one provisioning command line. Returns true if the line was a
// provisioning command (whether or not it succeeded). Dongle mode routes
// USB serial lines through here first so the same commissioning commands
// work regardless of role.
// A trace summary exceeds the USB FIFO. Keep one complete line and drain
// only the space advertised by CDC per pass. Never wait for a reader.
static char traceLine[384];
static size_t traceOffset = 0, traceLength = 0;
static uint32_t traceDropped = 0;

void drainReceiverTrace() {
  if (traceOffset == traceLength) return;
  int space = Serial.availableForWrite();
  if (space <= 0) return;
  size_t n = traceLength - traceOffset;
  if (n > (size_t)space) n = space;
  traceOffset += Serial.write((const uint8_t*)traceLine + traceOffset, n);
}

void receiverTrace(const char* fmt, ...) {
  if (traceOffset != traceLength) {
    ++traceDropped;
    return;
  }
  va_list args;
  va_start(args, fmt);
  int n = vsnprintf(traceLine, sizeof(traceLine), fmt, args);
  va_end(args);
  if (n <= 0 || (size_t)n >= sizeof(traceLine)) {
    ++traceDropped;
    return;
  }
  traceOffset = 0;
  traceLength = n;
  drainReceiverTrace();
}

// v47: once-a-second RF trace summary (TRACE 1 or 2). Counters reset after
// each line, so every field is "in the last second" unless noted:
//   rx / bc     addressed / broadcast frames received
//   fifoE / fifoF   empty / full nRF24 TX FIFO observations on receipt
//   loads / cfg / loadFail   accepted writes, config subset, rejected writes
//               same = periodic refreshes
//               skipped because the status hadn't changed; hold = refreshes
//               skipped because a config response was waiting to go out
//   loop / build / proc   longest loop gap, buildStatus() and frame
//               processing time, in microseconds
//   since       ms since the last addressed frame (not reset)
//   gapest / disc   poll-gap estimate and disconnect threshold, ms
void serviceRfTraceSummary() {
  static uint32_t lastMs = 0;
  if (rfTraceLevel == 0) return;
  uint32_t nowMs = millis();
  if (nowMs - lastMs < 1000) return;
  lastMs = nowMs;
  char rssi[24] = {};
  if (isSx() && omni_sx::lastRxRssi() != SX_LQ_NONE)
    snprintf(rssi, sizeof(rssi), " rssi=%d", omni_sx::lastRxRssi());
  receiverTrace("TR S %lu id=%u rx=%u bc=%u fifoE=%u fifoF=%u cfg=%u "
                "loads=%u loadFail=%u same=%u hold=%u loop=%lu build=%lu proc=%lu "
                "since=%lu gapest=%lu disc=%lu conn=%u nb=%d nbd=%u play=%u ch=%u%s disconnects=%u dropped=%lu\n",
                (unsigned long)nowMs, (unsigned)NODE_ID, rft.rx, rft.bcast,
                rft.fifoEmpty, rft.fifoFull, rft.cfgLoads, rft.loads, rft.loadFail,
                rft.loadsSame, rft.cfgHold,
                (unsigned long)rft.loopMaxUs, (unsigned long)rft.buildMaxUs,
                (unsigned long)rft.procMaxUs,
                (unsigned long)(rftLastFrameMs ? nowMs - rftLastFrameMs : 0),
                (unsigned long)pollGapEstimateMs(), (unsigned long)adaptiveDisconnectMs(),
                gotCommand ? 1 : 0, detectedBoards, noBoardsDetected ? 1 : 0,
                isPlaying ? 1 : 0, rfChannel, rssi, rft.disconnects, (unsigned long)traceDropped);
  memset(&rft, 0, sizeof(rft));
}

bool handleProvisioningLine(const char* line) {
  // The host protocol uses lowercase dmxset. Never consume it here.
  if (omni_dmx::handleUsb(line, isDmxReceiver(), otaIsActive())) return true;
  // v47: RF trace. `TRACE` alone reports the level. In a dongle role the
  // same command sets the dongle's trace, whose lines go to the host link.
  if (strncmp(line, "TRACE", 5) == 0 && (line[5] == '\0' || line[5] == ' ')) {
    const char* arg = line + 5;
    while (*arg == ' ') arg++;
    if (*arg) {
      int lv = atoi(arg);
      if (lv < 0 || lv > 2 || (lv == 0 && *arg != '0')) {
        Serial.println(F("ERR TRACE -- usage: TRACE <0|1|2>"));
        return true;
      }
      if (isReceiverRole()) {
        rfTraceLevel = (uint8_t)lv;
        memset(&rft, 0, sizeof(rft));
      } else {
        omni_dongle::setTraceLevel((uint8_t)lv);
      }
    }
    Serial.print(F("OK TRACE "));
    Serial.println(isReceiverRole() ? rfTraceLevel : omni_dongle::traceLevel());
    return true;
  }
  if (strncmp(line, "GETID", 5) == 0) {
    Serial.print(F("NODE_ID="));
    Serial.print(NODE_ID);
    Serial.print(F(" IDENT="));
    Serial.print(RECEIVER_IDENT);
    Serial.print(F(" BOARD_VERSION="));
    Serial.print(boardVersion);
    // v37: flash_omni.py reads RADIO= to pick / guard the image.
    Serial.print(F(" RADIO="));
    Serial.print(!omniPins ? F("unknown") : isSx() ? F("sx1280") : F("nrf24"));
    Serial.print(F(" FW="));
    Serial.print(FW_VERSION);
    // v45: RF2 network key fingerprint (none = not provisioned).
    Serial.print(F(" KEYFP="));
    if (haveRfKey) Serial.printf("%04x", rf2::keyFingerprint(rfKey));
    else Serial.print(F("none"));
    if (omniPins && isReceiverRole()) {
      Serial.printf(" BOARDS=%u CUES=%d", (unsigned)detectedBoards, noBoardsDetected ? 0 : NUM_BOARDS * 8);
    }
    Serial.println();
    return true;
  }

  // v45 (T9): RF2 network key, 32 hex digits, generated by the host and
  // stored in NVS. `SETKEY -` clears it. Only the fingerprint is ever
  // printed back.
  if (strncmp(line, "SETKEY ", 7) == 0) {
    const char* arg = line + 7;
    while (*arg == ' ') arg++;
    if (strcmp(arg, "-") == 0) {
      identityPrefs.begin(IDENTITY_NS, false);
      identityPrefs.remove(CONFIG_KEY_RF_KEY);
      identityPrefs.end();
      haveRfKey = false;
      Serial.println(F("OK SETKEY KEYFP=none"));
      return true;
    }
    rf2::Key k;
    if (!rf2::parseKeyHex(arg, &k)) {
      Serial.println(F("ERR SETKEY -- usage: SETKEY <32 hex digits> | SETKEY -"));
      return true;
    }
    identityPrefs.begin(IDENTITY_NS, false);
    bool ok = identityPrefs.putBytes(CONFIG_KEY_RF_KEY, k.b, sizeof(k.b)) == sizeof(k.b);
    identityPrefs.end();
    if (!ok) {
      Serial.println(F("ERR SETKEY -- save failed"));
      return true;
    }
    rfKey = k;
    haveRfKey = true;
    Serial.printf("OK SETKEY KEYFP=%04x\n", rf2::keyFingerprint(rfKey));
    return true;
  }

  // T26: RF channel / system ID. Must match the dongle's settings.
  if (strncmp(line, "GETRF", 5) == 0) {
    if (!omniPins) {
      Serial.println(F("ERR GETRF -- set board revision first"));
      return true;
    }
    Serial.print(F("RF_CHANNEL="));
    Serial.print(rfChannel);
    Serial.print(F(" RF_SYSTEM_ID="));
    Serial.print(rfSystemId);
    Serial.print(F(" RADIO="));
    Serial.print(radioKind == OMNI_RADIO_SX1280 ? F("sx1280") : F("nrf24"));
    if (isSx()) {
      Serial.print(F(" SX_CHANNEL="));
      Serial.print(omni_sx::effectiveChannel(rfChannel));
      Serial.print(F(" SX_PROFILE="));
      Serial.print(sxProfile);
      Serial.print(F(" SX_POWER_DBM="));
      Serial.print(sxPowerDbm);
      Serial.print(F(" SX_POWER_CAP_DBM="));
      Serial.print(sxPowerCapDbm);
      // v45: link quality of the last frame heard from the dongle.
      if (omni_sx::lastRxRssi() != SX_LQ_NONE) {
        Serial.print(F(" LAST_RSSI_DBM="));
        Serial.print(omni_sx::lastRxRssi());
      }
    }
    Serial.print(F(" TX_POWER_DBM="));
    Serial.print(txPowerAppliedDbm());
    Serial.print(F(" RX_GAIN=0x"));
    Serial.print(rfRxGainNow(), HEX);
    Serial.println();
    return true;
  }

  // v37: radio override. 0 = auto (NVS board version, then probe),
  // 1 = force nRF24 pins on legacy boards, 2 = force SX1280.
  if (strncmp(line, "SETRADIO ", 9) == 0) {
    int v = -1;
    if (sscanf(line + 9, "%d", &v) != 1 || v < 0 || v > 2) {
      Serial.println(F("ERR SETRADIO -- usage: SETRADIO <0 auto|1 nrf24|2 sx1280>"));
      return true;
    }
    if (v == 1 && boardVersion == OMNI_PINS_V12.rev) {
      Serial.println(F("ERR SETRADIO -- board v12 requires SX1280"));
      return true;
    }
    if (!saveRadioOverrideToNVS((uint8_t)v)) {
      Serial.println(F("ERR SETRADIO -- save failed"));
      return true;
    }
    Serial.print(F("OK SETRADIO "));
    Serial.print(v);
    Serial.println(F(" -- restarting"));
    delay(100);
    ESP.restart();
    return true;
  }

  // v37: SX1280 link settings. Profile must match the dongle's. Power is
  // clamped to the cap, and the cap to SX_PWR_HARD_MAX_DBM.
  if (strncmp(line, "SETSX ", 6) == 0) {
    int prof = -1, pwr = 0, cap = 0;
    int n = sscanf(line + 6, "%d %d %d", &prof, &pwr, &cap);
    if (n < 2 || prof < 0 || prof >= omni_sx::PROFILE_COUNT ||
        pwr < -50 || pwr > 50 || (n == 3 && (cap < -50 || cap > 50))) {
      Serial.println(F("ERR SETSX -- usage: SETSX <profile 0-3> <power_dbm> [cap_dbm]"));
      return true;
    }
    int8_t newCap = omni_sx::clampPower((int8_t)(n == 3 ? cap : sxPowerCapDbm), SX_PWR_HARD_MAX_DBM);
    int8_t newPwr = omni_sx::clampPower((int8_t)pwr, newCap);
    if (!saveSxConfigToNVS((uint8_t)prof, newPwr, newCap)) {
      Serial.println(F("ERR SETSX -- save failed"));
      return true;
    }
    Serial.print(F("OK SETSX SX_PROFILE="));
    Serial.print(prof);
    Serial.print(F(" SX_POWER_DBM="));
    Serial.print(newPwr);
    Serial.print(F(" SX_POWER_CAP_DBM="));
    Serial.print(newCap);
    Serial.println(F(" -- restarting"));
    delay(100);
    ESP.restart();
    return true;
  }

  if (strncmp(line, "SETRF ", 6) == 0) {
    int ch = -1;
    int sid = -1;
    int n = sscanf(line + 6, "%d %d", &ch, &sid);
    if (n != 2 || ch < 0 || ch > 125 || sid < 0 || sid > 255) {
      Serial.println(F("ERR SETRF -- usage: SETRF <channel 0-125> <system_id 0-255>"));
      return true;
    }
    if (!saveRfConfigToNVS((uint8_t)ch, (uint8_t)sid)) {
      Serial.println(F("ERR SETRF -- save failed"));
      return true;
    }
    Serial.print(F("OK SETRF RF_CHANNEL="));
    Serial.print(ch);
    Serial.print(F(" RF_SYSTEM_ID="));
    Serial.print(sid);
    Serial.println(F(" -- restarting"));
    delay(100);
    ESP.restart();
    return true;
  }

  if (strncmp(line, "GETBOARD", 8) == 0) {
    Serial.print(F("BOARD_VERSION="));
    Serial.println(boardVersion);
    return true;
  }

  if (strncmp(line, "SETBOARD ", 9) == 0) {
    int newBoardVersion = -1;
    int n = sscanf(line + 9, "%d", &newBoardVersion);
    if (n != 1 || newBoardVersion < 1 || newBoardVersion > OMNI_PINS_V12.rev) {
      Serial.println(F("ERR SETBOARD -- usage: SETBOARD <1-12>"));
      return true;
    }
    if (!saveBoardVersionToNVS((uint8_t)newBoardVersion)) {
      Serial.println(F("ERR SETBOARD -- save failed"));
      return true;
    }
    Serial.print(F("OK SETBOARD BOARD_VERSION="));
    Serial.print(newBoardVersion);
    Serial.println(F(" -- restarting"));
    delay(100);
    ESP.restart();
    return true;
  }

  if (strncmp(line, "WIPEID", 6) == 0) {
    wipeIdentityFromNVS();
    Serial.println(F("OK WIPEID -- restarting"));
    delay(100);
    ESP.restart();
    return true;
  }

  if (strncmp(line, "SETID ", 6) == 0) {
    // Format: "SETID <node_id> <ident> [board_version]"
    int newId = -1;
    int newBoardVersion = -1;
    char newIdent[sizeof(RECEIVER_IDENT)] = {0};
    int n = sscanf(line + 6, "%d %15s %d", &newId, newIdent, &newBoardVersion);
    if (n == 2 && !omniPins) {
      Serial.println(F("ERR SETID -- include the board revision: SETID <node_id> <ident> <board_version>"));
      return true;
    }
    if ((n != 2 && n != 3) || newId < 1 || newId > 65535 ||
        (n == 3 && (newBoardVersion < 1 || newBoardVersion > OMNI_PINS_V12.rev))) {
      Serial.println(F("ERR SETID -- usage: SETID <1-65535> <ident> [board_version 1-12]"));
      return true;
    }
    // The status frame carries at most 8 ident characters (the 10th byte
    // of the old ident field now holds state flags).
    if (strlen(newIdent) > 8) {
      Serial.println(F("ERR SETID -- ident must be at most 8 characters"));
      return true;
    }
    if (n == 3 && !saveBoardVersionToNVS((uint8_t)newBoardVersion)) {
      Serial.println(F("ERR SETID -- board version save failed"));
      return true;
    }
    if (!saveIdentityToNVS((uint16_t)newId, newIdent)) {
      Serial.println(F("ERR SETID -- save failed"));
      return true;
    }
    Serial.print(F("OK SETID NODE_ID="));
    Serial.print(newId);
    Serial.print(F(" IDENT="));
    Serial.print(newIdent);
    Serial.print(F(" BOARD_VERSION="));
    Serial.print(boardVersion);
    Serial.println(F(" -- restarting"));
    delay(100);
    ESP.restart();
    return true;
  }
  return false;
}

// Process one serial line if available. Always safe to call from the main
// loop; it's the host-side hook for `devices/utils/flash_omni.py`.
void serviceSerialProvisioning() {
  static char small[64];
  char *bench = omni_dmx::usbBuffer();
  char *line = bench ? bench : small;
  if (readSerialLine(line, bench ? omni_dmx::USB_CAP : sizeof(small))) handleProvisioningLine(line);
}

// Visual cue for the operator that this unit hasn't been provisioned yet.
// Slow magenta breathing on all three status LEDs. Non-blocking; called
// every loop iter from the unprovisioned branch.
void updateUnprovisionedStatusLEDs() {
  // 2s sine-ish breathing (linear triangle is fine).
  uint32_t cyc = millis() % 2000;
  uint8_t b = (cyc < 1000) ? (uint8_t)((cyc * 200) / 1000)
                           : (uint8_t)(((2000 - cyc) * 200) / 1000);
  for (int i = 0; i < STATUS_LED_COUNT; i++) {
    statusStrip.setPixelColor(i, statusStrip.Color(b, 0, b));
  }
  statusStrip.show();
}

void runPlayLoop() {
  // showStartTime == 0 means no SHOW_START has been accepted since the last
  // reset; never fire against it.
  if (isPlaying && !isPaused && showStartTime != 0) {
    uint64_t now = getSynchronizedTime();
    now = now - showPauseTimeAcc;
    if (now > showStartTime) {
      uint64_t elapsed = now - showStartTime;

      for (uint8_t i = 0; i < 128; i++) {
        if (targetLoaded[i]) {
          if (!targetFiring[i] && !targetFired[i] && elapsed >= targetTimes[i]) {
            targetFiring[i] = true;
            fireStartTime[i] = millis();
            targetFired[i] = true;
            fireChanged = true;
          } else if (targetFiring[i]) {
            if (millis() - fireStartTime[i] >= fireDurationMs) {
              targetFiring[i] = false;
              fireChanged = true;
            }
          }
        }
      }

      if (fireChanged) {
        refreshFiring();
        fireChanged = false;
      }

      bool allFired = true;
      for (uint8_t i = 0; i < 128; i++) {
        if (targetLoaded[i] && !targetFired[i]) { allFired = false; break; }
      }

      if (allFired && controlCues.finished(elapsed)) {
        isPlaying = false;
        startReady = false;
        currentShowId = 0;
        controlCues.unload();
        requestAnim(ANIM_PULSING_YELLOW);
        DBG_PRINTLN("Show complete.");
      }
    }
  }
}

// Boot-time animations (still blocking — only run once at power-up).
void testLEDStrip() {
  for (int i = 0; i < NUM_LEDS; i++) {
    strip.clear();
    if (i > 3) {
      strip.setPixelColor(i - 3, strip.Color(0, 40, 0));
      strip.setPixelColor(i - 2, strip.Color(0, 80, 0));
      strip.setPixelColor(i - 1, strip.Color(0, 130, 0));
    }
    strip.setPixelColor(i, strip.Color(0, 210, 0));
    strip.show();
    delay(30);
  }
  strip.clear();
  strip.show();
}

// Boot "radio up" green pulse: 3 pulses, each 2 * (steps + 1) * delay
// = ~0.3s, so ~0.95s total (was ~2s).
#define GREEN_PULSE_COUNT    3
#define GREEN_PULSE_STEPS    25
#define GREEN_PULSE_DELAY_MS 6

void testLEDStrip_pulsingGreen() {
  const int steps = GREEN_PULSE_STEPS;
  const int delayTime = GREEN_PULSE_DELAY_MS;
  for (int p = 0; p < GREEN_PULSE_COUNT; p++) {
    for (int j = 0; j <= steps; j++) {
      uint8_t b = (j * 255) / steps;
      for (int i = 0; i < NUM_LEDS; i++) strip.setPixelColor(i, strip.Color(0, b, 0));
      strip.show();
      delay(delayTime);
    }
    for (int j = steps; j >= 0; j--) {
      uint8_t b = (j * 255) / steps;
      for (int i = 0; i < NUM_LEDS; i++) strip.setPixelColor(i, strip.Color(0, b, 0));
      strip.show();
      delay(delayTime);
    }
  }
  strip.clear();
  strip.show();
}

// Fixed palette mapping decimal digits 0..9 -> a vivid NeoPixel color.
// Ordering chosen so that consecutive digits are maximally distinct
// (red->blue->yellow->green->purple->cyan->orange->white->pink->lime),
// which is what matters when reading FW_VERSION off the 3 status LEDs
// (see v16 history note). Stored in {R, G, B} order; converted to a
// packed 32-bit color at use time so STATUS_LED_COUNT can change without
// touching this table.
static const uint8_t FW_DIGIT_COLORS[10][3] = {
  {255,   0,   0},  // 0 red
  {  0,   0, 255},  // 1 blue
  {255, 200,   0},  // 2 yellow
  {  0, 255,   0},  // 3 green
  {180,   0, 255},  // 4 purple
  {  0, 255, 255},  // 5 cyan
  {255,  80,   0},  // 6 orange
  {255, 255, 255},  // 7 white
  {255,   0, 120},  // 8 pink
  {160, 255,   0},  // 9 lime
};

// Display a 0..999 number as 3 decimal digits across the 3 status LEDs
// (LED 0 = hundreds, LED 1 = tens, LED 2 = ones) with a slow breath in
// and out. Each digit is colored from FW_DIGIT_COLORS so consecutive
// values are easy to tell apart at a glance. Used by the boot sequence
// to flash both FW_VERSION and NODE_ID; see v16 history note.
// Boot status-LED timing: one breath (in + out) is
// 2 * (STATUS_BREATH_STEPS + 1) * STATUS_BREATH_DELAY_MS, ~0.8s.
#define STATUS_BREATH_STEPS    50
#define STATUS_BREATH_DELAY_MS 8
// How long the battery bars stay lit before the NODE_ID flash.
#define STATUS_BATTERY_HOLD_MS 600

void breatheStatusDigits(uint16_t value) {
  uint16_t v = value % 1000;
  uint8_t digits[STATUS_LED_COUNT];
  digits[0] = (uint8_t)((v / 100) % 10);   // LED 0: hundreds
  digits[1] = (uint8_t)((v /  10) % 10);   // LED 1: tens
  digits[2] = (uint8_t)( v        % 10);   // LED 2: ones

  const int breathSteps = STATUS_BREATH_STEPS;
  const int breathDelay = STATUS_BREATH_DELAY_MS;
  for (int j = 0; j <= breathSteps; j++) {
    uint16_t bb = (j * 255) / breathSteps;
    for (int i = 0; i < STATUS_LED_COUNT; i++) {
      const uint8_t* c = FW_DIGIT_COLORS[digits[i]];
      uint8_t r = (uint8_t)((c[0] * bb) / 255);
      uint8_t g = (uint8_t)((c[1] * bb) / 255);
      uint8_t b = (uint8_t)((c[2] * bb) / 255);
      statusStrip.setPixelColor(i, statusStrip.Color(r, g, b));
    }
    statusStrip.show();
    delay(breathDelay);
  }
  for (int j = breathSteps; j >= 0; j--) {
    uint16_t bb = (j * 255) / breathSteps;
    for (int i = 0; i < STATUS_LED_COUNT; i++) {
      const uint8_t* c = FW_DIGIT_COLORS[digits[i]];
      uint8_t r = (uint8_t)((c[0] * bb) / 255);
      uint8_t g = (uint8_t)((c[1] * bb) / 255);
      uint8_t b = (uint8_t)((c[2] * bb) / 255);
      statusStrip.setPixelColor(i, statusStrip.Color(r, g, b));
    }
    statusStrip.show();
    delay(breathDelay);
  }
  statusStrip.clear();
  statusStrip.show();
}

void statusLEDStartupSequence() {
  // 1st flash: FW_VERSION as 3 decimal digits in the digit-color palette.
  breatheStatusDigits((uint16_t)FW_VERSION);
  delay(100);

  // 2nd flash: battery level (number of lit LEDs = bars; color = level).
  uint8_t batteryLevel = calculateBatteryLevel();
  uint8_t threshold1 = 5 + 82;
  uint8_t threshold2 = 5 + 165;
  uint8_t numLEDsToLight = 1;
  if (batteryLevel >= threshold2)      numLEDsToLight = 3;
  else if (batteryLevel >= threshold1) numLEDsToLight = 2;
  else                                 numLEDsToLight = 1;

  uint8_t batR, batG, batB;
  getBatteryColorRGB(batteryLevel, &batR, &batG, &batB);

  int batSteps = 30;
  int batDelay = 5;
  for (int j = 0; j <= batSteps; j++) {
    uint8_t b = (j * 255) / batSteps;
    statusStrip.clear();
    for (int i = 0; i < numLEDsToLight; i++) {
      statusStrip.setPixelColor(i, statusStrip.Color((batR * b) / 255, (batG * b) / 255, (batB * b) / 255));
    }
    statusStrip.show();
    delay(batDelay);
  }

  delay(STATUS_BATTERY_HOLD_MS);

  if (!isReceiverRole()) {
    // 3rd flash in dongle roles: all yellow. NODE_ID is meaningless here.
    breatheStatusSolid(255, 200, 0);
    return;
  }

  // 3rd flash: the lowest 3 decimal digits of NODE_ID in the same digit-color
  // palette. Unprovisioned units (NODE_ID==0) display all-red(0). The full
  // unprovisioned magenta-breathe pattern still kicks in afterwards from
  // the main loop, so this is just a heads-up, not the only signal.
  breatheStatusDigits((uint16_t)NODE_ID);
}

// Same breath curve as breatheStatusDigits, one color on every status LED.
void breatheStatusSolid(uint8_t r, uint8_t g, uint8_t b) {
  const int breathSteps = STATUS_BREATH_STEPS;
  const int breathDelay = STATUS_BREATH_DELAY_MS;
  for (int pass = 0; pass < 2; pass++) {
    for (int k = 0; k <= breathSteps; k++) {
      int j = (pass == 0) ? k : (breathSteps - k);
      uint16_t bb = (j * 255) / breathSteps;
      uint32_t c = statusStrip.Color((r * bb) / 255, (g * bb) / 255, (b * bb) / 255);
      for (int i = 0; i < STATUS_LED_COUNT; i++) statusStrip.setPixelColor(i, c);
      statusStrip.show();
      delay(breathDelay);
    }
  }
  statusStrip.clear();
  statusStrip.show();
}

// Status LEDs run at most at 50Hz and push the strip only when a pixel
// changed (T24). Comparing against the strip's own buffer (not a private
// cache) keeps this correct after other code (OTA / provisioning
// animations) painted the strip.
#define STATUS_LED_INTERVAL_MS 20

void updateStatusLEDs() {
  static uint32_t lastStatusLedMs = 0;
  if (millis() - lastStatusLedMs < STATUS_LED_INTERVAL_MS) return;
  lastStatusLedMs = millis();
  uint32_t before[3];
  for (uint8_t i = 0; i < 3; i++) before[i] = statusStrip.getPixelColor(i);
  uint64_t now = getSynchronizedTime();
  uint32_t currentMillis = millis();

  if (lastMessageReceivedTime > 0) {
    uint32_t timeSinceMessage = currentMillis - lastMessageReceivedTime;
    uint16_t totalFadeDuration = 100 + RX_MESSAGE_FADE_TIME_MS;
    if (timeSinceMessage < 100) {
      statusStrip.setPixelColor(0, statusStrip.Color(255, 255, 255));
    } else if (timeSinceMessage < totalFadeDuration) {
      uint16_t fadeTime = timeSinceMessage - 100;
      uint8_t b = 255 - ((fadeTime * 255) / RX_MESSAGE_FADE_TIME_MS);
      statusStrip.setPixelColor(0, statusStrip.Color(b, b, b));
    } else {
      statusStrip.setPixelColor(0, statusStrip.Color(0, 0, 0));
      lastMessageReceivedTime = 0;
    }
  } else {
    statusStrip.setPixelColor(0, statusStrip.Color(0, 0, 0));
  }

  uint8_t batteryLevel = calculateBatteryLevel();
  uint8_t batR, batG, batB;
  getBatteryColorRGB(batteryLevel, &batR, &batG, &batB);

  if (isPlaying) {
    statusStrip.setPixelColor(1, statusStrip.Color(128, 0, 128));
    syncFlashStartTime = 0;
  } else {
    uint16_t lst = 2000;
    uint16_t flashTime = 100;
    if (startReady) flashTime = 400;
    uint64_t cyclePos = now % lst;
    if (cyclePos >= (lst - flashTime)) {
      if (syncFlashStartTime == 0 || (now - syncFlashStartTime) >= SYNC_LED_FADE_TIME_MS) {
        syncFlashStartTime = now;
      }
    }
    uint8_t brightness = 0;
    if (syncFlashStartTime > 0) {
      uint64_t fadeElapsed = now - syncFlashStartTime;
      if (fadeElapsed < SYNC_LED_FADE_TIME_MS) {
        brightness = 255 - ((fadeElapsed * 255) / SYNC_LED_FADE_TIME_MS);
      } else {
        brightness = 0;
        syncFlashStartTime = 0;
      }
    }
    if (brightness > 0) {
      statusStrip.setPixelColor(1, statusStrip.Color(
        (batR * brightness) / 255,
        (batG * brightness) / 255,
        (batB * brightness) / 255));
    } else {
      statusStrip.setPixelColor(1, statusStrip.Color(0, 0, 0));
    }
  }

  if (isDmxReceiver()) {
    DmxStatus d = omni_dmx::status();
    uint32_t color = 0;
    if (d.fault || d.state == DMX_FAILED) {
      if ((currentMillis / 250) % 2) color = statusStrip.Color(255, 0, 0);
    } else if (d.state == DMX_LOADING) color = statusStrip.Color(255, 165, 0);
    else if (d.state == DMX_LOADED && startReady) color = statusStrip.Color(255, 0, 255);
    else if (d.state == DMX_LOADED || d.state == DMX_PAUSED) color = statusStrip.Color(0, 255, 255);
    else if (d.state == DMX_PLAYING) color = statusStrip.Color(255, 255, 255);
    statusStrip.setPixelColor(2, color);
  } else if ((expectedTargets > 0 || controlCues.hasEvents()) && !loadComplete) {
    statusStrip.setPixelColor(2, statusStrip.Color(255, 165, 0));
  } else if (loadComplete && !startReady) {
    statusStrip.setPixelColor(2, statusStrip.Color(0, 255, 255));
  } else if (isPlaying && now < showStartTime) {
    statusStrip.setPixelColor(2, statusStrip.Color(255, 0, 255));
  } else if (isPlaying && now >= showStartTime) {
    statusStrip.setPixelColor(2, statusStrip.Color(255, 255, 255));
  } else {
    statusStrip.setPixelColor(2, statusStrip.Color(0, 0, 0));
  }

  bool changed = false;
  for (uint8_t i = 0; i < 3; i++) {
    if (statusStrip.getPixelColor(i) != before[i]) { changed = true; break; }
  }
  if (changed) statusStrip.show();
}

// Averaged so a single noisy sample can't flip the boot role.
OmniBoardSense readBoardSense() {
  const int SAMPLES = 8;
  int32_t sum = 0;
  OmniBoardSense sense = {0, 8191, 0};
  for (int i = 0; i < SAMPLES; i++) {
    const int raw = analogRead(BOARD_CT_PIN);
    if (raw < sense.minimum) sense.minimum = raw;
    if (raw > sense.maximum) sense.maximum = raw;
    sum += raw;
    delay(2);
  }
  sense.average = sum / SAMPLES;
  return sense;
}

// R18 adds 1k per cue module. The end cap grounds the far end.
void setBoardCount(uint8_t count) {
  detectedBoards = count;
  noBoardsDetected = count == 0;
  NUM_BOARDS = count > CUE_CHAIN_MAX_BOARDS ? CUE_CHAIN_MAX_BOARDS : count;
  if (noBoardsDetected) NUM_BOARDS = 1;
  NUM_LEDS = 8 * NUM_BOARDS;
}

// M2: 74HC595 setup/clock-pulse timing. The chip is rated for tens of MHz;
// the original 30us per phase (~0.72ms/byte, up to ~6ms per refreshFiring()
// with 8 boards) was ~30x more margin than needed and serialized with radio
// servicing during dense sequences. 5us keeps a generous ~5x margin for
// longer cue-board ribbon cables / level shifting while cutting shift-out
// time 6x. Drop further toward 1us only after benching on real hardware.
#define SHIFT_OUT_DELAY_US 5
void myShiftOut(uint8_t dataPin, uint8_t clockPin, uint8_t bitOrder, uint8_t val) {
  for (uint8_t i = 0; i < 8; i++) {
    if (bitOrder == LSBFIRST) digitalWrite(dataPin, !!(val & (1 << i)));
    else                      digitalWrite(dataPin, !!(val & (1 << (7 - i))));
    delayMicroseconds(SHIFT_OUT_DELAY_US);
    digitalWrite(clockPin, HIGH);
    delayMicroseconds(SHIFT_OUT_DELAY_US);
    digitalWrite(clockPin, LOW);
    delayMicroseconds(SHIFT_OUT_DELAY_US);
  }
}

// v46: drive the cue chain's shared output enable. v8+ boards invert it
// through an NPN (GPIO high pulls the 595s' /OE low = outputs on, 10k
// pull-up = off); earlier boards wire the GPIO straight to /OE.
void setCueOutputsEnabled(bool enabled) {
  if (enabled && isDmxReceiver()) return;
  bool level = (boardVersion >= 8) ? enabled : !enabled;
  digitalWrite(SHIFT_OUT_OE, level ? HIGH : LOW);
}

// v46: in the receiver role the outputs are enabled only while a cue is
// energised. A 74HC595 has no power-on reset, so a cue board plugged into a
// running receiver wakes with random bits in its output latch; with OE held
// on (as before v46) those drove the fire stage the moment it got power.
// The cue board pulls its /OE up (R825), so with OE off a hot-plugged
// board stays dark until the next write, which shifts and latches the whole
// chain before OE turns on. OE is left as-is during the shift: if it is off,
// nothing is driven; if it is on, another cue is firing and must not blink.
void writeOutputShiftRegister(uint8_t targets[], size_t numTargets) {
  if (isDmxReceiver()) return;
  // Every frame leads with zero bytes for physical boards 9..12. With only
  // eight bytes a previous frame could move into the unaddressable tail.
  uint8_t shiftData[CUE_DETECT_MAX];
  memset(shiftData, 0, sizeof(shiftData));
  bool anyOn = false;

  for (size_t i = 0; i < numTargets; i++) {
    uint8_t index = targets[i];
    uint8_t boardIndex = index / 8;
    uint8_t position = index % 8;
    if (noBoardsDetected || boardIndex >= NUM_BOARDS || boardIndex >= CUE_CHAIN_MAX_BOARDS) continue;
    shiftData[boardIndex] |= (1 << position);
    anyOn = true;
  }

  digitalWrite(SHIFT_OUT_LATCH, LOW);
  for (int i = CUE_DETECT_MAX - 1; i >= 0; i--) {
    myShiftOut(SHIFT_OUT_DATA, SHIFT_OUT_CLOCK, MSBFIRST, shiftData[i]);
  }
  digitalWrite(SHIFT_OUT_LATCH, HIGH);

  setCueOutputsEnabled(anyOn);
}

// Continuity shift-in timing (T24). Was 20us per clock phase and 30us per
// latch phase: ~2.6ms for 8 boards, paid in every buildStatus. Bench with
// the longest supported ribbon before going lower.
#define SHIFT_IN_DELAY_US 2
#define SHIFT_IN_LATCH_DELAY_US 5

void latchShiftRegister() {
  digitalWrite(SHIFT_IN_LATCH, LOW);
  delayMicroseconds(SHIFT_IN_LATCH_DELAY_US);
  digitalWrite(SHIFT_IN_LATCH, HIGH);
  delayMicroseconds(SHIFT_IN_LATCH_DELAY_US);
}

void readInputShiftRegister(uint8_t *buffer, uint8_t numBytes) {
  if (isDmxReceiver()) {
    memset(buffer, 0, numBytes);
    return;
  }
  latchShiftRegister();
  for (int i = numBytes - 1; i >= 0; i--) {
    uint8_t pos = numBytes - i - 1;
    buffer[pos] = 0;
    for (int bit = 7; bit >= 0; bit--) {
      uint8_t reading = digitalRead(SHIFT_IN_DATA);
      if (RECEIVER_USES_V1_CUES) {
        if (NUM_BOARDS % 2 == 1 && i % 2 == 1) reading = !reading;
        else if (NUM_BOARDS % 2 == 0 && i % 2 == 0) reading = !reading;
      }
      if (reading) buffer[pos] |= (1 << bit);
      digitalWrite(SHIFT_IN_CLOCK, HIGH);
      delayMicroseconds(SHIFT_IN_DELAY_US);
      digitalWrite(SHIFT_IN_CLOCK, LOW);
      delayMicroseconds(SHIFT_IN_DELAY_US);
    }
  }
  controlCues.holdContinuity(buffer, numBytes, millis());
}

uint8_t inputPinToBitPosition(uint8_t physicalPin) { return physicalPin - 1; }
uint8_t bitPositionToInputPin(uint8_t bitPosition) { return bitPosition + 1; }

void displayInputStates(uint8_t *shiftInput) {
  // Remember what the strip shows now and only push it if something
  // changed (T24; a full push is ~2ms for 64 LEDs, every 100ms).
  uint32_t before[NUM_LEDS];
  for (int i = 0; i < NUM_LEDS; i++) before[i] = strip.getPixelColor(i);
  for (int i = 0; i < NUM_LEDS; i++) strip.setPixelColor(i, 0);
  for (int boardIndex = 0; boardIndex < NUM_BOARDS; boardIndex++) {
    for (int bitPosition = 0; bitPosition < 8; bitPosition++) {
      uint8_t physicalPin = bitPositionToInputPin(bitPosition);
      uint8_t ledIndex = (boardIndex * 8) + (physicalPin - 1);
      if (targetFiring[ledIndex]) {
        strip.setPixelColor(ledIndex, COLOR_FIRING);
      } else if (controlCues.active(ledIndex)) {
        strip.setPixelColor(ledIndex, COLOR_CTRL_ACTIVE);
      } else if (controlCues.uses(ledIndex)) {
        strip.setPixelColor(ledIndex, (shiftInput[boardIndex] & (1 << bitPosition))
                                          ? COLOR_CTRL_ACHIEVED : COLOR_CTRL_NEEDED);
      } else if (targetFired[ledIndex]) {
        strip.setPixelColor(ledIndex, COLOR_FIRED);
      } else {
        if (shiftInput[boardIndex] & (1 << bitPosition)) {
          if (targetLoaded[(boardIndex * 8) + bitPosition]) strip.setPixelColor(ledIndex, COLOR_CONT_ACHIEVED);
          else                                              strip.setPixelColor(ledIndex, COLOR_CONT_AVAIL);
        } else if (targetLoaded[(boardIndex * 8) + bitPosition]) {
          strip.setPixelColor(ledIndex, COLOR_CONT_NEEDED);
        }
      }
    }
  }
  for (int i = 0; i < NUM_LEDS; i++) {
    if (strip.getPixelColor(i) != before[i]) { strip.show(); return; }
  }
}

void refreshFiring() {
  bool stripChanged = false;
  uint8_t targets[128];
  int index = 0;
  for (int i = 0; i < 128; i++) {
    if (targetFiring[i]) {
      if (i < NUM_LEDS && strip.getPixelColor(i) != COLOR_FIRING) {
        strip.setPixelColor(i, COLOR_FIRING);
        stripChanged = true;
        lastAnimStep = UINT32_MAX;
      }
    }
    if (targetFiring[i] || controlCues.wantsOn(i)) targets[index++] = i;
  }
  writeOutputShiftRegister(targets, index);
  controlCues.noteWritten(millis());
  lastOutputWriteUs = micros();
  if (stripChanged) strip.show();
}

void handleInputMode() {
  // While a non-blocking animation is playing, leave the strip alone — the
  // animation owns it. Status is still serviced separately. Same for a beat
  // flash that is lit (serviceBeatFlash repaints when it ends).
  if (currentAnim != ANIM_NONE) return;
  if (beatFlashLit) return;
  uint8_t* shiftInput = inputSnapshot();
  displayInputStates(shiftInput);
}

void setupBoardPins() {
  if (!omniSelectHardware(boardVersion, radioOverride, &radioProbeRan, &radioProbeFound)) return;
  radioKind = omniPins->radio;
  if (isSx()) boardVersion = omniPins->rev;

  pinMode(SHIFT_OUT_OE, OUTPUT);
  setCueOutputsEnabled(false);
  if (omniPins->oeSense != OMNI_PIN_NONE) {
    pinMode(omniPins->oeSense, INPUT);  // external divider, no internal pulls
  }
  if (omniPins == &OMNI_PINS_V12) {
    pinMode(OMNI_V12_AUXOUT, INPUT);
    pinMode(OMNI_V12_RF_DIO3, INPUT);
    pinMode(OMNI_V12_RF_DIO2, INPUT);
  }

  pinMode(SHIFT_OUT_CLOCK, OUTPUT);
  pinMode(SHIFT_OUT_LATCH, OUTPUT);
  pinMode(SHIFT_OUT_DATA, OUTPUT);

  // This clock is also DMX driver-enable. Do not pulse it until the ID is
  // known. OE remains disabled until a complete zero frame has been latched.
  digitalWrite(SHIFT_OUT_CLOCK, LOW);

  pinMode(SHIFT_IN_CLOCK, OUTPUT);
  pinMode(SHIFT_IN_LATCH, OUTPUT);
  pinMode(SHIFT_IN_DATA, INPUT);
  statusStrip.setPin(STATUS_LED_PIN);
}

// setupBoardPins() has already disabled the output chain. Only the legacy
// high-band path needs the promoter shift registers. Never promote a single
// low sample, or count an intermittently grounded line as a cue board.
void selectBootRole(const OmniBoardSense& sense, uint8_t& hostInputs) {
  hostInputs = 0;
  setBoardCount(sense.cueCount());
  if (sense.grounded()) {
    omniRole = OMNI_ROLE_SWITCHLESS_BASE;
  } else if (sense.dmx()) {
    omniRole = OMNI_ROLE_DMX_RECEIVER;
    digitalWrite(SHIFT_OUT_CLOCK, LOW);  // DE off, including during provisioning
  } else if (sense.high()) {
    writeOutputShiftRegister(nullptr, 0);
    hostInputs = omni_dongle::readHostInputs();
    omniRole = (hostInputs & (1 << HOST_IN_HUB_INDEX)) ? OMNI_ROLE_HUB_DONGLE
                                                       : OMNI_ROLE_DONGLE;
    setCueOutputsEnabled(true);
  } else {
    omniRole = OMNI_ROLE_RECEIVER;
    if (detectedBoards) writeOutputShiftRegister(nullptr, 0);
  }
}

void setup() {
  loadIdentityFromNVS();
  loadRadioConfigFromNVS();
  setupBoardPins();

  // Dongle mode pipelines OTA `flash_data` lines over USB; the default 256B
  // CDC RX buffer drops bytes between loop iterations. Must precede begin().
  Serial.setRxBufferSize(2048);
  // CDC's timeout bounds lock acquisition only. Keep verbose logging
  // disabled in production even when a host is connected.
  Serial.begin(115200);
  Serial.setTxTimeoutMs(50);
  delay(100);

  loadRfKeyFromNVS();
  if (!omniPins) {
    Serial.println(F("Board revision required. Use SETBOARD or SETID with the PCB revision."));
    return;
  }

  // H7: pin the ADC to 13-bit so battery and BOARD_CT thresholds
  // aren't silently broken by a core
  // default of 12-bit (which caps raw at 4095 -> battery always reads min).
  analogReadResolution(13);

  loadFireDurationFromNVS();
  loadRfConfigFromNVS();
  loadRfGenFromNVS();

  const OmniBoardSense sense = readBoardSense();
  uint8_t hostInputs = 0;
  selectBootRole(sense, hostInputs);
  const bool switchlessBase = omniRole == OMNI_ROLE_SWITCHLESS_BASE;

  Serial.print(F("Board Version: ")); Serial.println(boardVersion);
  Serial.print(F("Radio: "));
  Serial.print(isSx() ? F("SX1280") : F("nRF24"));
  if (radioOverride == 1 && isSx()) Serial.print(F(" (ignored nRF24 override)"));
  else if (radioOverride != 0) Serial.print(F(" (NVS override)"));
  else if (radioProbeRan)  Serial.print(radioProbeFound ? F(" (probe found SX1280)") : F(" (probe: none)"));
  Serial.println();
  Serial.print(F("FW Version: "));    Serial.println(FW_VERSION);
  Serial.print(F("Board-count ADC: ")); Serial.println(sense.average);
  if (omniRole == OMNI_ROLE_RECEIVER) {
    Serial.printf("Cue boards: %u detected, %d addressable\n",
                  (unsigned)detectedBoards, noBoardsDetected ? 0 : NUM_BOARDS);
  }
  if (omniRole == OMNI_ROLE_DONGLE || omniRole == OMNI_ROLE_HUB_DONGLE) {
    Serial.print(F("Host inputs: 0b")); Serial.println(hostInputs, BIN);
  }
  Serial.print(F("Role: "));
  if (switchlessBase)                    Serial.println(F("switchless USB base"));
  else if (omniRole == OMNI_ROLE_HUB_DONGLE) Serial.println(F("hub dongle"));
  else if (omniRole == OMNI_ROLE_DONGLE) Serial.println(F("dongle"));
  else if (isDmxReceiver())              Serial.println(F("DMX receiver"));
  else                                   Serial.println(F("receiver"));
  Serial.print(F("Ident: "));         Serial.println(RECEIVER_IDENT);
  Serial.print(F("NODE_ID: "));       Serial.println(NODE_ID);
  Serial.print(F("Fire duration: ")); Serial.print(fireDurationMs); Serial.println(F(" ms"));


  statusStrip.begin();
  statusStrip.clear();
  statusStrip.show();
  // Establish a dark universe before the startup animation or a potentially
  // indefinite radio retry. Without an identity DE stays off.
  if (isDmxReceiver() && isProvisioned && !omni_dmx::start()) {
    Serial.println(F("ERROR: DMX output unavailable"));
  }
  statusLEDStartupSequence();

  if (!isReceiverRole()) {
    OmniDongleConfig cfg;
    cfg.boardVersion       = boardVersion;
    cfg.boardCountAdcBoot  = sense.average;
    cfg.switchlessBase     = switchlessBase;
    cfg.radio              = radioKind;
    cfg.sxProfile          = sxProfile;
    cfg.sxPowerDbm         = sxPowerDbm;
    cfg.sxPowerCapDbm      = sxPowerCapDbm;
    cfg.nrfPowerDbm        = nrfPowerDbm;
    cfg.rxGainRaw          = rfRxGainRaw;
    cfg.rfChannel          = rfChannel;
    cfg.rfSystemId         = rfSystemId;
    cfg.rfKeyFingerprint   = rfKeyFingerprintOrNone;
    cfg.fwVersion          = FW_VERSION;
    cfg.ident              = RECEIVER_IDENT;
    // v60: a switchless base is wired when a computer is connected at boot
    // and WiFi otherwise. A charger or power bank doesn't enumerate.
    cfg.hubMode            = omniRole == OMNI_ROLE_HUB_DONGLE ||
                             (switchlessBase &&
                              !omni_dongle::waitForUsbHost(USB_HOST_WAIT_MS));
    Serial.print(F("Host link: ")); Serial.println(cfg.hubMode ? F("WiFi") : F("USB"));
    cfg.statusStrip        = &statusStrip;
    cfg.statusLedCount     = STATUS_LED_COUNT;
    cfg.hostPixelCount     = HOST_STATUS_PIXEL_COUNT;
    cfg.armInputIndex      = HOST_IN_ARM_INDEX;
    cfg.startInputIndex    = HOST_IN_START_INDEX;
    cfg.manualInputIndex   = HOST_IN_MANUAL_INDEX;
    cfg.rf433OutputIndex   = HOST_OUT_RF433_INDEX;
    cfg.provisioningHook   = handleProvisioningLine;
    omni_dongle::setup(cfg);
    // The dongle only returns from setup() once its radio is up.
    confirmImageOnClient = switchlessBase && cfg.hubMode && otaImagePending();
    if (!confirmImageOnClient) otaMarkAppValidIfPending();
    return;
  }

  if (!isDmxReceiver()) {
    strip.begin();
    strip.clear();
    strip.show();
    strip.updateLength(NUM_LEDS);
    testLEDStrip();
  }

  // Bail out before radio init if we have no identity. The main loop will
  // breathe magenta and service the SETID serial command. Once the host
  // sends `SETID <n> <ident>` we ESP.restart() and re-enter setup() with
  // a real NODE_ID.
  if (!isProvisioned) {
    Serial.println(F("UNPROVISIONED: send `SETID <node_id> <ident>` over serial."));
    return;
  }

  if (isSx()) {
    omni_sx::Config sc;
    fillSxConfig(sc);
    while (!omni_sx::begin(sc, NODE_ID, true)) {
      Serial.println(F("ERROR: SX1280 not responding!"));
      delay(5000);
    }
    Serial.print(F("SX1280 up: ch="));
    Serial.print(omni_sx::appliedChannel());
    Serial.print(F(" profile="));
    Serial.print(sxProfile);
    Serial.print(F(" power_dbm="));
    Serial.print(omni_sx::appliedPowerDbm());
    Serial.print(F(" rx_gain=0x"));
    Serial.println(omni_sx::appliedRxGain(), HEX);
  } else {
  if (boardVersion < 6) SPI.begin(36, 37, 35);
  else                  SPI.begin(35, 33, 34);

  uint8_t radioFailures = 0;
  bool radioStarted = false;
  while (!radioStarted) {
    if (boardVersion < 6) {
      radioStarted = radio.begin(&SPI, RF24_CE_PIN_PRE_V6, RF24_CSN_PIN_PRE_V6);
    } else {
      radioStarted = radio.begin(&SPI, RF24_CE_PIN_V6_PLUS, RF24_CSN_PIN_V6_PLUS);
    }
    if (radioStarted) break;
    if (radioFailures < 3 && ++radioFailures == 3) rollbackPendingOnRadioFailure();
    Serial.println(F("ERROR: Radio not responding!"));
    delay(5000);
  }
  radio.setDataRate(RF24_250KBPS);
  // v44: board default (pre-v6 HIGH, else MAX) unless the host set a level.
  applyNrfRadioPower(false);
  radio.setChannel(rfChannel);
  radio.setRetries(15, 5);
  radio.setCRCLength(RF24_CRC_16);
  radio.setAutoAck(true);
  radio.setAutoAck(0, true);

  // Enable dynamic payloads + ACK payloads. The receiver pre-loads its status
  // into the ACK FIFO; the dongle reads it back as the response to each cmd.
  radio.enableDynamicPayloads();
  radio.enableAckPayload();

  pinMode(15, OUTPUT);

  radio.openReadingPipe(0, receiverReadAddress());
  radio.openReadingPipe(1, broadcastAddress());
  Serial.print(F("Receiver address: 0x"));
  Serial.println((uint32_t)receiverReadAddress(), HEX);
  }  // nRF24

  if (!isDmxReceiver()) {
    zeroTargets();
    testLEDStrip_pulsingGreen();
  }
  Serial.println(F("SUCCESS: Omni started!"));
  Serial.print(F("My name is "));
  Serial.println(RECEIVER_IDENT);

  Serial.print(F("FW Version: "));
  Serial.println(FW_VERSION);

  if(DEBUG_PRINT) {
    Serial.println("DEBUG_PRINT is enabled");
  }

  // Load the first reply before the nRF24 starts accepting requests.
  refreshAckPayload(false);
  if (!isSx()) radio.startListening();

  // Arduino feeds the loop watchdog on each pass after setup.
  enableLoopWDT();

  // H2.2: we've proven radio hardware + NVS identity are healthy, so confirm
  // this OTA image as valid (cancels a pending bootloader rollback). If the
  // image had crashed before reaching here, the bootloader would have rolled
  // back to the previous app instead.
  otaMarkAppValidIfPending();
}

void loop() {
  if (!omniPins) {
    serviceSerialProvisioning();
    delay(10);
    return;
  }
  if (!isReceiverRole()) {
    if (confirmImageOnClient && omni_hub::clientCount() > 0) {
      confirmImageOnClient = false;
      otaMarkAppValidIfPending();
    }
    omni_dongle::loop();
    return;
  }

  drainReceiverTrace();
  // Serial provisioning is always live -- this is the only way to recover
  // a unit whose NODE_ID got wiped, and the only way to re-ID a unit in
  // the field without re-flashing.
  serviceSerialProvisioning();

  if (!isProvisioned) {
    updateUnprovisionedStatusLEDs();
    delay(10);
    return;
  }

  serviceRfSwitch();   // v45 (T13)

  // OTA exclusively owns dispatch after a locally verified idle transition.
  if (otaIsActive()) {
    serviceOtaLoopIteration();
    return;
  }

  // v47 trace: longest gap between receiver loop passes.
  {
    static uint32_t rftLoopUs = 0;
    uint32_t nowUs = micros();
    if (rftLoopUs != 0 && nowUs - rftLoopUs > rft.loopMaxUs) rft.loopMaxUs = nowUs - rftLoopUs;
    rftLoopUs = nowUs;
  }

#if LOOP_TIMING_PRINT
  // Debug: longest gap between loop passes, printed once a second (T24).
  {
    static uint32_t lastLoopUs = 0, maxLoopUs = 0, lastReportMs = 0;
    uint32_t nowUs = micros();
    if (lastLoopUs != 0 && nowUs - lastLoopUs > maxLoopUs) maxLoopUs = nowUs - lastLoopUs;
    lastLoopUs = nowUs;
    if (millis() - lastReportMs >= 1000) {
      Serial.print(F("loop max us: "));
      Serial.println(maxLoopUs);
      maxLoopUs = 0;
      lastReportMs = millis();
    }
  }
#endif

  if (isDmxReceiver()) runDmxLoop();
  else {
    updateControlCues();
    runPlayLoop();
    writeControlCues();
  }

  uint8_t buf[RX_FRAME_CAP];
  uint8_t msgSize = 0;
  bool isBcast = false;
  uint32_t rxMs = 0;
  // Yield to housekeeping between bursts even if the FIFO keeps refilling.
  uint8_t frameBudget = 8;
  while (frameBudget-- && radioNextFrame(buf, sizeof(buf), &msgSize, &isBcast, &rxMs)) {
    uint8_t mType = buf[0];
    uint32_t procStartUs = micros();
    if (isBcast) {
      rft.bcast++;
      if (rfTraceLevel >= 2) {
        receiverTrace("TR b %lu t=%u l=%u\n", (unsigned long)rxMs, mType, msgSize);
      }
      // Broadcast control (T27): no ACK went out, so the ACK payload and
      // the poll-contact bookkeeping are left alone.
      if (mType == BCAST_CONTROL) handleBroadcast(buf, msgSize);
      else if (mType == RF_SWITCH) handleRfSwitch(buf, msgSize, rxMs);
      continue;
    }
    gotCommand = true;
    everConnected = true;
    lastMessageReceivedTime = millis();
    // Feed the adaptive-cadence estimator so the disconnect threshold
    // tracks whatever clockSyncIntervalMs the dongle is running on.
    notePollContact(millis());

    // FIFO occupancy is a local snapshot, not proof of delivery.
    {
      rft.rx++;
      char fifo = '-';
      if (!isSx() && rfTraceLevel) {
        rf24_fifo_state_e fs = radio.isFifo(true);
        fifo = fs == RF24_FIFO_EMPTY ? 'E' : fs == RF24_FIFO_FULL ? 'F'
             : fs == RF24_FIFO_OCCUPIED ? 'O' : '?';
        if (fs == RF24_FIFO_EMPTY) rft.fifoEmpty++;
        if (fs == RF24_FIFO_FULL) rft.fifoFull++;
      }
      if (rfTraceLevel >= 2) {
        receiverTrace("TR r %lu t=%u l=%u gap=%lu rt=%u fifo=%c\n",
                      (unsigned long)rxMs, mType, msgSize,
                      (unsigned long)(rftLastFrameMs ? rxMs - rftLastFrameMs : 0),
                      rftReplyType, fifo);
      }
      rftLastFrameMs = rxMs;
    }

    // Bounds-check each message struct against the wire size before casting.
    switch (mType) {
      case DMX_LOAD_BEGIN:
      case DMX_LOAD_DATA:
      case DMX_LOAD_COMMIT:
      case DMX_SET:
      case DMX_RDM:
        if (isDmxReceiver() && handleDmxFrame(buf, msgSize)) continue;
        break;
      case CTRL_LOAD:
        if (!isDmxReceiver() && !otaIsActive()) handleCtrlLoad(buf, msgSize);
        break;
      case CTRL_SET:
        if (!isDmxReceiver() && !otaIsActive() && msgSize == sizeof(CtrlSet)) handleCtrlSet((const CtrlSet*)buf);
        break;
      case MANUAL_FIRE:
        if (!isDmxReceiver() && msgSize >= sizeof(ManualFireMessage)) handleManualFire((ManualFireMessage*)buf);
        break;
      case CLOCK_SYNC:
        if (msgSize >= sizeof(ClockSyncMessage)) handleClockSync((ClockSyncMessage*)buf, msgSize, rxMs);
        break;
      case START_LOAD:
        if (!isDmxReceiver() && msgSize >= sizeof(StartLoadMessage)) handleStartLoad((StartLoadMessage*)buf);
        break;
      case SHOW_LOAD:
        if (!isDmxReceiver() && msgSize >= sizeof(ShowLoadMessage)) handleShowLoad((ShowLoadMessage*)buf);
        break;
      case SHOW_LOADN:
        if (!isDmxReceiver() && msgSize >= 2) handleShowLoadN((ShowLoadNMessage*)buf, msgSize);
        break;
      case SHOW_START:
        if (msgSize >= sizeof(ShowStartMessage)) handleShowStart((ShowStartMessage*)buf);
        break;
      case BEAT_FLASH:
        if (!isDmxReceiver() && msgSize >= sizeof(BeatFlashMessage)) handleBeatFlash((BeatFlashMessage*)buf);
        break;
      case GENERIC_PLAY:
      case GENERIC_STOP:
      case GENERIC_RESET:
      case GENERIC_PAUSE:
        if (msgSize >= sizeof(GenericMessage)) handleGeneric((GenericMessage*)buf, msgSize);
        break;
      case RESET_DVC:
        resetSystem();
        break;
      case OTA_BEGIN:
        if (receiverIdleForOta() && msgSize >= sizeof(OtaBeginMessage)) {
          handleOtaBegin((OtaBeginMessage*)buf);
          // Queue the next reply before switching rates.
          configResponsePending = false;
          refreshOtaAckPayload();
          if (otaState == OTA_STATE_PREP_OK) {
            delay(2);  // let the radio drain the ACK before we hop
            radioSetOtaRate(otaPendingDataRate);
          }
          // Skip the normal status refresh / disconnect bookkeeping
          // below; we're now in OTA mode for the next iteration.
          lastCmdReceivedMs = millis();
          return;
        }
        break;
      case OTA_QUERY:
        // A poll whose reply carries the current status; nothing to apply.
        break;
      case RECEIVER_CONFIG_QUERY:
        if (msgSize >= sizeof(ReceiverConfigSetMessage)) {
          handleConfigQuery(buf, msgSize);
          // Queue only the config reply for the follow-up CLOCK_SYNC.
          lastCmdReceivedMs = millis();
          continue;
        }
        break;
      default:
        DBG_PRINT("Unknown message type: ");
        DBG_PRINTLN(mType);
        break;
    }

    // A valid config query installed its own reply and continued above.
    // Every other unicast needs a new status, even a malformed query.
    configResponsePending = false;
    refreshAckPayload(false);

    // Trigger non-blocking decorative animations on certain commands.
    if (!isDmxReceiver()) {
      if (mType == SHOW_START)         requestAnim(ANIM_SMOOTH_WAVE);
      else if (mType == GENERIC_RESET) requestAnim(ANIM_SMOOTHER_SWEEP);
    }

    // Stamp in raw millis (monotonic) so the disconnect math is
    // unaffected by handleClockSync mutating clock_offset above.
    lastCmdReceivedMs = millis();
    uint32_t procUs = micros() - procStartUs;
    if (procUs > rft.procMaxUs) rft.procMaxUs = procUs;
  }

  serviceAckRefresh();

  if (!isDmxReceiver()) {
    updateNonBlockingAnim();
    serviceBeatFlash();
  }
  updateStatusLEDs();
  serviceRfTraceSummary();

  // Disconnect detection. Threshold scales with the observed inter-poll
  // gap so the dongle's clockSyncIntervalMs can be retuned at runtime
  // without us false-firing. See pollGapEstimateMs / adaptiveDisconnectMs.
  //
  // IMPORTANT: this uses raw millis() on both sides of the comparison.
  // We deliberately don't use the synchronized clock here -- a
  // handleClockSync() inside the radio.available() loop above can
  // mutate clock_offset, and using `now = millis() + clock_offset`
  // would inject that delta into the disconnect math even though no
  // real time has passed.
  //
  // Crucially, on a true disconnect we re-arm the radio and flash
  // purple so the operator can see the blip, but we DO NOT clear
  // isPlaying. The show is loaded locally with absolute synchronized
  // fire times; a transient RF dropout doesn't invalidate any of that.
  // Killing isPlaying caused receivers that briefly lost contact
  // mid-show to stop firing for the rest of the show, which is much
  // worse than the alternative of firing through the blackout. If the
  // operator wants a hard stop, they can hit the stop button.
  uint32_t nowMs = millis();
  uint32_t discMs = adaptiveDisconnectMs();
  if (nowMs - lastCmdReceivedMs > discMs && gotCommand) {
    rft.disconnects++;
    if (rfTraceLevel >= 1) {
      receiverTrace("TR D %lu disc=%lu since=%lu gapest=%lu\n", (unsigned long)nowMs,
                    (unsigned long)discMs, (unsigned long)(nowMs - lastCmdReceivedMs),
                    (unsigned long)pollGapEstimateMs());
    }
    DBG_PRINT("Disconnect detected (threshold=");
    DBG_PRINT(discMs);
    DBG_PRINTLN("ms, isPlaying=");
    DBG_PRINT(isPlaying ? 1 : 0);
    DBG_PRINTLN(") -- re-arming radio, NOT aborting show");
    if (!isDmxReceiver() && isPlaying) {
      // Visual cue for the operator that this receiver lost the dongle
      // briefly. The animation is non-blocking and lasts ~1s; firing
      // continues on the loaded schedule throughout.
      requestAnim(ANIM_FLASHING_PURPLE);
    }
    gotCommand = false;
    // Reset the gap estimator -- the new cadence will be re-learned from
    // the next few contacts post-reconnect, which is right: a stale
    // pre-disconnect estimate would otherwise inflate the new threshold.
    pollGapCount = 0;
    pollGapNextIdx = 0;
    prevPollMs = 0;
    // Re-arming drops any outstanding config response with the old FIFO.
    configResponsePending = false;
    radioRearm();
    refreshAckPayload(false);
    // Bump lastCmdReceivedMs so we don't re-trigger every loop iter
    // until the next real contact arrives.
    lastCmdReceivedMs = nowMs;
  }

  if (isDmxReceiver()) return;

  // Auto-clear stale firing state if the show loop didn't (defensive).
  bool doRefresh = false;
  for (uint8_t i = 0; i < 128; i++) {
    if (targetFiring[i]) {
      if (millis() - fireStartTime[i] >= fireDurationMs) {
        targetFiring[i] = false;
        doRefresh = true;
      }
    }
  }
  if (doRefresh) refreshFiring();

  if ((millis() - lastInputModeRunTime > INPUT_MODE_INTERVAL)) {
    handleInputMode();
    lastInputModeRunTime = millis();
  }
}
