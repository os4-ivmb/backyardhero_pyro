"""OTA flash mode driver for the BYH dongle/receiver fleet.

This module owns the host side of the OTA wire protocol added in dongle FW
v10 / receiver FW v15. It runs on its own daemon thread and:

  1. Stages the operator-supplied .bin file into memory + computes a
     CRC32 for end-to-end verification.
  2. Sends `flash_begin <ident> <size> <chunks> <crc32_hex> <rate>` to
     the dongle and waits for the matching `{"type":"ota","phase":"begin_ok"}`
     event back.
  3. Streams a bounded window of `flash_data <idx> <hex>` lines. Only
     matching ACKs in contiguous order can advance progress.
  4. Issues `flash_end` once all chunks are acked, then watches for the
     dongle's `phase:done` (receiver came back online post-reboot) or
     `phase:timeout` (30s expired).

The driver publishes per-chunk progress via the daemon's
`update_state_file` so the UI can show a progress bar.

The dongle wire bookkeeping (radio data rate hop, single-receiver pin,
re-listen post-reboot) is entirely on the firmware side; this module
only deals with the serial wire protocol.
"""

from __future__ import annotations

import binascii
import sys
import threading
import time
from dataclasses import dataclass
from enum import Enum
from typing import Optional

from .firmware_confirmation import check_staged, confirm

# Maximum data bytes per OTA_DATA frame. Must match
# `OTA_MAX_CHUNK_BYTES` on the dongle (32-byte radio payload minus the
# 3-byte OtaDataMessage header).
OTA_CHUNK_BYTES = 29
# Four nRF24 lines take at most 304 bytes of the base's 2048-byte USB
# input queue. These bases also support replay of an earlier USB ACK
# (flash_recover level 0) even after a later chunk has reached the receiver.
NRF_USB_WINDOW = 4
NRF_USB_MIN_FW = 15
# Both Windows (BHAR-23) and macOS (Omni v49) lost USB traffic during
# four-deep transfers. Pace each write by its reply on those paths.
# A single nRF command (including the base's RF retries) needs much
# less time than a queued burst or an SX batch.
NRF_SINGLE_ACK_TIMEOUT_S = 1.5
# Both dongles drain serial input before their next heartbeat and status
# checks. Let the queue empty periodically even on a very fast USB link.
USB_DRAIN_INTERVAL = 64
SINGLE_CHUNKS_AFTER_RETRY = 16
# A dongle that advertises `otamax` in its status heartbeat (the byh_omni
# v37+ SX1280 dongle) takes `flash_data` chunks up to that many bytes and
# relays them as windowed radio frames. Anything else gets 29-byte chunks.
OTA_CHUNK_BYTES_MAX = 4096
# Omni v52 advertises six SX frames (702 bytes), but long USB writes
# repeated parts of the command on macOS, overflowing the line parser.
# One OTA_DATA2 frame fits in 248..252 bytes including hex, index and LF.
SX_USB_CHUNK_BYTES = 117
USB_CDC_PACKET_BYTES = 64


def image_radios(version: Optional[str]) -> frozenset:
    """Radios an image drives, from its app descriptor `version` string.

    byh_omni v37+ writes "byh-omni <fw> <radio>,<radio>" (omni_version.h).
    Every older image (and os4_*) carries no list and drives the nRF24 only.
    """
    parts = (version or "").split()
    if len(parts) >= 3 and parts[0] == "byh-omni":
        radios = frozenset(r for r in parts[2].split(",") if r)
        if radios:
            return radios
    return frozenset({"nrf24"})

# Receiver / dongle radio codes (config response reserved[6], status `rd`).
RADIO_NRF24 = 0
RADIO_SX1280 = 1
RADIO_NAMES = {RADIO_NRF24: "nrf24", RADIO_SX1280: "sx1280"}

# How long to wait for an ack/nack on a single chunk before we declare
# the dongle non-responsive and treat the attempt as timed out. The
# dongle's per-chunk RF retries (4 internal + 5 radio-level = ~25 frames
# in FW v14) all happen before it replies, so 5s comfortably covers
# the worst case + a few hundred ms of USB-CDC backpressure.
CHUNK_ACK_TIMEOUT_S = 5.0

