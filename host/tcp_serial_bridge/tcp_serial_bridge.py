import os
import serial
import socket
import sys
import threading
import time
import json
from pathlib import Path

# The shared esptool/port helpers live in devices/utils (dongle_flasher.py).
# Add it to sys.path so we can reuse resolve_dongle_port for VID-based
# auto-reconnect. Import stays lazy (inside the helper) so a missing dep
# degrades to "no auto-redetect" rather than failing startup. The dir's
# location differs by deployment:
#   - source checkout / Docker: <repo>/devices/utils (two levels up from here)
#   - desktop bundle: no repo tree; build-resources.mjs ships a copy under
#     resources/devices/utils and the supervisor exports BYH_DEVICES_UTILS_DIR.
_REPO_ROOT = Path(__file__).resolve().parents[2]


def _resolve_devices_utils():
    here = Path(__file__).resolve()
    candidates = []
    env_dir = os.environ.get("BYH_DEVICES_UTILS_DIR")
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.append(_REPO_ROOT / "devices" / "utils")       # source checkout
    candidates.append(here.parents[1] / "devices" / "utils")  # desktop bundle
    for cand in candidates:
        if (cand / "dongle_flasher.py").is_file():
            return cand
    return _REPO_ROOT / "devices" / "utils"


_DEVICES_UTILS = _resolve_devices_utils()
if str(_DEVICES_UTILS) not in sys.path:
    sys.path.insert(0, str(_DEVICES_UTILS))

# Sibling of this file. Insert explicitly so `import tcp_serial_bridge`
# from another working directory can still find it.
_BRIDGE_DIR = str(Path(__file__).resolve().parent)
if _BRIDGE_DIR not in sys.path:
    sys.path.insert(0, _BRIDGE_DIR)
from hub_link import (  # noqa: E402
    DEFAULT_HUB_HOST,
    HubLink,
    HubLinkError,
    validate_hub_host,
)

# Default configuration.
#
# Startup precedence for the port: the operator's configured dongle port
# (systemcfg.json overlaid with systemcfg.user.json) wins, then an env-supplied
# value (desktop auto-detect / docker-compose), then the hardcoded fallback.
#
# Why read the config here at all: the daemon connects shortly after startup
# and issues a config_serial with exactly this configured port. If the bridge
# instead opened its own default first, it would make a doomed connection
# attempt against the wrong device (the classic "tries /dev/tty.usbmodem01
# before choosing the right one" symptom) until the daemon's reconfigure
# landed. Seeding from the same config the daemon reads makes the bridge's
# very first open target the right port.
#
# Config-dir resolution mirrors the rest of the stack (BYH_CONFIG_DIR, default
# /config under Docker/desktop) but also falls back to the repo-relative
# host/config -- the macOS host-native bridge (run/osx/start.sh) launches with
# cwd=host/ and no BYH_CONFIG_DIR, so /config doesn't exist there.
def _resolve_config_dir():
    env_dir = os.environ.get('BYH_CONFIG_DIR')
    candidates = []
    if env_dir:
        candidates.append(env_dir)
    candidates.append('/config')
    candidates.append(str(_REPO_ROOT / 'host' / 'config'))
    for d in candidates:
        if os.path.exists(os.path.join(d, 'systemcfg.json')):
            return d
    return candidates[0]


_CONFIG_DIR = _resolve_config_dir()


def _deep_merge(base, override):
    if not isinstance(base, dict) or not isinstance(override, dict):
        return override
    out = dict(base)
    for k, v in override.items():
        if isinstance(out.get(k), dict) and isinstance(v, dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _load_system_block():
    """Best-effort read of the merged `system` block. Returns {} on any
    failure so a missing/garbled config never keeps the bridge from starting."""
    def read(name):
        try:
            with open(os.path.join(_CONFIG_DIR, name)) as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}
    merged = _deep_merge(read('systemcfg.json'), read('systemcfg.user.json'))
    system = merged.get('system')
    return system if isinstance(system, dict) else {}


def _initial_serial_config():
    system = _load_system_block()
    port = system.get('dongle_port') or os.environ.get('SERIAL_PORT') or '/dev/tty.usbmodem01'
    baud = system.get('dongle_baud') or os.environ.get('SERIAL_BAUD') or 115200
    try:
        baud = int(baud)
    except (TypeError, ValueError):
        baud = 115200
    # Missing/unknown link stays on USB so existing configs keep the
    # hard-wired dongle. `host` is only used when link == wireless.
    link = system.get('dongle_link') or 'usb'
    if link not in ('usb', 'wireless'):
        link = 'usb'
    host = str(system.get('dongle_hub_host') or DEFAULT_HUB_HOST).strip() or DEFAULT_HUB_HOST
    return {'port': port, 'baud': baud, 'link': link, 'host': host}


