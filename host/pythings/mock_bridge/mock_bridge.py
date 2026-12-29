"""Mock TCP-to-serial bridge for the dev container (no physical dongle).

The real bridge (host/tcp_serial_bridge/tcp_serial_bridge.py) is host-native:
it owns the dongle's USB-CDC port and relays it over TCP :9000. In the dev
container there is no dongle and nobody starts that host-side process, so the
firework-daemon's connect to `host.docker.internal:9000` fails forever with
`[Errno 111] Connection refused` (retried on a 5s backoff, spamming
data/log/daemon.err and pinning the UI's dongle status at DEVICE_ERROR).

This stand-in speaks just enough of the daemon<->bridge wire protocol to make
the daemon report a healthy, CONNECTED dongle so the app is fully usable for
development without hardware:

  * Listens on the same TCP host/port the daemon dials (127.0.0.1:9000 in the
    container -- the daemon is pointed here via BYH_BRIDGE_HOST=127.0.0.1).
  * Accepts the daemon's `config_serial` handshake and acks it exactly like
    the real bridge: {"tcpstatus": true, "serial_config": {...}}. That ack is
    what makes the daemon build its BYHProtocolHandler and go CONNECTED.
  * Emits a ~1Hz dongle `status` heartbeat ({"type":"status", ...}) so the
    daemon's "haven't heard from TX in 10s" watchdog stays satisfied and
    bad_serial_ct never climbs toward DEVICE_ERROR.
  * Emits a stable switch-state (gpio) frame so the UI shows a defined
    arm/start/manual-fire posture. Defaults to a clean IDLE box (all switches
    disengaged); engage them from the UI's GPIO override panel, or preset them
    here with the MOCK_ARMED / MOCK_START / MOCK_MANFIRE env vars below.
  * Swallows every outbound serial command (msync, sync/register, 433fire,
    ...) like a dongle with no receivers -- so firing "succeeds" on the wire
    but nothing physically fires.

It has NO third-party dependencies (stdlib socket/json/threading/time only),
so it runs under the container's plain python3 with no venv. It is wired into
supervisord.devcontainer.conf ONLY -- production (supervisord.conf) and the
plain dev profile (supervisord.dev.conf) never run it and always talk to the
real host-side bridge.

Env config (all optional):
  BYH_BRIDGE_BIND        bind address           (default 127.0.0.1)
  BYH_BRIDGE_PORT        listen port            (default 9000)
  MOCK_DONGLE_FW         reported dongle fw ver  (default 16)
  MOCK_RF_CHANNEL        reported RF channel     (default 1)
  MOCK_STATUS_INTERVAL_S heartbeat period sec    (default 1.0)
  MOCK_ARMED             arming switch engaged   (default 0 -> disarmed)
  MOCK_START             start switch engaged    (default 0 -> off)
  MOCK_MANFIRE           manual-fire engaged     (default 0 -> off)
  MOCK_DEBUG             log inbound commands     (default 0)
  MOCK_CAPS              dongle capability bits   (default 0; 1 = acknowledge
                         `#<seq>` commands with `K <seq> 1 0`, like dongle
                         firmware with command acks)

Simulated receivers and ranging (SX_RANGING_MAP_PLAN.md RM6, sections 5 / 6.6):
  MOCK_RECEIVERS         receivers the dongle reports in its status tick and
                         answers `rxcfg IDENT` / `range` for. Empty (default)
                         = none, the old behaviour. `1` / `default` = the
                         DEFAULT_LAYOUT below. Or JSON: {"RX301": [x, y], ...}
                         or {"RX301": {"pos": [x, y], "ranging": true,
                         "loaded": false, "ready": false, "playing": false,
                         "paused": false}, ...}; positions in metres, a
                         "base" entry places the dongle (default 0, 0).
                         `"dmx": true` makes a receiver a DMX one (mock_dmx.py)
                         and has the dongle advertise DMX and command acks.
                         Cue receivers accept startload / showloadn /
                         showstart / stop / reset and report the result.
                         `"control": true` gives a cue receiver control cues
                         (mock_control.py), and `"continuity": 5` sets its
                         continuity bits.
  MOCK_DMX_LOSS          share of dmxdata pieces that do not arrive (default 0)
  MOCK_RANGING           dongle reports an SX1280 radio (`rd` 1) and ranging
                         (`caps2` bit 0). Default: on when MOCK_RECEIVERS
                         simulates receivers, else off. Off = `CV range not
                         SX1280`.
  MOCK_RANGE_NOISE_CM    Gaussian sigma per exchange, cm   (default 30)
  MOCK_RANGE_OFFSET_CM   constant offset added to raw cm   (default 0)
  MOCK_RANGE_BLOCKED     JSON list of blocked pairs (either order), each
                         {"a": "RX301", "b": "RX303", "mode": "long",
                          "extra_cm": 400}  -- reads long and noisier, or
                         {"a": "RX302", "b": "base", "mode": "fail", "st": 3}
                          -- no distance, status `st` (default 3)
  MOCK_RANGE_PAIR_S      seconds per pair, "lo,hi" uniform  (default 0.3,0.5)
  MOCK_RANGE_SEED        RNG seed for repeatable readings   (default random)
"""

