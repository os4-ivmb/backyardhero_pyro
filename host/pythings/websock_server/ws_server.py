import asyncio
import os
import socket
import errno
import tempfile
import traceback
import websockets
from http import HTTPStatus
import json
import time
import hashlib
import zlib
import psutil
from datetime import datetime

from enum import Enum

# Base dirs are env-overridable (see pc_daemon.py for the rationale); the
# defaults reproduce the original container paths so Docker/Pi are unchanged.
_DATA_DIR = os.environ.get("BYH_DATA_DIR", "/data")
_RUN_DIR = os.environ.get("BYH_RUN_DIR", "/tmp")

LED_FILE_PATH = os.path.join(_DATA_DIR, "webactstate")
STATE_FILE_PATH = os.path.join(_DATA_DIR, "state")
CURSOR_FILE_PATH = os.path.join(_RUN_DIR, "fw_cursor")
FIRING_FILE_PATH = os.path.join(_RUN_DIR, "fw_firing")
ERR_LOG_PATH = os.path.join(_DATA_DIR, "log", "daemon.err")

# Unix datagram socket path the daemon publishes state snapshots to. We
# bind it; the daemon does fire-and-forget sendto(). Lets us push state
# to clients with sub-millisecond latency from "daemon mutated state" to
# "browser sees the new value" -- much faster than the previous
# polling-on-a-500ms-sleep loop.
STATE_SOCKET_PATH = os.path.join(_RUN_DIR, "byh_state.sock")
STATE_UDP_PORT = int(os.environ.get("BYH_STATE_UDP_PORT", "8091"))
# Address the WebSocket listens on. Docker/Pi serve phones and tablets on the
# LAN, so the default stays the wildcard; the desktop bundle sets 127.0.0.1
# (its UI is only ever loaded from loopback), which avoids the Windows /
# macOS firewall prompt for the bundled python.
WS_BIND = os.environ.get("BYH_WS_BIND", "0.0.0.0")
# Windows state datagrams (UDP) whose first byte is this marker carry a
# zlib-compressed snapshot; a plain snapshot starts with "{".
STATE_ZLIB_MARKER = 0x01
CLIENT_COUNT = 0

# Prime psutil.cpu_percent so subsequent non-blocking calls return a real
# delta-since-last-call instead of 0.0. Without this we'd either have to
# block (interval=1) every read or always get 0 on the first call.
psutil.cpu_percent(interval=None)


class WEB_ACT_STATE(Enum):
    OFF = 0
    RUNNING = 1
    DISCONNECTED = 2
    CRASHED = 3


def _replace_with_retry(src, dst, attempts=5, delay_s=0.01):
    """os.replace with a short retry: on Windows it raises PermissionError
    while another process (the daemon, antivirus) has `dst` open."""
    for attempt in range(attempts):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if attempt == attempts - 1:
                raise
            time.sleep(delay_s)


def updateWebLEDState(value):
    temporary = None
    try:
        fd, temporary = tempfile.mkstemp(prefix=".webact.", suffix=".tmp", dir=_DATA_DIR)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(str(value))
        _replace_with_retry(temporary, LED_FILE_PATH)
    except OSError as exc:
        print(f"Cannot update web activity: {exc}")
    finally:
        if temporary is not None and os.path.exists(temporary):
            try:
                os.unlink(temporary)
            except OSError:
                pass


DAEMON_INAC_SECONDS = 10
# How often to force a full payload even if nothing changed, so a freshly
# (re)connected client picks up state without waiting for a real change.
HEARTBEAT_FORCE_SECONDS = 3
# Cap how often we re-render and ship the full payload, even when state
# changes faster than this. 30 Hz is generous for an operations console
# and keeps a chatty daemon (or a pathological inotify storm) from
# saturating the WS.
MIN_SEND_INTERVAL_S = 1.0 / 30.0


def get_system_usage():
    # Non-blocking sample: returns the % CPU used since the previous call.
    # The first call after import is primed above so we always have a baseline.
    cpu_percent = psutil.cpu_percent(interval=None)

    # Memory usage
    memory = psutil.virtual_memory()
    total_memory = memory.total / (1024 ** 2)  # Convert bytes to MB
    available_memory = memory.available / (1024 ** 2)  # Convert bytes to MB
    used_memory = memory.used / (1024 ** 2)  # Convert bytes to MB
    memory_percent = memory.percent

    return {
        "cpu_percent": cpu_percent,
        "total_memory_mb": total_memory,
        "available_memory_mb": available_memory,
        "used_memory_mb": used_memory,
        "memory_percent": memory_percent,
    }

