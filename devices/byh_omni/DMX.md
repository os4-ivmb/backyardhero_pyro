# Omni v57 DMX firmware handoff

Development build for the ESP32-S2FN4R2 and the revision 9 DMX expansion design. The same image contains the physical host Omni, cue receiver and DMX receiver roles. The host UI, host daemon, cloud, board design and installer are separate work. No physical acceptance results or published release accompany this change.

## Bench checks

The existing LOLIN S2 Mini build profile selects ESP32-S2, 4 MB flash, two OTA app slots and PSRAM initialization. On a provisioned unit, the DMX role requires all eight BOARD_CT samples in the inclusive 350–575 range at boot with a 470 Ω ID resistor (R1). The cue output-enable stays off. The first two checks on USB at 115200 are the boot line `Role: DMX receiver` and `DMXSTAT`.

- Expect `psram_total=2097152` and `show_buffer=131072` for the fitted 2 MiB PSRAM. A zero buffer means manual output remains available but a show load reports error 2. Driver fault 4 means output did not start.
- `DMXSET 1 1000 2000 ff` requests full level on channel 1 after a one-second fade and returns it to zero after a two-second hold. Test on a lighting fixture with a known channel map. `DMXSET 1 0 0 00*256` and `DMXSET 257 0 0 00*256` clear both halves of the universe on the bench.
- `RDMFIND` runs asynchronously and lists discovered UIDs. `RDMADDR <12-digit-hex-UID> <1-512>` changes the fixture address and reads it back. The controller uses the prototype manufacturer prefix `0x7ff0` and a device serial derived from the chip MAC. Confirm an assigned manufacturer ID before production.
- Manual levels survive radio loss. Use bounded holds for momentary effects. This role is for lighting and haze only.

## Host integration

Update the physical host Omni first. Check `caps & 0x200` and the receiver's `pf & 0x20`. A DMX receiver reports zero cue boards and `c:[0,0]`. Its separate `dmxupd` line carries the state and progress. All five command lines use the existing optional `#<seq>` prefix and `K` results.

```text
dmxbegin  <ident> <showId> <gen> <bytes> <crc32> 0
dmxdata   <ident> <gen> <seq> <hex>
dmxcommit <ident> <gen> <crc32>
dmxset    <ident> <channel> <fade_ms> <hold_ms> <hex>
dmxrdm    <ident> <op> <index> <uid> <value> <offset>
```

Use decimal integers including CRC32. Text channels start at 1. Radio channels start at 0. Send 28 data bytes per nRF24 piece or 118 per SX1280 piece, except for the last piece. Keep at most eight load requests outstanding. Resume at `dmxupd.seq` after a drop. A successful `K` confirms delivery. Wait for `st=2` and matching `gen` and `crc` before arming.

The receiver accepts separate bytes, a repeated byte such as `ff*256`, or adjacent coarse/fine pairs such as `w:bf405a80`. A single message can carry 23 separate bytes or 11 pairs on nRF24, 113 bytes or 56 pairs on SX1280. Split larger commands in the host. A repeat can cover up to 256 channels on either radio.

Stop zeros the levels and preserves load progress or a loaded show. Reset also discards the show. A natural end holds the last levels and requires a reload. Pause freezes show time only. An accepted OTA update clears all levels.

### RDM decisions for review

- Allow one job per receiver. On `dmxrdm.res=1`, wait for `dmxupd.rdm=0` and repeat the identical line once. This retrieves the cached result with the original job ID. Radio retries of that poll also use the cache. Retrieve the actual address or mode from the returned entry. After FIND, use LIGHT (op 2) for each zero-based index below `of`.
- A load, start, stop, reset or OTA cancels the current job. Stop immediately publishes zeros. If Identify was active, broadcast Identify Off at the next permitted exchange. RDM traffic including cleanup is inhibited while loading, loaded, playing or paused. A stopped but loaded show may therefore delay cleanup until a reset or natural end.
- A live receiver list and pending replies exist only in RAM. Simulated tests cover a lost radio reply. A reboot or loss of a completed USB reply can require a fresh read-back before repeating a setting change.

## Verification

From the repository root, run the firmware checks without a connected board.

```sh
python3 -m unittest discover -s devices/tests -v
devices/byh_omni/tests/run_dmx_engine_tests.sh
devices/byh_omni/tests/run_rdm_tests.sh
devices/byh_omni/tests/run_rf2_tests.sh
```

The receiver simulation uses the real adapter, engine and selected sketch handlers with simulated GPIO, UART, heap, clock and ACK behavior. It cannot measure timing or electrical behavior.

Check [BOARD_CT detection](BOARD_CT.md) across revisions and supplies. The sketch now defers the cue-chain clear until after identification and skips it for DMX. Verify DRIVE stays low through detection and check isolated rail startup and physical cue output-enable.

Still open under firmware specification §11.2 are DMX and RDM timing under radio load, bias and line faults, sustained output, 128 KiB transfers with loss on both radios, synchronization with cue receivers, fixture zeroing and slow pans, mixed-vendor RDM and power-cycle persistence, OTA on hardware and cue-only regression. No fixed timing lead has been applied.
