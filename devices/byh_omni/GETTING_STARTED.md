# Omni Getting Started Guide

> **Note:** This guide covers the BYH Omni module. For information about other components, see the respective getting started guides.

*(Omni photo placeholder)*

## With a Completed Module

A completed v9 module is fairly straightforward to use.

### Powering On and Charging

#### Turning On/Off
The board is powered on with the switch beneath the USB port. When powered, a large green square will illuminate near the side furthest from the antenna, indicating the board is active.

#### Charging
The board can be charged with any USB-PD compatible charger. The charging status is indicated by a lit square to the left of the charge port:
- **Red**: Currently charging
- **Green**: Fully charged

### Flashing New Firmware

The Omni can be flashed using either method:

Building needs the libraries RF24, Adafruit NeoPixel, ArduinoJson and RadioLib 7.8.1 (`arduino-cli lib install "RadioLib@7.8.1"`). The sketch's `build_opt.h` trims RadioLib to the SX1280 driver in both the IDE and `build_omni.sh`.

**Method 1: Arduino IDE**
1. Select `LOLIN S2 MINI` as the board type
2. Select the appropriate serial port (the device will appear as a serial device)
3. Upload the firmware

**Method 2: esptool (Direct)**
- Run `devices/utils/build_omni.sh` to compile `devices/byh_omni/byh_omni.ino`
  into `devices/byh_omni/bin/byh_omni_v<N>.*` artifacts.
- Run `devices/utils/flash_omni.py` for command-line flashing.
- Starting at v49, one image supports both radios. The original filename works for both.

**Troubleshooting:**
If the board does not show up as a serial device, force boot flash mode by:
1. Exposing the bare board
2. Hold the BOOT micro button on the board
3. While holding BOOT, press the RESET button
4. Release both buttons - the board should now appear in bootloader mode


### Control actions on Omni v59

Update the **base** and every **cue receiver** used by a control action.
Omni v59 supports control actions in USB base, Wi-Fi hub and cue receiver
mode. Omni v58 and earlier lack this support. DMX receivers do not provide
cue outputs.

Both ends must use the same radio. For a v12 base, use SX1280 Omni
receivers with v59 or later. On nRF24 systems, standalone dongles and
receivers support control actions starting with v40.

If the host still reports an unsupported base, check the version on the
connected base after restart. Its status must include bit `0x400` in
`caps`. A compatible cue receiver reports bit `0x02` in `rc2` after the
base reads its configuration.

### Board v12 requires Omni firmware v52 or later

Use the standard Omni image for receivers, USB dongles and Wi-Fi hubs. **Select board revision 12 during the first USB install.** Older firmware accepts the number 12 but drives the v11 GPIOs. Both revisions have an SX1280, so the radio alone cannot identify the PCB.

From the repository root, build and provision a new v12 board with

```bash
devices/utils/build_omni.sh
devices/utils/flash_omni.py --full --board-version 12
```

The installer prompts for a node number. In the host's USB **Full install** screen, the equivalent is to select all four v52 files and enter **12** as the board revision. A blank board waits on USB with the status LEDs off until the board revision is set. For a base without a node ID, send `SETBOARD 12` over USB serial at 115200 after installing v52. Check that `GETID` reports `BOARD_VERSION=12 RADIO=sx1280 FW=52` for this build. Routine updates and `WIPEID` retain the saved revision.

| Signal | v11 GPIO | v12 GPIO |
| --- | --- | --- |
| Battery ADC / board-count ADC | 4 / 3 | 3 / 4 |
| Status LEDs | 17 | 12 |
| Continuity and host inputs | 12 | 13 |
| Output enable | 13 | 14 |
| Output-enable sense | absent | 17, input only |
| Radio DIO1 / BUSY | 37 / 38 | 39 / 40 |

On v12, GPIO37 and GPIO38 carry DIO3 and DIO2. Both stay inputs, as does unused AUXOUT on GPIO8. Firmware v52 reserves the sense input without adding fault detection.

### Boards v11 and v12 (SX1280 radio)
Board v11 replaces the nRF24L01+ with an SX1280 behind the RFX2401C PA/LNA. The v49+ image supports both radios. Board v12 needs the GPIO assignments added in v52.