def get_cpu_temperature():
    try:
        # Open the thermal zone file to read CPU temperature
        with open("/sys/class/thermal/thermal_zone0/temp", "r") as file:
            temp_c = int(file.read().strip()) / 1000.0  # Convert from millidegrees to Celsius
            temp_f = (temp_c * 9/5) + 32  # Convert Celsius to Fahrenheit
            return round(temp_f)
    except FileNotFoundError:
        return 0

def get_last_n_lines(file_path, n, chunk_size=4096):
    """Efficiently read the last n lines of a file by walking backwards in
    chunks rather than one byte at a time. The previous implementation
    issued one read() per byte which becomes O(filesize) syscalls per WS
    tick once the error log grows.
    """
    try:
        n = max(0, int(n))
        if n == 0:
            return []
        with open(file_path, "rb") as f:
            f.seek(0, os.SEEK_END)
            end = f.tell()
            if end == 0:
                return []
            buffer = bytearray()
            pos = end
            # Stop once we have at least n+1 newlines (so we can confidently
            # drop a possibly-partial first line) or once we hit the file
            # start.
            while pos > 0 and buffer.count(b"\n") <= n:
                read_size = min(chunk_size, pos)
                pos -= read_size
                f.seek(pos)
                chunk = f.read(read_size)
                buffer[:0] = chunk  # prepend
            text = buffer.decode("utf-8", errors="replace")
            lines = text.splitlines()
            return lines[-n:] if len(lines) > n else lines
    except Exception as e:
        return {"err": str(e)}

def _augment_fw_state(fw_state):
    """Tag in `daemon_active` based on the file's daemon_lup timestamp.

    Shared between the unix-socket fast path and the file fallback so
    both paths produce identical envelopes.
    """
    if not fw_state:
        return fw_state
    try:
        fw_state["daemon_active"] = not (
            datetime.now().timestamp() - (int(fw_state["daemon_lup"]) / 1000)
            > DAEMON_INAC_SECONDS
        )
    except Exception:
        fw_state["daemon_active"] = False
    return fw_state


def _read_fw_state_from_file():
    """Fallback path used when no unix-socket snapshot has arrived yet
    (e.g. WS server started before the daemon, or the daemon hasn't
    published since this client connected).
    """
    try:
        if not os.path.exists(STATE_FILE_PATH):
            return {}
        with open(STATE_FILE_PATH, "r", encoding="utf-8") as state_file:
            return _augment_fw_state(json.loads(state_file.read().strip()))
    except Exception:
        return {}


# Module-global "latest snapshot from the daemon" cache. Populated by the
# state-socket consumer task; read by every connected WS client. Keeping
# this at module scope lets the consumer parse the JSON exactly once per
# daemon publish, then fan it out to N clients without per-client work.
LATEST_FW_STATE = {}
LATEST_FW_STATE_TS = 0.0
# A signal every WS client coroutine waits on so they wake immediately on
# new state instead of polling a deadline. asyncio.Event would only allow
# one wake-and-clear cycle to be observed cleanly across many waiters; we
# use a small "version counter + Condition" pattern instead.
STATE_VERSION = 0
STATE_COND = None  # populated in main() once the loop is running


_LAST_CURSOR = None


