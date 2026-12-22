# devices/utils

Host-side helpers for building and provisioning OS4 firmware.

## Receiver flow (FW v14+)

Pre-v14 each receiver needed its own custom build because `NODE_ID` and
`RECEIVER_IDENT` were `#define`s in the sketch. v14 moves identity into
the chip's NVS partition (`byh_rx` namespace) so one binary serves the
whole fleet, and identity is written over USB serial after flashing.

Routine USB updates preserve the NVS partition, including the receiver's
node number, ident and board revision. They also reset the OTA selector
so the device boots the newly written app even after an OTA update.

The BYH Omni uses the same partition and provisioning flow with its own
firmware and artifacts:

```bash
devices/utils/build_omni.sh
devices/utils/flash_omni.py --full
```

Its firmware lives in `devices/byh_omni/`, emits `byh_omni_v<N>.*`
artifacts, and stores `NODE_ID`, ident, and board version in the
`byh_omni` NVS namespace. An omni is a receiver, so `flash_omni.py`
mirrors `flash_receiver.py`: routine updates preserve that partition,
`--full` and `--set-id` provision it with `SETID` (ident defaults to
`RX<node_id>`), and `--set-board` sets the board version. With the
base expansion board plugged in the omni boots as a base instead, which
ignores its node ID.