SERIAL_CONFIG = _initial_serial_config()
# Bind address for the serial-injection TCP port. This port lets any
# client write raw serial straight to the dongle ("fire <ident> <cue>"),
# so it must NOT be exposed on the LAN / Wi-Fi AP interface (C4.1).
# Default to loopback (works on Docker Desktop where host.docker.internal
# forwards to the host loopback). On Linux/Pi the launcher sets
# BYH_BRIDGE_BIND to the docker bridge gateway (e.g. 172.17.0.1) so the
# container can still reach it while wlan0 clients cannot.
TCP_HOST = os.environ.get('BYH_BRIDGE_BIND', '127.0.0.1')
TCP_PORT = 9000

# Global serial connection
serial_conn = None
serial_lock = threading.Lock()

# Wireless hub session. Mutually exclusive with serial_conn: a config_serial
# that flips `link` closes the transport it is leaving before opening the
# other. _hub_lock guards the pointer; HubLink locks its own sends.
# _hub_connect_lock keeps the reader and a config_serial from opening two
# WebSockets at once (the hub only keeps two clients, and evicts the older).
_hub = None
_hub_lock = threading.Lock()
_hub_connect_lock = threading.Lock()

# Set to True while the flasher service has the dongle's USB-CDC port
# checked out for esptool. While True the forwarder threads must NOT
# hold the port open (esptool needs exclusive access) and the auto-
# reconnect helper must not race with esptool's own port management.
# Cleared by flash_resume_serial() once the flash finishes (or aborts);
# the existing _try_auto_reopen path then reattaches as the dongle
# re-enumerates after the post-flash hard reset.
flashing = False
# While another S2 is being flashed, the base must not auto-follow its ROM
# port. Forwarding on an already connected base continues uninterrupted.
receiver_flashing = False

# Auto-reconnect bookkeeping. The dongle may reboot during operation
# (e.g. its hardware task watchdog firing during a hostile OTA RF link,
# or the operator unplug/replug). On macOS, the /dev/tty.usbmodem* path
# usually stays the same across a reboot -- we just need to wait ~1-3s
# for re-enumeration and re-open it. Without this, every dongle reboot
# turned into "bridge spams 'Errno 6: Device not configured' until
# someone restarts the bridge", and the OTA driver had no path back to
# the dongle.
RECONNECT_BACKOFF_S      = 1.0   # initial delay between reconnect attempts
RECONNECT_BACKOFF_MAX_S  = 5.0   # cap so we keep retrying briskly
_last_reconnect_attempt  = 0.0   # monotonic timestamp of last attempt
_consecutive_failures    = 0
# After this many consecutive failures to open the configured port, try
# re-resolving the dongle by USB vendor id -- it may have re-enumerated
# onto a different COM/tty (ESP32-S2 native USB-CDC does this on reboot
# or replug, and always on Windows where COM numbers aren't stable).
PORT_REDETECT_AFTER_FAILURES = 3
# Stale-handle watchdog. The dongle emits a ~1Hz status frame the whole
# time it's connected, so a serial handle that reports "open" yet delivers
# no bytes for this long is almost certainly a zombie. This is the classic
# Windows sleep/resume failure: the USB-CDC file handle survives suspend,
# but after resume it never delivers data again AND never raises on read,
# so the normal disconnect-detection path (read error -> reopen) never
# fires and the dongle stays "Silent" until a physical replug. When we hit
# this threshold we force a close + reopen (which re-resolves the port by
# VID) so the link self-heals without operator intervention.
SERIAL_SILENCE_TIMEOUT_S = 10.0
# Bound on a single serial write. Without it a dongle that stops draining
# its USB-CDC endpoint (hung firmware, a handle gone stale across sleep)
# blocks the write forever while holding serial_lock, which also stalls the
# reader and its stale-handle watchdog until the app restarts.
SERIAL_WRITE_TIMEOUT_S = 2.0


def _resolve_dongle_port_safe(prefer=None, before=None):
    """Best-effort VID-based dongle port resolution. Returns None on any
    failure (missing pyserial, import error) so callers stay robust."""
    try:
        from dongle_flasher import resolve_dongle_port
    except Exception:
        return None
    try:
        return resolve_dongle_port(prefer=prefer, before=before)
    except Exception:
        return None

