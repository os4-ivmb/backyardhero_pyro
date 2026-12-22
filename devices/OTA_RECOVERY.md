# Receiver OTA recovery audit

December 14, 2026 · USB base with nRF24 · Dedicated and Omni dongle roles

The reported failure was a stalled transfer around 40–60% followed by a dongle that appeared locked. No local log captured the failing transfer. The following failures were reproduced in software or identified in the source. The exact trigger on the physical unit is still open.

## What can happen midway

| Finding | Effect | Change |
| --- | --- | --- |
| The USB watchdog saved `millis() \| 1` and used zero as a sentinel. | A dropped reply at tick 60,000 stored 60,001. A check during the same tick read 4,294,967,295 ms elapsed and immediately restarted both simulated dongles. A reboot discards the OTA session. | Store the actual tick and the blocked write size separately. Require eight seconds of persistent blockage with the port open. |
| Polling paused during OTA while expiry and its serial log messages continued. | The daemon default of 30 s is clamped to 60 s by the dongle. A long update could remove every registered receiver and generate a burst of USB output. The active transfer has its own target, so pruning alone does not prove it stopped the transfer. | Suspend expiry during OTA and allow one inactivity interval after polling resumes. Leave real contact times unchanged. |
| Compact ACKs checked USB space, while GPIO heartbeats and OTA lifecycle messages could block. | The installed ESP32-S2 core has a 64-byte CDC transmit buffer. Its write loop can spin while connected with no room. GPIO updates continue about every ten seconds. | Bound these JSON writes during OTA, delimit partial lines and count dropped output. Re-ack an identical nRF24 retry from cache without advancing progress twice. Reject truncated chunks before transmission. |
| A responsive dongle had no deadline for streaming. | Losing the host, its abort, the initial reply or the final command could leave the main loop running forever with polling paused. Heartbeats and pongs alone could also keep the host retrying after an error. | End streaming after 30 s without a new chunk. Use elapsed monotonic time for streaming and rejoin. The host also stops after 20 s of dongle silence and attempts cleanup before accepting a retry. |

An example illustrates why elapsed time matters. The checked-in 1,063,248-byte dual-radio Omni image takes 36,664 chunks on nRF24. At a simulated 3 ms per chunk, a 60-second expiry falls near 55%. This is a timing example. It does not establish the actual throughput, expiry setting or cause of the field failure.

## BHAR-23 on Windows

Host 0.42.2 and dedicated dongle v38 stopped at 8,351 of 13,539 confirmed chunks (61.7%). Earlier radio retries received replies. Near the stall, chunk replies disappeared, a ping went unanswered and the bridge reopened COM5 twice before the host stopped. A new attempt reached 27.3% and reported `stream_timeout` at about 50 seconds. The dongle issues that error after 30 seconds without confirming another chunk. The logs cannot establish which part of the link first stopped working.

The Windows host now waits for each nRF24 USB reply and retries a missing reply after 1.5 seconds on supported bases. On a serial reopen the daemon defers clock and receiver registration traffic until OTA finishes. A boot message during streaming ends the job because a restart loses the session.

Dedicated dongle v39 can disconnect and reconnect USB once per stall while retaining its session. It tries this after four seconds of blocked output or eight seconds without a transfer attempt or new progress. Cached replies and pings alone cannot postpone recovery. The 30-second progress deadline still runs. The receiver needs no protocol change.

## RX157 on macOS, December 17

The local Docker daemon sent the 392,608-byte dedicated v38 image through an Omni v49 USB base with four nRF24 chunks in flight. On two runs the bridge lost the port and the base reported `reset_reason=3` after 3,552 and 4,816 confirmed chunks. This records a software reset. The v49 USB output watchdog calls `esp_restart()` after eight seconds of persistent blockage, but the boot message cannot identify the caller. The earlier replies with `last=144` and `last=2404` came from a receiver already ahead of the host's retries.

On a third attempt, progress slowed to about one chunk per second, then stopped at 2,628. The bridge reopened twice without a boot message. The host ended the job after 20 seconds of silence. This run establishes a loss of communication. The initiating fault remains unknown.

The daemon now uses the single-chunk Windows pacing on macOS, including a Linux container connected to a Mac serial port. This change works with the existing v49 base. Omni v50 also brings the dedicated base's USB recovery to the Omni USB role. If a full restart is still necessary, the boot message can include `cause=ota_usb_tx_stall` or `cause=ota_usb_connect_failed`.

## RX348 on macOS, December 22

Both SX1280 Omnis ran v52. After `begin_ok`, the USB base reported `WARN: Serial buffer overflow` and `C?NFS`. Its heartbeats and pongs still showed zero data attempts when the host retried chunk 0. The USB recovery and 30-second timeout followed the overflow.