def _gather_aux_blocking():
    """Read the small auxiliary inputs that aren't carried on the
    unix-socket fast path: timeline cursor, last-fired marker, daemon
    error log tail, system stats. Synchronous so it lives in
    asyncio.to_thread.
    """
    aux = {
        "fw_cursor": None,
        "fw_firing": None,
        "fw_system": {},
        "fw_error": [],
        "fw_d_error": [],
    }

    aux["fw_system"]["temp"] = get_cpu_temperature()
    aux["fw_system"]["usage"] = get_system_usage()

    global _LAST_CURSOR
    try:
        if os.path.exists(CURSOR_FILE_PATH):
            with open(CURSOR_FILE_PATH, "r", encoding="utf-8") as cursor_file:
                aux["fw_cursor"] = float(cursor_file.read().strip())
            _LAST_CURSOR = aux["fw_cursor"]
        else:
            aux["fw_cursor"] = -1
            _LAST_CURSOR = None
    except Exception:
        # A read that races the daemon's replace (Windows: file briefly
        # locked) keeps the previous value rather than flashing an error.
        aux["fw_cursor"] = _LAST_CURSOR if _LAST_CURSOR is not None else -2

    try:
        if os.path.exists(FIRING_FILE_PATH):
            with open(FIRING_FILE_PATH, "r", encoding="utf-8") as firing_file:
                aux["fw_firing"] = json.loads(firing_file.read().strip())
        else:
            aux["fw_firing"] = {}
    except Exception as e:
        aux["fw_firing"] = {"err": str(e)}

    try:
        if os.path.exists(ERR_LOG_PATH):
            tail = get_last_n_lines(ERR_LOG_PATH, 5)
            aux["fw_d_error"] = tail if isinstance(tail, list) else []
        else:
            aux["fw_d_error"] = []
    except Exception as e:
        aux["fw_error"] = {"err": str(e)}

    return aux


async def _bind_state_socket():
    """Bind the unix datagram socket the daemon publishes to.

    Removes any stale socket file from a previous crash; if binding still
    fails we fall back to the file-watcher path (the daemon's
    update_state_file write still happens, so we never go blind).
    """
    if not (os.name != "nt" and hasattr(socket, "AF_UNIX")):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.setblocking(False)
            # Two snapshots queued back to back must both fit.
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
            except OSError:
                pass
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            sock.bind(("127.0.0.1", STATE_UDP_PORT))
        except OSError as e:
            # Close it: _supervise retries, and an unclosed socket per retry
            # leaked a handle every second while the port was taken.
            sock.close()
            print(f"State UDP bind on 127.0.0.1:{STATE_UDP_PORT} failed (file fallback in use): {e}")
            return None
        return sock
    os.makedirs(_RUN_DIR, exist_ok=True)
    try:
        if os.path.exists(STATE_SOCKET_PATH):
            os.unlink(STATE_SOCKET_PATH)
    except OSError:
        pass

    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        sock.setblocking(False)
        # Generous receive buffer so a daemon burst doesn't drop packets.
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
        except OSError:
            pass
        sock.bind(STATE_SOCKET_PATH)
        # World-writable so the daemon (which may run under a different
        # uid in some deployments) can sendto() us. Inside our single
        # docker container today this is moot, but it's the right default.
        try:
            os.chmod(STATE_SOCKET_PATH, 0o666)
        except OSError:
            pass
        return sock
    except Exception as e:
        print(f"State socket bind failed (will rely on file fallback): {e}")
        return None


def _ingest_state_datagram(data):
    """Synchronous helper that parses one daemon-published snapshot and
    bumps STATE_VERSION. Pulled out so the add_reader callback (which
    runs on the loop thread, not in a coroutine) can call it directly.
    """
    global LATEST_FW_STATE, LATEST_FW_STATE_TS, STATE_VERSION
    try:
        if data[:1] == bytes([STATE_ZLIB_MARKER]):
            data = zlib.decompress(data[1:])
        fw_state = json.loads(data.decode("utf-8"))
        if not isinstance(fw_state, dict):
            raise ValueError("State must be an object")
    except Exception as e:
        print(f"state datagram json error: {e}")
        return
    LATEST_FW_STATE = _augment_fw_state(fw_state)
    LATEST_FW_STATE_TS = time.time()
    STATE_VERSION += 1