def _try_auto_reopen():
    """Attempt to re-open the serial port using the last-known config.

    No-op while the operator has selected the wireless hub: reopening
    USB out from under that session would hold the CDC port and steal
    bytes the hub link is supposed to own.

    Throttled so we don't spin in a tight loop while the dongle is
    physically gone. Safe to call from either the read or write thread;
    the serial_lock + idempotent close serialize concurrent calls.
    """
    global serial_conn, _last_reconnect_attempt, _consecutive_failures

    if SERIAL_CONFIG.get('link') == 'wireless':
        return False

    # The flasher service holds the dongle's USB-CDC port exclusively
    # while esptool is mid-flash. Re-opening here would race with
    # esptool and at best produce a corrupted flash, at worst leave
    # the dongle bricked. Bail out cleanly; the post-flash teardown
    # in flash_server clears `flashing` so the next iteration of the
    # forwarder loops will resume normal auto-reconnect.
    if flashing or receiver_flashing:
        return False

    now = time.monotonic()
    backoff = min(RECONNECT_BACKOFF_MAX_S,
                  RECONNECT_BACKOFF_S * (1 + _consecutive_failures))
    if now - _last_reconnect_attempt < backoff:
        return False
    _last_reconnect_attempt = now

    with serial_lock:
        if receiver_flashing:
            return False
        if serial_conn:
            try:
                serial_conn.close()
            except Exception:
                pass
            serial_conn = None
        # If the configured port keeps failing, the dongle has probably
        # re-enumerated onto a different COM/tty. Re-resolve by USB vendor
        # id and follow it. Threshold-guarded so a momentary blip doesn't
        # make us thrash ports.
        if _consecutive_failures >= PORT_REDETECT_AFTER_FAILURES:
            new_port = _resolve_dongle_port_safe(prefer=SERIAL_CONFIG['port'])
            if new_port and new_port != SERIAL_CONFIG['port']:
                print(f"Serial: configured port {SERIAL_CONFIG['port']} "
                      f"unavailable; following dongle to {new_port}")
                SERIAL_CONFIG['port'] = new_port
        try:
            # Re-check under the lock. config_serial may have flipped to
            # the hub while we were waiting to open the port.
            if SERIAL_CONFIG.get('link') == 'wireless':
                return False
            serial_conn = serial.Serial(
                SERIAL_CONFIG['port'],
                SERIAL_CONFIG['baud'],
                timeout=1,
                write_timeout=SERIAL_WRITE_TIMEOUT_S,
            )
            print(f"Serial auto-reconnected: {SERIAL_CONFIG['port']} "
                  f"after {_consecutive_failures} failed attempt(s)")
            _consecutive_failures = 0
            return True
        except Exception as e:
            _consecutive_failures += 1
            # Log first failure + one every ~10s so the operator can
            # see something but the log isn't flooded.
            if _consecutive_failures == 1 or (_consecutive_failures % 10) == 0:
                print(f"Serial auto-reconnect attempt "
                      f"{_consecutive_failures} failed: {e}")
            serial_conn = None
            return False

def reconnect_serial(client_socket):
    """Reconnect to the serial port with current settings.

    Tries the configured port first, then -- if that can't be opened --
    falls back to re-resolving the dongle by USB vendor id and following
    it to wherever it now lives. This mirrors the auto-reconnect path
    (_try_auto_reopen) so the OPERATOR-triggered reconnect is just as
    robust: after a host sleep/resume the ESP32-S2's USB-CDC port commonly
    re-enumerates onto a different COM number (always on Windows, where COM
    numbers aren't stable), and a reconnect that only ever retried the
    stale configured port would silently fail. This is the path the
    StatusBar "Restart" affordance takes (select_serial -> config_serial),
    so without the VID fallback that button could never recover a dongle
    that moved ports.
    """
    global serial_conn, _consecutive_failures

    # Resolve a VID-based fallback BEFORE taking the lock (port enumeration
    # can be slow and we don't want to stall the forwarders). Only used if
    # the configured port fails to open.
    configured = SERIAL_CONFIG['port']
    redetected = _resolve_dongle_port_safe(prefer=configured)
    candidates = [configured]
    if redetected and redetected != configured:
        candidates.append(redetected)

    with serial_lock:
        if receiver_flashing:
            return False
        # Close existing connection if open
        if serial_conn:
            try:
                serial_conn.close()
            except:
                pass
            serial_conn = None

        last_err = None
        for port in candidates:
            try:
                serial_conn = serial.Serial(
                    port,
                    SERIAL_CONFIG['baud'],
                    timeout=1,
                    write_timeout=SERIAL_WRITE_TIMEOUT_S,
                )
                if port != SERIAL_CONFIG['port']:
                    print(f"Serial: configured port {SERIAL_CONFIG['port']} "
                          f"unavailable; following dongle to {port}")
                    SERIAL_CONFIG['port'] = port
                print(f"Serial connected: {SERIAL_CONFIG['port']} at {SERIAL_CONFIG['baud']} baud")
                _consecutive_failures = 0
                return True
            except Exception as e:
                last_err = e
                serial_conn = None

        print(f"Serial connection error: {last_err}")
        if(client_socket):
            response = {
                'type': 'config_response',
                'error': str(last_err)
            }
            try:
                client_socket.sendall((json.dumps(response) + '\n').encode('utf-8'))
            except Exception:
                pass
        return False

def _public_serial_config():
    return {
        'port': SERIAL_CONFIG.get('port'),
        'baud': SERIAL_CONFIG.get('baud'),
        'link': SERIAL_CONFIG.get('link') or 'usb',
        'host': SERIAL_CONFIG.get('host') or DEFAULT_HUB_HOST,
    }


def _close_serial():
    global serial_conn
    with serial_lock:
        if serial_conn:
            try:
                serial_conn.close()
            except Exception:
                pass
            serial_conn = None


