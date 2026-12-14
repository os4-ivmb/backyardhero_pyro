# Receiver firmware binaries

Build artifacts produced by `devices/utils/build_receiver.sh` land here.

In **Settings → Flash → Receiver over USB**, choose the app for an
**Update**. For a **Full install**, select all four files from one build
and enter the board revision and receiver identity.

- `os4_receiver_v<N>.bin` -- application at **0x10000**.
- `os4_receiver_v<N>.bootloader.bin` -- chip bootloader. Flashed at
  **0x1000** during a `--full` first-time flash.
- `os4_receiver_v<N>.partitions.bin` -- partition table. Flashed at
  **0x8000** during a `--full` first-time flash.
- `os4_receiver_v<N>.boot_app0.bin` -- OTA boot selector at **0xe000**.
  The UI supplies this file automatically for routine updates.

The default ESP32-S2 layout keeps NVS at `0x9000-0xdfff`. The image
writes leave this area intact. Full install then sets the requested
identity over USB.

Symlinks:

- `latest.bin` -> newest `os4_receiver_v<N>.bin`
- `latest.bootloader.bin` -> newest `os4_receiver_v<N>.bootloader.bin`
- `latest.partitions.bin` -> newest `os4_receiver_v<N>.partitions.bin`
- `latest.boot_app0.bin` -> newest `os4_receiver_v<N>.boot_app0.bin`

`FW_VERSION` is read from `#define FW_VERSION` in `firmware_version.h` at
build time. Re-building at the same `FW_VERSION` overwrites all four
files; bump `FW_VERSION` in the header to keep multiple versions
side-by-side.

`.bin` files are gitignored -- these are local build artifacts. Tag
releases in git if you want to pin a particular firmware version.

See `devices/utils/README.md` for the flash workflow.