**Omni v12 boards require firmware v52 or later.** For a new v12 board use
`devices/utils/flash_omni.py --full --board-version 12`. The standard Omni
build includes both the v11 and v12 pin maps. From v52, a unit with neither
a stored board revision nor a node ID waits on USB for `SETBOARD` or
`SETID` with the PCB revision. See the [Omni guide](../byh_omni/GETTING_STARTED.md#board-v12-requires-omni-firmware-v52-or-later).

### Settings → Flash → Receiver over USB

Connect the receiver to the computer or Pi running the host bridge. On an
Omni, remove the base expansion board first. Choose the port and hardware
type. A receiver record and a connected base are both optional.

- **Update** takes just the versioned application `.bin`. The host supplies
  the boot selector and checks the running version after reboot.
- **Full install** is for a bare board or recovery. Select the app,
  `.bootloader.bin`, `.partitions.bin` and `.boot_app0.bin` together from
  one build in `devices/byh_omni/bin/` or `devices/os4_receiver/bin/`.
  Enter the node number and board revision. The ident defaults to
  `RX<node>`. This replaces any existing identity and verifies it after
  restart. The host writes each part separately, leaving NVS in place.

Use current builds from the scripts below. **Flash latest** is available
when the host has a trusted release key and the feed offers a compatible
signed build. For a full install the release must include all four files.

If the port is missing or reserved, close the receiver's serial monitor,
hold BOOT, tap RESET, release BOOT and refresh the port list. Check the
selected device before confirming. Keep the board connected until the
host reports **Verified**.

### One-time setup (host)

The shared profile in `firmware.py` requires Arduino CLI 1.4.1 and ESP32 core 3.1.1. Run `devices/utils/build_omni.sh --metadata` to list its exact library versions, target and tag. With the pinned CLI installed, use `--install` once per product in an isolated Arduino profile. Normal builds check local dependencies offline. Omni always builds one dual-radio app.

For a published firmware package use `python3 devices/utils/release.py receiver --dest /path/to/new-directory` with OpenSSL 3 or newer. It validates the signed release and all four files. Pass the resulting app path to the matching USB command with `--bin`. Local builds are for development.

`flash_receiver.py` self-bootstraps a Python venv at `devices/utils/.venv`
on first run and installs `pyserial` + `esptool` into it -- you don't
need to deal with Homebrew Python's PEP 668 protection or manage
dependencies by hand. To rebuild the venv from scratch (e.g. after a
Python upgrade), just `rm -rf devices/utils/.venv` and run the script
again.

### Build

```bash
devices/utils/build_receiver.sh
```

- Reads `#define FW_VERSION` from `devices/os4_receiver/firmware_version.h`.
- Compiles for `esp32:esp32:lolin_s2_mini` via `arduino-cli`.
- Writes the same four files the Arduino IDE produces, into
  `devices/os4_receiver/bin/`:
  - `os4_receiver_v<N>.bin` -- app partition (~340 KB). Flashed at
    `0x10000` for routine updates.
  - `os4_receiver_v<N>.bootloader.bin` -- chip bootloader. Flashed at
    `0x1000` during `--full`.
  - `os4_receiver_v<N>.partitions.bin` -- partition table. Flashed at
    `0x8000` during `--full`.
  - `os4_receiver_v<N>.boot_app0.bin` -- OTA next-app pointer (static
    arduino-esp32 file). Flashed at `0xe000` on updates and full installs.
- Updates `bin/latest.*` symlinks.

To produce new artifacts alongside the old ones, bump `FW_VERSION` in
the version header. Re-running at the same `FW_VERSION` overwrites the existing bins.

### Flash + provision

The default app must match the source version header. With `--bin <path>`, the tool reads the embedded version and uses matching sibling files for a full install. It checks the version reported after restart.

#### Routine update (already-provisioned receiver)

```bash
devices/utils/flash_receiver.py
```

Writes the app at `0x10000` and the boot selector at `0xe000` when
available. Preserves `NODE_ID` and ident. After the flash the script
checks the receiver's identity and running version.

#### First-time flash (virgin chip / recovery)

```bash
devices/utils/flash_receiver.py --full
```

Writes bootloader + partitions + boot_app0 + app in one esptool
invocation -- exactly the four-file layout the Arduino IDE writes for a
fresh upload. **Also preserves NVS**, because the default ESP32-S2
partition table puts NVS at `0x9000-0xdfff`, in the gap between the
partition table (`0x8000-0x8fff`) and `boot_app0` (`0xe000-0xffff`),
and we don't write anything in that gap.

After the flash, prompts for receiver number 1-65535 and sends `SETID
<node_id> RX<node_id>` over serial to provision the new identity. (For
a brand-new chip, NVS is empty after this flash and the receiver boots
into UNPROVISIONED mode -- which is exactly what `SETID` resolves.)

Use this for:
- A brand new ESP32-S2 chip that has never been flashed.
- Recovery after a corrupt partition table or other surgery.
- Whenever the partition layout itself changes (e.g. you added or
  resized a partition in `partitions.csv`).

#### Re-provision (change the receiver number on an existing unit)

```bash
devices/utils/flash_receiver.py --set-id
```

App-only flash followed by an interactive `SETID`. Use this to renumber
a receiver in the field (or to provision one that ended up
unprovisioned for any reason) without wiping the rest of NVS.

Equivalent to `flash_receiver.py` followed by manually sending a
`SETID` command -- but in one step.

#### Skip the prompts

```bash
devices/utils/flash_receiver.py --full --port /dev/tty.usbmodem01 --node 146
# (ident defaults to RX146; pass --ident to override)
```

`--node` and `--ident` work with both `--full` and `--set-id`.

### RF channel and system ID

Receivers (receiver FW with `SETRF`: os4_receiver v32+, omni v36+) store
their RF channel and system ID in NVS; a fresh unit uses channel 85,
system ID 0. They must match the dongle's `rf_channel` / `rf_system_id`,
or the receiver can't be reached. Set them with `--rf CHANNEL SYSTEM_ID`
after any flash, or on their own:

```bash
devices/utils/flash_receiver.py --set-rf --rf 100 3 --port /dev/tty.usbmodem01
devices/utils/set_node_id.py --set-rf --rf 100 3
```

(`flash_omni.py` takes the same options.) The receiver reports the values
in its config response, and the Receivers page shows them.

### Re-provisioning a unit in the field (no flash)

You don't need to re-flash to change `NODE_ID`. Use the dedicated
helper:

```bash
devices/utils/set_node_id.py                            # prompts for everything
devices/utils/set_node_id.py --node 146                 # ident defaults to RX146
devices/utils/set_node_id.py --get                      # just read current ID
devices/utils/set_node_id.py --wipe                     # back to UNPROVISIONED
```

This is the right tool when the chip already has working firmware and
you just need to renumber it. (`flash_receiver.py --set-id` does the
same thing but also re-flashes the app first.)

Under the hood, both scripts open the receiver's USB serial port at
115200 8N1 and send one of these commands -- which the firmware accepts
at any time:

```
GETID
SETID <node_id> <ident>
WIPEID
```

`SETID` and `WIPEID` reboot the chip after writing.

### Behavior summary

| Mode       | Files written              | NVS  | Auto SETID    | When to use            |
| ---------- | -------------------------- | ---- | ------------- | ---------------------- |
| (default)  | app @ 0x10000              | kept | no            | routine updates        |
| `--full`   | bootloader + partitions + boot_app0 + app | kept | yes (prompt) | virgin chip / recovery |
| `--set-id` | app @ 0x10000              | kept | yes (prompt)  | renumber a unit        |

### Troubleshooting

**`Could not configure port: (6, 'Device not configured')` or
`Connecting...` hangs at the "connecting" step.**

The lolin_s2_mini runs its user firmware over USB-CDC, and the chip's
ability to respond to esptool's auto-reset signals (DTR/RTS over USB)
depends on what the user app is doing at the moment esptool tries to
talk. When auto-reset fails, the script automatically prompts you to
put the chip into ROM bootloader mode by hand:

1. Press and HOLD the BOOT button on the receiver.
2. While still holding BOOT, press and release RESET.
3. Release BOOT.
4. Press Enter at the prompt.

The script then retries with `--before no_reset` and the flash
proceeds. Once the new firmware boots, auto-reset usually works again
for the next flash.

If the retry also fails:
- Unplug and replug the receiver to recycle the USB endpoint.
- Make sure nothing else is holding the serial port (Arduino IDE Serial
  Monitor, `screen`, another terminal, etc.).
- Try a different USB cable -- some "charging" cables don't carry data.

**`esptool not found` or `pyserial not installed`.**

`flash_receiver.py` self-bootstraps a venv at `devices/utils/.venv` on
first run. If something is wrong with the venv, just delete it and
re-run:

    rm -rf devices/utils/.venv

### OTA updates

The host checks a fresh signed record, validates the app bytes, and waits for a fresh version report after restart. A cached release can still be displayed offline. Same-version installs cannot prove which build started.