async def state_socket_consumer():
    """Drain the unix datagram socket and notify STATE_COND waiters.

    Each datagram is exactly one JSON snapshot of fw_state (the same
    bytes the daemon's update_state_file writes to /data/state). We
    parse once and stash in LATEST_FW_STATE so every connected WS
    client sees the same object without re-parsing.

    Uses loop.add_reader rather than the higher-level
    create_datagram_endpoint because AF_UNIX SOCK_DGRAM support in the
    transport layer is uneven across Python versions; add_reader is
    universally available.
    """
    sock = await _bind_state_socket()
    if sock is None:
        # No socket -> rely entirely on the file watcher.
        raise RuntimeError("State socket unavailable")

    loop = asyncio.get_running_loop()

    async def _notify():
        async with STATE_COND:
            STATE_COND.notify_all()

    def on_readable():
        # Coalesce a burst of datagrams: drain everything currently
        # queued and publish only the most recent. This is what gives
        # us "one notify per dongle ack burst" rather than 16.
        latest = None
        while True:
            try:
                data, _addr = sock.recvfrom(1 << 20)
            except (BlockingIOError, InterruptedError):
                break
            except OSError as e:
                if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    break
                print(f"state_socket_consumer recv error: {e}")
                return
            latest = data
        if latest is None:
            return
        _ingest_state_datagram(latest)
        # add_reader's callback runs synchronously on the loop thread,
        # so we can't `await` here. Schedule the notify_all in a task.
        asyncio.create_task(_notify())

    if not (os.name != "nt" and hasattr(socket, "AF_UNIX")):
        class StateProtocol(asyncio.DatagramProtocol):
            def datagram_received(self, data, _addr):
                _ingest_state_datagram(data)
                asyncio.create_task(_notify())
        transport, _ = await loop.create_datagram_endpoint(StateProtocol, sock=sock)
        try:
            await asyncio.Future()
        finally:
            transport.close()
        return
    loop.add_reader(sock.fileno(), on_readable)
    try:
        # Park forever -- the add_reader callback does all the work.
        # We just hold the socket alive and clean it up on cancel.
        while True:
            await asyncio.sleep(3600)
    except asyncio.CancelledError:
        raise
    finally:
        try:
            loop.remove_reader(sock.fileno())
        except Exception:
            pass
        try:
            sock.close()
        except Exception:
            pass
        try:
            if os.path.exists(STATE_SOCKET_PATH):
                os.unlink(STATE_SOCKET_PATH)
        except Exception:
            pass


async def _publish_new_state(fw_state):
    """Adopt a fresh fw_state snapshot and notify all WS clients."""
    global LATEST_FW_STATE, LATEST_FW_STATE_TS, STATE_VERSION
    if not fw_state:
        return
    if (LATEST_FW_STATE and fw_state.get("daemon_lup", 0) <= LATEST_FW_STATE.get("daemon_lup", 0)
            and time.time() - LATEST_FW_STATE_TS <= 3.0):
        return
    LATEST_FW_STATE = fw_state
    LATEST_FW_STATE_TS = time.time()
    STATE_VERSION += 1
    async with STATE_COND:
        STATE_COND.notify_all()


async def state_file_watcher():
    """Inotify-driven fallback for when the daemon publishes via file
    only (older daemon, socket bind failed, etc.). Uses watchfiles which
    sits on inotify (Linux) / FSEvents (macOS) -- sub-5ms reaction to
    os.replace().
    """
    # Initial population: read the file once at startup so a freshly
    # connected client doesn't have to wait for the daemon's next write.
    await _publish_new_state(_read_fw_state_from_file())

    try:
        from watchfiles import awatch
    except ImportError:
        # Library missing -- degrade to a slow poll so we still serve
        # clients, just at higher latency. (The unix-socket fast path
        # may already be feeding us real-time updates regardless.)
        print("watchfiles not installed; falling back to 500ms polling")
        while True:
            await asyncio.sleep(0.5)
            await _publish_new_state(_read_fw_state_from_file())
        return

    # Watch the dir (not the file) so the daemon's atomic rename pattern
    # doesn't make the watch go stale. debounce=10ms folds a
    # mkstemp+rename pair into one wake-up.
    state_dir = os.path.dirname(STATE_FILE_PATH) or "."
    os.makedirs(state_dir, exist_ok=True)
    async for _changes in awatch(state_dir, debounce=10, recursive=False,
                                watch_filter=lambda _change, path: path == STATE_FILE_PATH):
        await _publish_new_state(_read_fw_state_from_file())


async def aux_watcher():
    """Inotify watch for /tmp/fw_cursor and /tmp/fw_firing, the auxiliary
    files the daemon updates during show playback. Notifying STATE_COND
    on changes triggers an immediate WS push that includes the fresh
    cursor / firing values along with the latest fw_state.
    """
    global STATE_VERSION
    try:
        from watchfiles import awatch
    except ImportError:
        return

    os.makedirs(_RUN_DIR, exist_ok=True)
    aux_paths = {CURSOR_FILE_PATH, FIRING_FILE_PATH}

    def _aux_filter(_change, path):
        return path in aux_paths

    # M5: watch /tmp NON-recursively + filtered to just the two aux files.
    # The old recursive watch woke on every /tmp/d_cmd/*.json command-file
    # churn (a subdirectory), i.e. on every UI command -- pure wasted CPU.
    # recursive=False drops the subdirectory churn; the filter narrows the
    # remaining direct-child events to the cursor/firing files. We still
    # watch the directory (not the files directly) so the daemon's atomic
    # write/rename survives and a not-yet-created file isn't a startup error.
    async for _changes in awatch(
        _RUN_DIR, debounce=10, recursive=False, watch_filter=_aux_filter
    ):
        STATE_VERSION += 1
        async with STATE_COND:
            STATE_COND.notify_all()