import json
import math
import os
import random
import socket
import threading
import time

from mock_control import ControlReceiverSim
from mock_dmx import LOADED, PAUSED, PLAYING, DmxReceiverSim

BIND_HOST = os.environ.get("BYH_BRIDGE_BIND", "127.0.0.1")
BIND_PORT = int(os.environ.get("BYH_BRIDGE_PORT", "9000"))

DONGLE_FW = int(os.environ.get("MOCK_DONGLE_FW", "16"))
RF_CHANNEL = int(os.environ.get("MOCK_RF_CHANNEL", "1"))
STATUS_INTERVAL_S = float(os.environ.get("MOCK_STATUS_INTERVAL_S", "1.0"))
DEBUG = os.environ.get("MOCK_DEBUG", "0") not in ("0", "", "false", "False")
CAPS = int(os.environ.get("MOCK_CAPS", "0") or 0)

# The three physical switches are active-low (INPUT_PULLUP): engaged == LOW(0),
# released == HIGH(1). See GPIOHandler in pc_daemon.py. We take human-facing
# "engaged" booleans from the env and translate to the level the daemon's gpio
# branch stores verbatim.
LOW, HIGH = 0, 1

CAP_CMD_ACKS, CAP_DMX, CAP_CONTROL = 0x01, 0x200, 0x400
DMX_CMDS = ("dmxbegin", "dmxdata", "dmxcommit", "dmxset")
CTRL_CMDS = ("ctrlbegin", "ctrldata", "ctrlset")
CUE_CMDS = ("fire", "startload", "showload", "showloadn", "beatflash")
SHOW_CMDS = ("showstart", "stop", "reset", "pause", "play")


def _engaged(env_name):
    """True if the env var asks for an ENGAGED switch (1/true/on)."""
    return os.environ.get(env_name, "0").strip().lower() in ("1", "true", "on", "yes")


def _level(env_name):
    return LOW if _engaged(env_name) else HIGH


def _now_ms():
    return int(time.time() * 1000)


# ---------------------------------------------------------------------------
# Ranging (RM6). Bit values mirror the firmware; RM3 / RM2 must match them.
# ---------------------------------------------------------------------------
# Dongle status JSON `caps2` key (5.4): `caps` has no free bits left.
DONGLE_CAPS2_RANGING = 0x01
# Receiver ReceiverConfigExt.reserved[0] (4.5), forwarded in rxcfg / status
# as `rc2`.
RX_CAP2_RANGING = 0x01
RX_CAP2_CONTROL = 0x02
# Receiver `rc` bits the mock's omnis report (omni_dongle.cpp RX_CAP_*).
RX_CAP_STATUS_FLAGS = 0x01
RX_CAP_TIMED_PAUSE = 0x02
RX_CAP_RF_CONFIG = 0x04
RX_CAP_RADIO_KIND = 0x08
RX_CAP_BIG_FRAMES = 0x10
RX_CAP_BEAT_FLASH = 0x20
RX_CAP_RADIO_POWER = 0x40
RX_CAP_CONFIG_EXT = 0x80
MOCK_RX_CAPS = 0xFF