def _close_hub():
    global _hub
    with _hub_lock:
        link = _hub
        _hub = None
    if link is not None:
        link.close()


def _drop_hub(link):
    """Close a session that just failed. Leave a replacement alone."""
    global _hub
    if link is None:
        return
    with _hub_lock:
        if _hub is link:
            _hub = None
    link.close()


def _current_hub():
    with _hub_lock:
        return _hub


def _open_hub():
    """Look up the hub at SERIAL_CONFIG['host'] and open its WebSocket.

    Returns (ok, error_message). The error is operator-facing: the daemon
    surfaces it when tcpstatus is false.
    """
    global _hub
    with _hub_connect_lock:
        if SERIAL_CONFIG.get('link') != 'wireless':
            return False, "Dongle link is not wireless."
        raw_host = SERIAL_CONFIG.get('host') or DEFAULT_HUB_HOST
        try:
            host = validate_hub_host(raw_host)
        except HubLinkError as e:
            return False, str(e)
        SERIAL_CONFIG['host'] = host
        link = HubLink()
        try:
            info = link.connect(host, timeout=3.0)
        except HubLinkError as e:
            link.close()
            return False, str(e)
        with _hub_lock:
            if SERIAL_CONFIG.get('link') != 'wireless':
                link.close()
                return False, "Connection type changed while looking for the hub."
            old = _hub
            _hub = link
        if old is not None and old is not link:
            old.close()
        ssid = info.get('ssid') or host
        print(f"Hub connected: {ssid} at {host} (fw {info.get('fw')})")
        return True, None


def _try_hub_reopen():
    """Re-open the hub with the same backoff the USB path uses."""
    global _last_reconnect_attempt, _consecutive_failures
    if SERIAL_CONFIG.get('link') != 'wireless':
        return False
    current = _current_hub()
    if current is not None and current.connected:
        return True
    now = time.monotonic()
    backoff = min(
        RECONNECT_BACKOFF_MAX_S,
        RECONNECT_BACKOFF_S * (1 + _consecutive_failures),
    )
    if now - _last_reconnect_attempt < backoff:
        return False
    _last_reconnect_attempt = now
    ok, err = _open_hub()
    if ok:
        _consecutive_failures = 0
        return True
    _consecutive_failures += 1
    if _consecutive_failures == 1 or (_consecutive_failures % 10) == 0:
        print(f"Hub auto-reconnect attempt {_consecutive_failures} failed: {err}")
    return False


def _reset_reconnect_backoff():
    global _last_reconnect_attempt, _consecutive_failures
    _last_reconnect_attempt = 0.0
    _consecutive_failures = 0


def _note_hub_connect_failed():
    """Start the auto-reconnect backoff after an operator-triggered miss
    so the reader doesn't immediately open a second socket."""
    global _last_reconnect_attempt, _consecutive_failures
    _last_reconnect_attempt = time.monotonic()
    _consecutive_failures = 1


def _ack_link(client_socket, success, error=None):
    response = {
        'tcpstatus': bool(success),
        'serial_config': _public_serial_config(),
    }
    if error:
        response['error'] = error
    try:
        client_socket.sendall((json.dumps(response) + '\n').encode('utf-8'))
    except Exception as e:
        print(f"config_serial: could not ack client: {e}")


def _service_hub_reader(client, stats):
    """Forward one poll of hub WebSocket messages to the daemon.

    Returns False when the daemon's TCP socket is gone and the reader
    thread should exit.
    """
    link = _current_hub()
    if link is None or not link.connected:
        if _try_hub_reopen():
            _notify_serial_reopened(client)
        stats['last_rx'] = time.monotonic()
        time.sleep(0.05)
        return True
    try:
        lines = link.read_lines(0.05)
    except HubLinkError as e:
        now = time.monotonic()
        if now - stats['last_log'] > 2.0:
            print(f"serial_to_tcp: hub read failed ({e}); will auto-reconnect")
            stats['last_log'] = now
        _drop_hub(link)
        return True
    if lines:
        stats['last_rx'] = time.monotonic()
        try:
            # The daemon's reader is line-oriented. The hub delivers one
            # line per WebSocket message and does not include the newline.
            client.sendall(b''.join(line + b'\n' for line in lines))
        except OSError as e:
            print(f"serial_to_tcp: client gone: {e}")
            return False
        return True
    if time.monotonic() - stats['last_rx'] > SERIAL_SILENCE_TIMEOUT_S:
        now = time.monotonic()
        if now - stats['last_log'] > 2.0:
            print(
                f"serial_to_tcp: no hub traffic for "
                f"{SERIAL_SILENCE_TIMEOUT_S:.0f}s; forcing reconnect"
            )
            stats['last_log'] = now
        _drop_hub(link)
        if _try_hub_reopen():
            _notify_serial_reopened(client)
        stats['last_rx'] = time.monotonic()
    return True