The base advertised `otamax=702`. The first hex command took 1,418 bytes including LF, within the 1,536-byte parser buffer. A read-only identity query of the same length reproduced the overflow through the Mac bridge. Batches of read-only queries in long writes produced extra replies. Writes ending exactly on a 64-byte boundary also produced a second command fragment. These tests did not isolate which USB component repeated data.

The host now caps SX USB chunks at one 117-byte radio frame before calculating the count for `flash_begin`. Full commands take 248–252 bytes, a range that returned the expected number of replies in the USB tests. The host adds a trailing space if a line including LF would fill an exact number of 64-byte packets. The base ignores this space when decoding hex. Each SX acknowledgement must match the expected byte offset. Existing v52 bases accept the shorter commands.

An offline replay through the bridge and compiled Omni data handlers delivered all 9,078 chunks of the 1,062,064-byte v52 image, including recovery from a lost radio frame and a missing USB reply. The bytes and CRC32 (`00941a10`) matched. The hardware checks used read-only commands. Reinstalling v52 over v52 still yields an unconfirmed version because both builds report the same number.

## Measuring transfer speed

The panel reports average firmware bytes acknowledged per second from the start of streaming through the most recent progress. The estimate excludes the handshake, reboot and version check. The radio bit rate only describes the time spent sending bits over the air.

Check the daemon's `OTA: starting job` log for the window size. Windows and macOS use `window=1`. Other hosts can queue four 29-byte chunks with a USB nRF24 base on firmware v15 or newer. They drain the queue every 64 chunks to let the base service its heartbeat. SX1280 and unknown or older bases use `window=1`.

The host counts only contiguous, individually acknowledged chunks. If a later reply arrives first, the host asks the base to replay the missing acknowledgement. After a retry, the host drains outstanding work and sends the next 16 chunks individually. The retry count covers host requests. The base can make multiple radio attempts without incrementing that count.

## How to interpret a recurrence

Capture elapsed time, the last chunk index, the receiver and dongle firmware versions, and the corresponding daemon and bridge log window. The settings panel shows host retries and the last USB drop count received from the dongle. A completely blocked link may prevent the latest count from reaching the host.

- Rising `serial_dropped` shows that the dongle could not deliver complete replies. Older firmware may report cumulative drops across jobs.
- On dedicated v39 and Omni v50 or later, `usb_reconnects` in the last heartbeat counts USB recovery attempts. `None` means the field was absent. `Dongle boot` in the daemon log records a restart if its boot message reached the host.
- Repeated `nack` responses with `got_ack=false` and continuing heartbeats show a live serial path with no usable receiver acknowledgment.
- `stream_timeout` or `no chunk progress` means new data stopped advancing even if other messages continued.
- `not in OTA stream phase` means the dongle no longer has the expected session. Correlate it with bridge reopen events or a reset. Reopening the port alone does not establish a reset.
- `rejoin timeout` is a separate phase after the host sent the final command. A timeout cannot establish which image booted.

## Verification and remaining work

- An offline replay paired the daemon with the compiled Omni v50 chunk handlers and the staged RX157 v38 image (CRC32 `4552609c`). With simulated lost replies, missing input at chunk 2,628, blocked output at 3,552 and a truncated command at 4,816, the simulated receiver got all 13,539 chunks in order. The bytes matched the staged image after two USB reconnects and no full reset.
- The Windows simulation transfers 392,608 synthetic bytes with interruptions at chunks 3,696 and 8,351. A separate in-memory run paired the host worker with the compiled v39 chunk handlers and the local 392,752-byte v38 receiver image. It recovered from lost input, blocked output and lost replies, with a byte-for-byte match. The local image differs from the release in BHAR-23.
- [Firmware simulations](tests/test_dongle_ota.py) compile the C++ handlers from both sketches against a fake serial port, clock and radio. They cover same-tick checks, clock rollover, persistent blockage, interrupted JSON, a lost midpoint ACK, short frames, expiry and abandoned streams.
- [Host simulations](../host/pythings/tests/test_ota_recovery.py) exercise the worker and serial parser, including silence at each stage, ongoing heartbeats without progress, fatal replies, cancellation during recovery, a handler replacement and a subsequent job.
- In a separate in-memory run, the actual dedicated v37 and dual-radio Omni v48 app images were replayed with USB replies dropped at 40%, 50% and 60%. Both byte streams matched their source images. Neither image was installed on a device.
- The dedicated and Omni sketches compiled with the local ESP32 3.1.1 profile and passed the repository's app image checks. No binaries were published.

Physical validation remains outstanding. On an isolated bench with no pyrotechnics or initiators connected, compare elapsed time and chunk index across repeated transfers. Check that a brief reader pause recovers without a reset, an abandoned stream releases the base, and all previously registered receivers return to polling. Hardware USB behavior, radio loss, flash writes and reboot behavior were not exercised by the simulations.