# Per-chunk host-level retries on top of the dongle's own retry burst.
# A single nack means the dongle's full retry budget all failed in one
# ~400ms window -- usually a transient deep fade or burst of 2.4GHz
# interference. After waiting NACK_BACKOFF_S the link almost always
# recovers, so we resend the same chunk and continue.
#
# The retry strategy interleaves regular `flash_data` resends with
# escalating `flash_recover` calls (FW v14):
#   attempt 0:      initial flash_data sent by _fill_window
#   attempt 1:      flash_data, or request the missing ACK with level 0
#                   when later chunks are already in flight
#   attempt 2:      flash_data
#   attempt 3:      flash_recover <idx> 0  (REPLAY: stored frame replay)
#   attempts 4,5:   flash_data
#   attempt 6:      flash_recover <idx> 1  (SOFT: + softRadioRecovery)
#   attempts 7,8:   flash_data
#   attempt 9:      flash_recover <idx> 2  (FULL: + radio.begin restart)
#   attempts 10,11: flash_data
#
# At each scheduled escalation we also send `flash_ping` first to confirm
# the dongle's main loop is making progress -- if it doesn't reply
# within PING_TIMEOUT_S we log the timeout and continue within the
# overall progress deadline.
#
# Receiver tolerates duplicate chunkIdx (silently re-acks) so this is
# safe even when the chunk got through but its ACK was lost.
CHUNK_HOST_RETRIES = 12
NACK_BACKOFF_S = 0.05
PING_TIMEOUT_S = 1.5

# Bound retries after a whole chunk retry budget is exhausted. A reboot
# ends the session, since the dongle loses its target and image metadata.
OTA_MAX_RESUMES = 6

# Map host-attempt index to scheduled recovery level.
RECOVERY_SCHEDULE = {
    3: 0,   # REPLAY
    6: 1,   # SOFT
    9: 2,   # FULL
}

# If we've heard nothing from the dongle (no ack/nack/heartbeat/pong)
# for this many seconds during an active job, assume it rebooted (WDT
# tripped, USB hiccup, etc.). The dongle's WDT is 10s in FW v15, plus
# a few seconds of USB re-enumeration overhead -- 20s comfortably
# spans that window. We bail the job cleanly so the UI unblocks; the
# operator can retry once the bridge has reconnected the new device.
DONGLE_SILENCE_ABORT_S = 20.0
# A responsive serial link doesn't mean the receiver is still progressing.
# Both receivers abandon an update after 30s without a new chunk.
PROGRESS_TIMEOUT_S = 30.0
BEGIN_TIMEOUT_S = 10.0

# How long the dongle waits post-`flash_end` for the receiver to reboot
# back onto the standard 250kbps polling. Should match
# `OTA_REJOIN_TIMEOUT_MS` on the dongle so we don't time out before it
# does. Plus a small grace window for the serial round-trip.
REJOIN_DEADLINE_S = 33.0

# Requested radio rate. Firmware throughput also depends on ACK latency.
DEFAULT_DATA_RATE = 2

# --- H2.1: host-side image sanity ------------------------------------------
# ESP32 firmware images start with the 0xE9 magic byte. The ESP-IDF app
# descriptor (`esp_app_desc_t`) sits at a fixed offset of 0x20 from the
# start of the image (right after the 24-byte image header + 8-byte first
# segment header) and begins with its own magic word 0xABCD5432, followed
# by secure_version(4), reserv1[2](8), version[32], project_name[32], ...
# We parse it to (a) reject a structurally-wrong file before sending a
# single chunk, and (b) refuse to flash an image built for a different
# project (e.g. the dongle firmware onto a receiver), which is otherwise
# bootable-but-wrong and bricks the node (H2).
ESP_IMAGE_MAGIC = 0xE9
ESP_APP_DESC_MAGIC = 0xABCD5432
ESP_APP_DESC_OFFSET = 0x20
EXPECTED_PROJECT_NAME = "os4_receiver"

# Request a fresh config report after the receiver rejoins.
POST_DONE_VERIFY_TIMEOUT_S = 8.0


class _HostAbort(Exception):
    pass


class _DongleEnded(Exception):
    """The dongle has already left (or refused) this OTA session."""


class OtaPhase(str, Enum):
    IDLE = "idle"
    SUBMITTED = "submitted"        # accepted into the queue, not started
    PREP = "prep"                  # waiting for begin_ok
    STREAMING = "streaming"        # sending chunks
    FINALIZING = "finalizing"      # flash_end issued, waiting for rejoin
    DONE = "done"
    ERROR = "error"
    ABORTED = "aborted"