class _TxDropReporter:
    """Counts outbound lines dropped because the dongle link is down and
    tells the daemon, at most once a second (T17):

        {"type": "bridge_event", "event": "tx_dropped", "count": 3,
         "reason": "hub offline"}

    Without this a stop or fire command could vanish with no operator
    signal. `note` is called from tcp_to_serial; `flush` also runs from the
    serial_to_tcp loop so a single drop is still reported within ~1s."""

    INTERVAL_S = 1.0

    def __init__(self):
        self._lock = threading.Lock()
        self._count = 0
        self._reason = None
        self._last_sent = 0.0

    def note(self, client, reason):
        with self._lock:
            self._count += 1
            self._reason = reason
        self.flush(client)

    def flush(self, client):
        if not client or self._count == 0:
            return
        now = time.monotonic()
        with self._lock:
            if self._count == 0 or now - self._last_sent < self.INTERVAL_S:
                return
            msg = {'type': 'bridge_event', 'event': 'tx_dropped',
                   'count': self._count, 'reason': self._reason}
            self._count = 0
            self._last_sent = now
        print(f"tcp_to_serial: dropped {msg['count']} lines ({msg['reason']})")
        try:
            # Leading newline: never splice onto a partial dongle line.
            client.sendall(('\n' + json.dumps(msg) + '\n').encode('utf-8'))
        except Exception as e:
            print(f"tx drop report failed: {e}")


_tx_drops = _TxDropReporter()


def _hub_write_line(line, client=None):
    link = _current_hub()
    if link is None or not link.connected:
        _tx_drops.note(client, "hub offline")
        return
    try:
        link.send_line(line)
    except HubLinkError:
        _tx_drops.note(client, "hub write failed")
        _drop_hub(link)


def process_command(command_data, client_socket):
    """Process configuration commands from the client"""
    
    try:
        # Parse the command
        cmd = json.loads(command_data.decode('utf-8'))
        
        if cmd.get('type') == 'config_serial':
            if receiver_flashing:
                _ack_link(client_socket, False, "Receiver USB flash in progress.")
                return True
            # Update configuration. `link` defaults to whatever we're
            # already using so an older daemon that only sends port/baud
            # keeps the USB connection.
            if 'port' in cmd:
                SERIAL_CONFIG['port'] = cmd['port']
            if 'baud' in cmd:
                SERIAL_CONFIG['baud'] = int(cmd['baud'])
            link = cmd.get('link', SERIAL_CONFIG.get('link') or 'usb')
            if link not in ('usb', 'wireless'):
                link = 'usb'
            # Publish the new link before closing the old transport so
            # the reader cannot reopen USB after we've decided on the hub
            # (or the reverse).
            SERIAL_CONFIG['link'] = link
            if cmd.get('host'):
                SERIAL_CONFIG['host'] = str(cmd['host']).strip()
            _reset_reconnect_backoff()

            if link == 'wireless':
                _close_serial()
                success, err = _open_hub()
                if not success:
                    _note_hub_connect_failed()
                    print(f"Hub connect failed: {err}")
                else:
                    print("Acking hub connect")
                _ack_link(client_socket, success, None if success else err)
                return True

            _close_hub()
            success = reconnect_serial(client_socket)
            if success:
                print("Acking success")
                _ack_link(client_socket, True)
            return True
            
        elif cmd.get('type') == 'get_status':
            hub = _current_hub()
            if SERIAL_CONFIG.get('link') == 'wireless':
                connected = hub is not None and hub.connected
            else:
                connected = serial_conn is not None and serial_conn.is_open
            response = {
                'type': 'status_response',
                'connected': connected,
                'config': _public_serial_config(),
            }
            client_socket.sendall((json.dumps(response) + '\n').encode('utf-8'))
            return True
            
        return False  # Not a command
        
    except json.JSONDecodeError:
        # Not JSON, so not a command
        return False
    except Exception as e:
        print(f"Error processing command: {e}")
        return False

def _notify_serial_reopened(client):
    """Tell the connected daemon that we just (re)opened the USB serial port.

    This is the missing link behind the "show loads but never fires after a
    hot-replug / sleep-resume" bug: when the dongle reboots (physical replug,
    WDT soft-reset, or the zombie-handle watchdog below) we transparently
    reopen the serial handle here WITHOUT the daemon's TCP session ever
    dropping. The daemon therefore never re-runs `msync` / receiver
    registration, so the rebooted dongle's clock stays boot-relative and
    autonomous receiver firing silently never triggers.

    Emitting an explicit event lets the daemon self-heal (re-msync + re-poll
    receivers) on every reopen, not just on a full TCP reconnect. The leading
    newline guards against splicing onto a partial dongle line left in the
    daemon's receive buffer when the old handle died mid-frame.
    """
    if not client:
        return
    try:
        target = SERIAL_CONFIG.get('port')
        if SERIAL_CONFIG.get('link') == 'wireless':
            target = SERIAL_CONFIG.get('host') or DEFAULT_HUB_HOST
        msg = {'type': 'serial_event', 'event': 'reopened',
               'port': target, 'link': SERIAL_CONFIG.get('link') or 'usb'}
        client.sendall(('\n' + json.dumps(msg) + '\n').encode('utf-8'))
    except Exception as e:
        print(f"_notify_serial_reopened: could not notify client: {e}")