# 4.4 / 5.3 status codes.
RANGE_ST_OK = 1
RANGE_ST_REFUSED = 2
RANGE_ST_NO_VALID = 3
RANGE_ST_RADIO_ERROR = 4
RANGE_ST_A_SILENT = 6
RANGE_ST_B_SILENT = 7
RANGE_ST_ABANDONED = 8

RANGE_DEFAULT_N = 20
RANGE_DEFAULT_SF = 9
RANGE_DEFAULT_BW = 2
RANGE_DEFAULT_WIN_MS = 400

# Host lines that jump the dongle's queue (5.2 step 1) and abandon a pair.
PRIORITY_CMDS = ("stop", "pause", "fire")

BASE = "base"
# Default layout, metres: an uneven quadrilateral around the dongle, sides
# 12-25 m, so the solver sees a non-degenerate shape.
DEFAULT_LAYOUT = {
    BASE: (0.0, 0.0),
    "RX301": (12.0, 0.0),
    "RX302": (12.0, 15.0),
    "RX303": (-8.0, 20.0),
    "RX304": (-10.0, 4.0),
}


def parse_receivers(spec):
    """MOCK_RECEIVERS -> ({ident: receiver dict}, base position)."""
    spec = (spec or "").strip()
    if not spec or spec.lower() in ("0", "false", "off", "no"):
        return {}, DEFAULT_LAYOUT[BASE]
    if spec.lower() in ("1", "true", "on", "yes", "default"):
        table = dict(DEFAULT_LAYOUT)
    else:
        table = json.loads(spec)
    base = tuple(table.pop(BASE, DEFAULT_LAYOUT[BASE]))
    receivers = {}
    for node, (ident, entry) in enumerate(table.items(), start=1):
        if not isinstance(entry, dict):
            entry = {"pos": entry}
        x, y = entry.get("pos", (0.0, 0.0))
        receivers[ident] = {
            "ident": ident,
            "node": int(entry.get("node", node)),
            "pos": (float(x), float(y)),
            "ranging": bool(entry.get("ranging", True)),
            "loaded": bool(entry.get("loaded", False)),
            "ready": bool(entry.get("ready", False)),
            "playing": bool(entry.get("playing", False)),
            "paused": bool(entry.get("paused", False)),
            "show_id": 0, "expected": 0, "cues": set(),
            "dmx": DmxReceiverSim(ident, int(entry.get("node", node))) if entry.get("dmx") else None,
            # Control cues (docs/CONTROL_CUES_FIRMWARE_SPEC.md).
            "control": ControlReceiverSim(ident) if entry.get("control") else None,
            "continuity": int(entry.get("continuity", 0)),
        }
    return receivers, base


def _percentile(sorted_vals, frac):
    """Linear-interpolated percentile of an already sorted list."""
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    pos = frac * (len(sorted_vals) - 1)
    lo = int(math.floor(pos))
    hi = min(lo + 1, len(sorted_vals) - 1)
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * (pos - lo)