# Keys that change on every daemon snapshot or every sample without the
# operator-visible state changing. They are left out of the change signature
# (T19) and carried by the heartbeat instead.
_VOLATILE_FW_STATE_KEYS = ("daemon_lup", "daemon_active", "threads")


def _stable_signature(fw_state_live, aux):
    """Hash of the content that matters for a full resend: fw_state minus
    its per-snapshot timestamp / liveness flag, plus the cursor, firing and
    error inputs. fw_system (CPU, memory, temperature) is excluded; it
    changes on every sample and rides on the heartbeat."""
    snapshot = {
        "fw_state": {k: v for k, v in (fw_state_live or {}).items()
                     if k not in _VOLATILE_FW_STATE_KEYS},
        "fw_cursor": aux.get("fw_cursor"),
        "fw_firing": aux.get("fw_firing"),
        "fw_error": aux.get("fw_error"),
        "fw_d_error": aux.get("fw_d_error"),
    }
    encoded = json.dumps(snapshot, default=str).encode("utf-8")
    return hashlib.blake2b(encoded, digest_size=16).hexdigest()


_RECEIVER_CONFIG_CACHE = (None, None, None)
# What the receivers report themselves. The UI store joins the same fields.
_LIVE_FIELDS = ("status", "drift", "dmx")


def _split_receivers(fw_state):
    """Split fw_state.receivers into static config (label, type, cue lists,
    metadata: changes only when the operator edits receivers) and live
    status (`status`, `drift`, `dmx`). T20: the config is sent once per change as
    a separate `_rcfg` message; the regular payload carries only the live
    part plus `receivers_rev`, and the UI store joins them back so every
    component still reads receivers[ident].cues / .label / .status."""
    global _RECEIVER_CONFIG_CACHE
    receivers = (fw_state or {}).get("receivers")
    if not isinstance(receivers, dict):
        return None, None, None
    config, live = {}, {}
    for ident, rcv in receivers.items():
        if not isinstance(rcv, dict):
            continue
        config[ident] = {k: v for k, v in rcv.items() if k not in _LIVE_FIELDS}
        live[ident] = {k: rcv[k] for k in _LIVE_FIELDS if k in rcv}
    # Keep an independent copy so an in-place edit also invalidates the cache.
    if config != _RECEIVER_CONFIG_CACHE[2]:
        config_json = json.dumps(config, sort_keys=True, default=str)
        rev = hashlib.sha1(config_json.encode("utf-8")).hexdigest()[:16]
        _RECEIVER_CONFIG_CACHE = (config_json, rev, json.loads(config_json))
    rev = _RECEIVER_CONFIG_CACHE[1]
    return config, live, rev


# T19: encode once per state version, not once per client per update.
# (key, signature, payload bytes, receivers rev, rcfg bytes, aux)
_ENCODED = None


async def _encoded_state():
    """Return the current (signature, payload_bytes, rev, rcfg_bytes, aux),
    built at most once per (state version, aux sample) for all clients."""
    global _ENCODED
    aux = await _get_aux_shared()
    fw_state = _augment_fw_state(dict(LATEST_FW_STATE)) if LATEST_FW_STATE else _read_fw_state_from_file()
    key = (STATE_VERSION, AUX_CACHE_TS, fw_state.get("daemon_active"))
    if _ENCODED is not None and _ENCODED[0] == key:
        return _ENCODED[1:]
    config, live, rev = _split_receivers(fw_state)
    if live is not None:
        fw_state = dict(fw_state)
        fw_state["receivers"] = live
        fw_state["receivers_rev"] = rev
        rcfg_bytes = '{"_rcfg":' + _RECEIVER_CONFIG_CACHE[0] + ',"rev":' + json.dumps(rev) + '}'
    else:
        rcfg_bytes = None
    payload = dict(aux)
    payload["fw_state"] = fw_state
    payload["fw_last_update"] = int(time.time() * 1000)
    sig = _stable_signature(fw_state, aux)
    _ENCODED = (key, sig, json.dumps(payload), rev, rcfg_bytes, aux)
    return _ENCODED[1:]


