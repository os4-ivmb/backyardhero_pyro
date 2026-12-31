import os
import time
import sqlite3
import threading
import tempfile
import traceback
from datetime import datetime, timezone
import json
from led_control import ARM_STATE, ERR_STATE, LOAD_STATE, RUN_STATE, TX_ACTIVE_STATE
import socket
import select
import errno
import signal
import struct
import zlib
from contextlib import closing
from collections import deque

from config_loader import load_system_config
from protocol_handler.BYHProtocolHandler import (
    BYHProtocolHandler, START_SEQUENCE_STEPS, RF433_REPEAT_DEFAULT, clamp_rf433_repeat,
)
from protocol_handler.CommandWindow import CommandWindow
from protocol_handler.DongleFlashDriver import DongleFlashDriver
from protocol_handler import rf_key
from protocol_handler.rf_stage import RfStage, RfStageError
from protocol_handler.sync_test import SyncTestError
from control_compile import ControlError, show_controls
from dmx_show import show_dmx
from virtual_switches import CAPS_BASE_SWITCHES, VirtualSwitches, VirtualSwitchError

# Configuration
#
# Runtime locations derive from three base dirs, each overridable via env so
# the same code runs unchanged under Docker/Pi (defaults below reproduce the
# original container paths) and under the desktop bundle, where the Electron
# supervisor points these at writable per-user dirs.
_DATA_DIR = os.environ.get("BYH_DATA_DIR", "/data")
_CONFIG_DIR = os.environ.get("BYH_CONFIG_DIR", "/config")
_RUN_DIR = os.environ.get("BYH_RUN_DIR", "/tmp")

LED_FILE_PATH = os.path.join(_DATA_DIR, "ledstate")
LED_FILE_PATH_WEB = os.path.join(_DATA_DIR, "webactstate")
COMMAND_DIR = os.path.join(_RUN_DIR, "d_cmd")
COMMAND_POLL_INTERVAL_S = 0.05
COMMAND_MAX_AGE_S = 5.0
AGE_EXEMPT_COMMANDS = {"control_all_off", "stop_show", "stop_schedule", "abort_show_load", "sync_test_stop", "ota_flash_abort", "dongle_flash_abort", "receiver_usb_abort"}
# Command types that can run for seconds (cue sends, DB reloads, flash
# staging). They run one at a time on the slow lane so stop, abort and
# manual fire are never queued behind them (T16).
SLOW_LANE_COMMANDS = {
    'load_show', 'unload_show', 'reload_receivers',
    # Never at the same time as a load, so each sees whether the other runs.
    'sync_test_start',
    'ota_flash_start', 'dongle_flash_start', 'receiver_usb_start',
}
CURSOR_FILE = os.path.join(_RUN_DIR, "fw_cursor")
FIRING_FILE = os.path.join(_RUN_DIR, "fw_firing")
# Prefixes of the temp files this code and ws_server create next to their
# targets. A process killed between create and rename leaves one behind.
TEMP_FILE_PREFIXES = (".byh.", ".state.", ".byh_show_state.", ".last_scan.", ".webact.")
TEMP_FILE_MAX_AGE_S = 60
SERIAL_PORT = os.environ.get("SERIAL_PORT", "/dev/ttyACM0")
BAUD_RATE = int(os.environ.get("SERIAL_BAUD", "115200"))
# Collapse bursts of bridge "serial reopened" events (a flapping USB link can
# fire several in a row) into a single dongle resync so we don't spam msync /
# receiver-registration traffic at the dongle.
DONGLE_RESYNC_DEBOUNCE_S = 2.0
# Where the tcp_serial_bridge is reachable. Inside Docker the daemon dials
# the host loopback via host.docker.internal (Docker Desktop on mac/Win
# resolves this natively; on Linux/Pi it's wired up via extra_hosts). On a
# native desktop install (no Docker) the Electron supervisor sets
# BYH_BRIDGE_HOST=127.0.0.1 so the daemon talks to the locally-supervised
# bridge directly -- otherwise host.docker.internal either fails to resolve
# or points at an interface the loopback-bound bridge never listens on,
# producing endless "connection refused" (WinError 10061) on Windows.
BRIDGE_HOST = os.environ.get("BYH_BRIDGE_HOST", "host.docker.internal")
BRIDGE_PORT = int(os.environ.get("BYH_BRIDGE_PORT", "9000"))
DB_PATH = os.path.join(_DATA_DIR, "backyardhero.db")
STATE_FILE_PATH = os.path.join(_DATA_DIR, "state")
PREFERENCES_PATH = os.path.join(_DATA_DIR, "host_preferences.json")
# M1: minimum wall-clock interval between /data/state FILE writes. The
# in-RAM unix-socket push to the WS server is unthrottled (sub-ms, no SD
# wear); the file is only a crash-recovery snapshot + the WS server's
# inotify fallback, so writing it at ~0.7Hz instead of up to ~100Hz cuts
# SD-card write amplification by 1-2 orders of magnitude. A show-state
# transition (idle/loaded/running) forces an immediate write regardless.
STATE_FILE_MIN_INTERVAL_S = 1.5
STATE_PUBLISH_MIN_INTERVAL_S = 0.05
STATE_UDP_PORT = int(os.environ.get("BYH_STATE_UDP_PORT", "8091"))
# Windows has no AF_UNIX datagrams, so the state push is UDP on loopback,
# which caps one datagram at ~64 KB. Snapshots above STATE_UDP_MAX_BYTES are
# zlib-compressed behind a one-byte marker (ws_server decodes it).
STATE_UDP_MAX_BYTES = 60000
STATE_ZLIB_MARKER = 0x01
# While the live channel is down the state file is the only path to the UI;
# write it at most this often, and tell the operator after
# STATE_FALLBACK_WARN_S of continuous fallback.
STATE_FALLBACK_FILE_INTERVAL_S = 1.0
STATE_FALLBACK_WARN_S = 10.0
# One-line marker file the daemon stamps on every show-state transition.
# Contents are exactly one of: "idle" | "loaded" | "running". A
# systemd .path unit on the host (byh-timesync-guard.path, installed by
# host/run/pi/install.sh) watches this file and pauses
# systemd-timesyncd while a show is loaded or running so the wall
# clock can't step underneath the daemon mid-show. We deliberately
# write a SEPARATE file from /data/state so the host watcher has a
# tight, parse-free trigger -- otherwise every per-tick state write
# would fire the .path unit and we'd thrash the timesyncd service.
SHOW_STATE_MARKER_PATH = os.path.join(_DATA_DIR, "byh_show_state")
# Optional unix datagram socket the WS server can bind. When the daemon's
# state changes we fire a packet at it so the WS server doesn't have to
# wait for inotify on the state file. Falls back silently to file-based
# delivery if no listener is bound.
STATE_SOCKET_PATH = os.path.join(_RUN_DIR, "byh_state.sock")
LAST_SCAN_FILE_PATH = os.path.join(_DATA_DIR, "last_scan.json")
# Base config path (kept for reference). The daemon reads config via
# load_system_config(), which overlays systemcfg.user.json on top of this.
CONFIG_PATH = os.path.join(_CONFIG_DIR, "systemcfg.json")
ERR_LOG_PATH = os.path.join(_DATA_DIR, "log", "daemon.err")
# RF trace lines from the dongle (`TR ...`, os4_dongle v37 / byh_omni v47)
# and the host (`TR h`), each prefixed with the host's epoch ms so the UI can
# merge them with receiver serial logs (also stamped in epoch ms) whatever
# timezone the daemon's container runs in. The UI tails this file through
# /api/system/rf_trace. Rotated to .1 at RF_TRACE_MAX_BYTES.
RF_TRACE_PATH = os.path.join(_DATA_DIR, "log", "rf_trace.log")
RF_TRACE_MAX_BYTES = 8 * 1024 * 1024
LED_DATA_PATH = os.path.join(_DATA_DIR, "leddata")  # Path for persisting LED states
SWITCH_GPIO_PIN = 20  # GPIO pin for the start/stop switch
ARMING_GPIO_PIN = 21  # GPIO pin for the arming switch
MAN_FIRE_GPIO_PIN = 12  # GPIO pin for the arming switch

SWITCH_GPIO_KEY = 'switch'
ARMING_GPIO_KEY = 'arm'
MAN_FIRE_GPIO_KEY = 'manfire'
# After an accepted press on inputs 5–8, ignore another press on that
# input until this elapses. Firmware already requires the level to hold
# for 50ms; this stops a chatter or a double-tap from firing two steps.
STEP_INPUT_LOCKOUT_S = 0.4
# The web sequence console sends `sequence_run` while its fire key is live
# and repeats it every couple of seconds. If the repeats stop (tab closed,
# phone asleep), the run LED drops back to manual fire after this long.
SEQUENCE_RUN_TTL_S = 5.0

BAD_TX_THRESHOLD = 10 #its broken then

# Worker-thread watchdog (see _check_worker_health). A main-loop iteration
# that takes longer than WATCHDOG_SUSPEND_GAP_S by either clock means the
# process was suspended (host sleep or dark-wake), so heartbeat ages are
# reset and the watchdog waits WATCHDOG_RESUME_GRACE_S. A stall must be seen
# on two checks WATCHDOG_CONFIRM_S apart before the daemon acts on it.
WATCHDOG_SUSPEND_GAP_S = 3.0
WATCHDOG_RESUME_GRACE_S = 10.0
WATCHDOG_CONFIRM_S = 2.0

FUCKED_UP_SERIAL_TOKEN = "invalid start byte"



HIGH=1
LOW=0


def get_handler_cls_for_msg(line_token):
    token_to_handler = {
        "{": BYHProtocolHandler
    }

    if(token_to_handler.get(line_token[0], False)):
        return token_to_handler.get(line_token[0])
    else:
        print(f"Cannot find a handler for '{line_token}'")
        return 

REPLACE_RETRY_ATTEMPTS = 5
REPLACE_RETRY_DELAY_S = 0.01


def replace_with_retry(src, dst, attempts=REPLACE_RETRY_ATTEMPTS, delay_s=None,
                       discard_src_on_failure=True):
    """os.replace that survives a short-lived lock on the destination.

    On Windows os.replace raises PermissionError while any other process
    (the WS server reading the file, antivirus, the search indexer) has the
    destination open without delete sharing. Retry briefly; on the final
    failure remove `src` (unless discard_src_on_failure is False) and
    re-raise. On POSIX the first call succeeds.
    """
    if delay_s is None:
        delay_s = REPLACE_RETRY_DELAY_S
    for attempt in range(attempts):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == attempts - 1:
                if discard_src_on_failure:
                    try:
                        os.unlink(src)
                    except OSError:
                        pass
                raise
            time.sleep(delay_s)


def atomic_write(path, text):
    """Replace a small runtime file without exposing partial contents."""
    fd, temporary = tempfile.mkstemp(prefix=".byh.", suffix=".tmp", dir=os.path.dirname(path) or ".")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(text)
        replace_with_retry(temporary, path)
    finally:
        if os.path.exists(temporary):
            try:
                os.unlink(temporary)
            except OSError:
                pass


class LEDHandler:
    def __init__(self, parent):
        self.led_states = {
            "daemon_act": 1,
            "web_act_state": 1,
            "tx_active": 1,
            "show_load_state": 0,
            "show_run_state": 0,
            "error_state": 0,
            "arm_state": 0,
            "led_brightness": 10,
            "receiver_timeout_ms": 30000,
            # With ACK-payload protocol, a single dongle TX returns within
            # ~3ms (success) to ~22ms (5 retries fail). 50ms is plenty.
            "command_response_timeout_ms": 50,
            "clock_sync_interval_ms": 2000,
            "debug_mode": 0
        }
        self.parent = parent
        self._load_persisted_states()

    def debug_enabled(self):
        return self.led_states.get("debug_mode", 0) == 1

    def _load_persisted_states(self):
        try:
            if os.path.exists(LED_DATA_PATH):
                with open(LED_DATA_PATH, 'r', encoding='utf-8') as f:
                    loaded_states = json.load(f)
                    # Merge loaded states with defaults, ensuring all default keys are present
                    # and loaded states don't overwrite with unexpected types if possible
                    for key in self.led_states:
                        if key in loaded_states and isinstance(loaded_states[key], type(self.led_states[key])):
                            self.led_states[key] = loaded_states[key]
                        elif key in loaded_states:
                            print(f"Warning: Type mismatch for key '{key}' in {LED_DATA_PATH}. Using default.")
                    print(f"LED states loaded from {LED_DATA_PATH}")
            else:
                # If file doesn't exist, persist the default states
                print(f"No LED states found at {LED_DATA_PATH}, using defaults")
                self._persist_led_states()
        except (FileNotFoundError, json.JSONDecodeError, TypeError) as e:
            print(f"Error loading LED states from {LED_DATA_PATH}, using defaults: {e}")
            # In case of error, ensure defaults are written back
            self._persist_led_states()


    def _persist_led_states(self):
        try:
            atomic_write(LED_DATA_PATH, json.dumps(self.led_states, indent=4))
        except Exception as e:
            print(f"Error persisting LED states to {LED_DATA_PATH}: {e}")
            # Optionally, you could add an error state to the LED itself here
            # self.parent.write_error(f"Failed to persist LED state: {e}")

    def update(self, key, value):
        if key in self.led_states:
            if self.led_states[key] != value:
                self.led_states[key] = value
                self.parent.send_serial_command(json.dumps(self.led_states))
                if key == "tx_active":
                    return
                self._persist_led_states()
                # Write to LED state file for light daemon
                try:
                    atomic_write(LED_FILE_PATH, json.dumps(self.led_states, indent=4))
                except Exception as e:
                    print(f"Error writing LED state to {LED_FILE_PATH}: {e}")
        else:
            print(f"Warning: Attempted to update non-existent LED state key '{key}'")

class GPIOHandler:
    def __init__(self, chip_name="/dev/gpiochip0"):
        # self.chip = gpiod.Chip(chip_name)
        # self.lines = {}
        # Last raw reading reported by the dongle for each physical switch.
        self.sgpio = {
            'arm': LOW,
            'switch': LOW,
            'manfire': LOW
        }
        # Software overrides for the three physical dongle switches. Each
        # entry is either None (override inactive -> the real dongle value
        # passes through) or a forced GPIO level (LOW/HIGH). The override is
        # applied transparently in read_key(), so the ENTIRE daemon -- the
        # monitor_switch state machine, the manual-fire gate, and the state
        # file -- sees the forced value with no per-call-site awareness.
        # Because monitor_switch detects edges by diffing read_key() against
        # its last sample, flipping an override produces the same HIGH<->LOW
        # transition a physical switch throw would, so start/arm/manfire
        # logic fires identically.
        #
        # Deliberately in-memory only (never persisted): a forced ARM or
        # MANUAL FIRE must NOT survive a daemon restart.
        self.overrides = {
            'arm': None,
            'switch': None,
            'manfire': None
        }
        # Stands in for the physical readings while a switchless base is
        # connected. Overrides still take precedence, input by input.
        self.virtual = VirtualSwitches()
        # Host-header inputs 1–8. True = closed / pressed. Indexes 4–7 are
        # momentary buttons (inputs 5–8). A press edge is one increment of
        # `_step_seq` after STEP_INPUT_LOCKOUT_S, so a bounce or a
        # double-tap inside that window cannot fire two steps.
        self._lock = threading.Lock()
        self._inputs_known = False
        self._inputs = [False] * 8
        self._step_seq = 0
        self._step_input = None
        self._lockout_until = [0.0] * 8
        pass
    def setup_line(self, pin, consumer="pull_up_input"):
        pass
    def read_line(self, pin):
        return False

    def read_key(self, key):
        if key not in self.sgpio:
            print("Unknown Read Key")
            return
        ov = self.overrides.get(key)
        if ov is not None:
            return ov
        virtual = self.virtual.value(key)
        if virtual is not None:
            return LOW if virtual else HIGH
        return self.sgpio.get(key)

    def read_raw(self, key):
        """Unmodified value last reported by the dongle, ignoring any
        active software override. Used by the state file so the UI can
        contrast hardware-vs-effective."""
        return self.sgpio.get(key)

    def set_gpio(self, gpio_dict):
        self.sgpio = gpio_dict

    def note_inputs(self, raw):
        """Active-low `inputs` array from gpio_status. Returns True when the
        snapshot the UI watches has changed (first reading, a level change,
        or an accepted press on inputs 5–8)."""
        if not isinstance(raw, list) or len(raw) < 8:
            return False
        closed = []
        for v in raw[:8]:
            try:
                closed.append(int(v) == 0)
            except (TypeError, ValueError):
                closed.append(False)
        now = time.monotonic()
        with self._lock:
            if not self._inputs_known:
                self._inputs = closed
                self._inputs_known = True
                return True
            if closed == self._inputs:
                return False
            for i in range(4, 8):
                if closed[i] and not self._inputs[i] and now >= self._lockout_until[i]:
                    self._step_seq += 1
                    self._step_input = i + 1
                    self._lockout_until[i] = now + STEP_INPUT_LOCKOUT_S
            self._inputs = closed
            return True

    def input_snapshot(self):
        with self._lock:
            if not self._inputs_known:
                return None
            return list(self._inputs)

    def step_press_snapshot(self):
        with self._lock:
            return {"seq": self._step_seq, "input": self._step_input}

    def set_override(self, key, active, on):
        """Force (or release) a switch input. `on` is the human-facing
        "switch engaged" boolean; the physical switches are active-low
        (INPUT_PULLUP), so engaged maps to LOW. Returns False for an
        unknown key."""
        if key not in self.overrides:
            print(f"Unknown override key '{key}'")
            return False
        if active:
            self.overrides[key] = LOW if on else HIGH
        else:
            self.overrides[key] = None
        return True

    def override_snapshot(self):
        """Serializable view of the overrides for the state file: per
        switch, whether an override is active and (if so) the forced
        human-facing on/off value."""
        return {
            key: {
                "active": ov is not None,
                "on": (ov == LOW) if ov is not None else None,
            }
            for key, ov in self.overrides.items()
        }

    def release_all(self):
        pass