def serial_to_tcp(client, stop):
    """Forward data from serial to TCP client.

    NOTE: We deliberately read only what's already in pyserial's input buffer
    (`in_waiting`) instead of `serial_conn.read(N)` with a long timeout.

    pyserial's `read(N)` on POSIX loops on `select+os.read` until either N
    bytes accumulate or the configured `serial_conn.timeout` expires. With
    `timeout=1` and small messages (e.g. an 80-byte OTA ack), a single
    `read(8192)` will hold the lock for nearly a full second waiting for the
    buffer to fill. While we hold `serial_lock`, `tcp_to_serial` cannot
    write the next outbound command -- that turned the OTA chunk loop into
    a ~2 Hz round-trip.

    By polling `in_waiting` we hold the lock for microseconds per iteration,
    which lets the OTA path (and high-rate command bursts in general) run
    at the dongle's actual radio cadence.
    """
    global serial_conn
    POLL_INTERVAL_S = 0.001   # 1ms idle poll -- plenty fast for full-speed USB CDC
    empty_polls = 0
    last_disconnect_log = 0.0
    # Monotonic timestamp of the last byte we actually read from serial.
    # Drives the stale-handle watchdog (see SERIAL_SILENCE_TIMEOUT_S). Reset
    # whenever we (re)open the port or park for flashing so a fresh handle
    # gets a full silence window before we suspect it.
    last_rx = time.monotonic()
    hub_stats = {'last_rx': last_rx, 'last_log': 0.0}
    try:
        while not stop.is_set():
            _tx_drops.flush(client)
            if SERIAL_CONFIG.get('link') == 'wireless':
                # Hub traffic does not use the USB port, so a dongle
                # esptool session (`flashing`) must not park this path.
                if not _service_hub_reader(client, hub_stats):
                    return
                continue
            if flashing:
                # The flasher service has the port. Park here cheaply --
                # no auto-reopen attempts, no reads. We come back to
                # life once `flashing` clears.
                time.sleep(0.1)
                last_rx = time.monotonic()
                continue
            if not (serial_conn and serial_conn.is_open):
                # Try to auto-reopen instead of just waiting passively
                # for a config_serial command to revive us. The dongle
                # may have rebooted (WDT, panic, operator replug) and
                # we want to be back online as soon as it re-enumerates.
                if _try_auto_reopen():
                    _notify_serial_reopened(client)
                last_rx = time.monotonic()
                time.sleep(0.05)
                continue

            data = b''
            try:
                with serial_lock:
                    if not (serial_conn and serial_conn.is_open):
                        continue
                    n = serial_conn.in_waiting
                    if n > 0:
                        data = serial_conn.read(n)
            except (OSError, serial.SerialException) as e:
                # Disconnected mid-read. Drop the dead handle, kick off
                # the auto-reconnect path. Only the log line is throttled:
                # the recovery must run on EVERY read error, otherwise a
                # second error inside 2s fell through and re-forwarded the
                # previous iteration's bytes while spinning on the dead
                # handle.
                now = time.monotonic()
                if now - last_disconnect_log > 2.0:
                    print(f"serial_to_tcp: read error ({e}); "
                          f"will auto-reconnect")
                    last_disconnect_log = now
                with serial_lock:
                    if serial_conn:
                        try:
                            serial_conn.close()
                        except Exception:
                            pass
                        serial_conn = None
                if _try_auto_reopen():
                    _notify_serial_reopened(client)
                last_rx = time.monotonic()
                time.sleep(0.05)
                continue

            if data:
                empty_polls = 0
                last_rx = time.monotonic()
                try:
                    client.sendall(data)
                except OSError as e:
                    print(f"serial_to_tcp: client gone: {e}")
                    return
            else:
                # No bytes this poll. A handle that's been open but silent
                # for too long is a zombie (Windows sleep/resume): force a
                # close + reopen so we recover without a physical replug.
                if time.monotonic() - last_rx > SERIAL_SILENCE_TIMEOUT_S:
                    now = time.monotonic()
                    if now - last_disconnect_log > 2.0:
                        print(f"serial_to_tcp: no serial traffic for "
                              f"{SERIAL_SILENCE_TIMEOUT_S:.0f}s though the port "
                              f"reports open; forcing reconnect (stale handle?)")
                        last_disconnect_log = now
                    with serial_lock:
                        if serial_conn:
                            try:
                                serial_conn.close()
                            except Exception:
                                pass
                            serial_conn = None
                    if _try_auto_reopen():
                        _notify_serial_reopened(client)
                    last_rx = time.monotonic()
                    continue
                empty_polls += 1
                if sys.platform == "win32" and empty_polls < 50:
                    # The desktop's Python 3.11+ sleep uses a high-resolution
                    # timer on Windows. Event.wait(1 ms) can cost a full
                    # scheduler tick per USB round trip when pacing by ACK.
                    time.sleep(POLL_INTERVAL_S)
                else:
                    stop.wait(0.005 if empty_polls >= 50 else POLL_INTERVAL_S)
    except Exception as e:
        print(f"Error in serial_to_tcp: {e}")