def _heartbeat_bytes(aux):
    """Small keep-alive. Carries the fields left out of the signature so
    the UI's daemon-liveness and system-stats indicators stay current."""
    fw_state = _augment_fw_state(dict(LATEST_FW_STATE)) if LATEST_FW_STATE else {}
    return json.dumps({
        "_hb": True,
        "fw_last_update": int(time.time() * 1000),
        "daemon_active": fw_state.get("daemon_active", False),
        "daemon_lup": fw_state.get("daemon_lup"),
        "fw_system": aux.get("fw_system"),
    })


# M5: cross-client cache for the auxiliary inputs (CPU temp, error-log
# tail, cursor/firing, system usage). _gather_aux_blocking does several
# file reads + psutil sampling; with N WS clients each ticking at up to
# 30Hz the old per-client-per-tick call multiplied that IO by N. We cache
# the result for a short TTL and serve all clients from it, so the cost is
# bounded to ~1 gather per AUX_CACHE_TTL_S regardless of client count.
# (Bonus: psutil.cpu_percent now samples on a single cadence instead of
# resetting its delta baseline on every concurrent caller.)
AUX_CACHE = None
AUX_CACHE_TS = 0.0
AUX_CACHE_LOCK = None  # asyncio.Lock, created in main()
AUX_CACHE_TTL_S = 0.2


async def _get_aux_shared():
    global AUX_CACHE, AUX_CACHE_TS
    now = time.monotonic()
    if AUX_CACHE is not None and (now - AUX_CACHE_TS) < AUX_CACHE_TTL_S:
        return AUX_CACHE
    # Serialize concurrent refreshes so a burst of clients triggers one
    # gather, not N. No lock yet (pre-main) -> just gather directly.
    if AUX_CACHE_LOCK is None:
        aux = await asyncio.to_thread(_gather_aux_blocking)
        AUX_CACHE = aux
        AUX_CACHE_TS = time.monotonic()
        return aux
    async with AUX_CACHE_LOCK:
        now = time.monotonic()
        if AUX_CACHE is not None and (now - AUX_CACHE_TS) < AUX_CACHE_TTL_S:
            return AUX_CACHE
        aux = await asyncio.to_thread(_gather_aux_blocking)
        AUX_CACHE = aux
        AUX_CACHE_TS = time.monotonic()
        return aux


async def file_update_server(websocket):
    """
    Per-client task: send a fresh payload whenever STATE_COND fires (i.e.
    new daemon snapshot or new cursor/firing tick). Sends a full payload at
    least every HEARTBEAT_FORCE_SECONDS so a just-connected client sees
    state even during a quiet period, and a small heartbeat otherwise. Also
    rate-limits sends to MIN_SEND_INTERVAL_S so a chatty daemon can't drown
    the WS pipe. Payloads are encoded once and shared by every client.
    """
    global CLIENT_COUNT
    CLIENT_COUNT += 1
    updateWebLEDState(WEB_ACT_STATE.RUNNING.value)
    last_signature = None
    last_full_send_ts = 0.0
    last_seen_version = -1
    sent_rev = None

    async def send_rcfg_if_needed(rev, rcfg_bytes):
        nonlocal sent_rev
        if rcfg_bytes is not None and rev != sent_rev:
            await websocket.send(rcfg_bytes)
            sent_rev = rev

    try:
        # Send an initial snapshot immediately so the UI doesn't have to
        # wait for a state mutation to render. Receiver config first, so
        # the store can join it into the first payload.
        sig, data, rev, rcfg_bytes, _aux = await _encoded_state()
        initial_version = _ENCODED[0][0]
        await send_rcfg_if_needed(rev, rcfg_bytes)
        last_signature = sig
        last_full_send_ts = time.monotonic()
        last_seen_version = initial_version
        await websocket.send(data)

        while True:
            # Wake on either a state-version bump or a heartbeat timeout.
            # Use wait_for with the heartbeat as an upper bound rather
            # than a fixed sleep -- otherwise a hot daemon would still
            # send at heartbeat cadence at minimum.
            try:
                async with STATE_COND:
                    if STATE_VERSION == last_seen_version:
                        await asyncio.wait_for(
                            STATE_COND.wait(),
                            timeout=HEARTBEAT_FORCE_SECONDS,
                        )
            except asyncio.TimeoutError:
                pass

            # Rate-limit to MIN_SEND_INTERVAL_S so a daemon publishing at
            # > 30 Hz can't melt the WS frame budget.
            since_last = time.monotonic() - last_full_send_ts
            if since_last < MIN_SEND_INTERVAL_S:
                await asyncio.sleep(MIN_SEND_INTERVAL_S - since_last)

            last_seen_version = STATE_VERSION
            sig, data, rev, rcfg_bytes, aux = await _encoded_state()
            now = time.monotonic()
            unchanged = (sig == last_signature)
            within_force_window = (now - last_full_send_ts) < HEARTBEAT_FORCE_SECONDS

            await send_rcfg_if_needed(rev, rcfg_bytes)
            if unchanged and within_force_window:
                # No meaningful change; send a tiny heartbeat so the
                # client knows we're still here.
                await websocket.send(_heartbeat_bytes(aux))
            else:
                last_signature = sig
                last_full_send_ts = now
                await websocket.send(data)
    except websockets.exceptions.ConnectionClosed:
        print("Client disconnected")
    except Exception as e:
        print(f"Error: {e}")
    finally:
        CLIENT_COUNT -= 1
        updateWebLEDState(WEB_ACT_STATE.RUNNING.value if CLIENT_COUNT else WEB_ACT_STATE.DISCONNECTED.value)