@dataclass
class OtaState:
    """Mirror of the active OTA job, copied into /data/state by the daemon."""

    phase: OtaPhase = OtaPhase.IDLE
    target_ident: Optional[str] = None
    total_bytes: int = 0
    total_chunks: int = 0
    chunks_sent: int = 0
    chunks_acked: int = 0
    bytes_acked: int = 0
    # Total host-level retries across the lifetime of the job. Useful as
    # a link-quality indicator -- a transfer with chunks_retried >> 0 is
    # working but on a flaky link.
    chunks_retried: int = 0
    serial_dropped: int = 0  # Last USB drop counter received from the dongle.
    started_ms: Optional[int] = None
    last_event_ms: Optional[int] = None
    error: Optional[str] = None
    rate: int = DEFAULT_DATA_RATE
    radio: Optional[int] = None
    # Actual bytes per `flash_data` chunk after applying transport limits.
    chunk_bytes: int = OTA_CHUNK_BYTES
    max_in_flight: int = 1
    bytes_per_second: float = 0.0
    crc32_hex: Optional[str] = None
    file_name: Optional[str] = None
    # H2.1: parsed from the staged image's esp_app_desc, plus post-flash
    # version verification against the receiver's reported FW.
    image_project: Optional[str] = None
    image_version: Optional[str] = None
    running_version: Optional[int] = None     # receiver fw before OTA
    reported_version: Optional[int] = None    # receiver fw after rejoin
    expected: Optional[dict] = None
    verified: Optional[bool] = None           # True/False once finalized

    def to_dict(self):
        return {
            "phase": self.phase.value,
            "target_ident": self.target_ident,
            "total_bytes": self.total_bytes,
            "total_chunks": self.total_chunks,
            "chunks_sent": self.chunks_sent,
            "chunks_acked": self.chunks_acked,
            "bytes_acked": self.bytes_acked,
            "chunks_retried": self.chunks_retried,
            "serial_dropped": self.serial_dropped,
            "started_ms": self.started_ms,
            "last_event_ms": self.last_event_ms,
            "error": self.error,
            "rate": self.rate,
            "radio": self.radio,
            "chunk_bytes": self.chunk_bytes,
            "max_in_flight": self.max_in_flight,
            "bytes_per_second": self.bytes_per_second,
            "crc32_hex": self.crc32_hex,
            "file_name": self.file_name,
            "image_project": self.image_project,
            "image_version": self.image_version,
            "running_version": self.running_version,
            "reported_version": self.reported_version,
            "verified": self.verified,
            "expected": self.expected,
            "progress_pct": (
                round((self.chunks_acked / self.total_chunks) * 100, 1)
                if self.total_chunks else 0
            ),
        }