- **Provisioning v11** — set the board version to 11 with `flash_omni.py --set-board --board-version 11` or `SETBOARD 11` over serial. Existing units with a node ID and no stored revision retain the legacy v10 default and SX1280 probe. The probe selects v11 when it finds an SX1280.
- **One radio per system:** SX1280 receivers only talk to an SX1280 base, and nRF24 receivers to an nRF24 base. The status JSON, `rxcfg` and the host UI show the radio (`rd`: 0 nRF24, 1 SX1280).
- **Channel:** the stored `rf_ch` / host `rf_channel` uses the same numbering (2400 + ch MHz). The SX1280 uses the stored channel as given (0..100 = 2400..2500 MHz) and defaults to 85 (2485 MHz) like the nRF24 fleet.
- **Link settings:** `SETSX <profile> <power_dbm> [cap_dbm]` over serial. Profile 0 = FLRC 1.3M, 1 = FLRC 650k (default), 2 = FLRC 325k, 3 = LoRa SF7/BW800; it must match the base's (host JSON `rf_profile`). Power at the SX1280 pin defaults to -10 dBm (about +15 dBm after the PA) and is capped at -3 dBm, or lower with `cap_dbm` (EU: -7). `GETRF` prints the values in use.
- **Radio power from the host (v44+, both radios):** Settings → Receivers → Radio power sets TX power and RX gain for the base and for receivers (all, or one), over the air for receivers. Each board applies it at once and keeps it in NVS; `SETSX` and the UI share the same SX1280 power setting. TX power is dBm at the chip: nRF24 Min/Low/High/Max = -18/-12/-6/0 (pre-v6 boards stop at High), SX1280 -18 to -3 (under the cap above). RX gain on the SX1280 is automatic or manual 1-13, plus high-sensitivity mode; on the nRF24 it is the LNA boost bit, which only clone chips (Si24R1) act on.
- **Power cap (v45):** Settings → Receivers → Radio power → Power cap sets the most TX power any SX1280 in the system may use (dBm at the chip; the RFX2401C adds about 25 dB). It goes to the base and every connected receiver, is kept in NVS, and lowers any TX power above it. Set it to what your region allows.
- **Changing channel or profile (v45):** Settings → Receivers → Radio power → Channel and link profile moves the base and every connected SX1280 receiver together: *Prepare*, wait for every receiver to show ready, then *Switch now*. A receiver that loses the base afterwards returns to the old settings within 8 s. Refused while armed or with a show loaded. A receiver that was off during the change keeps the old settings until moved.
- **Network key (v45):** the host makes a 128-bit key on first start (`$BYH_CONFIG_DIR/rf_network_key`, mode 0600). `flash_omni.py --rf-key auto` (or `--set-key`) stores it in a board over USB (`SETKEY`); Settings → Receivers → Radio power → *Give base the key* does the same for the base. Boards and the UI only ever show its 4-digit fingerprint (`GETID` ` KEYFP=`). It is groundwork for authenticated RF2 frames, which are not on air yet.
- **Bench override** — `SETRADIO 0|1|2` selects auto, nRF24 or SX1280. Board v12 always uses its own SX1280 map and rejects the nRF24 override.

### Status Lights
There are 3 status lights located by the output port.

**Startup Sequence:**
On power-up, all 3 LEDs will fade white, then display a battery level indication (red = low, yellow = medium, green = full), followed by a purple fade.

**LED Functions (in order from closest to antenna to farthest):**