def tcp_to_serial(client, stop):
    """Forward data from TCP client to serial, process commands"""
    global serial_conn
    
    try:
        buffer = b''
        while not stop.is_set():
            data = client.recv(2048)
            if not data:
                break  # Client disconnected

            buffer += data
            if len(buffer) > 1024 * 1024:
                raise ValueError("Bridge input exceeds the line size limit")

            # The daemon delimits EVERY line it sends (serial commands and
            # bridge control JSON alike) with '\n'. Only act on complete
            # lines: a control JSON ('config_serial', 'get_status') split
            # across two TCP segments used to fail json.loads in
            # process_command and then get forwarded to the dongle as a
            # partial garbage line (M6). Buffer until newline first.
            while b'\n' in buffer:
                line, buffer = buffer.split(b'\n', 1)
                if not line:
                    continue

                # Bridge control command? (JSON object). Try to consume it
                # locally; only fall through to serial if it's genuinely
                # not a bridge command.
                if line.lstrip().startswith(b'{'):
                    if process_command(line, client):
                        continue

                # Same bytes the USB path would write, one WebSocket
                # message per line. The hub splits on CR/LF, so the
                # newline stays off the frame.
                if SERIAL_CONFIG.get('link') == 'wireless':
                    _hub_write_line(line, client)
                    continue

                # While the flasher has the port, drop everything we'd
                # forward to serial. The daemon's OTA driver tolerates
                # silent gaps via its existing dongle-silence-abort path,
                # and the receiver-OTA driver isn't running concurrently
                # (the daemon refuses to start a dongle flash while a
                # receiver flash is mid-flight, and vice versa).
                if flashing:
                    _tx_drops.note(client, "dongle is being flashed")
                    continue

                # Re-attach the newline the dongle's line parser expects.
                out = line + b'\n'

                if serial_conn and serial_conn.is_open:
                    try:
                        with serial_lock:
                            if serial_conn and serial_conn.is_open:
                                # pySerial on Windows can return a short
                                # count on cancelled I/O without raising.
                                if serial_conn.write(out) != len(out):
                                    raise serial.SerialTimeoutException("short serial write")
                            else:
                                # Race: closed by serial_to_tcp between
                                # the outer check and lock acquisition.
                                raise serial.SerialException("closed mid-write")
                    except (OSError, serial.SerialException) as e:
                        # Dongle disappeared between checks, or stopped
                        # draining (write timeout). Drop this outbound line
                        # (host will retry the OTA chunk via timeout) and
                        # let serial_to_tcp's auto-reconnect bring the link
                        # back.
                        reason = ("dongle write timeout"
                                  if isinstance(e, serial.SerialTimeoutException)
                                  else "dongle write error")
                        _tx_drops.note(client, reason)
                        with serial_lock:
                            if serial_conn:
                                try:
                                    serial_conn.close()
                                except Exception:
                                    pass
                                serial_conn = None
                else:
                    # Can't send now -- drop the line rather than letting
                    # the buffer grow unbounded while the dongle is offline.
                    # Host-side OTA retry will resend whatever we lose.
                    _tx_drops.note(client, "dongle offline")

    except Exception as e:
        print(f"Error in tcp_to_serial: {e}")
    finally:
        stop.set()

def handle_client(client_socket):
    """Handle a client connection"""
    client_socket.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    print("Client connected")
    
    stop = threading.Event()
    # Create threads for bidirectional communication
    thread_serial_to_tcp = threading.Thread(target=serial_to_tcp, args=(client_socket, stop,))
    thread_tcp_to_serial = threading.Thread(target=tcp_to_serial, args=(client_socket, stop,))
    
    thread_serial_to_tcp.daemon = True
    thread_tcp_to_serial.daemon = True
    
    thread_serial_to_tcp.start()
    thread_tcp_to_serial.start()
    
    # Wait for client thread to finish
    thread_tcp_to_serial.join()
    stop.set()
    try:
        client_socket.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    thread_serial_to_tcp.join(timeout=2.0)
    client_socket.close()
    print("Client disconnected")

def bind_tcp_server(host=None, port=None):
    """Create and bind the daemon-facing listener, or exit the process.

    On Windows SO_REUSEADDR lets a second process bind a port another
    process is actively listening on, so a leftover bridge and a new one
    could both own :9000 and the daemon could attach to the one without the
    COM port. Use SO_EXCLUSIVEADDRUSE there; keep SO_REUSEADDR (TIME_WAIT
    rebinding only) elsewhere. A failed bind exits non-zero so the
    supervisor's backoff handles it.
    """
    host = TCP_HOST if host is None else host
    port = TCP_PORT if port is None else port
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if os.name == 'nt' and hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            server.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind((host, port))
        server.listen(1)
    except OSError as e:
        server.close()
        print(f"FATAL: cannot listen on {host}:{port} ({e}). "
              "Another bridge (or another program) already owns the port.")
        raise SystemExit(3)
    return server