class RangeSim:
    """Turns a pair of positions into a 5.3-style reading."""

    def __init__(self, positions, noise_cm=30.0, offset_cm=0.0, blocked=(),
                 pair_s=(0.3, 0.5), drop_p=0.05, seed=None):
        self.positions = dict(positions)
        self.noise_cm = float(noise_cm)
        self.offset_cm = float(offset_cm)
        self.pair_s = (float(pair_s[0]), float(pair_s[1]))
        self.drop_p = float(drop_p)
        self.rng = random.Random(seed)
        self.blocked = {}
        for entry in blocked or ():
            if not isinstance(entry, dict):
                a, b, mode, *rest = entry
                entry = {"a": a, "b": b, "mode": mode}
                if rest:
                    entry["extra_cm" if mode == "long" else "st"] = rest[0]
            self.blocked[frozenset((entry["a"], entry["b"]))] = entry

    @classmethod
    def from_env(cls, positions):
        lo_hi = os.environ.get("MOCK_RANGE_PAIR_S", "0.3,0.5").split(",")
        seed = os.environ.get("MOCK_RANGE_SEED")
        return cls(
            positions,
            noise_cm=float(os.environ.get("MOCK_RANGE_NOISE_CM", "30")),
            offset_cm=float(os.environ.get("MOCK_RANGE_OFFSET_CM", "0")),
            blocked=json.loads(os.environ.get("MOCK_RANGE_BLOCKED", "[]") or "[]"),
            pair_s=(float(lo_hi[0]), float(lo_hi[-1])),
            seed=int(seed) if seed else None,
        )

    def duration_s(self):
        return self.rng.uniform(*self.pair_s)

    def true_cm(self, a, b):
        (ax, ay), (bx, by) = self.positions[a], self.positions[b]
        return math.hypot(ax - bx, ay - by) * 100.0

    def measure(self, a, b, n):
        """Return the result fields of a `range` event (no a/b/sid/ms)."""
        block = self.blocked.get(frozenset((a, b)))
        if block and block.get("mode") == "fail":
            return {"st": int(block.get("st", RANGE_ST_NO_VALID)), "n": n, "ok": 0}
        true_cm = self.true_cm(a, b)
        extra, sigma, drop_p = 0.0, self.noise_cm, self.drop_p
        if block:  # "long": a reflected path, longer and noisier
            extra = float(block.get("extra_cm", 300))
            sigma *= 3
            drop_p = max(drop_p, 0.3)
        samples = []
        for _ in range(n):
            if self.rng.random() < drop_p:
                continue
            reading = true_cm + self.offset_cm + extra + self.rng.gauss(0.0, sigma)
            if block:
                reading += abs(self.rng.gauss(0.0, sigma))
            samples.append(reading)
        if not samples:
            return {"st": RANGE_ST_NO_VALID, "n": n, "ok": 0}
        samples.sort()
        metres = max(true_cm / 100.0, 1.0)
        rssi = int(round(-30 - 20 * math.log10(metres) - (6 if block else 0)
                         + self.rng.gauss(0.0, 1.5)))
        return {
            "st": RANGE_ST_OK, "n": n, "ok": len(samples),
            "cm": int(round(_percentile(samples, 0.5))),
            "p25": int(round(_percentile(samples, 0.25))),
            "p75": int(round(_percentile(samples, 0.75))),
            "rssi": max(rssi, -127),
        }