gpio_handler=GPIOHandler()


class FireworkDaemon:
    def __init__(self):
        self.serial_connection = None
        self.running = True
        # Serialises writes to the bridge socket. send_serial_command is
        # called from the command thread, the show thread, the read thread,
        # stop_all's repeat thread and LED updates; without this, two
        # sendall() calls can interleave and corrupt both lines.
        self._serial_send_lock = threading.Lock()
        self._setup_serial_lock = threading.Lock()
        self._error_log_lock = threading.Lock()
        self._beats = {}
        self._watchdog_errors = {}
        # Acknowledged, windowed command sending (T14). Inactive until the
        # dongle's status tick advertises command acks (`caps` bit 0).
        self.command_window = CommandWindow(self.send_serial_command)
        self.running_show = False
        self.command_timer_threads = []  # Tracks all schedule threads
        self.schedule_stop_event = threading.Event()  # Used to stop schedules
        self.schedule_pause_event = threading.Event() # that but pause
        self.last_switch_state = HIGH
        self.last_arming_state = HIGH
        self.last_man_fire_state = HIGH
        self.man_fire_enabled = False
        self.current_schedule = None
        self.last_serial_received = None
        self.last_serial_received_mono = None
        self.last_serial_sent = None
        self.is_armed = False
        self.start_sw_active = False
        # How many times the dongle repeats each Bilusocn 433MHz frame
        # (`433fire >>bits:N<<`). Each repeat is ~47ms of blocking airtime
        # on the dongle, so this also sets the minimum spacing between
        # back-to-back Bilusocn cues. Persisted as settings.rf433_repeat_ct.
        self.rf433_repetition = RF433_REPEAT_DEFAULT
        self._preferences_lock = threading.Lock()
        self.led_brightness = 10
        self.bad_serial_ct = 0
        self.serial_baud = BAUD_RATE
        self.serial_addr = SERIAL_PORT
        # How the bridge reaches the dongle. "usb" is the hard-wired
        # serial port; "wireless" is the Omni hub's WebSocket. Receiver
        # OTA is refused while the link is wireless.
        self.dongle_link = "usb"
        self.dongle_hub_host = "192.17.76.1"
        self.link_error = None
        self.loaded_show_name = None
        self.loaded_show_id = None
        # Receivers the dongle should track, from the staged (or loaded)
        # show: a list of idents, or None for "every enabled receiver" when
        # nothing is staged. Persisted in the state file's settings so a
        # daemon restart keeps polling only the show's receivers. See
        # BYHProtocolHandler._scoped_receiver_idents.
        self.receiver_scope = None
        self.receiver_scope_show_id = None
        # Receivers the operator set to "ignore" on the Receivers page: the
        # daemon sends them nothing until un-ignored (see
        # BYHProtocolHandler._ignored_receivers). Persisted in the state
        # file's settings so a restart doesn't start polling them again.
        self.receiver_ignored = []
        self.time_cursor = None
        self.protocol_handler = None
        # USB setup also works on a bench without a connected base.
        self.receiver_usb = DongleFlashDriver(self, receiver=True)
        self.delegate_start_to_client = True
        self.waiting_for_client_start = False
        # W5(perf): last command the daemon actually consumed off the
        # /tmp/d_cmd queue, echoed into state so the web UI can correlate a
        # POST'd command (which carries a client-generated `cmd_id`) with
        # "the daemon picked it up". An HTTP 200 from cmd_daemon only means
        # "file written"; this is the closest thing to a real ack without
        # building a second back-channel. Reject *reasons* still flow via
        # the error log -> WS aux channel.
        self.last_command_ack = None
        self.firmware_requests = {}
        self.fire_check_failures = []
        self.tcp_buffer = ""
        # Bytes carried over from the previous recv() that didn't end on a
        # newline yet. Without this, splitlines() can hand us a partial line
        # and we'll misinterpret it.
        self.tcp_recv_buffer = bytearray()
        self.receiver_timeout_ms = 30000
        self.command_response_timeout_ms = 100
        self.clock_sync_interval_ms = 2000
        self.debug_mode = 0

        # RF spectrum diagnostics. `current_rf_channel` is updated from each
        # dongle status broadcast (the dongle now includes `ch`).
        # `last_rf_scan_summary` is a small dict (no per-channel bins —
        # those go to LAST_SCAN_FILE_PATH) we publish in /data/state so the
        # UI can show "last scanned X minutes ago, recommended ch Y" without
        # a second fetch.
        self.current_rf_channel = None
        self.last_rf_scan_summary = None
        # Dongle command-queue saturation. Updated from the per-second
        # status frame. `_capacity` defaults to None until the dongle
        # (FW v8+) reports it; the UI treats a missing capacity as
        # "unknown" rather than 0.
        self.dongle_cmd_queue_depth = 0
        self.dongle_cmd_queue_capacity = None
        # Live (post-clamp) clock-sync interval the dongle is running with.
        # Echoed back from the dongle's per-second status (FW v9+ field
        # `csim`). UI uses this to confirm the operator's edit took
        # effect (or got clamped).
        self.dongle_clock_sync_interval_ms = None
        # Registered receivers the dongle is currently polling less often
        # because they stopped answering (`off` in the status tick). None
        # until a dongle that reports it is heard.
        self.dongle_backed_off_receivers = None
        # Dongle capability bits from its status tick (`caps`).
        self.dongle_caps = 0
        # The dongle's own FW_VERSION, as reported in each per-second
        # status frame. None until the first frame arrives. Surfaced in
        # /data/state so the dongle update flow can show
        # "currently running v15, uploading v16" before the operator
        # clicks flash.
        self.dongle_fw_version = None
        # The dongle's board type (0 = os4_dongle, 1 = omni) and PCB
        # revision from its heartbeat. dongle_board_type_reported is False
        # when the type was defaulted because the heartbeat lacked `bt`.
        self.dongle_board_type = None
        self.dongle_board_type_reported = False
        self.dongle_board_version = None
        # Optional Omni report, independent of switch levels and overrides.
        self.dongle_sense_report = None
        # Last `vsw` block from a base that holds its own virtual switches.
        self.base_switches = None
        # v37: the dongle's radio (`rd`: 0 nRF24, 1 SX1280; None until a
        # heartbeat reports it, which older firmware never does -> nRF24)
        # and its OTA chunk size (`otamax`, SX1280 dongles only).
        self.dongle_radio = None
        self.dongle_ota_max = None
        # byh_omni v44: the dongle's TX power (dBm at the chip), the most it
        # allows, and its RX gain byte, from the status tick. None until a
        # dongle that reports them is heard.
        self.dongle_tx_power_dbm = None
        self.dongle_tx_power_cap_dbm = None
        self.dongle_rx_gain = None
        self.dongle_trace_level = None
        # Host-side contact trace (`TR h` lines, BYHProtocolHandler), set
        # with the base trace level by `set_rf_trace`.
        self.host_trace_level = 0
        self._rf_trace_lock = threading.Lock()
        # byh_omni v45 (T8) link timing from the status tick, us (None on
        # older firmware): see BYHProtocolHandler's status handling.
        self.dongle_exch_us = None
        # byh_omni v45 (T9): RF2 network key. The host's key lives in
        # $BYH_CONFIG_DIR/rf_network_key (created on first start); only
        # fingerprints are compared or shown. dongle_key_fp: the base's, from
        # its status tick ('none' = not provisioned, None = not reported).
        self.dongle_key_fp = None
        try:
            self.rf_key_fp = rf_key.fingerprint(rf_key.load_or_create())
        except OSError as e:
            print(f"RF key: can't create {rf_key.key_path()}: {e}")
            self.rf_key_fp = None
        self.dongle_exch_max_us = None
        self.dongle_loop_gap_max_us = None
        # byh_omni v45 (T13): staged RF change (channel / link profile),
        # created with the first stage_rf_settings command.
        self.rf_stage = None
        self.dongle_sx_profile = None
        # When set, /data/last_scan.json holds the full per-channel result
        # from the most recent scan_result we've received from the dongle.
        self.rf_scan_pending_since_ms = None

        self.led_handler = LEDHandler(self)

        # T16 command intake. The command directory stays the durable
        # queue; `_cmd_wake` is set by a filesystem watcher so a new command
        # file is picked up immediately instead of on the next 50ms poll.
        # Long-running commands go to a single slow-lane worker.
        self._cmd_wake = threading.Event()
        self._metadata_cv = threading.Condition()
        self._metadata_pending = {}
        self._slow_cv = threading.Condition()
        self._slow_queue = deque()
        self._slow_running_type = None

        # State-publish plumbing. `_state_dirty` is a threading.Event the
        # state flusher coalesces on -- any code path that mutates state
        # the UI cares about should call mark_state_dirty() rather than
        # update_state_file() directly. The flusher debounces tightly
        # (~10ms) so a burst of dongle ACK-payload status updates produces
        # one snapshot, not 16. The unix datagram socket is opened lazily
        # the first time we publish.
        self._state_dirty = threading.Event()
        self._state_pub_sock = None
        self._state_pub_warned = False
        self._state_oversize_warned = False
        self._state_fallback_since = None
        self._state_fallback_warned = False
        self._last_state_size_log = 0.0
        # monitor_switch only marks state dirty when one of the values it
        # derives changes (T18); the flusher's 1s timeout is the heartbeat.
        self._last_switch_snapshot = None
        # Manual-sequence run LED. `_sequence_run_until` is the monotonic
        # deadline of the last `sequence_run` heartbeat (0 = not running);
        # `_sequence_led_on` says the run LED is currently showing RUNNING
        # because of it, so monitor_switch knows to put it back.
        self._sequence_run_until = 0.0
        self._sequence_led_on = False
        # mtime of the webact file at the last read (skip unchanged reads).
        self._webact_mtime = None
        # Last value we stamped into /data/byh_show_state. Cached so
        # update_state_file() only writes the marker file when the
        # high-level show state actually transitions, not on every tick.
        self._last_show_state_written = None
        # M1: SD-card write-amplification guard. The unix-socket push (which
        # feeds the WS server) happens on every flush, but the /data/state
        # FILE is only a crash-recovery artifact + inotify fallback, so we
        # rate-limit it. Tracks the last file-write wall time + the last
        # show transition we forced a write on.
        self._last_state_file_write_ts = 0.0
        self._last_state_file_show_state = None

        self.load_config()

        self.clear_states()

    def _beat(self, name):
        self._beats[name] = time.monotonic()

    def _reset_worker_beats(self, grace_s=WATCHDOG_RESUME_GRACE_S):
        """Forget heartbeat ages and suspend the watchdog for `grace_s`.

        Called when the main loop notices the process was suspended (host
        sleep, dark-wake slices, a debugger): heartbeat ages measured across
        a suspension say nothing about whether a worker is stuck."""
        now = time.monotonic()
        for name in list(self._beats):
            self._beats[name] = now
        self._stall_strikes = {}
        self._watchdog_grace_until = now + grace_s

    def _check_worker_health(self):
        now = time.monotonic()
        if now < getattr(self, "_watchdog_grace_until", 0.0):
            return
        strikes = getattr(self, "_stall_strikes", None)
        if strikes is None:
            strikes = self._stall_strikes = {}
        limits = {"poll_command_dir": 10, "monitor_switch": 5, "state_flusher": 5, "read_from_tcp": 15}
        for name, limit in limits.items():
            if now - self._beats.get(name, now) <= limit:
                strikes.pop(name, None)
                continue
            # One late beat is not a stall: require two failed checks at
            # least WATCHDOG_CONFIRM_S apart before acting.
            first = strikes.setdefault(name, now)
            if now - first < WATCHDOG_CONFIRM_S:
                continue
            show_loaded = bool(self.protocol_handler and getattr(self.protocol_handler, "show_loaded", False))
            show_thread = any(t.is_alive() for t in self.command_timer_threads)
            if now - self._watchdog_errors.get(name, float("-inf")) >= 30:
                if show_loaded or show_thread:
                    self.write_error(f"Daemon thread '{name}' stalled. A show is loaded, so the daemon keeps running; restart it from the tray once the show is unloaded.")
                else:
                    self.write_error(f"Daemon thread '{name}' stalled; restarting daemon.")
                self._watchdog_errors[name] = now
            # Losing a loaded show to a watchdog restart is worse than a
            # degraded daemon the operator can see.
            if not (show_loaded or show_thread):
                os._exit(70)

    def queue_receiver_metadata(self, handler, ident, fields):
        # Bound pending work by distinct receivers. Partial reports merge
        # only within one source identity, never across a board replacement.
        with self._metadata_cv:
            if not self.running:
                return
            prior = self._metadata_pending.get(ident)
            if prior is None and len(self._metadata_pending) >= 256:
                self.write_error("Receiver metadata backlog full. Refresh configuration later.")
                return
            if prior and prior[0] is handler:
                previous = prior[1]
                if all(fields.get(k, v) == v for k, v in previous.items()
                       if k in ('bt', 'radio', 'bv')):
                    fields = {**previous, **fields}
            self._metadata_pending[ident] = (handler, fields)
            self._metadata_cv.notify()

    def metadata_writer(self):
        while True:
            with self._metadata_cv:
                self._metadata_cv.wait_for(lambda: self._metadata_pending or not self.running)
                if not self._metadata_pending:
                    return
                ident = next(iter(self._metadata_pending))
                handler, fields = self._metadata_pending.pop(ident)
            if handler is not self.protocol_handler:
                continue
            try:
                handler._persist_rxcfg_to_db(ident, **fields)
                self.mark_state_dirty()
            except Exception as exc:
                self.write_error(f"Receiver metadata write failed for {ident}: {exc}")

    def mark_state_dirty(self):
        """Signal the flusher that a snapshot needs to be published.

        Cheap and lock-free: just sets a threading.Event. Safe to call
        from any thread (read_from_tcp, monitor_switch, command handlers,
        protocol handler callbacks).
        """
        self._state_dirty.set()

    def _publish_state_to_socket(self, state_json_bytes):
        """Returns False when the snapshot is too big for one datagram, so
        the caller writes the state file right away instead."""
        """Best-effort fire-and-forget push to the WS server.

        Uses an abstract-namespace-free unix datagram so the WS server
        can `recv()` on the same path without coordination. If no
        listener is bound (WS server not running yet, or crashed), the
        send raises ENOENT/ECONNREFUSED -- we swallow it and keep going.
        The state file write still happens, so the WS server will pick
        up the next snapshot via its inotify fallback the moment it
        reconnects.
        """
        try:
            if self._state_pub_sock is None:
                self._state_pub_sock = socket.socket(
                    socket.AF_UNIX if (os.name != "nt" and hasattr(socket, "AF_UNIX")) else socket.AF_INET, socket.SOCK_DGRAM
                )
                # Don't block on a full socket buffer -- prefer dropping
                # an in-flight snapshot over stalling the daemon.
                try:
                    self._state_pub_sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 1 << 20)
                except OSError:
                    pass
                self._state_pub_sock.setblocking(False)
            if not (os.name != "nt" and hasattr(socket, "AF_UNIX")) and len(state_json_bytes) > STATE_UDP_MAX_BYTES:
                packed = bytes([STATE_ZLIB_MARKER]) + zlib.compress(state_json_bytes, 6)
                if len(packed) > STATE_UDP_MAX_BYTES:
                    if not self._state_oversize_warned:
                        self._state_oversize_warned = True
                        self.write_error(
                            "State snapshot too large for the live channel even compressed "
                            f"({len(state_json_bytes)} bytes); UI updates fall back to the state file."
                        )
                    return False
                state_json_bytes = packed
            destination = STATE_SOCKET_PATH if (os.name != "nt" and hasattr(socket, "AF_UNIX")) else ("127.0.0.1", STATE_UDP_PORT)
            self._state_pub_sock.sendto(state_json_bytes, destination)
            self._state_pub_warned = False
            self._state_oversize_warned = False
        except (FileNotFoundError, ConnectionRefusedError, BlockingIOError):
            # Most common case: WS server hasn't bound yet. The file
            # write is the fallback; don't spam the log.
            return False
        except OSError as e:
            if e.errno == errno.EMSGSIZE:
                # Snapshot bigger than the socket send buffer. Live updates
                # would otherwise silently fall back to the rate-limited
                # file, ~1.5s behind. Tell the operator once; the caller
                # writes the file immediately for this snapshot.
                if not self._state_oversize_warned:
                    self._state_oversize_warned = True
                    self.write_error(
                        "State snapshot too large for the live socket "
                        f"({len(state_json_bytes)} bytes); UI updates fall back "
                        "to the state file."
                    )
                return False
            if not self._state_pub_warned:
                print(f"State socket publish failed (will keep trying): {e}")
                self._state_pub_warned = True
            return False
        except Exception as e:
            if not self._state_pub_warned:
                print(f"State socket publish failed (will keep trying): {e}")
                self._state_pub_warned = True
            return False
        return True

    def _publish_show_state_marker(self, show_loaded, show_running):
        """Write /data/byh_show_state when the high-level show state changes.

        Three values are observable:
          - "running": run_show() is in the firing loop OR countdown.
          - "loaded":  a show is loaded but not currently running. The
                      operator is staged but hasn't hit start yet.
          - "idle":    nothing is loaded; safe for NTP to step the
                      wall clock.

        The host's byh-timesync-guard.path unit watches this file and
        stops/starts systemd-timesyncd accordingly. We only write when
        the value transitions; the .path unit fires on every write so
        a per-tick write would hammer systemctl.

        Atomic via tmp + os.replace so a concurrent host read can't see
        a zero-byte or half-written file.
        """
        if show_running:
            new_state = "running"
        elif show_loaded:
            new_state = "loaded"
        else:
            new_state = "idle"

        if new_state == self._last_show_state_written:
            return

        marker_dir = os.path.dirname(SHOW_STATE_MARKER_PATH) or "."
        tmp_fd, tmp_path = tempfile.mkstemp(
            prefix=".byh_show_state.", suffix=".tmp", dir=marker_dir
        )
        try:
            with os.fdopen(tmp_fd, "w", encoding="utf-8") as f:
                f.write(new_state + "\n")
            replace_with_retry(tmp_path, SHOW_STATE_MARKER_PATH)
            tmp_path = None
            self._last_show_state_written = new_state
        finally:
            if tmp_path is not None and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except Exception:
                    pass

    def state_flusher(self):
        """Coalesce dirty state, publishing at most once every 50 ms.

        A one-second idle timeout keeps the recovery snapshot and liveness
        current even when no receiver state changes.
        """
        last_publish = 0.0
        while self.running:
            self._beat("state_flusher")
            # Block until somebody marks state dirty. Timeout periodically
            # so a quiet daemon still publishes a heartbeat snapshot
            # (handy for newly-connected WS clients during an idle moment).
            triggered = self._state_dirty.wait(timeout=1.0)
            if triggered:
                # Coalesce changes until the next allowed publish.
                time.sleep(max(0.0, STATE_PUBLISH_MIN_INTERVAL_S - (time.monotonic() - last_publish)))
            self._state_dirty.clear()
            try:
                self.update_state_file()
                last_publish = time.monotonic()
            except Exception as e:
                print(f"state_flusher write error: {e}")

    def debug_enabled(self):
        return self.led_handler.debug_enabled()

    def load_config(self):
        # Merged base systemcfg.json + operator systemcfg.user.json overrides.
        data = load_system_config()
        cfg_file = data.get('system')
        if(cfg_file):
            self.serial_addr = cfg_file.get("dongle_port", SERIAL_PORT)
            self.serial_baud = cfg_file.get("dongle_baud", BAUD_RATE)
            link = cfg_file.get("dongle_link", "usb")
            self.dongle_link = link if link in ("usb", "wireless") else "usb"
            host = cfg_file.get("dongle_hub_host") or "192.17.76.1"
            self.dongle_hub_host = str(host).strip() or "192.17.76.1"
        else:
            print("No system config.")

    def _init_blank_webact_file(self):
        atomic_write(LED_FILE_PATH_WEB, '0')

    def load_webact_state_and_settings(self):
        # Called every 100ms; only re-read when the file actually changed.
        try:
            mtime = os.stat(LED_FILE_PATH_WEB).st_mtime_ns
        except OSError:
            mtime = None
        if mtime is not None and mtime == self._webact_mtime:
            return
        self._webact_mtime = mtime
        try:
            # Try to open and read the file
            with open(LED_FILE_PATH_WEB, 'r', encoding='utf-8') as file:
                content = file.read().strip()
                try:
                    state = int(content)
                    self.led_handler.update('web_act_state', state)
                except ValueError:
                    print(f"Error: File content '{content}' is not a valid integer")
                    # Reset to default if content is invalid
                    self._init_blank_webact_file()
        except FileNotFoundError:
            print(f"File {LED_FILE_PATH_WEB} not found, creating with default state 0")
            self._init_blank_webact_file()
        except PermissionError:
            print(f"Error: No permission to read {LED_FILE_PATH_WEB}")
        except Exception as e:
            print(f"Error loading LED state: {e}")

    def _save_preferences(self):
        # Preserve preferences independently of the disposable status cache.
        with self._preferences_lock:
            record = {"settings": {
                "led_brightness": self.led_brightness,
                "rf433_repeat_ct": self.rf433_repetition,
                "receiver_scope": self.receiver_scope,
                "receiver_scope_show_id": self.receiver_scope_show_id,
                "receiver_ignored": self.receiver_ignored,
            }}
            try:
                atomic_write(PREFERENCES_PATH, json.dumps(record))
            except OSError as exc:
                self.write_error(f"Could not save preferences: {exc}")

    def setup_settings(self):
        try:
            source = PREFERENCES_PATH if os.path.exists(PREFERENCES_PATH) else STATE_FILE_PATH
            with open(source, 'r', encoding='utf-8') as file:
                data = json.load(file)

                cfg_file = data.get('settings')
                if(cfg_file):
                    self.led_brightness = int(cfg_file.get("led_brightness",50))
                    self.rf433_repetition = clamp_rf433_repeat(
                        cfg_file.get("rf433_repeat_ct", RF433_REPEAT_DEFAULT))
                    self.led_handler.update("led_brightness", self.led_brightness)
                    scope = self._clean_receiver_scope(cfg_file.get("receiver_scope"))
                    if scope is not None:
                        self.receiver_scope = scope
                        self.receiver_scope_show_id = cfg_file.get("receiver_scope_show_id")
                    self.receiver_ignored = self._clean_receiver_scope(
                        cfg_file.get("receiver_ignored")) or []
                    if source == STATE_FILE_PATH:
                        self._save_preferences()


            
        except (FileNotFoundError, json.JSONDecodeError, UnicodeDecodeError):
            print("No usable saved settings in the state file; using defaults.")

    def setup_serial(self):
        """Set up the TCP connection to the serial bridge.

        Returns True if the socket connected and the config line was sent,
        False otherwise. On failure the socket is nulled out so the read
        loop / reconnect path can detect the dead connection and retry
        (C3) rather than operating on a half-open socket.
        """
        with self._setup_serial_lock:
            self._end_virtual_session()
            sock = None
            try:
                if getattr(self, 'tcp_socket', None):
                    try:
                        self.tcp_socket.close()
                    except Exception:
                        pass

                sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                sock.settimeout(3.0)
                sock.connect((BRIDGE_HOST, BRIDGE_PORT))  # Docker: host.docker.internal; native desktop: 127.0.0.1

                sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
                try:
                    if os.name == "nt":
                        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, 2000)
                    else:
                        sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, struct.pack("ll", 2, 0))
                except OSError:
                    pass

                # Configure the serial port on the bridge
                config_cmd = {
                    'type': 'config_serial',
                    'port': self.serial_addr,
                    'baud': self.serial_baud,
                    'link': self.dongle_link,
                    'host': self.dongle_hub_host,
                }

                sock.sendall((json.dumps(config_cmd) + '\n').encode('utf-8'))
                sock.settimeout(None)
                self._reset_command_window()
                self.tcp_socket = sock
                return True

            except Exception as e:
                if sock is not None:
                    sock.close()
                print(f"Error setting up TCP connection to serial bridge: {e}")
                self.write_error(f"Error setting up TCP connection to serial bridge: {e}")
                self.led_handler.update("tx_active", TX_ACTIVE_STATE.DEVICE_ERROR.value)
                self.tcp_socket = None
                return False

    def _reset_command_window(self):
        """The dongle on the other end may have rebooted or changed: fail
        every outstanding command and wait for its next status tick to
        re-enable acks."""
        try:
            self.command_window.note_caps(0)
            self.command_window.reset()
        except Exception as e:
            print(f"command window reset failed: {e}")

    def _close_tcp_socket(self):
        """Tear down the current bridge socket and reset line buffers so a
        fresh connection starts clean (C3)."""
        sock = getattr(self, 'tcp_socket', None)
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass
        self.tcp_socket = None
        self._end_virtual_session()
        self._reset_command_window()
        # A partial line from the dead connection must not be prepended to
        # data from the new one.
        self.tcp_recv_buffer = bytearray()
        self.tcp_buffer = ""

    def _reconnect_bridge(self):
        """Re-establish the TCP session to the serial bridge with bounded
        backoff. Returns True once connected (or False if the daemon is
        shutting down).

        Without this the daemon used to spin at 100% CPU on a dead socket
        and permanently lose the dongle after a bridge restart (C3).
        """
        backoff = 1.0
        announced = False
        while self.running:
            self._beat("read_from_tcp")
            if not announced:
                print("Bridge connection down; attempting to reconnect...")
                self.led_handler.update("tx_active", TX_ACTIVE_STATE.DEVICE_ERROR.value)
                announced = True
            if self.setup_serial():
                print("Reconnected to serial bridge.")
                self.led_handler.update("tx_active", TX_ACTIVE_STATE.CONNECTED.value)
                return True
            time.sleep(backoff)
            backoff = min(backoff * 2, 5.0)
        return False

    def _halt_show_for_handler_swap(self):
        """Signal a currently-running show to stop before we throw away the
        protocol handler that owns its stop/pause Events.

        run_show() polls `schedule_stop_event` on its OWN handler instance. If
        we replace self.protocol_handler while a show thread is alive, that
        thread keeps watching the now-orphaned old handler's event -- which
        nobody will ever set -- and keeps "running" (and emitting serial) until
        the show timeline naturally ends. Set the old handler's stop event so
        the thread exits promptly. We don't join here: this runs on the read
        thread and the show thread is daemonized, so a bounded signal is enough
        and avoids stalling serial RX."""
        old = getattr(self, 'protocol_handler', None)
        if hasattr(old, 'sync_test'):
            old.sync_test.stop()
        # running_show is only set at T-0. A show still in its countdown must
        # stop too, or the orphaned thread would send its 433 cues with no
        # way for Abort to reach it.
        starting = getattr(old, 'status', None) in (
            START_SEQUENCE_STEPS.START_PENDING, START_SEQUENCE_STEPS.START_CONFIRMED)
        if old is not None and (getattr(old, 'running_show', False) or starting):
            print("Stopping in-flight show before swapping protocol handler.")
            try:
                old.schedule_stop_event.set()
                old.running_show = False
            except Exception as e:
                print(f"WARN: could not stop old show on handler swap: {e}")
            self.led_handler.update("show_run_state", RUN_STATE.STOPPED.value)

    def _handle_serial_reopened(self, msg=None):
        """React to the bridge reporting that it (re)opened the dongle link
        (USB serial, or the hub WebSocket). Debounced, and run off the read
        thread so the receiver re-registration sleeps in
        on_dongle_reconnected() don't stall serial RX."""
        # A successful reopen clears a "couldn't find the hub" error from
        # the previous attempt, even when this event is debounced away.
        self.link_error = None
        self.dongle_sense_report = None
        self._reset_command_window()
        self.mark_state_dirty()
        now = time.monotonic()
        last = getattr(self, '_last_dongle_resync_ts', 0.0)
        if now - last < DONGLE_RESYNC_DEBOUNCE_S:
            return
        self._last_dongle_resync_ts = now
        port = (msg or {}).get('port')
        handler = getattr(self, 'protocol_handler', None)
        if not handler:
            # No handler yet -- the normal assign path will build one and its
            # __init__ already msyncs + registers receivers.
            return
        # A CDC reopen can preserve the dongle's OTA session. A burst of
        # LED, clock and poll-table writes here competes with the retry
        # for the very first bytes through the recovered port.
        ota = getattr(handler, 'ota_driver', None)
        if ota and ota.defer_reopen_sync(self._start_dongle_resync):
            print(f"Bridge reopened dongle serial ({port}); deferring resync until OTA ends.")
            return
        print(f"Bridge reopened dongle serial ({port}); resyncing dongle state.")
        self._start_dongle_resync()

    def _start_dongle_resync(self):
        handler = self.protocol_handler
        if not handler:
            return
        self.led_handler.update("tx_active", TX_ACTIVE_STATE.CONNECTED.value)
        threading.Thread(
            target=self._dongle_resync_worker,
            args=(handler,),
            daemon=True,
        ).start()

    def _dongle_resync_worker(self, handler):
        try:
            handler.on_dongle_reconnected()
        except Exception as e:
            print(f"WARN: dongle resync after serial reopen failed: {e}")

    def read_from_tcp(self):
        """Read data from the TCP socket and process it like serial data."""
        # This thread delivers command acks, so it must never wait on one.
        self.command_window.mark_no_wait_thread()
        while self.running:
            self._beat("read_from_tcp")
            try:
                if hasattr(self, 'tcp_socket') and self.tcp_socket:
                    # Short select timeout keeps the loop responsive (better
                    # error/state-change reactivity) without hot-spinning.
                    readable, _, _ = select.select([self.tcp_socket], [], [], 0.05)
                    data = None
                    if readable:
                        data = self.tcp_socket.recv(4096)
                    if readable and not data:
                        # recv() == b'' means the bridge closed the
                        # connection (EOF). Without this the select() above
                        # would report the dead socket readable forever and
                        # we'd burn a CPU core receiving b'' while
                        # permanently losing the dongle (C3). Reconnect with
                        # backoff instead.
                        print("Bridge closed the connection (EOF). Reconnecting...")
                        self._close_tcp_socket()
                        self._reconnect_bridge()
                        continue
                    if data:
                        # Append to the carry-over buffer and only process
                        # complete newline-terminated lines. Anything after
                        # the last \n stays for the next read.
                        self.tcp_recv_buffer.extend(data)
                        if len(self.tcp_recv_buffer) > 1024 * 1024:
                            self._close_tcp_socket()
                            self.write_error("Bridge input exceeds the line size limit")
                            continue
                        last_nl = self.tcp_recv_buffer.rfind(b"\n")
                        if last_nl < 0:
                            # No complete line yet; wait for more bytes.
                            continue
                        complete = bytes(self.tcp_recv_buffer[: last_nl + 1])
                        del self.tcp_recv_buffer[: last_nl + 1]

                        # splitlines() now sees only complete lines.
                        lines = complete.decode("utf-8", errors="replace").splitlines()
                        # RF trace lines go to their own log, not the
                        # protocol parser. The dongle's acks for `trace`
                        # are copied there too so the log shows level changes.
                        trace_batch = [l for l in lines if l.startswith('TR ')
                                       or l.startswith('C+ trace') or l.startswith('CV trace')]
                        if trace_batch:
                            self._append_rf_trace(trace_batch)
                        for line in lines:
                            if line.startswith('TR '):
                                continue
                            if line:
                                # Keep the serial reader moving during large OTA transfers.
                                if self.debug_enabled() and not line.startswith(("OA ", "ON ")):
                                    print(line)
                                bypass=False
                                if line[0] == '{':
                                    try:
                                        tcpsrvmsg = json.loads(line)
                                        if('tcpstatus' in tcpsrvmsg):
                                            self._end_virtual_session()
                                            bypass = True
                                            print("Special TCPserv Message")
                                            cfg = tcpsrvmsg.get('serial_config') or {}
                                            if isinstance(cfg, dict):
                                                if cfg.get('port'):
                                                    self.serial_addr = cfg.get('port')
                                                if cfg.get('baud') is not None:
                                                    try:
                                                        self.serial_baud = int(cfg.get('baud'))
                                                    except (TypeError, ValueError):
                                                        pass
                                                if cfg.get('link') in ('usb', 'wireless'):
                                                    self.dongle_link = cfg.get('link')
                                                if cfg.get('host'):
                                                    self.dongle_hub_host = cfg.get('host')
                                            if tcpsrvmsg.get('tcpstatus'):
                                                self.link_error = None
                                                if(self.debug_enabled()):
                                                    print("Acked serial set")
                                                # Replacing the handler abandons
                                                # the events any in-flight run_show
                                                # thread is watching. Signal the old
                                                # one to stop first so a stale show
                                                # thread can't keep "running" (and
                                                # writing) against the dead handler.
                                                self._halt_show_for_handler_swap()
                                                self.protocol_handler = BYHProtocolHandler(self)
                                            elif 'error' in tcpsrvmsg:
                                                self.link_error = tcpsrvmsg.get('error')
                                                self.write_error(tcpsrvmsg.get('error'))
                                            self.mark_state_dirty()
                                        elif(tcpsrvmsg.get('type') == 'serial_event'):
                                            # The bridge transparently reopened
                                            # the dongle's USB serial (hot-replug,
                                            # sleep-resume, WDT reboot) without our
                                            # TCP session dropping. A rebooted
                                            # dongle comes up with a boot-relative
                                            # clock and an empty receiver poll
                                            # table, so a loaded show would still
                                            # appear loaded but never fire. Re-sync
                                            # + re-register so firing self-heals.
                                            bypass = True
                                            self._end_virtual_session()
                                            self._handle_serial_reopened(tcpsrvmsg)
                                        elif(tcpsrvmsg.get('type') == 'bridge_event'):
                                            # The bridge dropped outbound lines
                                            # because the dongle link was down
                                            # (rate-limited to one event a
                                            # second). A stop or fire may be
                                            # among them: tell the operator.
                                            bypass = True
                                            if tcpsrvmsg.get('event') == 'tx_dropped':
                                                self.write_error(
                                                    f"Bridge dropped {tcpsrvmsg.get('count', '?')} "
                                                    "command(s) to the dongle: "
                                                    f"{tcpsrvmsg.get('reason') or 'link down'}"
                                                )
                                                self.mark_state_dirty()
                                        elif('gpio' in tcpsrvmsg):
                                            if(self.debug_enabled()):
                                                print("GPIO set")
                                                print(tcpsrvmsg)
                                            gpio_handler.set_gpio({
                                                'arm': int(tcpsrvmsg.get('armed')),
                                                'switch':  int(tcpsrvmsg.get('start_stop')),
                                                'manfire': int(tcpsrvmsg.get('man_fire')),
                                            })
                                            vsw = tcpsrvmsg.get('vsw')
                                            if isinstance(vsw, dict) and vsw != self.base_switches:
                                                self.base_switches = vsw
                                                self.mark_state_dirty()
                                            if gpio_handler.note_inputs(tcpsrvmsg.get('inputs')):
                                                self.mark_state_dirty()
                                        else:
                                            bypass = False

                                    except Exception:
                                        if(self.debug_enabled()):
                                            print("Could not process assumedly TCP. Building backup buffer")
                                        self.tcp_buffer = (self.tcp_buffer or "") + line
                                        if len(self.tcp_buffer) > 1024 * 1024:
                                            self.tcp_buffer = ""
                                elif line[-1] == '}' and self.tcp_buffer:
                                    line = self.tcp_buffer + line 
                                    if(self.debug_enabled()):
                                        print("End fragment detected - reassembling JSON message from buffer")
                                        print(f"Line: '{line}'")
                                    self.tcp_buffer = "" 
                                elif self.tcp_buffer:
                                    if(self.debug_enabled()):
                                        print("TCP buffer set but no end fragment. Clearing buffer")
                                        print(f"Line was '{line}'")
                                    self.tcp_buffer = "" 
                                if not bypass:
                                    if not self.protocol_handler:
                                        if line[0] == '{' or line[0] == 'O':
                                            self.bad_serial_ct = 0
                                            self.led_handler.update("tx_active", TX_ACTIVE_STATE.CONNECTED.value)
                                            print("Got a state but no protocol handler. Attempting to assign")
                                            self.assign_handler_class(line)
                                    else:
                                        if not self.protocol_handler.process_serial_in(line):
                                            self.bad_serial_ct = self.bad_serial_ct + 1
                                self.last_serial_received = datetime.now()
                                self.last_serial_received_mono = time.monotonic()
                else:
                    # No live socket: the initial connect failed or the
                    # bridge dropped us. Reconnect with backoff instead of
                    # spinning this while loop at full speed (C3).
                    self._reconnect_bridge()
            except (ConnectionResetError, BrokenPipeError, OSError) as e:
                # A dead / half-open socket. Tear it down and reconnect
                # rather than ticking bad_serial_ct toward DEVICE_ERROR
                # forever on a fixable transport drop (C3).
                print(f"Bridge socket error: {e}. Reconnecting...")
                self._close_tcp_socket()
                self._reconnect_bridge()
            except Exception as e:
                self.bad_serial_ct = self.bad_serial_ct + 1
                if self.bad_serial_ct > BAD_TX_THRESHOLD:
                    self.write_error(f"Error reading from TCP socket: {e}")
                    self.led_handler.update("tx_active", TX_ACTIVE_STATE.DEVICE_ERROR.value)
                print(f"Error reading from TCP socket: {e}")
                time.sleep(0.25)  # Avoid tight loop on error

    # Replace send_serial_command as well:
    def send_serial_command(self, data):
        """Send a command over the TCP connection."""
        handler = getattr(self, 'protocol_handler', None)
        if (getattr(self, 'receiver_ignored', None) and handler is not None
                and hasattr(handler, '_cmd_targets_ignored')
                and handler._cmd_targets_ignored(data)):
            # Backstop: every addressed path already skips ignored
            # receivers; anything that slips through stops here.
            print(f"Not sending to an ignored receiver: {data.split(' ', 3)[:2]}")
            return
        sock = getattr(self, 'tcp_socket', None)
        if sock:
            try:
                wd = (data + '\n').encode('utf-8')
                with self._serial_send_lock:
                    sock.sendall(wd)
                if(self.debug_enabled()):
                    # Skip echoing OTA chunk bodies to stdout -- a single
                    # transfer is 13K+ lines of opaque hex which buries
                    # the rest of the log and (depending on the docker
                    # log driver) backpressures the daemon's read loop
                    # enough to wedge serial flow control. The OTA
                    # driver already emits structured progress events.
                    # Never echo the RF2 network key (SETKEY).
                    if not data.startswith(("flash_data ", "SETKEY ")):
                        print(f"Sent to serial via TCP: '{wd}'")
                self.last_serial_sent = datetime.now()
                self.led_handler.update("tx_active", TX_ACTIVE_STATE.TRANSMITTING.value)
            except Exception as e:
                # A half-dead socket can wedge writes too. Drop it so the
                # read loop's reconnect path re-establishes the session
                # rather than every subsequent send silently failing (C3).
                if isinstance(e, (TimeoutError, BlockingIOError)) or getattr(e, "errno", None) in (errno.EAGAIN, errno.EWOULDBLOCK):
                    self.write_error("Timed out sending to the dongle bridge; reconnecting.")
                print(f"Error sending to TCP socket: {e}")
                self._close_tcp_socket()

    def setup_gpio(self):
        """Set up the GPIO pins for the switches."""
        pass

    def clear_states(self):
        self.led_handler.update("show_load_state", LOAD_STATE.OFF.value)
        self.led_handler.update("error_state", ERR_STATE.OFF.value)

    def monitor_switch(self):
        """Monitor the GPIO switches for state changes."""

        # Wait for protocol handler to be assigned. Poll instead of spinning so
        # this thread doesn't peg a CPU core during the dongle handshake.
        last_error, last_error_ts = None, 0.0
        while self.running and not self.protocol_handler:
            self._beat("monitor_switch")
            time.sleep(0.05)

        while self.running:
            self._beat("monitor_switch")
            try:
                self.load_webact_state_and_settings()
                switch_state = gpio_handler.read_key(SWITCH_GPIO_KEY)
                arming_state = gpio_handler.read_key(ARMING_GPIO_KEY)
                man_fire_state = gpio_handler.read_key(MAN_FIRE_GPIO_KEY)

                # The manual key gates individual cues. A loaded timeline
                # keeps control of the run LED, including during countdown.
                self.man_fire_enabled = man_fire_state == LOW
                if self.last_man_fire_state != man_fire_state and not self.protocol_handler.show_loaded:
                    state = RUN_STATE.MANUAL_FIRE if self.man_fire_enabled else RUN_STATE.OFF
                    self.led_handler.update("show_run_state", state.value)

                # Arming switch logic
                if self.last_arming_state == LOW and arming_state == HIGH:
                    print("Arming switch deactivated. Disarming the system.")
                    self.stop_schedule()
                    self.is_armed=False
                    self.led_handler.update("arm_state", ARM_STATE.DISARMED.value)
                elif self.last_arming_state == HIGH and arming_state == LOW:
                    print("Arming switch activated. System is armed.")
                    if self.protocol_handler:
                        if self.protocol_handler.show_loaded:
                            self.led_handler.update("show_run_state", RUN_STATE.ARMED.value)
                    self.is_armed=True
                    self.led_handler.update("arm_state", ARM_STATE.ARMED.value)

                # Cues held on by hand need all three switches, like firing.
                # Every sample, not only the edges: turning off is harmless.
                if not (arming_state == switch_state == man_fire_state == LOW):
                    control = getattr(self.protocol_handler, 'control', None)
                    if control is not None:
                        control.release_manual()

                # Start/stop switch logic
                if arming_state == LOW:  # Only allow actions if the system is armed
                    if self.last_switch_state == HIGH and switch_state == LOW:
                        print("Start/stop switch transitioned from HIGH to LOW")
                        if self.protocol_handler:
                            if self.protocol_handler.show_loaded:
                                self.start_schedule()
                            elif self.man_fire_enabled:
                                self.led_handler.update("show_run_state",RUN_STATE.MANUAL_FIRE.value)
                            else:
                                self.write_error("Tried to start show but no show loaded and manual fire is off.")

                    elif self.last_switch_state == LOW and switch_state == HIGH:
                        print("Start/stop switch transitioned from LOW to HIGH. Stopping schedule...")
                        if not self.protocol_handler:
                            pass
                        else:
                            self.protocol_handler.bounce()
                            self.waiting_for_client_start = False
            
                            if(self.running_show):
                                self.pause_schedule()
                            else:
                                if(not self.protocol_handler.show_loaded):
                                    print("Stopped, but not even a show loaded.. so nothing to do.")
                                    self.led_handler.update("show_run_state", RUN_STATE.OFF.value)
                                else:
                                    self.stop_schedule(False)
                                    self.led_handler.update("show_run_state", RUN_STATE.ARMED.value)
                elif self.last_switch_state is not switch_state:
                    self.write_error("Start/Stop switch changed while system was not armed. This is not allowed.")

                # `start_sw_active` gates show loading and is read by the UI
                # to render "Start switch is ON". It must mirror the actual
                # (effective, post-override) switch level on every poll, not
                # just edges seen while armed. Previously it was only set on
                # armed edges, so toggling the start switch off while disarmed
                # (e.g. the post-show unstage flow) left it stuck True, and the
                # operator had to cycle the switch on/off again before a reload
                # was allowed. Derive it from the live reading instead.
                self.start_sw_active = (switch_state == LOW)

                self._update_sequence_run_led(arming_state, switch_state, man_fire_state)

                self.last_switch_state = switch_state
                self.last_arming_state = arming_state
                self.last_man_fire_state = man_fire_state
                # Publish only when something this loop derives changed; the
                # flusher's 1s timeout already sends a heartbeat snapshot.
                # (Marking dirty every 100ms forced 10 full snapshots/s.)
                snapshot = (switch_state, arming_state, man_fire_state,
                            self.start_sw_active, self.man_fire_enabled, self.is_armed)
                if snapshot != self._last_switch_snapshot:
                    self._last_switch_snapshot = snapshot
                    self.mark_state_dirty()
            except Exception as e:
                # Never swallow silently: a broad except here is exactly
                # what let the pause AttributeError (C2) ship unnoticed.
                message = str(e)
                now = time.monotonic()
                if message != last_error or now - last_error_ts >= 10:
                    traceback.print_exc()
                    self.write_error(f"Error monitoring switches: {e}")
                    last_error, last_error_ts = message, now
            finally:
                time.sleep(0.1)

    def _update_sequence_run_led(self, arming_state, switch_state, man_fire_state):
        """Show RUNNING on the run LED while the web sequence console has
        its fire key live and every manual-fire gate is on. Runs after the
        switch-edge logic in monitor_switch, so an edge's own LED update
        lands first."""
        # A stale sequence heartbeat must never replace a timeline's status.
        if self.protocol_handler and self.protocol_handler.show_loaded:
            self._sequence_led_on = False
            return
        gates = arming_state == LOW and switch_state == LOW and man_fire_state == LOW
        want = gates and time.monotonic() < self._sequence_run_until
        if want and not self._sequence_led_on:
            self._sequence_led_on = True
            self.led_handler.update("show_run_state", RUN_STATE.RUNNING.value)
        elif not want and self._sequence_led_on:
            self._sequence_led_on = False
            # Start switch off: its edge already set the LED. Manual fire off:
            # same. Otherwise (stopped, expired, arm off) go back to the
            # manual-fire indication the sequence started from.
            if switch_state == LOW and man_fire_state == LOW:
                self.led_handler.update("show_run_state", RUN_STATE.MANUAL_FIRE.value)

    def _claim_command_file(self, file_path):
        """Take ownership of a command file by renaming it to a dot-name the
        poll loop skips. Only a successful claim may dispatch, so a command
        can never run twice; a claim that fails (Windows: the file is still
        open in the writer or an antivirus scanner) leaves the file for the
        next poll. Returns the claimed path or None."""
        directory, name = os.path.split(file_path)
        claimed = os.path.join(directory, f".claimed.{name}")
        try:
            replace_with_retry(file_path, claimed, attempts=3, discard_src_on_failure=False)
        except FileNotFoundError:
            return None
        except PermissionError:
            # Still locked: leave it in place for the next poll. The age
            # check after a later claim decides whether it is too stale.
            return None
        except OSError as exc:
            print(f"Could not claim command file {name}: {exc}")
            return None
        return claimed

    def _consume_command_file(self, file_path):
        command = {}
        error = None
        try:
            age = time.time() - os.stat(file_path).st_mtime
        except FileNotFoundError:
            return
        claimed = self._claim_command_file(file_path)
        if claimed is None:
            return
        try:
            # Read after claiming so the file can't change under us.
            with open(claimed, encoding="utf-8") as stream:
                command = json.load(stream)
            if not isinstance(command, dict):
                command = {}
                raise ValueError("Command JSON must be an object")
            if age > COMMAND_MAX_AGE_S and command.get("type") not in AGE_EXEMPT_COMMANDS:
                raise ValueError(f"Discarded stale command '{command.get('type')}' ({age:.1f}s old).")
            # Claimed above, so a failed handler can never replay it.
            self.handle_command(command)
        except Exception as exc:
            error = str(exc)
            traceback.print_exc()
            self.write_error(f"Command {command.get('type', 'unknown')} failed: {error}")
        finally:
            try:
                os.unlink(claimed)
            except OSError:
                # Swept later by _sweep_stale_claims / the startup purge.
                pass
            self.last_command_ack = {
                "cmd_id": command.get("cmd_id"), "type": command.get("type"),
                "ts": int(time.time() * 1000), "ok": error is None,
                **({"error": error} if error is not None else {}),
            }
            self.mark_state_dirty()

    def _sweep_stale_claims(self):
        """Remove claimed command files a failed delete left behind."""
        now = time.time()
        try:
            entries = list(os.scandir(COMMAND_DIR))
        except OSError:
            return
        for entry in entries:
            if not entry.name.startswith(".claimed."):
                continue
            try:
                if now - entry.stat().st_mtime > 60:
                    os.unlink(entry.path)
            except OSError:
                pass

    def poll_command_dir(self):
        """Attempt each atomically published inbox file exactly once."""
        os.makedirs(COMMAND_DIR, exist_ok=True)
        while self.running:
            self._beat("poll_command_dir")
            try:
                for filename in sorted(os.listdir(COMMAND_DIR)):
                    if filename.startswith('.') or filename.endswith('.tmp'):
                        continue
                    file_path = os.path.join(COMMAND_DIR, filename)
                    if os.path.isfile(file_path):
                        try:
                            self._consume_command_file(file_path)
                        except OSError as exc:
                            self.write_error(f"Cannot consume command file {filename}: {exc}")
            except OSError as exc:
                self.write_error(f"Cannot read command directory: {exc}")
            if time.monotonic() - getattr(self, "_last_claim_sweep", 0.0) >= 30:
                self._last_claim_sweep = time.monotonic()
                self._sweep_stale_claims()
            self._cmd_wake.wait(COMMAND_POLL_INTERVAL_S)
            self._cmd_wake.clear()

    def watch_command_dir(self):
        """Set _cmd_wake whenever the command directory changes. Without
        watchfiles the poll loop just keeps its 50ms cadence."""
        try:
            from watchfiles import watch
        except ImportError:
            print("watchfiles not installed; command intake polls every 50ms")
            return
        os.makedirs(COMMAND_DIR, exist_ok=True)
        stop = threading.Event()
        while self.running:
            try:
                for _changes in watch(COMMAND_DIR, debounce=10, step=1,
                                      stop_event=stop, yield_on_timeout=False,
                                      raise_interrupt=False):
                    self._cmd_wake.set()
                    if not self.running:
                        stop.set()
            except Exception as e:
                print(f"command dir watcher failed ({e}); retrying in 1s")
                time.sleep(1.0)

    # ------------------------------------------------------------------
    # Slow lane (T16)
    # ------------------------------------------------------------------
    @staticmethod
    def _is_slow_command(command):
        ctype = command.get('type')
        if ctype in SLOW_LANE_COMMANDS:
            return True
        # Fetching every receiver's config sends one query per receiver.
        return ctype == 'fetch_receiver_config' and not command.get('ident')

    def _firmware_request(self, command, phase, error=None):
        role = {"ota_flash_start": "receiver", "dongle_flash_start": "dongle",
                "receiver_usb_start": "receiver_usb"}.get(command.get("type"))
        if role and command.get("cmd_id"):
            with self._slow_cv:
                prior = self.firmware_requests.get(role, {})
                if phase == "queued" or prior.get("job_id") == command["cmd_id"]:
                    self.firmware_requests = {**self.firmware_requests, role: {
                        "job_id": command["cmd_id"], "phase": phase, "error": error,
                    }}

    def _enqueue_slow(self, command):
        self._firmware_request(command, "queued")
        with self._slow_cv:
            if command.get('type') == 'load_show' and (
                self._slow_running_type == 'load_show'
                or any(c.get('type') == 'load_show' for c in self._slow_queue)
            ):
                self.write_error("A show load is already in progress; ignoring the second load_show.")
                return
            self._slow_queue.append(command)
            self._slow_cv.notify()

    def _drop_queued_loads(self):
        """Abort: a load still waiting in the slow lane never starts."""
        with self._slow_cv:
            before = len(self._slow_queue)
            self._slow_queue = deque(c for c in self._slow_queue if c.get('type') != 'load_show')
            return before - len(self._slow_queue)

    def slow_lane_worker(self):
        while self.running:
            with self._slow_cv:
                while self.running and not self._slow_queue:
                    self._slow_cv.wait(0.5)
                if not self.running:
                    return
                command = self._slow_queue.popleft()
                self._slow_running_type = command.get('type')
            try:
                self._handle_command_now(command)
                self._firmware_request(command, "accepted")
            except Exception as e:
                self._firmware_request(command, "rejected", str(e))
                tb = traceback.format_exc()
                print(f"Slow-lane command {command.get('type')} failed: {e}\n{tb}")
                self.write_error(f"Command {command.get('type')} failed: {e}")
            finally:
                with self._slow_cv:
                    self._slow_running_type = None
                self.mark_state_dirty()

    def _handle_rf_stage_command(self, command):
        """byh_omni v45 (T13): staged channel / link-profile change for the
        base and every connected SX1280 receiver (protocol_handler/rf_stage.py).
        stage_rf_settings {channel, profile} -> receivers report staged;
        commit_rf_switch {delay_ms?, force?} -> everyone moves together;
        cancel_rf_stage -> drops it. Refused while armed or a show is loaded."""
        kind = command['type']
        if kind != 'cancel_rf_stage':
            if not (int(self.dongle_caps or 0) & 0x80):
                self.write_error(f"{kind} refused: the base firmware can't stage RF changes (needs byh_omni v45+ SX1280).")
                return
            if self.is_armed:
                self.write_error(f"{kind} refused: system is armed. Disarm first.")
                return
            if self.protocol_handler and getattr(self.protocol_handler, 'show_loaded', False):
                self.write_error(f"{kind} refused: a show is currently loaded. Unload first.")
                return
        if not self.protocol_handler or not hasattr(self.protocol_handler, 'receivers'):
            self.write_error(f"{kind}: protocol handler not ready.")
            return
        if self.rf_stage is None or self.rf_stage.handler is not self.protocol_handler:
            self.rf_stage = RfStage(self.protocol_handler)
        try:
            if kind == 'stage_rf_settings':
                st = self.rf_stage.start(command.get('channel'), command.get('profile'))
                print(f"stage_rf_settings: gen {st['gen']} ch {st['channel']} profile {st['profile']} "
                      f"-> {len(st['targets'])} receivers")
            elif kind == 'commit_rf_switch':
                st = self.rf_stage.commit(command.get('delay_ms', 2500), bool(command.get('force')))
                print(f"commit_rf_switch: gen {st['gen']}")
            else:
                self.rf_stage.cancel()
                print("cancel_rf_stage: sent")
        except RfStageError as e:
            self.write_error(f"{kind} refused: {e}")
        self.mark_state_dirty()

    def on_rf_switch(self, msg_obj):
        """The base's rf_switch line. Once it has moved, read every staged
        receiver's config back twice: receivers commit (rfGen) only after
        hearing the base on the new settings, and revert after 8 s."""
        if self.rf_stage is None:
            return
        if 'ch' in msg_obj and msg_obj.get('phase') == 'done':
            self.current_rf_channel = msg_obj.get('ch')
        if self.rf_stage.on_switch_event(msg_obj):
            targets = list(self.rf_stage.stage['targets'])
            handler = self.protocol_handler

            def readback():
                for ident in targets:
                    try:
                        handler.fetch_receiver_config(ident)
                    except Exception as e:
                        print(f"rf_switch readback {ident}: {e}")
                self.mark_state_dirty()
            for delay in (2.0, 9.5):
                t = threading.Timer(delay, readback)
                t.daemon = True
                t.start()

    def _append_rf_trace(self, lines):
        """Append RF trace lines, each stamped with epoch ms."""
        try:
            stamp = int(time.time() * 1000)
            with self._rf_trace_lock:
                os.makedirs(os.path.dirname(RF_TRACE_PATH), exist_ok=True)
                if os.path.exists(RF_TRACE_PATH) and os.path.getsize(RF_TRACE_PATH) >= RF_TRACE_MAX_BYTES:
                    try:
                        replace_with_retry(RF_TRACE_PATH, RF_TRACE_PATH + ".1")
                    except OSError:
                        pass
                with open(RF_TRACE_PATH, "a", encoding="utf-8") as stream:
                    stream.write("".join(f"{stamp} {l}\n" for l in lines))
        except Exception as e:
            print(f"WARN: rf trace write failed: {e}")

    def write_error(self, err_msg):
        """Append an operator error, keeping at most two 1 MB log files."""
        try:
            with self._error_log_lock:
                os.makedirs(os.path.dirname(ERR_LOG_PATH), exist_ok=True)
                if os.path.exists(ERR_LOG_PATH) and os.path.getsize(ERR_LOG_PATH) >= 1024 * 1024:
                    try:
                        replace_with_retry(ERR_LOG_PATH, ERR_LOG_PATH + ".1")
                    except OSError:
                        # Rotation can wait; never lose the error itself.
                        pass
                # UTC, so the trailing Z is true.
                line = f"{datetime.now(timezone.utc).strftime('[%Y-%m-%d %H:%M:%SZ]')} {err_msg}"
                with open(ERR_LOG_PATH, "a", encoding="utf-8") as stream:
                    stream.write(line + "\n")
            print(f"Wrote Error: {line}")
        except OSError as exc:
            print(f"Error appending to file: {exc}")

    def switch_serial(self, addr, baud, link=None, hub_host=None):
        self.serial_addr = addr
        self.serial_baud = baud
        if link in ('usb', 'wireless'):
            self.dongle_link = link
        if hub_host:
            self.dongle_hub_host = str(hub_host).strip()
        # The bridge ack replaces this with a real error if the hub
        # isn't there. Clear the previous one so the UI doesn't keep
        # showing a miss from the last attempt.
        self.link_error = None
        self.setup_serial()

    def handle_manual_fire(self, zone, target, kind=None):
        # `kind` is the optional receiver-class hint from the host. When
        # set to "bilusocn" the protocol handler skips the DB-resolver
        # and broadcasts a 433MHz TX packet straight from (zone, target)
        # -- there are no DB rows backing Bilusocn zones now (they live
        # on shows). Native (or omitted) keeps the existing behaviour.
        # For Start and Manual Fire require both the last monitor sample and
        # the current level. A release may arrive between polls.
        problem = self._manual_block()
        if problem:
            self.write_error(f"Cannot manually fire zone:{zone} target:{target} if {problem}.")
        else:
            self.protocol_handler.handle_manual_fire(zone, target, kind=kind)

    def _manual_block(self):
        """What keeps cues from being fired or controlled by hand."""
        if self._sync_test_active():
            return "a sync test is running"
        if gpio_handler.read_key(ARMING_GPIO_KEY) != LOW:
            return "arming switch is not on"
        if self.last_switch_state != LOW or gpio_handler.read_key(SWITCH_GPIO_KEY) != LOW:
            return "start switch is not on"
        if self.last_man_fire_state != LOW or gpio_handler.read_key(MAN_FIRE_GPIO_KEY) != LOW:
            return "system is not in manual fire mode"
        return None

    def handle_control(self, command):
        """Cues used to switch a load. Turning one on needs the same switches
        as firing it by hand, because it fires whatever igniter is connected.
        Turning one off never does."""
        control = getattr(self.protocol_handler, 'control', None)
        if control is None:
            raise ValueError("The base is not connected.")
        kind = command['type']
        try:
            if kind == 'control_all_off':
                control.all_off()
            elif kind == 'control_set' and not command.get('on'):
                control.turn_off(command.get('zone'), command.get('target'))
            else:
                problem = self._manual_block()
                if kind == 'control_keep':
                    if not problem:
                        control.keep(command.get('cues') or [])
                elif problem:
                    raise ControlError(problem)
                else:
                    control.turn_on(command.get('zone'), command.get('target'),
                                    {k: command.get(k) for k in ('mode', 'hz', 'duty')}, command.get('for_ms'))
        except ControlError as e:
            verb = "on" if command.get('on') else "off"
            raise ValueError(
                f"Cannot turn {verb} cue {command.get('zone')}:{command.get('target')}: {e}.") from None
        finally:
            self.mark_state_dirty()

    def _sync_test_active(self):
        sync_test = getattr(self.protocol_handler, 'sync_test', None)
        return sync_test is not None and sync_test.active() is True

    def handle_sync_test(self, command):
        """Blank show with a click track and beat flashes, for setting the
        audio offset. Needs no keys: it has nothing to fire."""
        sync_test = getattr(self.protocol_handler, 'sync_test', None)
        try:
            if command['type'] == 'sync_test_stop':
                if sync_test is not None:
                    sync_test.stop()
            elif sync_test is None:
                raise SyncTestError("the base is not connected")
            elif command['type'] == 'sync_test_offset':
                sync_test.set_offset(command.get('offset_ms'))
            else:
                sync_test.start(command.get('id'), command.get('duration_s', 60), command.get('offset_ms', 0))
        except SyncTestError as e:
            self.write_error(f"Cannot run the sync test: {e}.")
        finally:
            self.mark_state_dirty()

    def start_receiver_usb(self, command):
        driver = self.receiver_usb
        handler = self.protocol_handler
        expected = command.get("expected") or {}
        report = getattr(self, "base_firmware_report", None)
        if driver.is_busy():
            return False, "A USB receiver flash is already in progress."
        if self.is_armed or getattr(handler, "show_loaded", False) or getattr(handler, "load_waiting", False):
            return False, "Disarm and unload the show before flashing a receiver."
        if any(d and d.is_busy() for d in (getattr(handler, "ota_driver", None),
                                          getattr(handler, "dongle_flash_driver", None))):
            return False, "Another firmware update is in progress."
        if expected.get("releaseBase") and report and time.monotonic() - report[0] < 10:
            return False, "The base was just online. Check the USB port and retry."
        if not expected.get("job_id") or expected["job_id"] != command.get("cmd_id"):
            return False, "Invalid USB job ID."
        return driver.start_job(mode=command.get("mode"), files=command.get("files"),
                                file_names=command.get("file_names") or {}, expected=expected)

    def handle_command(self, command):
        """Handle a single command: long-running ones are queued on the slow
        lane, everything else runs here on the intake thread."""
        if isinstance(command, dict) and self._is_slow_command(command):
            self._enqueue_slow(command)
            return
        self._handle_command_now(command)

    def _handle_command_now(self, command):
        """Handle a single command."""
        if 'type' in command:
            if command['type'] == 'serial':
                self.send_serial_command(command.get('data', ''))
            elif command['type'] == 'manual_fire':
                cmddata = command.get('data', {})
                self.handle_manual_fire(
                    cmddata['zone'],
                    cmddata['target'],
                    kind=cmddata.get('kind'),
                )
            elif command['type'] in ('control_set', 'control_keep', 'control_all_off'):
                self.handle_control(command)
            elif command['type'] in ('dmx_look', 'dmx_release', 'dmx_channels'):
                # Lights need no keys: these reach DMX receivers only. The
                # command carries everything, so nothing waits on the database.
                dmx = getattr(self.protocol_handler, 'dmx', None)
                if dmx is None:
                    raise ValueError("The base is not connected.")
                if command['type'] == 'dmx_look':
                    dmx.run_looks(command.get('looks'))
                elif command['type'] == 'dmx_release':
                    dmx.release(command.get('targets'))
                else:
                    dmx.set_channels(command.get('receiver'), command.get('channel'),
                                     command.get('values') or [], command.get('hold_ms', 0))
            elif command['type'] == 'sequence_run':
                # Heartbeat from the web sequence console; monitor_switch
                # turns it into the run LED within 100ms.
                if command.get('active'):
                    self._sequence_run_until = time.monotonic() + SEQUENCE_RUN_TTL_S
                else:
                    self._sequence_run_until = 0.0
            elif command['type'] == 'delegate_launch':
                self.delegate_start_to_client = command.get('do_it', False)
            elif command['type'] == 'start_show':
                if(self.delegate_start_to_client and self.waiting_for_client_start):
                    self.start_schedule(True)
            elif command['type'] == 'stop_show':
                # Stop is always honoured. It used to be ignored while
                # waiting_for_client_start was set, which is also the state
                # a running show is in after a pause from the box switch,
                # so the UI's Abort did nothing on a paused show.
                self.waiting_for_client_start = False
                self.stop_schedule(True)
            elif command['type'] == 'pause_show':
                if(self.delegate_start_to_client and not self.waiting_for_client_start):
                    self.led_handler.update("show_run_state", RUN_STATE.DELEGATE_WAIT.value)
                    self.waiting_for_client_start = True
                    self.pause_schedule(True)
            elif command['type'] == 'schedule':
                schedule = command.get('schedule', [])
                self.current_schedule = schedule
            elif command['type'] == 'stop_schedule':
                self.stop_schedule()
            elif command['type'] == 'load_show':
                show_id = command.get('id', None)
                if show_id is not None:
                    self.load_show(show_id)
                else:
                    print("Invalid load_show command: Missing 'id'.")
            elif command['type'] == 'unload_show':
                self.unload_show()
            elif command['type'] in ('sync_test_start', 'sync_test_offset', 'sync_test_stop'):
                self.handle_sync_test(command)
            elif command['type'] == 'abort_show_load':
                # Operator-initiated cancel of an in-progress load. The
                # synchronous cue-send phase briefly blocks this command
                # thread, but the hang we actually care about is the async
                # wait (receivers never confirming loadComplete) -- during
                # which this thread is free, so the cancel lands promptly.
                dropped = self._drop_queued_loads()
                if dropped:
                    self.write_error("Queued show load cancelled by operator.")
                    self.led_handler.update("show_load_state", LOAD_STATE.OFF.value)
                if self.protocol_handler:
                    aborted, msg = self.protocol_handler.abort_show_load()
                    if aborted:
                        self.led_handler.update("show_load_state", LOAD_STATE.OFF.value)
                        self.loaded_show_id = None
                        self.loaded_show_name = None
                        self.current_schedule = None
                        self.write_time_cursor(-1)
                        self.mark_state_dirty()
                    else:
                        print(f"abort_show_load ignored: {msg}")
            elif command['type'] == 'select_serial':
                self.switch_serial(
                    command.get('device'),
                    int(command.get('baud')),
                    link=command.get('link'),
                    hub_host=command.get('host'),
                )
            elif command['type'] == 'resync_dongle':
                # Sent by the desktop app after the computer wakes from
                # sleep: re-sync the dongle clock and re-register receivers
                # on the current link, as after a serial reopen. No
                # reconnect, nothing fires.
                self._last_dongle_resync_ts = 0.0
                self._handle_serial_reopened({'port': command.get('reason') or 'resume'})
            elif command['type'] == 'reboot_dongle':
                # Host-requested soft reboot of the ESP32-S2 itself. First
                # send the `reboot` serial command; the firmware acks (C+
                # reboot), flushes, and calls esp_restart(), after which the
                # USB-CDC port drops and re-enumerates within ~2s.
                #
                # Then force the serial link to re-establish via setup_serial
                # (re-issues config_serial to the bridge). This matters when
                # the dongle has gone "Silent" after a host sleep/resume: the
                # bridge can be holding a stale USB-CDC handle that reports
                # "open" but neither delivers the dongle's status frames nor
                # actually carries our `reboot` bytes to the firmware. In that
                # state the firmware never sees the reboot and the old comment's
                # "auto-reconnect brings it back" never triggers (the dead
                # handle raises no read error). Re-issuing config_serial makes
                # the bridge close the stale fd and re-resolve the dongle (by
                # VID if it moved COM ports), which is what actually recovers
                # the link -- the same path the StatusBar "Restart" takes.
                self.send_serial_command("reboot")
                self.setup_serial()
            elif command['type'] == 'set_brightness':
                brightness = int(command.get('brightness', 100))
                if(int(brightness)==0):
                    brightness=1
                self.led_brightness = brightness
                self._save_preferences()
                self.led_handler.update("led_brightness", int(brightness))
            elif command['type'] == 'set_receiver_timeout':
                self.led_handler.update("receiver_timeout_ms", int(command.get('timeout_ms', 30000)))
            elif command['type'] == 'set_command_response_timeout':
                self.led_handler.update("command_response_timeout_ms", int(command.get('timeout_ms', 100)))
            elif command['type'] == 'set_clock_sync_interval':
                self.led_handler.update("clock_sync_interval_ms", int(command.get('interval_ms', 2000)))
            elif command['type'] == 'set_debug_mode':
                self.led_handler.update("debug_mode", int(command.get('debug_mode', 0)))
                self.debug_mode = int(command.get('debug_mode', 0))
            elif command['type'] == 'set_rf433_repeat':
                self.rf433_repetition = clamp_rf433_repeat(command.get('repeat_ct'))
                self._save_preferences()
            elif command['type'] == 'set_gpio_override':
                # Software override for a physical dongle switch input
                # (arm / switch / manfire). `active` toggles the override
                # on/off; `on` is the forced human-facing value when
                # active. Applied in GPIOHandler.read_key so the next
                # monitor_switch tick (<=100ms) picks up the edge and runs
                # the normal arm/start/manfire transition logic.
                key = command.get('key')
                active = bool(command.get('active', False))
                on = bool(command.get('on', False))
                if gpio_handler.set_override(key, active, on):
                    if active:
                        print(f"GPIO override SET: {key} -> {'ON' if on else 'OFF'}")
                    else:
                        print(f"GPIO override CLEARED: {key}")
                    # Publish immediately so the override bar reacts without
                    # waiting on the next monitor_switch tick.
                    self.mark_state_dirty()
                else:
                    self.write_error(f"Invalid GPIO override key: {key!r}")
            elif command['type'] in ('set_virtual_switch', 'lock_virtual_switches',
                                     'unlock_virtual_switches'):
                self._handle_virtual_switch_command(command)
            elif command['type'] == 'reload_receivers':
                # UI dropped this after editing the Receivers DB table.
                # Re-read from DB and reconcile the dongle's poll list.
                if self.protocol_handler and hasattr(self.protocol_handler, 'reload_receivers_from_db'):
                    if self.protocol_handler.show_loaded:
                        # Refuse silently — the UI already gates the unlock
                        # button on this, but a stray cmd file could still
                        # land here. Don't trash a loaded show.
                        print("Ignoring reload_receivers: a show is currently loaded.")
                    else:
                        try:
                            self.protocol_handler.reload_receivers_from_db()
                        except Exception as e:
                            self.write_error(f"reload_receivers failed: {e}")
                else:
                    print("reload_receivers: protocol handler not ready.")
            elif command['type'] == 'set_receiver_scope':
                # Sent by the UI when a show is staged (its receivers) or
                # unstaged (null = every enabled receiver).
                self.set_receiver_scope(command.get('idents'), command.get('show_id'))
            elif command['type'] == 'set_receiver_ignored':
                # Receivers page "Ignore" toggle (only while nothing is staged).
                self.set_receiver_ignored(command.get('ident'), command.get('ignored'))
            elif command['type'] == 'retry_receiver':
                ident = command.get('ident')
                if not ident:
                    print("retry_receiver: missing 'ident'.")
                elif self.protocol_handler and hasattr(self.protocol_handler, 'retry_receiver'):
                    try:
                        self.protocol_handler.retry_receiver(ident)
                    except Exception as e:
                        self.write_error(f"retry_receiver({ident}) failed: {e}")
                else:
                    print("retry_receiver: protocol handler not ready.")
            elif command['type'] == 'fetch_receiver_config':
                # Operator-initiated CONFIG_QUERY for a single receiver
                # (UI per-receiver fetch button) or the broadcast-to-all
                # variant when `ident` is omitted. Optionally writes a
                # new fire_duration_ms before the receiver responds; the
                # CONFIG_RESPONSE that follows is persisted to DB
                # automatically by process_rxcfg_msg.
                ident = command.get('ident')  # None / "" => all
                fdv   = command.get('fire_duration_ms')
                # byh_omni v44 radio power (optional).
                txp   = command.get('tx_power_dbm')
                rxg   = command.get('rx_gain')
                if (txp is not None or rxg is not None) and self.is_armed:
                    self.write_error("Radio power change refused: system is armed. Disarm first.")
                elif not (self.protocol_handler and hasattr(
                    self.protocol_handler, 'fetch_receiver_config'
                )):
                    print("fetch_receiver_config: protocol handler not ready.")
                else:
                    try:
                        if ident:
                            ok = self.protocol_handler.fetch_receiver_config(
                                ident, fire_duration_ms=fdv,
                                tx_power_dbm=txp, rx_gain=rxg,
                            )
                            if not ok:
                                self.write_error(
                                    f"fetch_receiver_config({ident}) refused"
                                    + (f" (fd={fdv})" if fdv is not None else "")
                                )
                        else:
                            results = self.protocol_handler.fetch_all_receiver_configs(
                                fire_duration_ms=fdv,
                                tx_power_dbm=txp, rx_gain=rxg,
                            )
                            failed = [k for k, v in results.items() if not v]
                            if failed:
                                print(
                                    "fetch_receiver_config: skipped (offline / 433): "
                                    f"{failed}"
                                )
                    except Exception as e:
                        self.write_error(
                            f"fetch_receiver_config failed: {e}"
                        )
            elif command['type'] == 'set_rf_trace':
                # os4_dongle v37 / byh_omni v47: RF trace level on the dongle
                # (0 off, 1 per-receiver summary a second, 2 every exchange).
                # Lines land in RF_TRACE_PATH; older firmware answers C?UK.
                try:
                    level = int(command.get('level'))
                except (TypeError, ValueError):
                    level = None
                if level not in (0, 1, 2):
                    self.write_error("set_rf_trace refused: level must be 0, 1 or 2.")
                else:
                    self._append_rf_trace([f"# host: trace {level} requested"])
                    self.host_trace_level = level
                    self.send_serial_command(f"trace {level}")
                    print(f"set_rf_trace: {level}")
            elif command['type'] == 'set_dongle_radio_power':
                # byh_omni v44: the base's own TX power (dBm at the chip) and
                # RX gain byte via the dongle's JSON keys rf_pwr / rf_rxg.
                # The dongle clamps, applies at once and persists in NVS;
                # its next status tick reports the applied values.
                txp = command.get('tx_power_dbm')
                rxg = command.get('rx_gain')
                payload = {}
                try:
                    if txp is not None:
                        payload['rf_pwr'] = int(txp)
                    if rxg is not None:
                        payload['rf_rxg'] = int(rxg)
                except (TypeError, ValueError):
                    payload = None
                if not payload:
                    self.write_error("set_dongle_radio_power refused: give tx_power_dbm and/or rx_gain as integers.")
                elif not (int(self.dongle_caps or 0) & 0x20):
                    self.write_error("set_dongle_radio_power refused: the base firmware can't set radio power (needs byh_omni v44+).")
                elif self.is_armed:
                    self.write_error("set_dongle_radio_power refused: system is armed. Disarm first.")
                elif not (-18 <= payload.get('rf_pwr', -18) <= 0) or not (0 <= payload.get('rf_rxg', 0) <= 0x1F):
                    self.write_error("set_dongle_radio_power refused: tx_power_dbm must be -18..0 and rx_gain 0..31.")
                else:
                    self.send_serial_command(json.dumps(payload))
                    print(f"set_dongle_radio_power: {payload}")
            elif command['type'] == 'provision_dongle_key':
                # byh_omni v45 (T9): store the host's RF2 network key in the
                # base (SETKEY). USB only: the dongle takes provisioning
                # lines from USB serial, and the key shouldn't cross WiFi.
                key = rf_key.load()
                if self.dongle_link == 'wireless':
                    self.write_error("provision_dongle_key refused: connect the base over USB to give it the network key.")
                elif self.is_armed:
                    self.write_error("provision_dongle_key refused: system is armed. Disarm first.")
                elif not key:
                    self.write_error(f"provision_dongle_key refused: no network key at {rf_key.key_path()}.")
                else:
                    self.send_serial_command(f"SETKEY {key}")
                    print(f"provision_dongle_key: sent key {rf_key.fingerprint(key)} to the base")
            elif command['type'] == 'set_radio_power_cap':
                # byh_omni v45: the TX power cap (dBm at the SX1280,
                # before the RFX2401C) for the whole system: the base via its
                # persisted JSON key rf_pwr_cap, then every connected SX1280
                # receiver via `rxcfg IDENT pcap`. Each side lowers its TX
                # power to the cap if needed and reports what it applied.
                try:
                    cap = int(command.get('cap_dbm'))
                except (TypeError, ValueError):
                    cap = None
                if cap is None or not (-18 <= cap <= -3):
                    self.write_error("set_radio_power_cap refused: cap_dbm must be an integer -18..-3.")
                elif not (int(self.dongle_caps or 0) & 0x40):
                    self.write_error("set_radio_power_cap refused: the base firmware can't set a power cap (needs byh_omni v45+).")
                elif self.is_armed:
                    self.write_error("set_radio_power_cap refused: system is armed. Disarm first.")
                else:
                    self.send_serial_command(json.dumps({"rf_pwr_cap": cap}))
                    print(f"set_radio_power_cap: base cap {cap} dBm")
                    if self.protocol_handler and hasattr(self.protocol_handler, 'fetch_all_receiver_configs'):
                        try:
                            results = self.protocol_handler.fetch_all_receiver_configs(power_cap_dbm=cap)
                            failed = [k for k, v in results.items() if not v]
                            if failed:
                                print(f"set_radio_power_cap: skipped (offline / 433 / older FW): {failed}")
                        except Exception as e:
                            self.write_error(f"set_radio_power_cap failed for receivers: {e}")
            elif command['type'] in ('stage_rf_settings', 'commit_rf_switch', 'cancel_rf_stage'):
                self._handle_rf_stage_command(command)
            elif command['type'] == 'set_rf_channel':
                # Apply a new RF channel to the dongle. The dongle's
                # parseLedJSON path accepts `rf_channel` and calls
                # applyRfConfig() which hot-swaps without a reboot. We
                # refuse if a show is loaded or the system is armed —
                # mid-show channel changes would leave existing receivers
                # deaf until they're reflashed (no auto-discovery yet).
                try:
                    new_ch = int(command.get('channel', -1))
                except (TypeError, ValueError):
                    new_ch = -1
                if not (0 <= new_ch <= 125):
                    self.write_error(f"set_rf_channel refused: channel must be 0..125 (got {command.get('channel')!r}).")
                elif self.protocol_handler and self.protocol_handler.show_loaded:
                    self.write_error("set_rf_channel refused: a show is currently loaded. Unload first.")
                elif self.is_armed:
                    self.write_error("set_rf_channel refused: system is armed. Disarm first.")
                else:
                    self.send_serial_command(json.dumps({"rf_channel": new_ch}))
                    print(f"set_rf_channel: requested ch={new_ch}")
            elif command['type'] == 'ota_flash_start':
                # Operator-initiated OTA firmware flash for a single
                # receiver. The Next.js upload handler stages the .bin
                # file at `image_path` (typically under /tmp/ota_staging)
                # and drops this command. The protocol handler enforces
                # show-not-loaded / disarmed / receiver-online gating so
                # the dongle isn't monopolized at a bad time.
                ident = command.get('ident')
                image_path = command.get('image_path')
                rate = int(command.get('rate', 2))
                if not ident or not image_path:
                    raise ValueError(
                        "ota_flash_start refused: missing ident or image_path"
                    )
                elif self.dongle_link == 'wireless':
                    # The hub link carries the same line protocol as USB,
                    # but receiver OTA is not supported over it.
                    raise ValueError(
                        "ota_flash_start refused: receiver OTA is not "
                        "supported over a wireless hub connection. Switch "
                        "the dongle connection to USB."
                    )
                elif not (self.protocol_handler and hasattr(
                    self.protocol_handler, 'start_ota_flash'
                )):
                    raise ValueError("ota_flash_start: protocol handler not ready.")
                else:
                    ok, msg = self.protocol_handler.start_ota_flash(
                        ident=ident, image_path=image_path, rate=rate,
                        expected=command.get("expected"),
                    )
                    if not ok:
                        raise ValueError(f"ota_flash_start: {msg}")
                    else:
                        print(f"ota_flash_start: queued ({msg})")
            elif command['type'] == 'ota_flash_abort':
                if not (self.protocol_handler and hasattr(
                    self.protocol_handler, 'abort_ota_flash'
                )):
                    print("ota_flash_abort: protocol handler not ready.")
                else:
                    ok, msg = self.protocol_handler.abort_ota_flash()
                    if not ok:
                        self.write_error(f"ota_flash_abort: {msg}")
            elif command['type'] == 'receiver_usb_start':
                ok, msg = self.start_receiver_usb(command)
                if not ok:
                    raise ValueError(f"receiver_usb_start: {msg}")
            elif command['type'] == 'receiver_usb_abort':
                snap = self.receiver_usb.snapshot()
                if (self.receiver_usb.is_busy() and command.get('job_id')
                        and (snap.get('expected') or {}).get('job_id') == command['job_id']):
                    self.receiver_usb.abort()
            elif command['type'] == 'dongle_flash_start':
                # UI-driven dongle update. The Next.js handler stages
                # the .bin set under /tmp/ota_staging/<job>/ (which is
                # bind-mounted into the host's filesystem so the bridge
                # can read the same paths) and drops this command.
                # The protocol handler enforces the "no show loaded /
                # disarmed / no receiver-OTA in flight" gating; the
                # bridge enforces the "only one flash at a time" lock.
                mode = command.get('mode')
                files = command.get('files') or {}
                file_names = command.get('file_names') or {}
                if mode not in ('app', 'full'):
                    raise ValueError(
                        f"dongle_flash_start refused: mode must be 'app' or 'full' (got {mode!r})"
                    )
                elif not isinstance(files, dict) or not files:
                    raise ValueError(
                        "dongle_flash_start refused: files must be a non-empty {offset: path} dict"
                    )
                elif not (self.protocol_handler and hasattr(
                    self.protocol_handler, 'start_dongle_flash'
                )):
                    raise ValueError("dongle_flash_start: protocol handler not ready.")
                else:
                    ok, msg = self.protocol_handler.start_dongle_flash(
                        mode=mode, files=files, file_names=file_names,
                        expected=command.get("expected"),
                    )
                    if not ok:
                        raise ValueError(f"dongle_flash_start: {msg}")
                    else:
                        print(f"dongle_flash_start: queued ({msg})")
            elif command['type'] == 'dongle_flash_continue':
                if not (self.protocol_handler and hasattr(
                    self.protocol_handler, 'continue_dongle_flash'
                )):
                    print("dongle_flash_continue: protocol handler not ready.")
                else:
                    # Optional operator-chosen port (from the UI picker when
                    # auto-detection was ambiguous).
                    port = command.get('port')
                    ok, msg = self.protocol_handler.continue_dongle_flash(port=port)
                    if not ok:
                        self.write_error(f"dongle_flash_continue: {msg}")
            elif command['type'] == 'dongle_flash_abort':
                if not (self.protocol_handler and hasattr(
                    self.protocol_handler, 'abort_dongle_flash'
                )):
                    print("dongle_flash_abort: protocol handler not ready.")
                else:
                    ok, msg = self.protocol_handler.abort_dongle_flash()
                    if not ok:
                        self.write_error(f"dongle_flash_abort: {msg}")
            elif command['type'] == 'scan_radio':
                # Operator-initiated RF spectrum scan. We refuse if a show
                # is loaded or the system is armed because the dongle blocks
                # all polling for ~250ms-1s during the sweep, and we don't
                # want any ambiguity around radio silence vs. real-time
                # firing reliability. The UI gates on the same flags.
                if not (self.protocol_handler and hasattr(self.protocol_handler, 'start_rf_scan')):
                    print("scan_radio: protocol handler not ready.")
                elif self.protocol_handler.show_loaded:
                    self.write_error("scan_radio refused: a show is currently loaded. Unload first.")
                elif self.is_armed:
                    self.write_error("scan_radio refused: system is armed. Disarm first.")
                else:
                    try:
                        passes  = int(command.get('passes', 10))
                        ch_start = int(command.get('ch_start', 0))
                        ch_end   = int(command.get('ch_end', 125))
                        self.protocol_handler.start_rf_scan(
                            passes=passes, ch_start=ch_start, ch_end=ch_end
                        )
                    except Exception as e:
                        self.write_error(f"scan_radio failed: {e}")
            else:
                print(f"Unknown command type: {command['type']}")
        else:
            print("Invalid command format.")

    def assign_handler_class(self, token_line):
        handler_cls = get_handler_cls_for_msg(token_line)
        if(handler_cls):
            self.protocol_handler = handler_cls(self)
        else:
            print("Cannot identify protocol handler class")


    def write_time_cursor(self, tc):
        """Publish the show cursor for the UI. Never raises: the cursor is a
        display convenience and must not be able to abort a running show
        (on Windows the file can be briefly locked by its readers)."""
        self.time_cursor = tc
        try:
            atomic_write(CURSOR_FILE, f"{tc:.6f}")
        except Exception as e:
            now = time.monotonic()
            if now - getattr(self, "_cursor_err_ts", float("-inf")) >= 5:
                self._cursor_err_ts = now
                print(f"time cursor write failed (ignored): {e}")

    def refresh_check_errors(self):
        errors = []
        if(not self.is_armed):
            errors.append("System is not armed. Re-arm, then reload the show.")
        if(self.delegate_start_to_client and self.waiting_for_client_start):
            errors.append("System is in delegated mode and is waiting on the green START button on the box to be pressed")
        if(not (self.last_serial_received_mono is not None and time.monotonic() - self.last_serial_received_mono <= 10)):
            errors.append("System has not heard from TX device in 10 seconds. Figure that out.")

        self.fire_check_failures = errors + self.protocol_handler.get_fc_failures()


    def unload_show(self):
        print("Unloading show")
        self.led_handler.update("show_load_state",RUN_STATE.OFF.value)
        if(self.protocol_handler):
            if self._sync_test_active():
                self.protocol_handler.sync_test.stop(wait_s=5)
            self.protocol_handler.unload_show()
        state = RUN_STATE.MANUAL_FIRE if self.man_fire_enabled else RUN_STATE.OFF
        self.led_handler.update("show_run_state", state.value)
        self.current_schedule = None
        self.loaded_show_name = None
        self.loaded_show_id = None
        self.write_time_cursor(-1)
        
    @staticmethod
    def _clean_receiver_scope(idents):
        """None stays None (no scope); anything else becomes a de-duplicated
        list of non-empty ident strings, in order."""
        if idents is None or not isinstance(idents, (list, tuple)):
            return None
        out = []
        for ident in idents:
            if isinstance(ident, str) and ident and ident not in out:
                out.append(ident)
        return out

    def set_receiver_scope(self, idents, show_id=None):
        """Limit the dongle to `idents` (None = all enabled receivers) and
        reconcile its poll table. Safe to call before the protocol handler
        exists -- it picks the scope up when it registers receivers."""
        scope = self._clean_receiver_scope(idents)
        if scope == self.receiver_scope and show_id == self.receiver_scope_show_id:
            return
        handler = self.protocol_handler
        before = (handler._scoped_receiver_idents()
                  if handler is not None and hasattr(handler, '_scoped_receiver_idents') else None)
        self.receiver_scope = scope
        self.receiver_scope_show_id = show_id if scope is not None else None
        self._save_preferences()
        if before is not None and hasattr(handler, 'apply_receiver_scope'):
            try:
                handler.apply_receiver_scope(before)
            except Exception as e:
                self.write_error(f"Applying receiver scope failed: {e}")
        self.mark_state_dirty()

    def receiver_ignore_locked_reason(self):
        """Why the ignore set can't change right now, or None. It is locked
        while a show is staged (the daemon holds a show's receiver scope) or
        loaded / loading, so a show's receiver set can't shift under it."""
        if self.receiver_scope is not None:
            return "a show is staged"
        if self.loaded_show_id is not None:
            return "a show is loaded"
        handler = self.protocol_handler
        if handler is not None and getattr(handler, 'load_waiting', False):
            return "a show is loading"
        return None

    def set_receiver_ignored(self, ident, ignored):
        """Ignore (stop all traffic to) or un-ignore one receiver. Ignoring
        `forget`s it on the dongle; un-ignoring re-registers it (`sync`), the
        same refresh the Retry button does. Returns True if applied."""
        if not isinstance(ident, str) or not ident:
            print("set_receiver_ignored: missing 'ident'.")
            return False
        ignored = bool(ignored)
        reason = self.receiver_ignore_locked_reason()
        if reason:
            self.write_error(f"Can't change ignore on {ident}: {reason}. Unstage the show first.")
            return False
        current = list(self.receiver_ignored or [])
        if (ident in current) == ignored:
            return True
        handler = self.protocol_handler
        before = (handler._scoped_receiver_idents()
                  if handler is not None and hasattr(handler, '_scoped_receiver_idents') else None)
        if ignored:
            current.append(ident)
        else:
            current = [i for i in current if i != ident]
        self.receiver_ignored = current
        self._save_preferences()
        if handler is not None:
            rcv = (getattr(handler, 'receivers', None) or {}).get(ident)
            if ignored and rcv is not None:
                # Drop the live status so the card and the online counts
                # don't keep showing the last thing it said.
                rcv.pop('status', None)
                rcv.pop('drift', None)
            if before is not None and hasattr(handler, 'apply_receiver_scope'):
                try:
                    handler.apply_receiver_scope(before)
                except Exception as e:
                    self.write_error(f"Applying receiver ignore failed: {e}")
        print(f"Receiver {ident} {'ignored' if ignored else 'un-ignored'}; "
              f"ignored now: {self.receiver_ignored}")
        self.mark_state_dirty()
        return True

    @staticmethod
    def _show_receiver_idents(show_receivers):
        """Native (nRF24) receiver idents from a show's `show_receivers`
        list. Bilusocn zones are one-way 433MHz and never polled. Returns
        None when the show has no receiver list (legacy shows)."""
        if not isinstance(show_receivers, list) or not show_receivers:
            return None
        idents = [str(e.get('id')) for e in show_receivers
                  if isinstance(e, dict) and e.get('id') and e.get('kind', 'native') != 'bilusocn']
        return idents or None

    def signal_show_loaded(self, show_id):
        self.loaded_show_id = show_id
        self.led_handler.update("show_load_state", LOAD_STATE.LOADED.value)
        if self.is_armed and not self.start_sw_active:
            self.led_handler.update("show_run_state", RUN_STATE.ARMED.value)
        self.write_time_cursor(0)

    def signal_show_load_failed(self, reason=""):
        """Roll the daemon back to a clean, unloaded state after a show load
        fails (async timeout) or is cancelled. Safe to call from the
        read_from_tcp / protocol-handler thread -- everything it touches is
        either a plain attribute write or a thread-safe helper. Surfaces
        `reason` to the error stream and lights LOAD_ERROR so the operator
        gets an unambiguous signal instead of a load that silently never
        finishes."""
        if reason:
            self.write_error(reason)
        self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)
        self.loaded_show_id = None
        self.loaded_show_name = None
        self.current_schedule = None
        self.write_time_cursor(-1)
        self.mark_state_dirty()

    def load_show(self, show_id):
        """Load a show from the database, process it, and save the runtime payload."""
        self.led_handler.update("show_load_state", LOAD_STATE.LOADING.value)
        self.led_handler.update("error_state", ERR_STATE.OFF.value)
        # (A 1s sleep used to sit here; it only held the LOADING LED and
        # blocked the command thread. Loads now run on the slow lane.)
        if(not self.protocol_handler):
            self.write_error("Cannot load a show as there is no available protocol to run")
            self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)
            return

        if self._sync_test_active() and self.protocol_handler.sync_test.snapshot()["test"]["stopping"]:
            self.protocol_handler.sync_test.stop(wait_s=5)
        if self._sync_test_active():
            self.write_error("Cannot load a show during a sync test. Stop the test first.")
            self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)
            return

        if(self.start_sw_active):
            self.write_error("Cannot load a show when the START button is active. Hit STOP on the box.")
            self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)
            return
        try:
            with closing(sqlite3.connect(DB_PATH, timeout=5.0)) as conn:
                cursor = conn.cursor()

                # Fetch the show data, including the per-show receivers
                # column. show_receivers is a JSON list of entries like
                # { id, kind, cues, label? }; the protocol handler uses
                # it to materialize ephemeral 4-cue rows for any
                # `kind: 'bilusocn'` zones the show owns. Older shows
                # with no show_receivers column populated just pass
                # None through and the daemon's behaviour is unchanged.
                cursor.execute(
                    "SELECT name, display_payload, protocol, show_receivers, show_config, audio_file FROM Show WHERE id = ?",
                    (show_id,),
                )
                row = cursor.fetchone()

                if row is None:
                    self.write_error(f"No show found with ID {show_id}.")
                    self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)
                    return

                if not row[2] == self.protocol_handler.protocol:
                    self.write_error(f"Protocol {row[2]} for show does not match loaded protocol {self.protocol_handler.protocol}")
                    self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)
                    return

                display_payload = json.loads(row[1])
                show_receivers = None
                if row[3]:
                    try:
                        show_receivers = json.loads(row[3])
                    except (TypeError, ValueError) as e:
                        # Bad JSON shouldn't block a load -- the show
                        # may still address only native receivers, in
                        # which case we just skip the Bilusocn-zone
                        # synthesis. Surface for diagnosis.
                        print(f"Warning: failed to parse show_receivers for show {show_id}: {e}")
                dmx, dmx_warnings = show_dmx(display_payload, show_receivers, cursor)
                for warning in dmx_warnings:
                    self.write_error(f"Lights: {warning}.")
                firing_array = self.process_display_payload(
                    [i for i in display_payload
                     if not (isinstance(i, dict) and i.get('type') in ('DMX', 'CONTROL'))])
                try:
                    controls = show_controls(display_payload)
                except ControlError as e:
                    self.write_error(f"Cannot load the show. {e}.")
                    self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)
                    return

                # Save the processed firing array back to the database
                cursor.execute(
                    "UPDATE Show SET runtime_payload = ? WHERE id = ?",
                    (json.dumps(firing_array), show_id)
                )
                conn.commit()

            # Track only this show's receivers from here on, even if no UI
            # sent a scope for it (e.g. loaded from another client).
            show_idents = self._show_receiver_idents(show_receivers)
            if show_idents is not None:
                self.set_receiver_scope(show_idents, show_id)
            # Beat sync flashes (show_config.beatSyncFlashes + the first
            # track's BPM). Handlers without the feature skip it.
            if hasattr(self.protocol_handler, 'set_beat_flash'):
                self.protocol_handler.set_beat_flash(row[4], row[5])
            if hasattr(self.protocol_handler, 'set_soundtrack'):
                self.protocol_handler.set_soundtrack(row[5])
            extra = {**({"dmx": dmx} if dmx else {}), **({"controls": controls} if controls else {})}
            if(self.protocol_handler.load_show(firing_array, show_id, show_receivers=show_receivers, **extra)):
                print(f"Show ID {show_id} loaded and processed.")
                self.loaded_show_name = row[0]
                self.signal_show_loaded(show_id)
                # Set the schedule but don't start it yet
                self.current_schedule = firing_array
                self.refresh_check_errors()
            else:
                if(self.protocol_handler.load_waiting):
                    print("Waiting on load success")
                elif self.protocol_handler.status == START_SEQUENCE_STEPS.ABORTED:
                    print(f"Show ID {show_id} load aborted.")
                else:
                    print(f"Error loading show ID {show_id}")
                    self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)

        except Exception as e:
            print(f"Error loading show ID {show_id}: {e}")
            self.led_handler.update("show_load_state", LOAD_STATE.LOAD_ERROR.value)


    def process_display_payload(self, display_payload):
        """Convert the display payload to the firing array used by the schedule.

        Items missing ``startTime`` (or other required keys) are skipped and
        logged rather than discarding the entire show, which used to silently
        produce a no-op load if a single item was malformed.
        """
        firing_array = []
        skipped = []

        for item in display_payload:
            item_id = item.get('id', '<no-id>')
            if 'startTime' not in item:
                skipped.append((item_id, "missing startTime"))
                continue
            try:
                # startTime / delay can arrive as strings from older or
                # externally-authored payloads. Coerce to float so the
                # subtraction can't raise a TypeError and abort the whole
                # load (which left the show unable to reach the receivers).
                start_time = float(item['startTime'])
                delay = float(item.get('delay', 0) or 0)
                # `duration` is the cue's on-air length (e.g. a shell's rise +
                # break, or a cake's run time). It's carried through so the
                # daemon knows the show's real content end -- the last cue can
                # FIRE early but still be "playing" for its duration -- which
                # drives the post-show grace wait in run_show().
                duration = float(item.get('duration', 0) or 0)
                firing_array.append({
                    'startTime': start_time - delay,
                    'duration': duration,
                    'zone': item['zone'],
                    'target': item['target'],
                    'id': item['id'],
                })
            except KeyError as ke:
                skipped.append((item_id, f"missing key {ke}"))
                continue
            except (TypeError, ValueError) as ve:
                skipped.append((item_id, f"non-numeric timing ({ve})"))
                continue

        if skipped:
            for item_id, reason in skipped:
                msg = f"Skipping show item {item_id}: {reason}"
                print(f"WARN: {msg}")
                self.write_error(msg)

        firing_array.sort(key=lambda x: x['startTime'])  # Ensure sorted by time
        return firing_array

    def start_schedule(self, from_delegate=False):
        """Start a timed schedule based on an array of commands."""
        self.led_handler.update("error_state", ERR_STATE.OFF.value)
        if(from_delegate):
            self.waiting_for_client_start = False

        self.refresh_check_errors()

        if self._sync_test_active():
            self.write_error("Cannot start a show during a sync test. Stop the test, then load the show.")
            return

        if not self.protocol_handler.show_loaded:
            self.write_error("No show is loaded. Cannot start.")
            return

        if self.protocol_handler.status == START_SEQUENCE_STEPS.ABORTED:
            # Receivers may have fired part of the show, or missed the stop.
            # Only a fresh load puts them all back in a known state.
            self.write_error("The last run was aborted. Unload and load the show again before starting.")
            return

        if self.protocol_handler.status == START_SEQUENCE_STEPS.STOPPED:
            # Running a finished show again: leave "finished" so the UI
            # offers Launch.
            self.protocol_handler.status = START_SEQUENCE_STEPS.LOADED

        if (self.protocol_handler.running_show
                and self.protocol_handler.schedule_pause_event.is_set()):
            # A paused show resumes rather than starting again. In delegated
            # mode the box switch only arms the resume; the client confirms.
            if self.delegate_start_to_client and not from_delegate:
                self.led_handler.update("show_run_state", RUN_STATE.DELEGATE_WAIT.value)
                self.waiting_for_client_start = True
                return
            self.resume_schedule()
            return

        if self.protocol_handler.running_show:
            print("A show is already running. Cannot start another.")
            self.write_error("A show is already running. Cannot start another.")
            return

        if self.delegate_start_to_client and not from_delegate:
            print("Delegating show control to client. Waiting")
            self.led_handler.update("show_run_state", RUN_STATE.DELEGATE_WAIT.value)
            self.waiting_for_client_start = True
            return

        if not len(self.fire_check_failures) == 0:
            self.write_error("Cannot start schedule when there are pre-fire check failures. Fix them and reload")
            return

        print("Running show")

        # Drop any threads that have already finished so the list doesn't
        # grow without bound across runs.
        self.command_timer_threads = [
            t for t in self.command_timer_threads if t.is_alive()
        ]

        thread = threading.Thread(target=self.protocol_handler.run_show, daemon=True)
        thread.start()
        self.command_timer_threads.append(thread)

    def pause_schedule(self, from_delegate=False):
        """Pause all running schedules."""
        if self._sync_test_active():
            return
        print("Pausing schedule...")
        if(self.delegate_start_to_client):
            self.led_handler.update("show_run_state", RUN_STATE.DELEGATE_WAIT.value)
            self.waiting_for_client_start = True
        else:
            self.led_handler.update("show_run_state", RUN_STATE.PAUSED.value)
        if(self.protocol_handler):
            self.protocol_handler.schedule_pause_event.set()  # Signal all schedules to pause

    def resume_schedule(self):
        """Resume a paused show. run_show() notices the cleared pause event
        and sends PLAY to the show's receivers."""
        if not self.protocol_handler:
            return
        print("Resuming schedule...")
        self.waiting_for_client_start = False
        self.led_handler.update("show_run_state", RUN_STATE.RUNNING.value)
        self.protocol_handler.schedule_pause_event.clear()

    def stop_schedule(self, update_led=True, reason="operator stop"):
        """Stop all running schedules.

        The radio STOP goes out directly from here (stop_all), not from the
        show thread, so it is sent even when that thread has already ended
        or died, and it reaches receivers the host has not heard from
        recently."""
        print("Stopping all schedules...")
        if(self.protocol_handler):
            if hasattr(self.protocol_handler, 'sync_test'):
                self.protocol_handler.sync_test.stop()
            self.protocol_handler.schedule_stop_event.set()  # Signal all schedules to stop
            try:
                self.protocol_handler.stop_all(reason)
            except Exception as e:
                print(f"stop_all failed: {e}")
                self.write_error(f"Sending stop to receivers failed: {e}")

        # Wait for all schedule threads to terminate, but never block the
        # operator's stop indefinitely if a thread is wedged.
        STOP_JOIN_TIMEOUT_SEC = 5.0
        for thread in self.command_timer_threads:
            thread.join(timeout=STOP_JOIN_TIMEOUT_SEC)
            if thread.is_alive():
                print(
                    f"WARN: schedule thread {thread.name} did not terminate within "
                    f"{STOP_JOIN_TIMEOUT_SEC:.1f}s; abandoning."
                )
        if(update_led):
            self.led_handler.update("show_run_state",RUN_STATE.STOPPED.value)

        # Drop dead threads but keep any wedged ones around so we don't lose
        # the reference (their daemon=True flag will let the process exit).
        self.command_timer_threads = [
            t for t in self.command_timer_threads if t.is_alive()
        ]
        print("All schedules stopped.")

    def note_dongle_role(self, switchless, hint, caps=0):
        """An Omni reported its boot role. Only an explicit role starts or
        ends the virtual switches; a missing or malformed one does neither."""
        self.dongle_sense_report = (time.monotonic(), {
            "switchless_base": switchless, "hint": hint,
        })
        if switchless and self.dongle_link == "usb":
            changed = gpio_handler.virtual.begin()
        elif switchless and caps & CAPS_BASE_SWITCHES:
            # A phone may be on the same hub, so the base holds the switches.
            # Wait for it to report them: until then the levels are left over
            # from an earlier link.
            changed = self.base_switches is not None and gpio_handler.virtual.begin(remote=True)
        else:
            changed = gpio_handler.virtual.end()
        if changed:
            self.mark_state_dirty()

    def _end_virtual_session(self):
        """The link was closed or reopened, so whatever answers next may be a
        different base or a new boot. Drop the role with the virtual switches
        and their lock. Settings overrides stay."""
        self.dongle_sense_report = None
        self.base_switches = None
        if gpio_handler.virtual.end():
            print("Base link changed. Virtual switches cleared.")
            self.mark_state_dirty()

    def _handle_virtual_switch_command(self, command):
        """Edit, lock or unlock the virtual switches. The outcome goes back to
        the sending view through `virtual_switches.results`; a refusal such as
        a wrong password is not a daemon error."""
        panel = gpio_handler.virtual
        kind, session = command['type'], command.get('session')
        error = None
        try:
            sense = self._current_dongle_sense()
            if not sense or sense["switchless_base"] is not True:
                raise VirtualSwitchError("The base connection is not confirmed.")
            if kind == 'set_virtual_switch':
                key = command.get('key')
                if gpio_handler.overrides.get(key) is not None:
                    raise VirtualSwitchError("A Settings override controls this switch.")
                line = panel.set(session, key, command.get('on'), command.get('cmd_id'))
                if line:
                    # note_base_switch_reply() publishes the outcome.
                    self.send_serial_command(line)
                    return
            elif kind == 'lock_virtual_switches':
                panel.lock(session, command.get('lock_id'), command.get('digest'))
            else:
                panel.unlock(session, command.get('lock_id'), command.get('digest'))
        except VirtualSwitchError as exc:
            error = str(exc)
        panel.note_result(command.get('cmd_id'), error)
        self.mark_state_dirty()

    def note_base_switch_reply(self, msg):
        """{"type":"vsw"} from the base. Every client on the hub gets it, so
        it may answer a phone."""
        if gpio_handler.virtual.base_reply(msg.get('t'), msg.get('ok'), msg.get('err')):
            self.mark_state_dirty()

    def _virtual_switch_state(self):
        panel = gpio_handler.virtual
        state = panel.snapshot({
            key: gpio_handler.read_raw(key) == LOW
            for key in (SWITCH_GPIO_KEY, ARMING_GPIO_KEY, MAN_FIRE_GPIO_KEY)
        })
        if state is not None:
            # False while the hub still uses its default password: the base
            # then refuses to turn a switch on.
            state["can_enable"] = (not panel.remote
                                   or (self.base_switches or {}).get("ok") is True)
        return state

    def _current_dongle_sense(self):
        """Expire the 1 Hz base report even while other serial traffic continues."""
        report = self.dongle_sense_report
        if (report is None or self.tcp_socket is None
                or time.monotonic() - report[0] > 3.5):
            return None
        return report[1]

    def update_state_file(self, force_file=False):
        """Publish current daemon state.

        Always pushes the snapshot to the WS server's unix socket (cheap,
        RAM-only). The /data/state FILE write is rate-limited to
        STATE_FILE_MIN_INTERVAL_S to spare the SD card (M1); pass
        force_file=True (clean shutdown) or trigger a show-state transition
        to write it immediately.
        """
        sense = self._current_dongle_sense()
        state = {
            "threads": {name: time.monotonic() - beat for name, beat in list(self._beats.items())},
            "device_running": self.last_serial_received_mono is not None and time.monotonic() - self.last_serial_received_mono <= 10,
            "device_found": getattr(self, "tcp_socket", None) is not None,
            "device_address": (
                self.dongle_hub_host if self.dongle_link == "wireless"
                else self.serial_addr
            ),
            "daemon_lup": int(datetime.now().timestamp() * 1000),
            "show_loaded": self.protocol_handler is not None and self.protocol_handler.show_loaded,
            "loaded_show_name": self.loaded_show_name,
            "loaded_show_id": self.loaded_show_id,
            "show_running": any(thread.is_alive() for thread in self.command_timer_threads),
            "device_is_transmitting": self.last_serial_sent is not None and (datetime.now() - self.last_serial_sent).total_seconds() <= 10,
            # Dongle command-queue saturation, fed from the per-second
            # status frame. `capacity` is None until a v8+ dongle reports
            # `qmax` -- older firmware just keeps `depth` and the UI hides
            # the saturation bar. Surfaced as a top-level block (not under
            # settings) since it's runtime telemetry, not a knob.
            "dongle_cmd_queue": {
                "depth": self.dongle_cmd_queue_depth,
                "capacity": self.dongle_cmd_queue_capacity,
            },
            # Active clock-sync interval the dongle is running with
            # (post-clamp). None until a FW v9+ dongle reports `csim`.
            # Lets the UI show the operator the value the firmware
            # actually accepted, e.g. when their config request was
            # out-of-range and got bounded.
            "dongle_clock_sync_interval_ms": self.dongle_clock_sync_interval_ms,
            "dongle_backed_off_receivers": self.dongle_backed_off_receivers,
            "device_is_armed": gpio_handler.read_key(ARMING_GPIO_KEY) == LOW,
            "manual_fire_active": gpio_handler.read_key(MAN_FIRE_GPIO_KEY) == LOW,
            "start_sw_active": self.start_sw_active,
            # Switch-input visibility for the override UI. `effective` is
            # what the daemon actually acts on (post-override); `hardware`
            # is the raw dongle reading; on a switchless base the virtual
            # switches stand in for it (see `virtual_switches`).
            # `overrides` says which inputs are
            # currently being forced by software and to what value. All
            # three switches are active-low, so "on"/engaged == LOW.
            "gpio": {
                "effective": {
                    "arm": gpio_handler.read_key(ARMING_GPIO_KEY) == LOW,
                    "switch": gpio_handler.read_key(SWITCH_GPIO_KEY) == LOW,
                    "manfire": gpio_handler.read_key(MAN_FIRE_GPIO_KEY) == LOW,
                },
                "hardware": {
                    "arm": gpio_handler.read_raw(ARMING_GPIO_KEY) == LOW,
                    "switch": gpio_handler.read_raw(SWITCH_GPIO_KEY) == LOW,
                    "manfire": gpio_handler.read_raw(MAN_FIRE_GPIO_KEY) == LOW,
                },
                "overrides": gpio_handler.override_snapshot(),
                # inputs[i] is header input i+1, true when closed. None until
                # a dongle that reports the array (omni FW 34+) has been heard.
                # stepPress.seq increments once per accepted press on inputs
                # 5–8; the UI binds or fires off that edge.
                "inputs": gpio_handler.input_snapshot(),
                "stepPress": gpio_handler.step_press_snapshot(),
            },
            "fire_check_failures": self.fire_check_failures,
            "proto_handler_errors": self.protocol_handler is not None and self.protocol_handler.errors,
            "proto_handler_status": self.protocol_handler is not None and self.protocol_handler.status.name,
            "active_protocol": self.protocol_handler is not None and self.protocol_handler.protocol,
            "dstc": self.delegate_start_to_client,
            # W5(perf): correlation ack for the most recently consumed
            # command file ({cmd_id, type, ts} or None). The UI matches
            # cmd_id against the id it generated on POST to clear the
            # "pending" spinner / fall back to a timeout warning.
            "last_command_ack": self.last_command_ack,
            "firmware_requests": self.firmware_requests,
            "sst": self.protocol_handler is not None and self.protocol_handler.show_start_time,
            # Beat sync flash plan for the loaded show ({count, first_ms,
            # interval_ms, bpm, supported}) or None.
            "beat_flash": (
                self.protocol_handler.beat_flash_state()
                if self.protocol_handler is not None
                and hasattr(self.protocol_handler, 'beat_flash_state')
                else None
            ),
            "receivers": self.protocol_handler is not None and self.protocol_handler.receivers,
            "dmx": self.protocol_handler.dmx.snapshot() if hasattr(self.protocol_handler, "dmx") else None,
            "control": (self.protocol_handler.control.snapshot()
                        if hasattr(self.protocol_handler, "control") else None),
            # Sync test: the one running, or what stands in the way of one.
            "sync_test": (self.protocol_handler.sync_test.snapshot()
                          if hasattr(self.protocol_handler, "sync_test") else None),
            "waiting_for_client_start": self.waiting_for_client_start,
            # OTA flash mode state (None when no job has ever run).
            # Mirrors the OtaState snapshot from OtaFlashDriver so the
            # UI can render a progress bar without a separate fetch.
            "ota": (
                self.protocol_handler.get_ota_state()
                if self.protocol_handler is not None
                and hasattr(self.protocol_handler, 'get_ota_state')
                else None
            ),
            # Dongle update job state (None until the first job is
            # submitted). Mirrors the snapshot returned by the bridge's
            # /flash_dongle/status, with a small driver-side wrapper
            # for HTTP-layer errors. Same shape contract as `ota` so
            # the UI's progress widget logic is reusable.
            "receiver_usb": self.receiver_usb.snapshot(),
            "dongle_ota": (
                self.protocol_handler.get_dongle_flash_state()
                if self.protocol_handler is not None
                and hasattr(self.protocol_handler, 'get_dongle_flash_state')
                else None
            ),
            # Live FW_VERSION reported by the dongle's heartbeat. Used
            # by the dongle update UI to display "currently running
            # vN" before the operator picks a .bin.
            "dongle_fw_version": self.dongle_fw_version,
            "dongle_board_type": self.dongle_board_type,
            "dongle_board_type_reported": self.dongle_board_type_reported,
            "dongle_board_version": self.dongle_board_version,
            "dongle_board_sense": sense,
            # Withdrawn with the role: null unless a fresh report confirms a
            # switchless base.
            "virtual_switches": (
                self._virtual_switch_state()
                if sense and sense["switchless_base"] is True else None
            ),
            "dongle_radio": self.dongle_radio,
            "dongle_ota_max": self.dongle_ota_max,
            "settings": {
                "led_brightness": self.led_brightness,
                "rf433_repeat_ct": self.rf433_repetition,
                "receiver_scope": self.receiver_scope,
                "receiver_scope_show_id": self.receiver_scope_show_id,
                "receiver_ignored": list(self.receiver_ignored or []),
                "receiver_timeout_ms": self.led_handler.led_states.get("receiver_timeout_ms", 30000),
                "command_response_timeout_ms": self.led_handler.led_states.get("command_response_timeout_ms", 100),
                "clock_sync_interval_ms": self.led_handler.led_states.get("clock_sync_interval_ms", 2000),
                "debug_mode": self.led_handler.led_states.get("debug_mode", 0),
                "rf": {
                    "addr": self.serial_addr,
                    "baud": self.serial_baud,
                    "link": self.dongle_link,
                    "hub_host": self.dongle_hub_host,
                    "link_error": self.link_error,
                    # Live channel from the dongle's per-second status.
                    # None until the first dongle status arrives.
                    "current_channel": self.current_rf_channel,
                    # byh_omni v44 radio power of the base itself (None
                    # until a dongle that reports it is heard).
                    "radio_power_supported": bool(int(self.dongle_caps or 0) & 0x20),
                    # byh_omni v45: system-wide power cap (set_radio_power_cap).
                    "power_cap_supported": bool(int(self.dongle_caps or 0) & 0x40),
                    "tx_power_dbm": self.dongle_tx_power_dbm,
                    "tx_power_cap_dbm": self.dongle_tx_power_cap_dbm,
                    "rx_gain": self.dongle_rx_gain,
                    # RF trace level the dongle reports (None: firmware
                    # without `trace`, or no status yet).
                    "trace_level": self.dongle_trace_level,
                    "exch_us": self.dongle_exch_us,
                    "exch_max_us": self.dongle_exch_max_us,
                    "loop_gap_max_us": self.dongle_loop_gap_max_us,
                    # byh_omni v45 (T9) network key fingerprints.
                    "key_fp": self.rf_key_fp,
                    "base_key_fp": self.dongle_key_fp,
                    "base_key_status": rf_key.status(self.rf_key_fp, self.dongle_key_fp),
                    # byh_omni v45 (T13): staged channel / profile change.
                    "rf_stage_supported": bool(int(self.dongle_caps or 0) & 0x80),
                    "sx_profile": self.dongle_sx_profile,
                    "rf_stage": self.rf_stage.snapshot() if self.rf_stage else None,
                    # Truthy while a scan is in flight (used for UI
                    # spinner). Cleared by the scan_result handler.
                    "scan_pending_since_ms": self.rf_scan_pending_since_ms,
                    # Compact last-scan summary; the full per-channel
                    # bins live in /data/last_scan.json.
                    "last_scan": self.last_rf_scan_summary,
                }
            }
        }
        # Atomic write: serialize to a sibling tempfile in the same directory,
        # then os.replace() it over the real path. POSIX rename(2) is atomic,
        # so any reader (WS server, UI HTTP handlers, ...) sees either the
        # previous complete file or the new one — never the empty/partial
        # intermediate state that `open(path, "w")` produces between truncate
        # and write.
        #
        # We use mkstemp() to get a UNIQUE tmp path because two threads call
        # this method (monitor_switch every 100ms + poll_command_dir after
        # each command). A shared tmp path causes the loser of the
        # truncate-then-replace race to see ENOENT on os.replace(). Per-call
        # unique tmp files let both writers finish independently; whichever
        # replace() runs last just wins as the published snapshot, which is
        # exactly what we want.
        # Render once. We push the same bytes both to disk (for legacy
        # readers and the WS server's inotify fallback) and to the unix
        # datagram socket (for sub-millisecond delivery to the WS server
        # when it's bound).
        try:
            # Compact: every reader parses JSON. indent=4 made the snapshot
            # ~4x larger (78KB vs 19KB at 32 receivers x 64 cues).
            state_bytes = json.dumps(state, separators=(",", ":")).encode("utf-8")
        except Exception as e:
            print(f"Error serializing daemon state: {e}")
            return
        if self.debug_mode and time.monotonic() - self._last_state_size_log >= 60:
            self._last_state_size_log = time.monotonic()
            print(f"State snapshot size: {len(state_bytes)} bytes")

        # Best-effort push to the in-process WS subscriber FIRST. This
        # gives the lowest-latency path priority; the file write is the
        # robust fallback. Order matters because the file write does
        # disk I/O which can take milliseconds on a busy SD card.
        if not self._publish_state_to_socket(state_bytes):
            now_fb = time.monotonic()
            if self._state_fallback_since is None:
                self._state_fallback_since = now_fb
            elif (not self._state_fallback_warned
                  and now_fb - self._state_fallback_since >= STATE_FALLBACK_WARN_S):
                self._state_fallback_warned = True
                self.write_error("Live state channel unavailable; UI updates are delayed.")
            force_file = force_file or now_fb - self._last_state_file_write_ts >= STATE_FALLBACK_FILE_INTERVAL_S
        else:
            self._state_fallback_since = None
            self._state_fallback_warned = False

        # Stamp the show-state marker for the host NTP guard. We pull
        # the booleans straight out of the snapshot we just built so
        # we never disagree with what the rest of the system thinks
        # the show is doing.
        try:
            self._publish_show_state_marker(
                show_loaded=bool(state.get("show_loaded")),
                show_running=bool(state.get("show_running")),
            )
        except Exception as e:
            # Marker write failure is non-fatal: a stuck "loaded"
            # marker just means timesyncd stays paused a bit longer
            # than necessary. Don't let it block the state file write.
            print(f"show-state marker write failed: {e}")

        # M1: rate-limit the FILE write. The socket push above already
        # delivered this snapshot to the WS server; the file is only a
        # crash-recovery artifact + inotify fallback. Skip the disk write
        # unless enough time has elapsed, the show-state transitioned
        # (operators must never miss a loaded/running edge in the recovery
        # file), or the caller forced it (clean shutdown).
        now_ts = time.monotonic()
        cur_show_state = (
            "running" if bool(state.get("show_running"))
            else "loaded" if bool(state.get("show_loaded"))
            else "idle"
        )
        show_state_changed = cur_show_state != self._last_state_file_show_state
        due = (now_ts - self._last_state_file_write_ts) >= STATE_FILE_MIN_INTERVAL_S
        if not (force_file or show_state_changed or due):
            return

        # Atomic file publish for any out-of-process reader and for the
        # WS server's inotify fallback. We deliberately do NOT fsync()
        # here -- the state file is regenerated state, not durable data,
        # and fsync on SD-card-backed filesystems is the dominant cost
        # of this function (5-50ms per call under contention).
        state_dir = os.path.dirname(STATE_FILE_PATH) or "."
        tmp_fd = None
        tmp_path = None
        try:
            tmp_fd, tmp_path = tempfile.mkstemp(
                prefix=".state.", suffix=".tmp", dir=state_dir
            )
            with os.fdopen(tmp_fd, "wb") as state_file:
                tmp_fd = None  # ownership passed to the file object
                state_file.write(state_bytes)
                # No fsync: we publish via os.replace below, which is
                # atomic on POSIX, and the data is regenerated each tick.
            replace_with_retry(tmp_path, STATE_FILE_PATH)
            self._last_state_file_write_ts = now_ts
            self._last_state_file_show_state = cur_show_state
            tmp_path = None  # successfully published, nothing to clean up
        except Exception as e:
            print(f"Error updating state file: {e}")
        finally:
            # If anything went wrong before/after the replace, make sure we
            # don't leak the tempfile.
            if tmp_fd is not None:
                try:
                    os.close(tmp_fd)
                except Exception:
                    pass
            if tmp_path is not None and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except Exception:
                    pass

    def _sweep_temp_files(self):
        """Delete leftover temp files older than TEMP_FILE_MAX_AGE_S in the
        data and run dirs. Never raises."""
        now = time.time()
        for directory in {_DATA_DIR, _RUN_DIR}:
            try:
                entries = list(os.scandir(directory))
            except OSError:
                continue
            for entry in entries:
                if not (entry.name.startswith(TEMP_FILE_PREFIXES) and entry.name.endswith(".tmp")):
                    continue
                try:
                    if now - entry.stat().st_mtime > TEMP_FILE_MAX_AGE_S:
                        os.unlink(entry.path)
                except OSError:
                    pass

    def stop(self):
        """Stop the daemon."""
        self.running = False
        with self._metadata_cv:
            self._metadata_cv.notify_all()
        self._cmd_wake.set()
        with self._slow_cv:
            self._slow_cv.notify_all()
        self.update_state_file(force_file=True)
        self._close_tcp_socket()
        # Wake the flusher if it's parked on the dirty event so it can
        # exit cleanly instead of waiting out its 1s heartbeat timeout.
        try:
            self._state_dirty.set()
        except Exception:
            pass
        if self._state_pub_sock is not None:
            try:
                self._state_pub_sock.close()
            except Exception:
                pass
        if self.serial_connection:
            self.serial_connection.close()
        #GPIO.cleanup()  # Clean up GPIO resources
        print("Daemon stopped.")

    def run(self):
        """Run the daemon."""
        os.makedirs(COMMAND_DIR, exist_ok=True)
        purged = 0
        for entry in os.scandir(COMMAND_DIR):
            try:
                if entry.is_file():
                    os.unlink(entry.path)
                    purged += 1
            except OSError as e:
                print(f"Could not purge startup command file {entry.name}: {e}")
        print(f"Purged {purged} startup command files.")
        self._sweep_temp_files()
        # Cursor / firing markers describe a show that is no longer running.
        # On the desktop the run dir persists across restarts (it is not
        # /tmp), so clear them rather than show stale "firing" data.
        for stale in (CURSOR_FILE, FIRING_FILE):
            try:
                os.unlink(stale)
            except OSError:
                pass
        self.setup_serial()
        self.setup_gpio()
        self.setup_settings()

        threads = [
            threading.Thread(target=self.poll_command_dir, daemon=True),
            threading.Thread(target=self.watch_command_dir, daemon=True),
            threading.Thread(target=self.slow_lane_worker, daemon=True),
            threading.Thread(target=self.metadata_writer, daemon=True),
            threading.Thread(target=self.read_from_tcp, daemon=True),
            #threading.Thread(target=self.listen_serial),
            threading.Thread(target=self.monitor_switch, daemon=True),
            # The state flusher coalesces state-dirty signals into
            # snapshot writes (file + unix-socket push). It replaces the
            # ad-hoc per-tick update_state_file() calls that used to live
            # in monitor_switch/poll_command_dir and adds an immediate
            # path for dongle status updates.
            threading.Thread(target=self.state_flusher, daemon=True),
        ]

        for name in ("poll_command_dir", "monitor_switch", "state_flusher", "read_from_tcp"):
            self._beat(name)
        for thread in threads:
            thread.start()

        try:
            last_check = 0.0
            last_mono, last_wall = time.monotonic(), time.time()
            while self.running:
                time.sleep(0.1)
                now_mono, now_wall = time.monotonic(), time.time()
                if (now_mono - last_mono > WATCHDOG_SUSPEND_GAP_S
                        or now_wall - last_wall > WATCHDOG_SUSPEND_GAP_S):
                    print(f"Daemon was suspended for ~{max(now_mono - last_mono, now_wall - last_wall):.0f}s "
                          "(host sleep?); resetting the thread watchdog.")
                    self._reset_worker_beats()
                last_mono, last_wall = now_mono, now_wall
                if time.monotonic() - last_check >= 1:
                    self._check_worker_health()
                    last_check = time.monotonic()
        except KeyboardInterrupt:
            print("Daemon interrupted.")
            self.stop()

        # Wait for all threads to finish
        for thread in threads:
            thread.join(timeout=2.0)

        # Wait for timer threads to finish
        for timer_thread in self.command_timer_threads:
            timer_thread.join(timeout=2.0)


if __name__ == "__main__":
    daemon = FireworkDaemon()
    signal.signal(signal.SIGTERM, lambda *_: daemon.stop())
    signal.signal(signal.SIGINT, lambda *_: daemon.stop())
    print("Waiting 1 second before startup.")
    time.sleep(1)
    if daemon.running:
        daemon.run()