def start_tcp_server(server=None):
    """Start the TCP server"""
    if server is None:
        server = bind_tcp_server()
    print(f"TCP server listening on {TCP_HOST}:{TCP_PORT}")
    
    try:
        while True:
            client_socket, addr = server.accept()
            print(f"Accepted connection from {addr}")
            client_thread = threading.Thread(target=handle_client, args=(client_socket,))
            client_thread.daemon = True
            client_thread.start()
    except KeyboardInterrupt:
        print("Shutting down server")
    finally:
        server.close()
        if serial_conn:
            serial_conn.close()
        _close_hub()


# ---------------------------------------------------------------------------
# Flash server hooks
# ---------------------------------------------------------------------------
#
# These three functions form the contract between the bridge (which
# owns the dongle's USB-CDC port) and the flash server (which needs to
# borrow that port for esptool).
#
# pause: close the serial fd and tell the forwarder threads to stop
#        trying to reopen it. Until resume() is called, the bridge is
#        a no-op for both directions.
# resume: clear the flag. The forwarder threads' existing
#         _try_auto_reopen path will reattach within a few hundred ms,
#         picking up the dongle on whatever /dev/ttyACMx it re-enumerated
#         to (the udev symlink /dev/byh_dongle stays put).
# current_port: what port the flasher should hand to esptool. We
#         deliberately read SERIAL_CONFIG['port'] each time -- if the
#         operator changed the port via /api/system/serial_config we
#         want the new value, not a stale snapshot.

def flash_pause_serial():
    """Release the serial port for esptool."""
    global serial_conn, flashing
    flashing = True
    with serial_lock:
        if serial_conn:
            try:
                serial_conn.close()
            except Exception as e:
                print(f"flash_pause_serial: close raised {e}")
            serial_conn = None
    print("[bridge] paused serial forwarders for dongle flash")


def flash_resume_serial():
    """Hand the port back to the bridge."""
    global flashing
    flashing = False
    print("[bridge] resumed serial forwarders post-flash")
    # Don't proactively re-open here: serial_to_tcp's _try_auto_reopen
    # loop is already calling us within 100ms, and the dongle may not
    # be back on the USB bus yet (it takes ~1-3s to re-enumerate after
    # esptool's hard reset). The auto-reconnect path handles that
    # waiting cleanly.


def flash_current_port() -> str:
    return SERIAL_CONFIG.get('port') or ''


def reserve_receiver(reserved: bool) -> None:
    global receiver_flashing
    with serial_lock:
        receiver_flashing = reserved


def flash_set_port(port: str) -> None:
    """Update the bridge's target serial port.

    The flasher calls this when it follows the dongle to a re-enumerated
    port so the post-flash auto-reconnect targets the right device. We
    only update the config; the forwarder threads' _try_auto_reopen loop
    picks it up on its next iteration.
    """
    if port and port != SERIAL_CONFIG.get('port'):
        print(f"[bridge] flasher set serial port to {port}")
        SERIAL_CONFIG['port'] = port


if __name__ == '__main__':
    # Claim the daemon port FIRST: a duplicate bridge must exit before it
    # opens (and steals) the dongle's serial port.
    _server = bind_tcp_server()

    # Establish the configured dongle link before accepting daemon
    # clients, so the first config_serial isn't racing a doomed open
    # of the other transport.
    if SERIAL_CONFIG.get('link') == 'wireless':
        ok, err = _open_hub()
        if not ok:
            print(f"Hub not reachable at startup: {err}")
    else:
        reconnect_serial(False)

    # Start the flasher HTTP server. Imported here (not at module top)
    # to keep the bridge's startup path lightweight: a missing/broken
    # dongle_flasher import shouldn't keep the regular forwarder from
    # coming up.
    try:
        from flash_server import BridgeIO, start_flash_server
        bridge_io = BridgeIO(
            pause_serial=flash_pause_serial,
            resume_serial=flash_resume_serial,
            current_port=flash_current_port,
            set_port=flash_set_port,
            receiver_base_port=lambda: "" if SERIAL_CONFIG["link"] == "wireless" else flash_current_port(),
            reserve_receiver=reserve_receiver,
            current_hub=lambda: _current_hub() if SERIAL_CONFIG["link"] == "wireless" else None,
        )
        start_flash_server(bridge_io)
    except Exception as e:
        print(f"WARN: flash server failed to start: {e}")
        print("WARN: dongle UI updates will be unavailable; "
              "the forwarder is still up.")

    # Start TCP server
    start_tcp_server(_server)