class MockBridge:
    def __init__(self, conn, addr, receivers=None, base_pos=None, sim=None,
                 ranging=None):
        self.conn = conn
        self.addr = addr
        self.running = True
        # Serialize sends: the reader (config acks), the heartbeat writer and
        # a running range pair all sendall() on this socket. A lock keeps
        # whole newline-delimited messages from interleaving on the wire.
        self._send_lock = threading.Lock()
        if receivers is None:
            receivers, env_base = parse_receivers(os.environ.get("MOCK_RECEIVERS", ""))
            base_pos = env_base if base_pos is None else base_pos
        self.receivers = receivers
        if sim is None:
            positions = {ident: r["pos"] for ident, r in receivers.items()}
            positions[BASE] = tuple(base_pos or DEFAULT_LAYOUT[BASE])
            sim = RangeSim.from_env(positions)
        self.sim = sim
        if ranging is None:
            # Ranging is an SX1280 feature, and advertising it means also
            # reporting an SX1280 dongle (`rd` 1). Default it on only when
            # simulated receivers exist, so the plain dev-container mock
            # keeps looking like before.
            env = os.environ.get("MOCK_RANGING", "").strip().lower()
            ranging = bool(receivers) if env == "" else env not in ("0", "false", "off", "no")
        self.ranging = bool(ranging)
        self._range_lock = threading.Lock()
        self._range_cancel = None  # threading.Event while a pair runs
        self._range_sid = 0
        self.caps = CAPS
        if any(r["dmx"] for r in receivers.values()):
            self.caps |= CAP_DMX | CAP_CMD_ACKS
        if any(r["control"] for r in receivers.values()):
            self.caps |= CAP_CONTROL | CAP_CMD_ACKS
        self.dmx_loss = float(os.environ.get("MOCK_DMX_LOSS", "0"))
        self._dmx_sent = {}  # ident -> (monotonic, last dmxupd)

    def _send(self, obj):
        line = (json.dumps(obj) + "\n").encode("utf-8")
        with self._send_lock:
            self.conn.sendall(line)

    def _send_text(self, text):
        with self._send_lock:
            self.conn.sendall((text + "\n").encode("utf-8"))

    def _ack(self, seq, result=1):
        """`K <seq> 1 0` for a `#<seq>` command, on a dongle with acks."""
        if seq is not None and (self.caps & CAP_CMD_ACKS):
            self._send_text(f"K {seq} {result} 0")

    # -- receivers ---------------------------------------------------------

    def _receiver_status(self, r):
        dmx = r["dmx"]
        if dmx:
            dmx.tick()
            r.update(show_id=dmx.show_id, loaded=dmx.state in (LOADED, PLAYING, PAUSED),
                     ready=dmx.start_ms is not None, playing=dmx.state == PLAYING,
                     paused=dmx.state == PAUSED)
        ctrl = r["control"]
        if ctrl:
            playing = ctrl.playing()
            r.update(show_id=ctrl.show_id, loaded=bool(ctrl.loaded()), ready=ctrl.start_ms is not None,
                     playing=playing, paused=ctrl.paused())
        pf = ((0x01 if r["playing"] else 0) | (0x02 if r["paused"] else 0)
              | (0x20 if dmx else 0) | (0x40 if ctrl and ctrl.active() else 0))
        return {
            # 14 bits of show ID, as in the receivers' status frame.
            "i": r["ident"], "n": r["node"], "b": 100, "s": r["show_id"] & 0x3FFF,
            "l": int(r["loaded"]), "r": int(r["ready"]),
            "t": _now_ms(), "x": 4, "sp": 100, "rt": 0, "pf": pf,
            "fw": DONGLE_FW, "bv": 11, "bt": 1, "nb": 0 if dmx else 1, "nbd": 0,
            "ca": 0 if dmx else 8, "fd": 1000, "rc": MOCK_RX_CAPS, "rd": 1,
            "rc2": self._caps2(r),
            "c": [r["continuity"], 0],
        }

    @staticmethod
    def _caps2(r):
        return (RX_CAP2_RANGING if r["ranging"] else 0) | (RX_CAP2_CONTROL if r["control"] else 0)

    def _rxcfg(self, r):
        return {
            "type": "rxcfg", "i": r["ident"], "n": r["node"],
            "fw": DONGLE_FW, "bv": 11, "bt": 1, "nb": 0 if r["dmx"] else 1, "nbd": 0,
            "ca": 0 if r["dmx"] else 8, "fd": 1000, "rc": MOCK_RX_CAPS, "rd": 1,
            "ch": RF_CHANNEL, "sid": 0, "txp": -3, "rxg": 0,
            "pcap": -3, "sxp": 0, "rg": 0,
            # 4.5: ReceiverConfigExt.reserved[0], bit 0 = RX_CAP2_RANGING.
            "rc2": self._caps2(r),
            "t": _now_ms(),
        }

    # -- shows and DMX -------------------------------------------------------

    def _send_dmxupd(self, dmx, always=False):
        """At once on a change that matters, otherwise at most every 100 ms."""
        status, now = dmx.status(), time.monotonic()
        at, last = self._dmx_sent.get(dmx.ident, (0, {}))
        changed = any(status[k] != last.get(k) for k in ("st", "flt", "err", "gen", "lit", "rdm"))
        if always or changed or now - at >= 0.1:
            self._dmx_sent[dmx.ident] = (now, status)
            self._send(status)

    def _cmd_receiver(self, cmd, args, seq):
        r = self.receivers.get(args[0]) if args else None
        dmx = r and r["dmx"]
        ctrl = r and r["control"]
        if cmd in CTRL_CMDS and not ctrl:
            self._send_text(f"CV NOCTRL {args[0] if args else ''}")
            return self._ack(seq, 3)
        if ctrl:
            before = self._receiver_status(r)
            if not ctrl.handle(cmd, args[1:]):
                self._send_text(f"CV {cmd}")
                return self._ack(seq, 3)
            self._ack(seq)
            status = self._receiver_status(r)
            if any(status[k] != before[k] for k in ("s", "l", "r", "pf")):
                self._send({"type": "rxupd", **status})
            return None
        if cmd in DMX_CMDS:
            if not dmx:
                self._send_text(f"CV NODMX {args[0] if args else ''}")
                return self._ack(seq, 3)
            if cmd == "dmxdata" and self.sim.rng.random() < self.dmx_loss:
                return self._ack(seq, 0)
            if not dmx.handle(cmd, args[1:]):
                self._send_text(f"CV {cmd}")
                return self._ack(seq, 3)
            self._ack(seq)
            return self._send_dmxupd(dmx)
        if dmx and cmd in CUE_CMDS:
            self._send_text(f"CV NOCUE {args[0]}")
            return self._ack(seq, 3)
        if dmx:
            dmx.show_command(cmd, args[1:])
            self._ack(seq)
            return self._send_dmxupd(dmx, always=True)
        if r and cmd == "startload":
            r.update(expected=int(args[1]), show_id=int(args[2]), cues=set(), loaded=False,
                     ready=False, playing=False, paused=False)
        elif r and cmd == "showloadn":
            r["cues"] |= {int(args[3 + 2 * i]) for i in range(int(args[1]))}
            r["loaded"] = len(r["cues"]) >= r["expected"] > 0
        elif r and cmd == "showstart":
            r["ready"] = r["loaded"] and int(args[3]) == r["show_id"]
        elif r and cmd == "reset":
            r.update(show_id=0, expected=0, cues=set(), loaded=False, ready=False, playing=False, paused=False)
        elif r and cmd == "stop":
            r.update(ready=False, playing=False, paused=False)
        self._ack(seq)

    # -- range (5.1 - 5.3) -------------------------------------------------

    def _range_reject(self, why, seq):
        self._send_text(f"CV range {why}")
        self._ack(seq)

    def _cmd_range(self, args, seq):
        if not self.ranging:
            return self._range_reject("not SX1280", seq)
        if len(args) < 2:
            return self._range_reject("usage: range <identA> <identB> [n] [sf ..] [bw ..] [win ..]", seq)
        a, b, rest = args[0], args[1], list(args[2:])
        n, opts = RANGE_DEFAULT_N, {"sf": RANGE_DEFAULT_SF, "bw": RANGE_DEFAULT_BW,
                                    "win": RANGE_DEFAULT_WIN_MS}
        if rest and rest[0].isdigit():
            n = int(rest.pop(0))
        if not 1 <= n <= 255:
            return self._range_reject(f"bad n {n}", seq)
        limits = {"sf": (5, 10), "bw": (0, 2), "win": (1, 65535)}
        while rest:
            key = rest.pop(0)
            if key not in limits or not rest or not rest[0].lstrip("-").isdigit():
                return self._range_reject(f"bad arg {key}", seq)
            val = int(rest.pop(0))
            if not limits[key][0] <= val <= limits[key][1]:
                return self._range_reject(f"bad {key} {val}", seq)
            opts[key] = val
        for ident in (a, b):
            if ident != BASE and ident not in self.receivers:
                return self._range_reject(f"unknown {ident}", seq)
        if a == b:
            return self._range_reject(f"same ident {a}", seq)
        for ident in (a, b):
            if ident != BASE and not self.receivers[ident]["ranging"]:
                return self._range_reject(f"no cap {ident}", seq)
        with self._range_lock:
            if self._range_cancel is not None:
                return self._range_reject("busy", seq)
            for r in self.receivers.values():
                for flag in ("loaded", "ready", "playing", "paused"):
                    if r[flag]:
                        return self._range_reject(f"show {flag} {r['ident']}", seq)
            cancel = threading.Event()
            self._range_cancel = cancel
            self._range_sid = self._range_sid % 255 + 1
            sid = self._range_sid
        if b == BASE:  # the dongle always initiates (5.1)
            a, b = b, a
        threading.Thread(target=self._run_range, args=(a, b, n, sid, seq, cancel),
                         name="mock-range", daemon=True).start()

    def _run_range(self, a, b, n, sid, seq, cancel):
        start = time.monotonic()
        try:
            if cancel.wait(self.sim.duration_s()):
                result = {"st": RANGE_ST_ABANDONED, "n": n, "ok": 0}
            else:
                result = self.sim.measure(a, b, n)
            event = {"type": "range", "a": a, "b": b, "sid": sid}
            event.update(result)
            event["ms"] = int((time.monotonic() - start) * 1000)
            if self.running:
                self._send(event)
                self._ack(seq)
        except OSError:
            pass
        finally:
            with self._range_lock:
                self._range_cancel = None

    def _handle_line(self, line):
        """Process one newline-stripped line from the daemon."""
        stripped = line.lstrip()
        if stripped.startswith(b"{"):
            try:
                cmd = json.loads(stripped.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                return  # not JSON we understand; ignore like the real bridge
            ctype = cmd.get("type")
            if ctype == "config_serial":
                # Ack the (re)configure exactly like the real bridge's
                # process_command success path. This is what flips the daemon
                # to CONNECTED and (re)builds its protocol handler.
                link = cmd.get("link") if cmd.get("link") in ("usb", "wireless") else "usb"
                self._send({
                    "tcpstatus": True,
                    "serial_config": {
                        "port": cmd.get("port", "/dev/ttyMOCK0"),
                        "baud": int(cmd.get("baud", 115200)),
                        "link": link,
                        # Echo the hub address so the settings UI can show
                        # the mode it just applied. This stand-in does not
                        # open a real WebSocket; it keeps emitting the fake
                        # heartbeat either way.
                        "host": cmd.get("host") or "192.17.76.1",
                    },
                })
                if DEBUG:
                    print(f"[mock-bridge] config_serial -> acked ({cmd.get('port')})")
            elif ctype == "get_status":
                self._send({
                    "type": "status_response",
                    "connected": True,
                    "config": {"port": "/dev/ttyMOCK0", "baud": 115200},
                })
            # Any other JSON control message: silently ignore.
            return

        # Otherwise it's a serial command destined for the dongle (msync,
        # sync/register, 433fire, forget, ...). A real dongle with no
        # receivers would accept it and (mostly) stay quiet, so we drop it.
        text = line.decode('utf-8', 'replace').strip()
        if DEBUG:
            print(f"[mock-bridge] serial<- {text}")
        seq = None
        if text.startswith('#'):
            head, _, rest = text[1:].partition(' ')
            if head.isdigit():
                seq, text = head, rest.strip()
        words = text.split()
        cmd = words[0] if words else ""
        if cmd in PRIORITY_CMDS or (cmd == "bcast" and words[1:2] in (["1"], ["2"])):
            # STOP / PAUSE / MANUAL_FIRE jump the queue: abandon a pair.
            with self._range_lock:
                if self._range_cancel is not None:
                    self._range_cancel.set()
        if cmd == "range":
            self._cmd_range(words[1:], seq)
            return  # acked when the pair finishes or is rejected
        if cmd == "rxcfg" and len(words) >= 2 and words[1] in self.receivers:
            self._send(self._rxcfg(self.receivers[words[1]]))
        if cmd in DMX_CMDS or cmd in CTRL_CMDS or cmd in CUE_CMDS or cmd in SHOW_CMDS:
            return self._cmd_receiver(cmd, words[1:], seq)
        # A dongle with command acks answers every `#<seq> ...` line once.
        # Everything else counts as delivered.
        self._ack(seq)

    def reader_loop(self):
        buffer = b""
        try:
            while self.running:
                data = self.conn.recv(2048)
                if not data:
                    break  # daemon disconnected
                buffer += data
                while b"\n" in buffer:
                    raw, buffer = buffer.split(b"\n", 1)
                    if raw:
                        self._handle_line(raw)
        except OSError as e:
            if DEBUG:
                print(f"[mock-bridge] reader socket closed: {e}")
        finally:
            self.running = False

    def heartbeat_loop(self):
        """Emit a dongle status frame (+ a stable switch-state frame) every
        STATUS_INTERVAL_S, mimicking the dongle's ~1Hz heartbeat."""
        # Send the switch state once up front so the daemon's monitor_switch
        # starts from a defined posture, then repeat it each tick so a late
        # daemon connect still learns it.
        gpio_frame = {
            "gpio": 1,
            "armed": _level("MOCK_ARMED"),
            "start_stop": _level("MOCK_START"),
            "man_fire": _level("MOCK_MANFIRE"),
        }
        try:
            first = True
            while self.running:
                # Switch state (drives arm/start/manfire in the UI + daemon).
                self._send(gpio_frame)
                # Dongle heartbeat. `receivers` is empty unless MOCK_RECEIVERS
                # simulates some -- no RF hardware either way.
                status = {
                    "type": "status",
                    "timestamp": _now_ms(),
                    "fw": DONGLE_FW,
                    "ch": RF_CHANNEL,
                    "q": 0,
                    "qmax": 32,
                    "csim": 1000,
                    "caps": self.caps,
                    "receivers": [self._receiver_status(r) for r in self.receivers.values()],
                }
                if self.ranging:
                    # 5.4: `caps` is full, so ranging rides in `caps2`.
                    status["caps2"] = DONGLE_CAPS2_RANGING
                    status["rd"] = 1
                self._send(status)
                for r in self.receivers.values():
                    if r["dmx"]:
                        self._send_dmxupd(r["dmx"], always=True)
                if first:
                    # Like the dongle's initial config query of each receiver.
                    for r in self.receivers.values():
                        self._send(self._rxcfg(r))
                    first = False
                time.sleep(STATUS_INTERVAL_S)
        except OSError as e:
            if DEBUG:
                print(f"[mock-bridge] heartbeat socket closed: {e}")
        finally:
            self.running = False

    def serve(self):
        self.conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        print(f"[mock-bridge] daemon connected from {self.addr}")
        writer = threading.Thread(target=self.heartbeat_loop, daemon=True)
        writer.start()
        self.reader_loop()  # blocks until the daemon disconnects
        try:
            self.conn.close()
        except OSError:
            pass
        print("[mock-bridge] daemon disconnected")


def main():
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((BIND_HOST, BIND_PORT))
    server.listen(1)
    print(f"[mock-bridge] listening on {BIND_HOST}:{BIND_PORT} "
          f"(fw={DONGLE_FW}, ch={RF_CHANNEL}, "
          f"armed={_engaged('MOCK_ARMED')}, start={_engaged('MOCK_START')}, "
          f"manfire={_engaged('MOCK_MANFIRE')})")
    try:
        while True:
            conn, addr = server.accept()
            # The daemon holds a single long-lived connection and reconnects
            # on drop, so serving one client at a time (like the real bridge's
            # listen(1)) is sufficient.
            MockBridge(conn, addr).serve()
    except KeyboardInterrupt:
        print("[mock-bridge] shutting down")
    finally:
        server.close()


if __name__ == "__main__":
    main()