# Retry delays for a pump that keeps failing (e.g. its port is taken).
SUPERVISE_BACKOFF_S = (1, 1, 5, 5, 30)


async def _supervise(name, factory):
    failures = 0
    last_error = None
    while True:
        started = time.monotonic()
        try:
            await factory()
            print(f"State pump {name} returned; restarting")
        except asyncio.CancelledError:
            raise
        except Exception as e:
            # Full traceback once per distinct error, then one short line.
            sig = f"{type(e).__name__}: {e}"
            if sig != last_error:
                traceback.print_exc()
                last_error = sig
            elif failures in (5, 50) or failures % 500 == 0:
                print(f"State pump {name} still failing ({failures}x): {sig}")
        if time.monotonic() - started > 60:
            failures = 0
        delay = SUPERVISE_BACKOFF_S[min(failures, len(SUPERVISE_BACKOFF_S) - 1)]
        failures += 1
        await asyncio.sleep(delay)


HEALTH_PATH = "/healthz"


def _health_check(connection, request):
    """Answer GET /healthz with 200 instead of a WebSocket handshake, so the
    desktop app's liveness probe doesn't log a failed handshake each time."""
    if request.path == HEALTH_PATH:
        state = _augment_fw_state(dict(LATEST_FW_STATE))
        return connection.respond(HTTPStatus.OK, json.dumps({
            "websocket": "ok", "daemon_active": bool(state.get("daemon_active")),
            "source_timestamp": state.get("daemon_lup"),
        }))
    return None


async def main():
    """Start the WebSocket server + the state pumps."""
    global STATE_COND, AUX_CACHE_LOCK
    STATE_COND = asyncio.Condition()
    AUX_CACHE_LOCK = asyncio.Lock()

    # Spin up the state pumps before accepting clients so an
    # immediately-connected client doesn't see stale state.
    pumps = [
        asyncio.create_task(_supervise("state_socket", state_socket_consumer), name="state_socket"),
        asyncio.create_task(_supervise("state_file", state_file_watcher), name="state_file"),
        asyncio.create_task(_supervise("aux_watch", aux_watcher), name="aux_watch"),
    ]

    # Per-message deflate is the websockets default. On a LAN the CPU cost
    # can outweigh the bandwidth saved now that payloads are compact (T19);
    # WS_COMPRESSION=none turns it off so the two can be compared on the Pi.
    compression = None if os.environ.get("WS_COMPRESSION", "deflate").lower() == "none" else "deflate"
    server = await websockets.serve(file_update_server, WS_BIND, int(os.environ.get("BYH_WS_PORT", "8090")),
                                    compression=compression, ping_interval=10, ping_timeout=10,
                                    process_request=_health_check)
    print("WebSocket server is running")
    try:
        await server.wait_closed()
    finally:
        for t in pumps:
            t.cancel()
        await asyncio.gather(*pumps, return_exceptions=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("Server stopped")