class OtaFlashDriver:
    """One-at-a-time OTA driver.

    Lifecycle:
      * `start_job(ident, image_bytes)` - kicks off a background thread
        that drives the protocol to completion. Returns immediately.
      * `abort()` - issues `flash_abort` and tears down the in-flight job.
      * `feed_event(event_dict)` - called from the daemon's serial
        ingestion path on every `{"type":"ota",...}` line so the
        protocol state machine can advance.
      * `state` - the current OtaState (snapshot copy is what the daemon
        embeds in /data/state).
    """

    def __init__(self, parent):
        self.parent = parent  # FireworkDaemon
        self.state = OtaState()
        self._lock = threading.Lock()
        self._event_cond = threading.Condition(self._lock)
        # Replies for the current phase only. Terminal errors are latched
        # separately so a retry or phase change cannot discard them.
        self._pending_events: list[dict] = []
        # Reserve a slot before each send. The serial reader fills the
        # slot, but only the worker can retire it, in ascending order.
        self._in_flight: dict[int, Optional[dict]] = {}
        self._abort_requested = False
        self._thread: Optional[threading.Thread] = None
        self._image: Optional[bytes] = None
        self._last_dongle_event = 0.0
        self._last_progress = 0.0
        self._stream_started = 0.0
        self._last_pong: Optional[dict] = None
        self._last_heartbeat: Optional[dict] = None
        self._ack_timeout = CHUNK_ACK_TIMEOUT_S
        self._sx_usb = False
        self._after_reopen = None
        self._remote_error: Optional[str] = None
        self._rejoined = False
        self._rx_last_chunk = -1

    # ------------------------------------------------------------------
    # H2.1 helpers: image sanity + version verification
    # ------------------------------------------------------------------
    @staticmethod
    def parse_esp_app_desc(image: bytes) -> tuple[str, str]:
        """Parse the ESP32 image header + esp_app_desc_t.

        Returns (project_name, version). Raises ValueError if the bytes
        are not a structurally-valid ESP32 application image (wrong magic
        byte, missing/garbled app descriptor, truncated).
        """
        if len(image) < ESP_APP_DESC_OFFSET + 256:
            raise ValueError("image too small to contain an app descriptor")
        if image[0] != ESP_IMAGE_MAGIC:
            raise ValueError(
                f"bad image magic 0x{image[0]:02x} (expected 0xE9)"
            )
        magic = int.from_bytes(
            image[ESP_APP_DESC_OFFSET:ESP_APP_DESC_OFFSET + 4], "little"
        )
        if magic != ESP_APP_DESC_MAGIC:
            raise ValueError(
                f"bad app descriptor magic 0x{magic:08x} "
                f"(expected 0x{ESP_APP_DESC_MAGIC:08x})"
            )
        base = ESP_APP_DESC_OFFSET
        version = (
            image[base + 16:base + 48].split(b"\x00", 1)[0]
            .decode("ascii", "replace")
        )
        project = (
            image[base + 48:base + 80].split(b"\x00", 1)[0]
            .decode("ascii", "replace")
        )
        return project, version

    @classmethod
    def image_project(cls, image: bytes) -> Optional[str]:
        """project_name from the image's app descriptor, or None if the
        image doesn't parse (start_job reports the real error)."""
        try:
            return cls.parse_esp_app_desc(image)[0]
        except ValueError:
            return None

    def _receiver_reported_fw(self, ident: Optional[str]) -> Optional[int]:
        """Best-effort read of a receiver's last-reported integer FW version
        from the daemon's live telemetry. Returns None if unknown."""
        if not ident:
            return None
        try:
            ph = getattr(self.parent, "protocol_handler", None)
            if not ph:
                return None
            rx = ph.receivers.get(ident)
            if not rx:
                return None
            fw = (rx.get("status") or {}).get("fwVersion")
            return int(fw) if fw is not None else None
        except Exception:
            return None

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def is_busy(self) -> bool:
        with self._lock:
            return self.state.phase not in (
                OtaPhase.IDLE, OtaPhase.DONE, OtaPhase.ERROR, OtaPhase.ABORTED
            )

    def snapshot(self) -> dict:
        """Return a JSON-safe copy of the current state for /data/state."""
        with self._lock:
            return self.state.to_dict()

    def start_job(self, ident: str, image_bytes: bytes,
                  rate: int = DEFAULT_DATA_RATE,
                  file_name: Optional[str] = None,
                  expected_project: str = EXPECTED_PROJECT_NAME,
                  chunk_bytes: int = OTA_CHUNK_BYTES,
                  target_radio: Optional[int] = None,
                  expected: Optional[dict] = None,
                  ) -> tuple[bool, str]:
        """Submit a new OTA job. Returns (ok, message).

        chunk_bytes: the dongle's advertised `otamax` (29 when absent).
        target_radio: the receiver's radio (RADIO_*), when known. An image
        that doesn't drive it is refused: an nRF24-only byh_omni (v36 and
        older) would boot on an SX1280 board with no radio at all.
        """
        if not ident:
            return False, "ident required"
        if not image_bytes:
            return False, "image is empty"
        if rate not in (0, 1, 2):
            return False, "rate must be 0/1/2"

        # H2.1: validate the image BEFORE we touch any state or send a
        # chunk. A structurally-bad file or one built for a different
        # project (e.g. the dongle firmware) is bootable-but-wrong and
        # would brick the receiver -- refuse it up front.
        try:
            image_project, image_version = self.parse_esp_app_desc(image_bytes)
        except ValueError as e:
            return False, f"image sanity check failed: {e}"
        if expected_project and image_project != expected_project:
            return False, (
                f"image is for project '{image_project}', expected "
                f"'{expected_project}' -- refusing to flash a wrong image"
            )
        if target_radio is not None:
            want = RADIO_NAMES.get(int(target_radio))
            have = image_radios(image_version)
            if want is None or want not in have:
                return False, (
                    f"image '{image_version}' drives {', '.join(sorted(have))} but the "
                    f"receiver has radio {want or target_radio} -- refusing to flash "
                    f"firmware that can't run its radio"
                )
        try:
            chunk_bytes = int(chunk_bytes)
        except (TypeError, ValueError):
            chunk_bytes = OTA_CHUNK_BYTES
        if chunk_bytes < OTA_CHUNK_BYTES or chunk_bytes > OTA_CHUNK_BYTES_MAX:
            chunk_bytes = OTA_CHUNK_BYTES

        # otamax is a ceiling. The SX base learns the byte stride from
        # chunk 0, so choose it once, before computing the flash_begin count.
        usb = getattr(self.parent, "dongle_link", "usb") == "usb"
        dongle_radio = getattr(self.parent, "dongle_radio", None)
        sx_usb = usb and (target_radio == RADIO_SX1280 or dongle_radio == RADIO_SX1280)
        if sx_usb:
            chunk_bytes = min(chunk_bytes, SX_USB_CHUNK_BYTES)

        # Only supported nRF24 bases can pipeline commands.
        window = 1
        ack_timeout = CHUNK_ACK_TIMEOUT_S
        if (chunk_bytes == OTA_CHUNK_BYTES and target_radio == RADIO_NRF24
                and dongle_radio == RADIO_NRF24 and usb
                and (getattr(self.parent, "dongle_fw_version", None) or 0) >= NRF_USB_MIN_FW):
            # Docker Desktop runs this daemon on Linux. The serial bridge
            # reports the Mac's actual device path in its config reply.
            port = getattr(self.parent, "serial_addr", None) or ""
            if sys.platform in ("win32", "darwin") or port.startswith(("/dev/cu.", "/dev/tty.")):
                ack_timeout = min(ack_timeout, NRF_SINGLE_ACK_TIMEOUT_S)
            else:
                window = NRF_USB_WINDOW

        if expected is not None and not check_staged(expected, image_bytes):
            return False, "Staged receiver image digest changed."
        running_version = self._receiver_reported_fw(ident)
        if running_version is None and expected:
            running_version = expected.get("running")

        with self._lock:
            if self.state.phase not in (
                OtaPhase.IDLE, OtaPhase.DONE, OtaPhase.ERROR, OtaPhase.ABORTED
            ):
                return False, f"OTA driver busy (phase={self.state.phase.value})"

            total_chunks = (len(image_bytes) + chunk_bytes - 1) // chunk_bytes
            if total_chunks > 0xFFFF:
                return False, "image too large (>2^16 chunks)"

            crc32 = binascii.crc32(image_bytes) & 0xFFFFFFFF
            self._image = image_bytes
            self._abort_requested = False
            self._pending_events.clear()
            self._remote_error = None
            self._ack_timeout = ack_timeout
            self._sx_usb = sx_usb
            self._last_heartbeat = None
            self._last_pong = None
            self._rejoined = False
            self._rx_last_chunk = -1
            self._last_dongle_event = time.monotonic()
            self.state = OtaState(
                phase=OtaPhase.SUBMITTED,
                target_ident=ident,
                total_bytes=len(image_bytes),
                total_chunks=total_chunks,
                chunks_sent=0,
                chunks_acked=0,
                bytes_acked=0,
                started_ms=int(time.time() * 1000),
                last_event_ms=int(time.time() * 1000),
                error=None,
                rate=rate,
                radio=target_radio,
                chunk_bytes=chunk_bytes,
                max_in_flight=window,
                crc32_hex=f"{crc32:08x}",
                file_name=file_name,
                image_project=image_project,
                image_version=image_version,
                expected=expected,
                running_version=running_version,
            )

        self._thread = threading.Thread(
            target=self._run, name=f"ota-{ident}", daemon=True
        )
        self._thread.start()
        self._mark_dirty()
        return True, "queued"

    def abort(self) -> tuple[bool, str]:
        with self._lock:
            if self.state.phase in (
                OtaPhase.IDLE, OtaPhase.DONE, OtaPhase.ERROR, OtaPhase.ABORTED
            ):
                return False, "no active OTA job"
            if self._rejoined:
                return False, "transfer complete, verifying receiver version"
            self._abort_requested = True
            self._event_cond.notify_all()
        # The worker owns the serial stream, including the final abort.
        # An independent write here can overtake begin or race the next job.
        return True, "abort requested"

    def feed_event(self, evt: dict):
        """Latch terminal events even during retry backoff or a ping."""
        with self._event_cond:
            stage = self.state.phase
            if stage not in (OtaPhase.PREP, OtaPhase.STREAMING, OtaPhase.FINALIZING):
                return
            if evt.get("ident") and evt["ident"] != self.state.target_ident:
                return
            phase = evt.get("phase")
            # Preserve the duration of the outage in the failure log.
            # A boot banner is not a reply from the lost session.
            if phase != "reboot":
                self._last_dongle_event = time.monotonic()
            if self._rejoined:
                return
            if phase == "busy" and stage == OtaPhase.PREP:
                self._remote_error = "dongle already in OTA mode"
            elif phase == "reboot" and stage == OtaPhase.STREAMING:
                self._remote_error = "Dongle restarted during the transfer. Retry the update."
            elif phase == "error":
                self._remote_error = evt.get("err") or "dongle error"
                if self._remote_error == "stream_timeout":
                    self._remote_error = "Dongle stopped after 30s without a new chunk confirmation (stream_timeout)."
            elif phase in ("ack", "nack"):
                idx = evt.get("idx")
                if stage != OtaPhase.STREAMING or idx not in self._in_flight:
                    return
                if phase == "nack" and evt.get("fatal"):
                    self._remote_error = f"chunk {idx}: {evt['fatal']}"
                elif self._in_flight[idx] is None or phase == "ack":
                    self._in_flight[idx] = evt
            elif phase == "aborted" and stage != OtaPhase.PREP:
                self._remote_error = "dongle aborted the transfer"
            elif phase == "timeout" and stage == OtaPhase.FINALIZING:
                self._remote_error = "receiver did not rejoin"
            elif ((stage == OtaPhase.PREP and phase == "begin_ok") or
                  (stage == OtaPhase.FINALIZING and phase == "done")):
                if phase == "done":
                    self._rejoined = True
                self._pending_events.append(evt)
            self._event_cond.notify_all()

    def feed_heartbeat(self, hb: dict):
        """A live USB link is not a chunk ACK. Old firmware counts duplicates."""
        with self._lock:
            self._last_dongle_event = time.monotonic()
            if self.state.phase == OtaPhase.STREAMING:
                self._last_heartbeat = hb
                self.state.serial_dropped = hb.get("dropped", 0)

    def feed_pong(self, pong: dict):
        with self._event_cond:
            self._last_dongle_event = time.monotonic()
            self._last_pong = pong
            if self.state.phase == OtaPhase.STREAMING:
                self.state.serial_dropped = pong.get("dropped", 0)
            self._event_cond.notify_all()

    def defer_reopen_sync(self, callback) -> bool:
        """Coalesce bridge reopens. Keep the wire free for the OTA worker."""
        with self._lock:
            if self.state.phase in (OtaPhase.IDLE, OtaPhase.DONE, OtaPhase.ERROR, OtaPhase.ABORTED):
                return False
            self._after_reopen = callback
            return True

    def _set_phase(self, phase: OtaPhase, error: Optional[str] = None):
        after_reopen = None
        with self._lock:
            if phase in (OtaPhase.ERROR, OtaPhase.DONE, OtaPhase.ABORTED):
                # No further sends or shared state changes after publishing
                # a terminal phase. The next job can start immediately.
                self._image = None
                after_reopen, self._after_reopen = self._after_reopen, None
            self._pending_events.clear()
            self._in_flight.clear()
            self.state.phase = phase
            self.state.last_event_ms = int(time.time() * 1000)
            if error is not None:
                self.state.error = error
        self._mark_dirty()
        if after_reopen:
            try:
                after_reopen()
            except Exception as exc:
                print(f"OTA: post-reconnect sync failed: {exc}")

    def _mark_dirty(self):
        # Push a state snapshot up to the daemon's flusher so the WS
        # server gets the new progress immediately rather than at the
        # next heartbeat tick.
        try:
            self.parent.mark_state_dirty()
        except Exception:
            pass

    def _check_interrupted(self):
        """Called under _lock before sends and while waiting."""
        if self._abort_requested:
            raise _HostAbort()
        if self._remote_error:
            raise _DongleEnded(self._remote_error)
        if self.state.phase == OtaPhase.STREAMING:
            now = time.monotonic()
            if now - self._last_dongle_event >= DONGLE_SILENCE_ABORT_S:
                raise TimeoutError(f"dongle silent for {DONGLE_SILENCE_ABORT_S:g}s")
            if now - self._last_progress >= PROGRESS_TIMEOUT_S:
                raise TimeoutError(f"no chunk progress for {PROGRESS_TIMEOUT_S:g}s")

    def _next_event(self, timeout_s: float, idx: Optional[int] = None,
                    detect_gap: bool = False) -> Optional[dict]:
        deadline = time.monotonic() + timeout_s
        with self._event_cond:
            while True:
                self._check_interrupted()
                if idx is not None:
                    reply = self._in_flight[idx]
                    if reply is not None:
                        self._in_flight[idx] = None
                        return reply
                    # USB replies are ordered. A later reply exposes a
                    # missing line without waiting the full five seconds.
                    if detect_gap and any(self._in_flight.values()):
                        return None
                elif self._pending_events:
                    return self._pending_events.pop(0)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return None
                self._event_cond.wait(timeout=min(remaining, 1.0))

    def _send(self, cmd: str):
        with self._lock:
            self._check_interrupted()
        self.parent.send_serial_command(cmd)

    def _send_data(self, idx: int):
        size = self.state.chunk_bytes
        start = idx * size
        line = f"flash_data {idx} {self._image[start:start + size].hex()}"
        # Exact packet multiples can repeat the last USB packet. The
        # daemon adds LF and sxParseHex ignores trailing spaces.
        if self._sx_usb and (len(line) + 1) % USB_CDC_PACKET_BYTES == 0:
            line += " "
        self._send(line)

    def _fill_window(self, limit: int):
        while True:
            with self._lock:
                self._check_interrupted()
                idx = self.state.chunks_sent
                # Drain buffered replies before scheduling more work. In
                # particular, never refill past a known NACK or USB gap.
                if (idx >= self.state.total_chunks or len(self._in_flight) >= limit
                        or (self._in_flight and idx % USB_DRAIN_INTERVAL == 0)
                        or any(self._in_flight.values())):
                    return
                self._in_flight[idx] = None
                self.state.chunks_sent = idx + 1
            self._send_data(idx)

    def _run(self):
        ident = self.state.target_ident
        rate = self.state.rate
        crc32_hex = self.state.crc32_hex
        total_size = self.state.total_bytes
        total_chunks = self.state.total_chunks
        chunk_bytes = self.state.chunk_bytes
        try:
            print(
                f"OTA: starting job ident={ident} bytes={total_size} "
                f"chunks={total_chunks} chunk_bytes={chunk_bytes} rate={rate} "
                f"window={self.state.max_in_flight} "
                f"crc32={crc32_hex}"
            )
            # Phase 1: send flash_begin and wait for begin_ok
            self._set_phase(OtaPhase.PREP)
            self._send(
                f"flash_begin {ident} {total_size} {total_chunks} {crc32_hex} {rate}"
            )
            if not self._next_event(BEGIN_TIMEOUT_S):
                raise TimeoutError("begin: no response from dongle")

            self._stream_started = self._last_progress = time.monotonic()
            self._set_phase(OtaPhase.STREAMING)
            stride = max(1, total_chunks // 200)
            idx = resumes = single_until = 0
            while idx < total_chunks:
                self._fill_window(1 if idx < single_until else self.state.max_in_flight)
                retries = self.state.chunks_retried
                accepted = self._await_chunk_with_retry(idx)
                if self.state.chunks_retried != retries:
                    single_until = self.state.chunks_sent + SINGLE_CHUNKS_AFTER_RETRY
                if accepted:
                    idx += 1
                    if idx % stride == 0:
                        self._mark_dirty()
                    continue
                if resumes >= OTA_MAX_RESUMES:
                    raise TimeoutError(f"chunk {idx} exhausted retries and {resumes} resumes")
                resumes += 1
                # A receiver may report a gap. Never skip unacknowledged
                # data on the strength of a heartbeat or a future index.
                idx = min(idx, self._rx_last_chunk + 1)
                with self._lock:
                    self._in_flight.clear()
                    self.state.chunks_sent = idx
                print(f"OTA: resume #{resumes} at chunk {idx}")

            print(f"OTA: streamed {total_size} bytes at {self.state.bytes_per_second / 1024:.2f} "
                  f"KiB/s, retries={self.state.chunks_retried} serial_dropped={self.state.serial_dropped}")
            self._set_phase(OtaPhase.FINALIZING)
            self._send("flash_end")
            if not self._next_event(REJOIN_DEADLINE_S):
                raise TimeoutError("rejoin timeout")
            self._finalize_done_with_verify()
        except _DongleEnded as e:
            self._finish_error(str(e), release=False)
        except _HostAbort:
            self._finish_error("host abort", aborted=True)
        except Exception as e:
            self._finish_error(str(e) or type(e).__name__, release=not self._rejoined)

    def _finish_error(self, reason: str, *, aborted=False, release=True):
        # Even a missed begin_ok or complete USB silence can leave a live
        # dongle pinned to the receiver. Try once before releasing the job.
        if release:
            try:
                self.parent.send_serial_command("flash_abort")
            except Exception as exc:
                print(f"OTA: flash_abort failed: {exc}")
        state = self.snapshot()
        if state["phase"] == "streaming":
            print(f"OTA: last heartbeat={self._last_heartbeat}, last pong={self._last_pong}, "
                  f"seconds since reply={time.monotonic() - self._last_dongle_event:.2f}, "
                  f"since progress={time.monotonic() - self._last_progress:.2f}")
        print(f"OTA: {state['target_ident']} {state['phase']} stopped at "
              f"{state['chunks_acked']}/{state['total_chunks']} chunks, "
              f"retries={state['chunks_retried']} serial_dropped={state['serial_dropped']}: {reason}")
        self._set_phase(OtaPhase.ABORTED if aborted else OtaPhase.ERROR, reason)

    def _wait_for_pong(self, timeout_s: float) -> Optional[dict]:
        with self._lock:
            self._last_pong = None
        self._send("flash_ping")
        with self._event_cond:
            self._event_cond.wait_for(
                lambda: self._last_pong or self._abort_requested or self._remote_error,
                timeout=timeout_s,
            )
            self._check_interrupted()
            return self._last_pong

    def _await_chunk_with_retry(self, idx: int) -> bool:
        """Retire the oldest chunk, holding all later replies during recovery."""
        replay = False
        for attempt in range(CHUNK_HOST_RETRIES):
            if attempt:
                with self._lock:
                    self.state.chunks_retried += 1
                level = RECOVERY_SCHEDULE.get(attempt)
                if replay:
                    # The receiver may already be past idx. Its normal
                    # reply would then name a later chunk. Ask the base
                    # for the specific cached ACK before resending data.
                    self._send(f"flash_recover {idx} 0")
                elif level is None:
                    self._send_data(idx)
                else:
                    pong = self._wait_for_pong(PING_TIMEOUT_S)
                    print(f"OTA: chunk {idx} recovery level={level}, pong={pong}")
                    self._send(f"flash_recover {idx} {level}")

            evt = self._next_event(self._ack_timeout, idx, detect_gap=attempt == 0)
            if evt and evt["phase"] == "ack":
                end = min(self.state.total_bytes, (idx + 1) * self.state.chunk_bytes)
                # SX has one command in flight. A different byte offset
                # means the base and host disagree on what was appended.
                if self._sx_usb and evt.get("bytes") != end:
                    raise ValueError(f"SX OTA chunk {idx}: receiver reported {evt.get('bytes')} "
                                     f"bytes, expected {end}. Check the USB connection.")
                with self._lock:
                    del self._in_flight[idx]
                    if idx >= self.state.chunks_acked:
                        self._last_progress = time.monotonic()
                        self.state.chunks_acked = idx + 1
                        self.state.bytes_acked = end
                        elapsed = self._last_progress - self._stream_started
                        if elapsed > 0:
                            self.state.bytes_per_second = round(self.state.bytes_acked / elapsed, 1)
                    self.state.last_event_ms = int(time.time() * 1000)
                self._rx_last_chunk = idx
                return True
            if evt and evt.get("got_ack"):
                last = int(evt.get("last", 0xFFFF))
                if 0 <= last < idx:
                    self._rx_last_chunk = last

            # A window can produce ON i followed by OA i+1..i+3. Sending
            # the old data again only gets the receiver's *latest* index.
            # Ask for OA i explicitly, even if the first reply was a NACK.
            with self._lock:
                replay = (attempt == 0 and self.state.chunks_sent > idx + 1
                          and (evt is None or any(
                              reply and reply["phase"] == "ack"
                              for later, reply in self._in_flight.items() if later > idx)))
            print(f"OTA: chunk {idx}, attempt {attempt + 1}/{CHUNK_HOST_RETRIES}, "
                  f"serial_dropped={self.state.serial_dropped}, reply={evt or 'missing'}")
            self._mark_dirty()
            if replay:
                continue
            with self._event_cond:
                self._event_cond.wait_for(
                    lambda: self._abort_requested or self._remote_error,
                    timeout=min(1.0, NACK_BACKOFF_S * (attempt + 1)),
                )
                self._check_interrupted()
        return False

    def _finalize_done_with_verify(self):
        ident = self.state.target_ident
        result = confirm(
            self.state.expected, self.state.running_version,
            lambda: self.parent.protocol_handler.firmware_reports.get(ident),
            lambda: self.parent.protocol_handler.fetch_receiver_config(ident),
            timeout=POST_DONE_VERIFY_TIMEOUT_S,
        )
        with self._lock:
            self.state.reported_version = result["reported_version"]
            self.state.verified = result["verified"]
        self._set_phase(OtaPhase.DONE if result["verified"] else OtaPhase.ERROR, result["error"])
