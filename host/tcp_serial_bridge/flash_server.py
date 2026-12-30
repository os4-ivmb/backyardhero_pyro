"""HTTP flasher endpoint for the host-side TCP-to-serial bridge.

Why this lives in the bridge: the dongle's USB-CDC port is owned by the
bridge process. To flash the dongle from the UI we need the same hands
that drive the serial forwarder to release the port, run esptool, and
reopen the port -- doing this from a separate process would be a race
on /dev/byh_dongle.

Architecture:

    Browser ── POST /api/system/dongle_flash ──► Next.js
                                                  │
                                                  ▼
                                          /tmp/ota_staging/<job>/<kind>.bin
                                          /tmp/d_cmd/<ts>-dongle-flash.json
                                                  │
                                                  ▼
                                            Daemon (container)
                                                  │
                                  POST 9001/flash_dongle│ JSON paths
                                                  ▼
                                  ┌─────────────────────────┐
                                  │ flash_server (this file)│
                                  │  ── pause(serial)       │
                                  │  ── esptool subprocess  │
                                  │  ── resume(serial)      │
                                  └─────────────────────────┘
                                                  │
                                                  ▼
                                              dongle (USB-CDC)

API surface (all under 127.0.0.1:9001):

    POST /hub_wifi
        Read with {host}. Save with {host, session, changes}, where changes
        contains ssid, pass, or both. Uses only the existing wireless session.

    POST /flash_dongle
        Body: {
            "mode": "app" | "full",
            "files": { "0x10000": "/path/app.bin", "0xe000": ... },
            "port":  optional override (defaults to bridge's current port)
        }
        Returns 202 with {"job_id": ...} on accept, 409 if a job is
        already in flight.

    GET /flash_dongle/status
        Returns the current snapshot dict (phase, pct, error, log_tail,
        ...). Always 200; phase=='idle' when no job has ever run.

    POST /flash_dongle/continue
        Operator has manually entered the bootloader (BOOT+RESET dance).
        The driver thread is parked in `needs_manual_reset`; this wakes
        it up to retry esptool with --before no_reset.

    POST /flash_dongle/abort
        Kill the in-flight esptool subprocess and tear down the job.
        The bridge's serial forwarders will auto-reconnect to whatever
        is on the port afterwards (works whether the abort succeeded
        cleanly or left the dongle in some half-flashed state).

Endpoint format chosen for simplicity: tiny stdlib http.server, no
streaming. The daemon polls /flash_dongle/status at ~5Hz; that's
plenty for a transfer that takes ~30s end to end.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Optional

# The shared esptool helpers (dongle_flasher.py) live in devices/utils. Add
# that dir to sys.path so the bridge venv (which installs only its deps, not
# dongle_flasher itself) can import them. The location differs by deployment:
#   - source checkout / Docker: <repo>/devices/utils (two levels up from here)
#   - desktop bundle: there is no repo tree; build-resources.mjs ships a copy
#     under resources/devices/utils and the supervisor exports
#     BYH_DEVICES_UTILS_DIR pointing at it.
# Try the explicit env first, then both layout candidates; fall back to the
# source-checkout guess so a missing copy yields an actionable ImportError.
_REPO_ROOT = Path(__file__).resolve().parents[2]


def _resolve_devices_utils() -> Path:
    here = Path(__file__).resolve()
    candidates = []
    env_dir = os.environ.get("BYH_DEVICES_UTILS_DIR")
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.append(_REPO_ROOT / "devices" / "utils")      # source checkout
    candidates.append(here.parents[1] / "devices" / "utils")  # desktop bundle
    for cand in candidates:
        if (cand / "dongle_flasher.py").is_file():
            return cand
    return _REPO_ROOT / "devices" / "utils"


_DEVICES_UTILS = _resolve_devices_utils()
if str(_DEVICES_UTILS) not in sys.path:
    sys.path.insert(0, str(_DEVICES_UTILS))

import receiver_flash  # noqa: E402
from hub_link import HubLink, HubLinkError  # noqa: E402
from serial_monitor import SerialMonitorHub  # noqa: E402
from dongle_flasher import (  # noqa: E402
    APP_ONLY_OFFSETS,
    FULL_FLASH_OFFSETS,
    ESPRESSIF_VID,
    find_esptool,
    build_esptool_cmd,
    list_dongle_ports,
    resolve_dongle_port,
)


# Listen address for the flasher HTTP API.
#
# This endpoint lets any caller start/abort dongle flash jobs (DoS at
# minimum, arbitrary-firmware flashing at worst), so it must NOT be
# exposed on the LAN / Wi-Fi AP interface (C4.1). We bind the same
# address as the :9000 forwarder via BYH_BRIDGE_BIND:
#
#   * Docker Desktop (mac/Windows): host.docker.internal forwards to the
#     host's loopback, so the default 127.0.0.1 bind works.
#   * Docker Engine on Linux (Raspberry Pi): host.docker.internal ->
#     host-gateway resolves to the docker bridge gateway IP (e.g.
#     172.17.0.1). The launcher (start.sh) sets BYH_BRIDGE_BIND to that
#     gateway so the container can reach us while wlan0 AP clients
#     cannot. A bare 127.0.0.1 bind would ECONNREFUSE the daemon there.
#
# Previously this bound 0.0.0.0, exposing 9001 to every AP client.
FLASH_HTTP_HOST = os.environ.get("BYH_BRIDGE_BIND", "127.0.0.1")
FLASH_HTTP_PORT = 9001

# Cap on log buffer kept in memory per job. esptool produces ~1KB of
# output for a routine flash; 4000 lines is plenty of headroom for the
# noisiest verbose-mode runs without letting a stuck loop eat RAM.
LOG_TAIL_LINES = 4000

# How long /flash_dongle/continue will wait for an operator before the
# job times out. 5 minutes is roomy enough for "find the dongle, mash
# BOOT+RESET, click the button" but short enough that a forgotten job
# doesn't keep the serial port hostage forever.
NEEDS_MANUAL_RESET_TIMEOUT_S = 300.0

# Bound the wait for the child to start and contact the chip. Never use
# the connection timeout to limit erase, write or verification time.
ESPTOOL_CONNECT_TIMEOUT_S = 20.0

# After a failed auto-reset, the ESP32-S2 ROM bootloader takes a moment
# to re-enumerate on the USB bus as a new serial device. Poll for it for
# up to this long before concluding the chip didn't hop ports. ~3s is
# comfortably longer than the observed re-enumeration latency (typically
# <1s on Windows) without making a genuinely-stuck flash feel sluggish.
PORT_REDETECT_TIMEOUT_S = 3.0
PORT_REDETECT_POLL_S = 0.25


# ---------------------------------------------------------------------------
# esptool stderr parsing
# ---------------------------------------------------------------------------

# esptool emits in-place progress with carriage returns:
#   "Writing at 0x00010000... (12 %)\r"
# We surface those as `phase=writing, pct=12` so the UI bar moves
# smoothly. Plain newlines (errors, "Hash of data verified.", etc.) are
# captured as log lines.
# v4 uses "... (42 %)", v5 uses "[==>   ] 42.1% 123/456 bytes...".
_RE_WRITING_PCT = re.compile(r"Writing at 0x([0-9a-fA-F]+)\s*(?:\.\.\.\s*\(|\[[^]]*\])\s*(\d+)(?:\.\d+)?\s*%")
_RE_CONNECTING  = re.compile(r"Connecting\.\.\.")
_RE_CONNECTED = re.compile(
    r"Chip is ESP32|Connected to ESP32|Chip type:\s*ESP32|Uploading stub|"
    r"Stub running|Flash will be erased|Erasing flash|Writing at 0x"
)
_RE_VERIFY      = re.compile(r"Hash of data verified")
_RE_RESET       = re.compile(r"Hard resetting")
_RE_LEAVING     = re.compile(r"Leaving\.\.\.")


def _classify_line(line: str) -> tuple[str, dict]:
    """Map an esptool progress fragment to a (phase, extras) tuple.

    Returns ('', {}) when the line doesn't change the public phase.
    """
    m = _RE_WRITING_PCT.search(line)
    if m:
        return "writing", {
            "current_offset": "0x" + m.group(1),
            "current_offset_pct": int(m.group(2)),
        }
    if _RE_CONNECTED.search(line):
        return "preparing", {}
    if _RE_CONNECTING.search(line):
        return "connecting", {}
    if _RE_VERIFY.search(line):
        return "verifying", {}
    if _RE_LEAVING.search(line) or _RE_RESET.search(line):
        return "rebooting", {}
    return "", {}


# ---------------------------------------------------------------------------
# Job state
# ---------------------------------------------------------------------------

class FlashJob:
    """One in-flight (or finished) dongle flash.

    Lifecycle:
        idle -> preparing -> connecting -> preparing -> writing -> verifying
             -> rebooting -> done
        any -> needs_manual_reset (if auto-reset failed) -> writing ...
        any -> error | aborted

    Thread safety: every public attribute is read/written under
    `_lock`. Snapshots returned to HTTP clients are deep-ish copies.
    """

    PHASES = (
        "idle",
        "preparing",
        "connecting",
        "writing",
        "verifying",
        "rebooting",
        "needs_manual_reset",
        "provisioning",
        "done",
        "error",
        "aborted",
    )

    def __init__(self, job_id: str, mode: str, files: dict[str, str], file_names: dict[str, str]):
        self.job_id = job_id
        self.receiver = None
        self.identity = None
        self.mode = mode  # "app" or "full"
        # offset (e.g. "0x10000") -> absolute path on host filesystem.
        self.files = files
        # offset -> displayed file name (for the UI). Same keys as files.
        self.file_names = file_names

        self._lock = threading.Lock()
        # Wakes the worker thread out of needs_manual_reset wait.
        self._continue_event = threading.Event()
        # Set to request a clean abort. The worker checks this between
        # phases and on subprocess output; it also kills the esptool
        # subprocess directly via _process.
        self._abort_event = threading.Event()
        self._process: Optional[subprocess.Popen] = None

        self.phase = "preparing"
        self.error: Optional[str] = None
        # The serial device esptool is currently targeting. Starts as the
        # bridge's configured port; updated if we follow the dongle to a
        # re-enumerated bootloader port.
        self.port: Optional[str] = None
        # Set when auto-detection found the dongle on a *different* port
        # than where it started (the COM3 -> COM4 hop). Surfaced in the UI
        # as "followed dongle from X to Y".
        self.detected_port: Optional[str] = None
        # Operator-chosen port from /flash_dongle/continue {port}. Takes
        # precedence over auto-detection on the post-continue retry.
        self.chosen_port: Optional[str] = None
        # Candidate serial ports as of the last time we got stuck, so the
        # UI can offer an inline picker. List of {device, vid, pid, desc}.
        self.available_ports: list[dict] = []
        # Why we parked in needs_manual_reset, so the UI can show the
        # right guidance: "reset_failed" (chip likely needs a real
        # BOOT+RESET) vs "port_changed_unresolved" (it re-enumerated but
        # we couldn't confidently pick the new port).
        self.stuck_reason: Optional[str] = None
        self.started_ms = int(time.time() * 1000)
        self.last_event_ms = self.started_ms
        self.ended_ms: Optional[int] = None
        # 0..100 across the whole job (averaged across written regions).
        self.overall_pct = 0
        # Current region being written; useful when full-flash mode is
        # bouncing between bootloader/partitions/app and the operator
        # wants to know which one is moving the bar.
        self.current_offset: Optional[str] = None
        self.current_offset_pct: int = 0
        # ring buffer of (timestamp, line) tuples for the UI log view.
        self.log_tail: deque[tuple[int, str]] = deque(maxlen=LOG_TAIL_LINES)
        self._partial_line = ""
        # esptool exit code on completion (0 on success).
        self.exit_code: Optional[int] = None
        # Total bytes we asked esptool to write, summed across files.
        # Used to weight each region's pct into the overall_pct so the
        # bar advances ~linearly with wall-clock time.
        self.total_bytes = 0
        for path in files.values():
            try:
                self.total_bytes += os.path.getsize(path)
            except OSError:
                pass
        # Per-offset weighting. We cache size at job start so the
        # overall_pct math stays consistent even if the file is
        # rewritten mid-flash (which shouldn't happen, but defense in
        # depth).
        self._offset_sizes = {
            offset: (os.path.getsize(p) if os.path.isfile(p) else 0)
            for offset, p in files.items()
        }
        # Offsets we've already finished writing -- their full byte count
        # is already part of "completed" when we compute overall_pct.
        self._completed_offsets: set[str] = set()

    # --- snapshot for HTTP ------------------------------------------------
    def snapshot(self) -> dict:
        with self._lock:
            lines = [line for _, line in list(self.log_tail)[-80:]]
            if self._partial_line:
                lines.append(self._partial_line)
            return {
                "job_id": self.job_id,
                "identity": self.identity,
                "mode": self.mode,
                "phase": self.phase,
                "error": self.error,
                "port": self.port,
                "detected_port": self.detected_port,
                "available_ports": list(self.available_ports),
                "stuck_reason": self.stuck_reason,
                "started_ms": self.started_ms,
                "last_event_ms": self.last_event_ms,
                "ended_ms": self.ended_ms,
                "overall_pct": self.overall_pct,
                "current_offset": self.current_offset,
                "current_offset_pct": self.current_offset_pct,
                "exit_code": self.exit_code,
                "total_bytes": self.total_bytes,
                "files": {
                    offset: {
                        "name": self.file_names.get(offset, os.path.basename(p)),
                        "bytes": self._offset_sizes.get(offset, 0),
                    }
                    for offset, p in self.files.items()
                },
                # Last 80 lines is enough for the UI to show the operator
                # "what just happened"; full log is only available
                # locally on the host.
                "log_tail": lines[-80:],
            }

    # --- internal helpers -------------------------------------------------
    def _set_phase(self, phase: str, *, error: Optional[str] = None) -> None:
        with self._lock:
            if phase not in self.PHASES:
                phase = "error"
                error = error or f"unknown phase {phase!r}"
            self.phase = phase
            self.last_event_ms = int(time.time() * 1000)
            if error is not None:
                self.error = error
            if phase in ("done", "error", "aborted"):
                self.ended_ms = self.last_event_ms

    def _append_log(self, line: str) -> None:
        line = line.rstrip()
        if not line:
            return
        with self._lock:
            self.log_tail.append((int(time.time() * 1000), line))

    def _update_progress(self, current_offset: Optional[str], current_pct: int) -> None:
        with self._lock:
            if current_offset is not None:
                # esptool reports the absolute address of each chunk, often
                # zero-padded, not the region's original write offset.
                address = int(current_offset, 16)
                if current_pct == 100 and self.current_offset:
                    # v5 reports the exclusive end address on completion.
                    address = int(self.current_offset, 16)
                current_offset = max((o for o in self.files if int(o, 16) <= address),
                                     key=lambda o: int(o, 16), default=current_offset)
                # If we just moved on to a new offset, treat the previous
                # one as fully complete for the overall_pct calculation.
                # This is what makes the bar march from 0->100 across a
                # full-flash run instead of resetting at every region.
                if self.current_offset and self.current_offset != current_offset:
                    self._completed_offsets.add(self.current_offset)
                self.current_offset = current_offset
            self.current_offset_pct = max(0, min(100, current_pct))

            total = max(1, self.total_bytes)
            done_bytes = sum(
                self._offset_sizes.get(o, 0) for o in self._completed_offsets
            )
            cur = self.current_offset
            if cur is not None and cur not in self._completed_offsets:
                cur_size = self._offset_sizes.get(cur, 0)
                done_bytes += int(cur_size * (self.current_offset_pct / 100.0))
            self.overall_pct = int(round(100.0 * done_bytes / total))
            self.last_event_ms = int(time.time() * 1000)


class FlashServerState:
    """Process-wide flasher state. There is exactly one instance.

    Owns the `current_job` slot (single-job-at-a-time policy enforced
    here) and the BridgeIO callbacks for pausing/resuming the serial
    forwarder.
    """

    def __init__(self, bridge_io: "BridgeIO"):
        self._lock = threading.Lock()
        self.current_job: Optional[FlashJob] = None
        self._next_job_seq = 1
        self.bridge_io = bridge_io
        self.last_finished_snapshot: Optional[dict] = None
        self.monitor = SerialMonitorHub(bridge_io.current_port)

    def receiver_ports(self):
        return receiver_flash.ports(self.bridge_io.receiver_base_port(), self.monitor.list())

    def start_monitor(self, port, baud):
        # Serialize acquisition with submit. A receiver can change its COM
        # name at reset, so defer new monitors until it has returned.
        with self._lock:
            job = self.current_job
            if job and job.receiver and job.phase not in ("done", "error", "aborted"):
                return False, "A receiver USB flash is in progress."
            return self.monitor.start(port, baud)

    def _alloc_job_id(self) -> str:
        with self._lock:
            seq = self._next_job_seq
            self._next_job_seq += 1
        return f"dflash-{int(time.time())}-{seq}"

    def submit(self, mode: str, files: dict[str, str], file_names: dict[str, str], cleanup_dir: Optional[str] = None,
               receiver: Optional[dict] = None) -> tuple[bool, str, Optional[FlashJob]]:
        with self._lock:
            if self.current_job is not None and self.current_job.phase not in (
                "done", "error", "aborted"
            ):
                return False, f"another job is in flight (phase={self.current_job.phase})", None
            job_id = f"dflash-{int(time.time())}-{self._next_job_seq}"
            self._next_job_seq += 1
            job = FlashJob(job_id, mode=mode, files=files, file_names=file_names)
            # Temp dir holding bridge-staged firmware bytes (set when the
            # daemon sent inline content_b64). The worker removes it when the
            # job finishes so we don't leak ~0.5MB per flash into the OS temp.
            job.receiver = receiver
            job._cleanup_dir = cleanup_dir
            self.current_job = job
        return True, "ok", job

    def status_snapshot(self) -> dict:
        with self._lock:
            job = self.current_job
            last = self.last_finished_snapshot
        if job is None:
            return {
                "phase": "idle",
                "job_id": None,
                "last": last,
            }
        snap = job.snapshot()
        snap["last"] = last
        return snap

    def stash_finished(self, snap: dict) -> None:
        with self._lock:
            self.last_finished_snapshot = snap


class BridgeIO:
    """Adapter the bridge implements so the flash server can pause /
    resume serial forwarding without importing tcp_serial_bridge globals.

    The bridge constructs one of these and hands it to start_flash_server().
    """

    def __init__(
        self,
        pause_serial: Callable[[], None],
        resume_serial: Callable[[], None],
        current_port: Callable[[], str],
        set_port: Optional[Callable[[str], None]] = None,
        receiver_base_port: Optional[Callable[[], str]] = None,
        reserve_receiver: Optional[Callable[[bool], None]] = None,
        current_hub: Optional[Callable[[], Optional[HubLink]]] = None,
    ):
        self.pause_serial = pause_serial
        self.resume_serial = resume_serial
        self.current_port = current_port
        # Optional: lets the flasher tell the bridge "the dongle now lives
        # on this port" so the post-flash auto-reconnect targets the right
        # device after a re-enumeration. No-op if the bridge didn't wire
        # one up (older bridge, CLI test harness, etc.).
        self.set_port = set_port
        self.receiver_base_port = receiver_base_port or current_port
        self.reserve_receiver = reserve_receiver or (lambda reserved: None)
        self.current_hub = current_hub or (lambda: None)


# ---------------------------------------------------------------------------
# Flash worker thread
# ---------------------------------------------------------------------------

def _spawn_esptool(
    job: FlashJob,
    port: str,
    before: str,
) -> subprocess.Popen:
    """Build and start an esptool subprocess for `job`."""
    flash_pairs: list[tuple[str, Path]] = [
        (offset, Path(path)) for offset, path in job.files.items()
    ]
    # Sort by offset numerically so esptool writes bootloader (0x1000)
    # first, then partitions, etc. This isn't strictly required (esptool
    # is order-independent) but it keeps the progress display logical.
    flash_pairs.sort(key=lambda pair: int(pair[0], 16))
    try:
        esptool_argv = find_esptool()
    except SystemExit as exc:
        # The CLI helper exits on failure. Don't silently exit a worker thread.
        raise OSError(str(exc)) from exc
    if esptool_argv == [sys.executable, "-m", "esptool"]:
        # Embedded Python can ignore environment settings. Flush output even
        # when stdout is a pipe, including the connection and erase messages.
        esptool_argv = [sys.executable, "-u", "-m", "esptool"]
    cmd = build_esptool_cmd(esptool_argv, port, flash_pairs, before=before)
    job._append_log(f"$ {' '.join(cmd)}")
    return subprocess.Popen(
        cmd,
        # byh_launch.py is already blocked reading the supervisor's stdin.
        # Sharing that handle can hang a Windows Python child before its
        # first instruction (CPython #78961). Flashing is non-interactive.
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=0,  # raw pipe reads return as soon as any bytes arrive
        env={**os.environ, "PYTHONUNBUFFERED": "1", "NO_COLOR": "1"},
    )


def _drive_subprocess(job: FlashJob) -> int:
    """Read job._process's combined stdout/stderr and update phase as
    progress lines stream by. Returns the subprocess exit code.
    """
    proc = job._process
    assert proc is not None
    assert proc.stdout is not None

    # A blocking Windows pipe read can't enforce its own timeout. Killing
    # this attempt releases the COM handle and wakes the reader at EOF.
    timed_out = False

    def expire_connection():
        nonlocal timed_out
        with job._lock:
            if (job._process is not proc or job.phase != "connecting"
                    or _RE_CONNECTED.search(job._partial_line)
                    or job._abort_event.is_set() or proc.poll() is not None):
                return
            proc.kill()
            timed_out = True

    timer = threading.Timer(ESPTOOL_CONNECT_TIMEOUT_S, expire_connection)
    timer.daemon = True
    timer.start()
    buf = b""
    saw_output = False
    try:
        while True:
            if job._abort_event.is_set():
                proc.terminate()
                break
            chunk = proc.stdout.read(4096)
            if not chunk:
                if buf:
                    _handle_line(job, buf.decode("utf-8", "replace"))
                break
            saw_output = True
            # Progress uses CR, ordinary output uses LF, and Connecting...
            # has no line terminator until the handshake finishes.
            *lines, buf = re.split(rb"[\r\n]", buf + chunk)
            for line in lines:
                if line:
                    _handle_line(job, line.decode("utf-8", "replace"))
            buf = buf[-4096:]
            with job._lock:
                job._partial_line = buf.decode("utf-8", "replace")
        rc = proc.wait()
    finally:
        timer.cancel()
        timer.join()
        proc.stdout.close()
        with job._lock:
            job._partial_line = ""
            job._process = None
    if timed_out and not job._abort_event.is_set():
        if not saw_output:
            # BHAR-22: a silent interpreter hasn't even printed its banner.
            # Trying other COM ports or asking for BOOT+RESET won't help.
            job.exit_code = rc
            raise TimeoutError(f"esptool produced no output for {ESPTOOL_CONNECT_TIMEOUT_S:g}s "
                               f"on {job.port}. Restart the desktop app and try again.")
        job._append_log(f"Connection to {job.port} timed out after {ESPTOOL_CONNECT_TIMEOUT_S:g}s.")
    return rc


def _run_esptool(job: FlashJob, port: str, before: str) -> int:
    if job._abort_event.is_set():
        return -1
    job.exit_code = None
    job._set_phase("connecting")
    job._process = _spawn_esptool(job, port, before=before)
    job.exit_code = _drive_subprocess(job)
    if job.exit_code and not job._abort_event.is_set() and job.phase != "connecting":
        # Port discovery and reset retries are only for failed handshakes.
        # Never replay a failed write on a newly discovered serial device.
        raise OSError(f"esptool failed on {port} after connecting (exit {job.exit_code}). "
                      "Check the flash log before retrying.")
    return job.exit_code


def _handle_line(job: FlashJob, line: str) -> None:
    job._append_log(line)
    phase, extras = _classify_line(line)
    if phase:
        with job._lock:
            # Don't downgrade "writing" -> "preparing" if a stray
            # "Chip is ESP32-S2" line shows up partway through (it
            # doesn't, in practice, but defense in depth).
            cur_idx = job.PHASES.index(job.phase) if job.phase in job.PHASES else -1
            new_idx = job.PHASES.index(phase) if phase in job.PHASES else -1
            if ((job.phase == "connecting" and phase == "preparing")
                    or (new_idx >= cur_idx and phase != "connecting")
                    or (phase == "writing" and job.phase == "verifying")):
                job.phase = phase
                job.last_event_ms = int(time.time() * 1000)
    if "current_offset" in extras:
        job._update_progress(extras["current_offset"], extras["current_offset_pct"])


def _wait_for_redetected_port(
    job: FlashJob, original_port: str, ports_before: set[str]
) -> Optional[str]:
    """Poll for the dongle hopping to a new serial device after a reset.

    ESP32-S2 native USB-CDC re-enumerates when it drops into the ROM
    bootloader, so the port esptool was holding (e.g. COM3) vanishes and
    a new one (e.g. COM4) appears. Wait up to PORT_REDETECT_TIMEOUT_S for
    a confident candidate and return it, or None if nothing better than
    the original showed up. Returns a port only when it differs from
    `original_port` (no point "following" to where we already were).
    """
    deadline = time.monotonic() + PORT_REDETECT_TIMEOUT_S
    while time.monotonic() < deadline:
        if job._abort_event.is_set():
            return None
        candidate = resolve_dongle_port(prefer=original_port, before=ports_before)
        if candidate and candidate != original_port:
            return candidate
        time.sleep(PORT_REDETECT_POLL_S)
    # One last try with no `before` constraint -- handles the rare case
    # where the bootloader port was already present in the before-set
    # (e.g. a leftover from a prior aborted flash).
    candidate = resolve_dongle_port(prefer=original_port)
    if candidate and candidate != original_port:
        return candidate
    return None


def _classify_stuck(original_port: str, ports_before: set[str]) -> str:
    """Decide why a flash is stuck, for UI guidance.

    "port_changed_unresolved": the Espressif serial devices on the bus
    changed since we started (so the dongle almost certainly hopped
    ports) but we couldn't confidently pick the new one -- show the port
    picker. "reset_failed": nothing changed on the bus, so the chip
    probably needs a genuine BOOT+RESET.
    """
    now_ports = list_dongle_ports()
    now_devices = {p["device"] for p in now_ports if p.get("vid") == ESPRESSIF_VID}
    before_espressif = ports_before  # already filtered to Espressif by caller
    if now_devices != before_espressif:
        return "port_changed_unresolved"
    return "reset_failed"


def _run_receiver(job: FlashJob, state: FlashServerState) -> None:
    def write(port, before):
        return _run_esptool(job, port, before)

    paused = False
    state.bridge_io.reserve_receiver(True)
    try:
        # Only release an auto-claimed ROM port the operator explicitly
        # selected. An ordinary receiver job leaves base traffic alone.
        if receiver_flash.selected(state.receiver_ports(), job.receiver)["base"]:
            state.bridge_io.pause_serial()
            paused = True
        receiver_flash.run(job, state.receiver_ports, write)
    finally:
        try:
            if paused:
                state.bridge_io.resume_serial()
        finally:
            state.bridge_io.reserve_receiver(False)


def _run_job(job: FlashJob, state: FlashServerState) -> None:
    """Worker thread body: pause serial, run esptool (auto-following the
    dongle across a USB re-enumeration, with a manual-reset fallback),
    resume serial, stash final snapshot.
    """
    try:
        if job.receiver:
            try:
                _run_receiver(job, state)
            except (ValueError, OSError) as exc:
                if not job._abort_event.is_set():
                    job._set_phase("error", error=str(exc))
                    return
            if job._abort_event.is_set():
                job._set_phase("aborted", error="Aborted by operator.")
            else:
                job._set_phase("done")
            return
        port = state.bridge_io.current_port()
        if not port:
            job._set_phase("error", error="bridge has no serial port configured")
            return
        with job._lock:
            job.port = port

        # Snapshot the Espressif serial devices present *before* we touch
        # the chip, so we can spot the one that appears when the dongle
        # re-enumerates into its bootloader.
        ports_before = {
            p["device"] for p in list_dongle_ports()
            if p.get("vid") == ESPRESSIF_VID
        }

        # Hand the port over to esptool.
        try:
            state.bridge_io.pause_serial()
        except Exception as e:
            job._set_phase("error", error=f"could not release serial port: {e}")
            return

        try:
            # Phase 1: try with auto-reset on the configured port. This
            # works on most lolin_s2_mini boards if the operator's USB
            # cable carries data lines and the kernel driver speaks
            # USB-CDC properly.
            rc = _run_esptool(job, port, "default_reset")

            if job._abort_event.is_set():
                job._set_phase("aborted", error="aborted by operator")
                return

            if rc != 0:
                # Phase 1.5: the default_reset almost certainly bounced the
                # chip into the ROM bootloader, which means it just
                # re-enumerated onto a *different* serial device. Follow it
                # there and retry with no_reset before bothering the
                # operator -- this is the COM3 -> COM4 case and resolving
                # it automatically is the whole point of this path.
                followed = _wait_for_redetected_port(job, port, ports_before)
                if followed and not job._abort_event.is_set():
                    job._append_log(
                        f"auto-reset failed; dongle re-enumerated -- following "
                        f"{port} -> {followed} and retrying with no_reset..."
                    )
                    with job._lock:
                        job.detected_port = followed
                        job.port = followed
                    port = followed
                    rc = _run_esptool(job, port, "no_reset")
                    if job._abort_event.is_set():
                        job._set_phase("aborted", error="aborted by operator")
                        return

            if rc != 0:
                # Phase 1.6: still failing. Try one silent no_reset on the
                # current best port -- on lolin_s2_mini USB-CDC the chip is
                # often already sitting download-ready, so this succeeds
                # outright a large fraction of the time.
                job._append_log(
                    "retrying once with no_reset before asking for manual "
                    "BOOT+RESET..."
                )
                job._abort_event.wait(1.0)
                rc = _run_esptool(job, port, "no_reset")
                if job._abort_event.is_set():
                    job._set_phase("aborted", error="aborted by operator")
                    return

            if rc != 0:
                # Every automatic path failed. Park in needs_manual_reset
                # and tell the UI *why* so it can show the right guidance:
                # a real BOOT+RESET, or a port picker if the device moved
                # but we couldn't pin the new port.
                stuck_reason = _classify_stuck(port, ports_before)
                with job._lock:
                    job.stuck_reason = stuck_reason
                    job.available_ports = list_dongle_ports()
                if stuck_reason == "port_changed_unresolved":
                    err = (
                        "The dongle re-enumerated to a different serial port "
                        "but I couldn't tell which one. Pick the dongle's port "
                        "below and click Continue."
                    )
                    job._append_log(
                        "dongle appears to have changed ports -- waiting for "
                        "the operator to pick the right one."
                    )
                else:
                    err = (
                        "esptool couldn't talk to the dongle on its own "
                        "(common on lolin_s2_mini USB-CDC). Hold BOOT, "
                        "tap RESET, release BOOT, then click Continue."
                    )
                    job._append_log(
                        "auto-detect found no port change -- BOOT+RESET the "
                        "dongle, then click Continue."
                    )
                job._set_phase("needs_manual_reset", error=err)
                got_continue = job._continue_event.wait(timeout=NEEDS_MANUAL_RESET_TIMEOUT_S)
                if job._abort_event.is_set():
                    job._set_phase("aborted", error="aborted by operator")
                    return
                if not got_continue:
                    job._set_phase(
                        "error",
                        error=(
                            f"timed out waiting for manual bootloader entry "
                            f"after {int(NEEDS_MANUAL_RESET_TIMEOUT_S)}s. Try again."
                        ),
                    )
                    return

                # Phase 2: retry. Target, in order of preference: the
                # operator-chosen port (from /flash_dongle/continue {port}),
                # a freshly auto-detected port (in case they BOOT+RESET'd
                # and it hopped again), or the current best port.
                retry_port = job.chosen_port
                if not retry_port:
                    retry_port = (
                        resolve_dongle_port(prefer=port, before=ports_before) or port
                    )
                if retry_port != port:
                    job._append_log(f"retrying on {retry_port} after Continue...")
                    with job._lock:
                        if retry_port != job.detected_port:
                            job.detected_port = retry_port
                        job.port = retry_port
                    port = retry_port
                # Clear the previous error / stuck reason so the UI badge
                # flips back to "in progress" while the retry runs.
                with job._lock:
                    job.error = None
                    job.stuck_reason = None
                rc = _run_esptool(job, port, "no_reset")
                if job._abort_event.is_set():
                    job._set_phase("aborted", error="aborted by operator")
                    return
                if rc != 0:
                    # Esptool's last error line is already in log_tail.
                    last = ""
                    with job._lock:
                        if job.log_tail:
                            last = job.log_tail[-1][1]
                    job._set_phase(
                        "error",
                        error=(
                            f"esptool exited {rc} after manual reset. "
                            f"Last: {last[-200:]}"
                        ),
                    )
                    return

            job._set_phase("rebooting")
        finally:
            # Always give the port back, even on error / abort, so the
            # bridge's auto-reconnect path can reattach to whatever
            # state the dongle is in. (After a successful flash the
            # dongle reboots and re-enumerates -- the bridge's
            # _try_auto_reopen catches that within 1-3s.)
            try:
                state.bridge_io.resume_serial()
            except Exception as e:
                job._append_log(f"bridge resume_serial raised: {e}")
                raise
        # Successful transfer only. The daemon still checks a new heartbeat.
        job._set_phase("done")

    except (OSError, ValueError) as e:
        job._append_log(str(e))
        job._set_phase("error", error=str(e))
    except Exception as e:
        traceback.print_exc()
        job._append_log(f"flash worker crashed: {e}")
        job._set_phase("error", error=f"flash worker crashed: {e}")
    finally:
        # Snapshot for late /status callers (UI may poll once after the
        # job clears).
        try:
            state.stash_finished(job.snapshot())
        except Exception:
            pass
        # Drop the bridge-local staging dir (inline content_b64 path). esptool
        # has already read the bytes by now, regardless of success/abort.
        cleanup_dir = getattr(job, "_cleanup_dir", None)
        if cleanup_dir:
            shutil.rmtree(cleanup_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# HTTP request handler
# ---------------------------------------------------------------------------

class _FlashHandler(BaseHTTPRequestHandler):
    """Tiny stdlib http.server handler. The Server gives every handler
    instance access to `state` via `self.server.flash_state`."""

    # Quieten the default per-request access log; we have our own
    # structured logging.
    def log_message(self, fmt: str, *args: Any) -> None:  # pragma: no cover
        sys.stderr.write(f"[flash_server] {self.address_string()} - {fmt % args}\n")

    # ---- helpers ---------------------------------------------------------
    def _state(self) -> FlashServerState:
        return self.server.flash_state  # type: ignore[attr-defined]

    def _respond(self, status: int, body: dict) -> None:
        payload = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        # CORS: we don't expect cross-origin callers, but a misconfigured
        # browser test setup will choke without these. Loopback-only so
        # there's no security concern in being permissive.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(payload)

    def _read_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            raise ValueError(f"invalid JSON body: {e}") from e

    # ---- routes ----------------------------------------------------------
    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def _monitor(self) -> SerialMonitorHub:
        return self.server.serial_monitor  # type: ignore[attr-defined]

    def do_GET(self) -> None:
        from urllib.parse import urlsplit, parse_qs
        parts = urlsplit(self.path)
        if parts.path.rstrip("/") == "/serial_monitor/tail":
            q = parse_qs(parts.query)
            try:
                since = int((q.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            self._respond(200, self._monitor().tail((q.get("port") or [""])[0], since))
            return
        if parts.path.rstrip("/") == "/serial_monitor/list":
            self._respond(200, {"monitors": self._monitor().list()})
            return
        if parts.path.rstrip("/") == "/serial_monitor/ports":
            try:
                dongle = self._state().bridge_io.current_port() or ""
            except Exception:
                dongle = ""
            self._respond(200, {"ports": list_dongle_ports(), "dongle_port": dongle})
            return
        if parts.path.rstrip("/") == "/flash_receiver/ports":
            self._respond(200, {"ports": self._state().receiver_ports()})
            return
        if self.path.rstrip("/") == "/flash_dongle/status":
            self._respond(200, self._state().status_snapshot())
            return
        if self.path.rstrip("/") == "/flash_dongle/ports":
            # Native-side serial enumeration. The daemon runs in a
            # container and can't see the host's COM ports, so the UI's
            # port picker is fed from here (via the daemon's status
            # passthrough).
            self._respond(200, {"ports": list_dongle_ports()})
            return
        if self.path.rstrip("/") in ("/", "/healthz"):
            self._respond(200, {"ok": True, "service": "byh-flash-server"})
            return
        self._respond(404, {"error": "not found"})

    def do_POST(self) -> None:
        path = self.path.rstrip("/")
        if path == "/hub_wifi":
            self._handle_hub_wifi()
            return
        if path.startswith("/flash_receiver") and self.headers.get("Origin"):
            self._respond(403, {"error": "Use the host firmware API."})
            return
        if path == "/flash_receiver":
            self._handle_start(receiver=True)
        elif path == "/flash_receiver/abort":
            self._handle_abort(receiver=True)
        elif path == "/flash_dongle":
            self._handle_start()
        elif path == "/flash_dongle/continue":
            self._handle_continue()
        elif path == "/flash_dongle/abort":
            self._handle_abort()
        elif path.startswith("/serial_monitor/"):
            self._handle_monitor(path)
        else:
            self._respond(404, {"error": "not found"})

    def do_DELETE(self) -> None:
        if self.path.rstrip("/") == "/flash_dongle":
            self._handle_abort()
        else:
            self._respond(404, {"error": "not found"})

    # ---- handlers --------------------------------------------------------
    def _handle_hub_wifi(self) -> None:
        # Called only by the app server. Keep credentials off the daemon's
        # file-based command queue and never open a second hub connection.
        if self.headers.get("Origin") or self.headers.get_content_type() != "application/json":
            self._respond(403, {"error": "Use the host Wi-Fi API."})
            return
        try:
            if not 0 < int(self.headers.get("Content-Length", 0)) <= 2048:
                raise ValueError()
            body = self._read_body()
            if not isinstance(body, dict) or set(body) not in ({"host"}, {"host", "session", "changes"}):
                raise ValueError()
            changes = body.get("changes")
            if "changes" in body:
                if not isinstance(changes, dict) or not changes or set(changes) - {"ssid", "pass"}:
                    raise ValueError()
                if "ssid" in changes:
                    name = changes["ssid"]
                    if (not isinstance(name, str) or not name.strip() or len(name.encode()) > 32
                            or any(ord(c) < 32 or ord(c) == 127 for c in name)):
                        raise ValueError()
                if "pass" in changes:
                    password = changes["pass"]
                    if (not isinstance(password, str) or not 8 <= len(password) <= 63
                            or any(not 32 <= ord(c) <= 126 for c in password)):
                        raise ValueError()
        except ValueError:
            self._respond(400, {"error": "Invalid Wi-Fi settings."})
            return

        current_hub = self._state().bridge_io.current_hub
        link = current_hub()
        if (not link or not link.connected or not link.wifi_session or link.host != body["host"]
                or (changes and link.wifi_session != body["session"])):
            self._respond(409, {"error": "Wireless connection changed. Reload network settings."})
            return
        try:
            config = link.wifi_config(changes)
        except HubLinkError:
            self._respond(502, {"error": "The base did not confirm the Wi-Fi settings."})
            return
        if current_hub() is not link or not link.connected:
            self._respond(409, {"error": "Wireless connection changed. Reload network settings."})
            return
        self._respond(200, {**config, "session": link.wifi_session})

    def _handle_monitor(self, path: str) -> None:
        try:
            body = self._read_body()
        except ValueError as e:
            self._respond(400, {"error": str(e)})
            return
        mon = self._monitor()
        if path == "/serial_monitor/start":
            try:
                baud = int(body.get("baud") or 115200)
            except (TypeError, ValueError):
                baud = 0
            ok, msg = self._state().start_monitor(str(body.get("port") or ""), baud)
        elif path == "/serial_monitor/send":
            ok, msg = mon.send(str(body.get("port") or ""), str(body.get("line") or ""))
        elif path == "/serial_monitor/stop":
            mon.stop(str(body.get("port") or ""))
            ok, msg = True, "ok"
        else:
            self._respond(404, {"error": "not found"})
            return
        self._respond(200 if ok else 400, {"ok": ok, "error": None if ok else msg})

    def _handle_start(self, receiver=False) -> None:
        try:
            body = self._read_body()
        except ValueError as e:
            self._respond(400, {"error": str(e)})
            return

        mode = body.get("mode")
        if mode not in ("app", "full"):
            self._respond(400, {"error": "mode must be 'app' or 'full'"})
            return

        files_raw = body.get("files") or {}
        if not isinstance(files_raw, dict) or not files_raw:
            self._respond(400, {"error": "files must be a non-empty {offset: ...} object"})
            return

        expected = None
        validated = {}
        if receiver:
            expected = body.get("expected")
            try:
                receiver_flash.validate(mode, expected, files_raw)
                receiver_flash.selected(self._state().receiver_ports(), expected)
            except ValueError as exc:
                self._respond(400, {"error": str(exc)})
                return
            # Receiver jobs are always inline. Reject filesystem paths, extra
            # offsets and changed bytes before creating any temporary files.
            for offset, value in files_raw.items():
                try:
                    data = base64.b64decode(value["content_b64"], validate=True)
                    if (not 0 < len(data) <= receiver_flash.MAX_BYTES[offset] or
                            hashlib.sha256(data).hexdigest() != expected["digests"][offset]):
                        raise ValueError()
                    validated[offset] = data
                except (KeyError, TypeError, ValueError):
                    self._respond(400, {"error": f"Invalid receiver image at {offset}."})
                    return

        # Resolve each offset to a file readable by THIS (bridge) process.
        # Two source shapes are accepted:
        #   * {"content_b64": "...", "name": "..."} -- inline firmware bytes.
        #     The bridge writes them into its OWN local staging dir. This is
        #     what the daemon sends, because the container and the host-native
        #     bridge do NOT share a filesystem on Docker Desktop / Windows
        #     (the dongle's /dev port is owned by a native Windows process,
        #     while the staged file lives in the Linux WSL2 container). The
        #     old {"path": ...} shared-bind-mount assumption only ever held
        #     on macOS / Linux where the bridge is native to the mount host.
        #   * {"path": "..."} or a bare string -- a path already readable by
        #     this process (CLI / manual curl callers on the same host).
        files: dict[str, str] = {}
        file_names: dict[str, str] = {}
        staging_dir: Optional[str] = None
        for offset, value in files_raw.items():
            try:
                offset_norm = "0x{:x}".format(int(offset, 16))
            except (TypeError, ValueError):
                self._respond(400, {"error": f"bad offset {offset!r} (want hex like 0x10000)"})
                return

            content_b64 = value.get("content_b64") if isinstance(value, dict) else None
            if isinstance(value, dict):
                path = value.get("path")
                name = value.get("name") or (os.path.basename(path) if path else f"{offset_norm}.bin")
            else:
                path = value
                name = os.path.basename(path) if path else f"{offset_norm}.bin"

            if content_b64:
                try:
                    blob = validated.get(offset) or base64.b64decode(content_b64, validate=True)
                except (binascii.Error, ValueError) as e:
                    self._respond(400, {"error": f"offset {offset_norm}: bad content_b64 ({e})"})
                    return
                if not blob:
                    self._respond(400, {"error": f"offset {offset_norm}: content_b64 decoded empty"})
                    return
                if staging_dir is None:
                    staging_dir = tempfile.mkdtemp(prefix="byh_dflash_")
                # Name the on-disk file by offset so a full (multi-file)
                # flash can't collide; the display name is tracked separately.
                local_path = os.path.join(staging_dir, f"{offset_norm}.bin")
                try:
                    with open(local_path, "wb") as fh:
                        fh.write(blob)
                except OSError as e:
                    if staging_dir:
                        shutil.rmtree(staging_dir, ignore_errors=True)
                    self._respond(500, {"error": f"offset {offset_norm}: could not stage bytes ({e})"})
                    return
                path = local_path
            else:
                if not isinstance(path, str) or not path:
                    self._respond(400, {"error": f"offset {offset!r} missing path or content_b64"})
                    return
                if not os.path.isfile(path):
                    self._respond(400, {"error": f"offset {offset_norm}: file not found at {path}"})
                    return

            files[offset_norm] = path
            file_names[offset_norm] = name

        required = (
            FULL_FLASH_OFFSETS if mode == "full" else APP_ONLY_OFFSETS
        )
        for off in required:
            off_norm = "0x{:x}".format(int(off, 16))
            if off_norm not in files:
                self._respond(
                    400,
                    {
                        "error": (
                            f"mode={mode} requires offset {off_norm}. "
                            f"Provided: {sorted(files.keys())}"
                        )
                    },
                )
                return

        ok, msg, job = self._state().submit(
            mode=mode, files=files, file_names=file_names, cleanup_dir=staging_dir, receiver=expected
        )
        if not ok or job is None:
            # Job rejected (another in flight): we own the staged bytes, so
            # don't leak them.
            if staging_dir:
                shutil.rmtree(staging_dir, ignore_errors=True)
            self._respond(409, {"error": msg})
            return

        worker = threading.Thread(
            target=_run_job, args=(job, self._state()),
            name=f"dongle-flash-{job.job_id}", daemon=True,
        )
        worker.start()

        self._respond(202, {"accepted": True, "job_id": job.job_id})

    def _handle_continue(self) -> None:
        try:
            body = self._read_body()
        except ValueError as e:
            self._respond(400, {"error": str(e)})
            return
        st = self._state()
        with st._lock:
            job = st.current_job
        if job is None:
            self._respond(404, {"error": "no active job"})
            return
        if job.receiver or job.phase != "needs_manual_reset":
            self._respond(409, {"error": f"job is in phase {job.phase}, can't continue"})
            return
        # Optional operator-chosen port. Used verbatim on the retry; we
        # don't validate against list_ports here because the operator may
        # legitimately know better than our auto-detect (and the retry
        # will surface a clear esptool error if it's wrong anyway).
        chosen = body.get("port")
        if chosen is not None:
            if not isinstance(chosen, str) or not chosen.strip():
                self._respond(400, {"error": "port must be a non-empty string"})
                return
            job.chosen_port = chosen.strip()
        job._continue_event.set()
        self._respond(202, {"accepted": True})

    def _handle_abort(self, receiver=False) -> None:
        st = self._state()
        with st._lock:
            job = st.current_job
        if job is None or job.phase in ("done", "error", "aborted"):
            self._respond(404, {"error": "no active job"})
            return
        try:
            body = self._read_body() if receiver else {}
        except ValueError as exc:
            self._respond(400, {"error": str(exc)})
            return
        if bool(job.receiver) != receiver or (receiver and body.get("job_id") != job.job_id):
            self._respond(409, {"error": "Flash target or job has changed."})
            return
        job._abort_event.set()
        # Wake the worker out of the manual-reset wait so it can notice
        # the abort flag immediately.
        job._continue_event.set()
        # Also kill esptool directly; the worker thread will observe
        # the dead subprocess and finalize state.
        proc = job._process
        if proc is not None:
            try:
                proc.terminate()
            except Exception:
                pass
        self._respond(202, {"accepted": True})


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def start_flash_server(bridge_io: BridgeIO, *, port: int = FLASH_HTTP_PORT) -> threading.Thread:
    """Start the flasher HTTP server on a daemon thread.

    Returns the thread. The server listens on FLASH_HTTP_HOST:port; the
    daemon (in docker) reaches it via host.docker.internal.
    """
    state = FlashServerState(bridge_io)

    server = ThreadingHTTPServer((FLASH_HTTP_HOST, port), _FlashHandler)
    # Stash the state on the server so handlers can reach it.
    server.flash_state = state  # type: ignore[attr-defined]
    server.serial_monitor = state.monitor  # type: ignore[attr-defined]

    def _serve():
        sys.stderr.write(
            f"[flash_server] listening on http://{FLASH_HTTP_HOST}:{port}\n"
        )
        server.serve_forever()

    t = threading.Thread(target=_serve, name="flash-server", daemon=True)
    t.start()
    return t