**1. Message Indicator (LED #1)**
- **White**: Flashes white for 100ms when a message is received from the dongle, then fades out over 1.5 seconds
- **Off**: No recent messages

**2. Sync/Battery Light (LED #2)**
- **Solid Purple**: Show is currently playing
- **Battery Color Flash**: When not playing, flashes at the end of each 2-second cycle with a color indicating battery level:
  - **Red**: Low battery (~0-33%)
  - **Yellow**: Medium battery (~33-66%)
  - **Green**: High battery (~66-100%)
- Flash duration: 100ms normally, 400ms when show is ready to start
- This allows you to verify omnis are synchronized - all omnis should flash at the same time

**3. Show Run State (LED #3)**
- **Orange**: Loading show (receiving firing instructions)
- **Cyan**: Show loaded, waiting to start
- **Magenta**: Show playing but before start time (waiting for synchronized start)
- **White**: Show is actively running
- **Off**: Standing by (no show loaded)


## Dongle and Hub Modes
The base expansion board's 200 kΩ resistor, a bare header and a cue chain without an end cap can all give the same high reading. In v57, eight readings of 7000 or more select the dongle or hub path. Check `Board-count ADC:` and `Role:` in the boot log. A directly attached cap selects a switchless base. See [BOARD_CT detection](BOARD_CT.md) for the 470 Ω DMX ID and the distinction between detected modules (up to 12) and addressable modules (up to 8).

The startup sequence is the same, except the third fade is **yellow** instead of purple.

**USB dongle (hub switch open at boot):** the omni waits for the host to open its USB serial port and then speaks the same protocol as `os4_dongle`.
- **Pulsing blue**: waiting for the host. From v54 it also returns to this when the cable is pulled, the computer sleeps, or the host stops reading for 3 seconds
- **Solid green**: host connected

**Hub dongle (hub switch closed at boot):** the omni starts a WiFi access point instead of waiting for USB, on the channel farthest from the nRF24 channel last used.
- Default network `BYH-Hub-XXXX`, password `backyardhero` (change it!)
- `GET http://192.17.76.1/api/info` describes the hub; a WebSocket at `ws://192.17.76.1/ws` carries the same line protocol as USB serial. Each message holds one or more newline-separated lines: the hub batches its output for up to 20 ms (command acks, switch changes and errors go out at once), so clients must split on newlines. The AP is `192.17.76.1/24`; joined phones are leased from `.2` up.
- **Pulsing yellow**: network up, no devices joined
- **Flashing green**: a device has joined the WiFi but hasn't opened the WebSocket yet
- **Solid green**: a device is connected over the WebSocket

**Switchless base (end cap directly on the omni):** from v60 the omni picks its own link at power-up. With a computer on USB it is a USB dongle. With none after about 3.5 seconds, or only a charger, it is a hub dongle. If a computer appears before any device has joined the WiFi, it restarts as a USB dongle. After the first join it stays on WiFi until the next power cycle.
- It has no real switches. The desktop and Android apps show virtual Arm, Show start and Manual fire switches instead.
- On WiFi the omni holds the switches: `vsw <arm|start|manual> <0|1> <token>` changes one, `{"type":"vsw","t":<token>,"ok":...,"err":...}` answers, and `gpio_status` reports the levels plus `"vsw":{"ok":...,"by":...}` (`by` is the `cid` from the client's `hello`). Status `caps` bit `0x800` advertises this.
- One device controls the switches at a time. They all turn off when it disconnects or is silent for 8 seconds, and stay off when it returns. Any device can turn Arm off.
- Over WiFi, no switch turns on until the default password has been changed and the omni restarted.
- After an update, the new version is kept once a device connects over WiFi. A power cycle before that returns to the previous version.

**WiFi settings commands** (over the WebSocket or USB serial; SSID and password apply on the next boot):
- `wifi_get` replies with a `wifi_cfg` JSON line. The password is never returned, only `pass_set` / `pass_default`.
- `wifi_set {"ssid":"My Hub","pass":"secret123"}` stores either or both (SSID 1-32 bytes, password 8-63 printable ASCII)
- `wifi_set {"txpower":8.5}` sets the AP transmit power in dBm (-1 to 19.5, rounded to the nearest step the ESP32 supports). It applies immediately and is kept across reboots. The default is a low 8.5 dBm: the phone is normally within a few metres, and a strong WiFi transmitter on the same board makes the nRF24 receiver less sensitive whatever the channel. Raise it only if the phone loses the hub at the distance you need. `wifi_cfg` and `/api/info` report it as `txpower_dbm`. The AP always runs at 20 MHz bandwidth.
- `wifi_reset` restores the SSID and password defaults

Base expansion board wiring is configurable at the top of `byh_omni.ino`: input indexes `HOST_IN_ARM_INDEX` (0), `HOST_IN_START_INDEX` (1), `HOST_IN_MANUAL_INDEX` (2), `HOST_IN_HUB_INDEX` (3), the 433MHz output `HOST_OUT_RF433_INDEX` (0), and `HOST_STATUS_PIXEL_COUNT`.


## Building from a Bare Board

If you're building an omni from scratch, you'll need the following components:

### Required Components

**Main Board:**
- V9+ omni board

**RF Components:**
- 2.4GHz antenna
- SMA plug (for antenna connection)

**Power System:**
- 8.4V 18650 battery pack assembly:
  - 2x 18650 batteries
  - 1x 2S battery BMS (Battery Management System)
  - 10k 3950 NTC thermistor (for temperature monitoring)
  - Nickel strip (for battery connections)
  - Heat wrap (for battery pack protection)

**Enclosure:**
- 3D printed housing
- Hardware kit:
  - Screws
  - Standoffs

### Assembly Instructions

> **TODO:** Detailed step-by-step assembly instructions coming soon.
