"""USB serial monitors for the flash server (bridge, host side).

Lets the UI tail the serial logs of devices plugged into the host's USB --
typically omni receivers running `TRACE 1|2` (byh_omni v47) -- without a
separate terminal. It lives in the bridge for the same reason the flasher
does: the daemon runs in a container and can't open the host's ports.

Several ports can be open at once (SerialMonitorHub, up to MAX_MONITORS).
Each keeps its lines in a ring buffer with a sequence number, so a poller
asks for "everything after N" and never misses or repeats a line unless it
falls more than RING_LINES behind. Every line is stamped with the host's
epoch ms on arrival, so the UI can merge sources into one stream.

Endpoints (wired up in flash_server.py, all JSON):

    GET  /serial_monitor/ports                 {"ports": [...], "dongle_port": str}
    GET  /serial_monitor/list                  {"monitors": [{"port", "baud", "open",
                                                "error", "latest"}, ...]}
    GET  /serial_monitor/tail?port=P&since=N   {"lines": [[seq, t_ms, text], ...],
                                                "next": seq, "port", "baud",
                                                "open", "error", "dropped"}
    POST /serial_monitor/start  {"port": str, "baud": int}
    POST /serial_monitor/send   {"port": str, "line": str}   (newline appended)
    POST /serial_monitor/stop   {"port": str}
"""

from __future__ import annotations

import threading
import time
from collections import deque
from typing import Callable, Optional

RING_LINES = 20000
MAX_TAIL_LINES = 2000
MAX_LINE_CHARS = 1024
ALLOWED_BAUDS = (9600, 57600, 115200, 230400, 460800, 921600)
MAX_MONITORS = 8


class SerialMonitor:
    def __init__(self, dongle_port: Callable[[], str]):
        self._dongle_port = dongle_port
        self._lock = threading.Lock()
        self._ring: deque = deque(maxlen=RING_LINES)
        self._seq = 0
        self._ser = None
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self.port: Optional[str] = None
        self.baud = 115200
        self.error: Optional[str] = None

    # -- control -----------------------------------------------------------
    def start(self, port: str, baud: int = 115200) -> tuple[bool, str]:
        if not port:
            return False, "port is required"
        if baud not in ALLOWED_BAUDS:
            return False, f"baud must be one of {ALLOWED_BAUDS}"
        try:
            dongle = self._dongle_port() or ""
        except Exception:
            dongle = ""
        if dongle and port == dongle:
            return False, "that port is the dongle the bridge is using"
        self.stop()
        try:
            import serial  # type: ignore
        except Exception as e:  # pragma: no cover
            return False, f"pyserial unavailable: {e}"
        try:
            ser = serial.Serial()
            ser.port = port
            ser.baudrate = baud
            ser.timeout = 0.2
            # A device that stops reading must not hang the HTTP thread.
            ser.write_timeout = 1.0
            # Keep the classic auto-reset circuit (RTS -> EN) released so
            # opening the port doesn't reboot an ESP32 on a UART bridge;
            # assert DTR so a native USB-CDC device sees a host.
            ser.rts = False
            ser.dtr = True
            ser.open()
        except Exception as e:
            self.error = str(e)
            return False, f"could not open {port}: {e}"
        with self._lock:
            self._ser = ser
            self.port = port
            self.baud = baud
            self.error = None
        self._note(f"# monitor: opened {port} @ {baud}")
        self._stop.clear()
        self._thread = threading.Thread(target=self._reader, name="serial-monitor", daemon=True)
        self._thread.start()
        return True, "ok"

    def stop(self) -> None:
        self._stop.set()
        t = self._thread
        if t and t.is_alive():
            t.join(timeout=1.0)
        self._thread = None
        with self._lock:
            ser, self._ser = self._ser, None
            port = self.port
        if ser is not None:
            try:
                ser.close()
            except Exception:
                pass
            self._note(f"# monitor: closed {port}")

    def send(self, line: str) -> tuple[bool, str]:
        with self._lock:
            ser = self._ser
        if ser is None:
            return False, "monitor is not open"
        text = (line or "").replace("\r", "").replace("\n", "")[:256]
        try:
            ser.write((text + "\n").encode("utf-8"))
        except Exception as e:
            return False, f"write failed: {e}"
        self._note(f"> {text}")
        return True, "ok"

    # -- reading -----------------------------------------------------------
    def _note(self, text: str) -> None:
        with self._lock:
            self._seq += 1
            self._ring.append((self._seq, int(time.time() * 1000), text[:MAX_LINE_CHARS]))

    def _reader(self) -> None:
        buf = bytearray()
        while not self._stop.is_set():
            with self._lock:
                ser = self._ser
            if ser is None:
                break
            try:
                chunk = ser.read(4096)
            except Exception as e:
                # Unplugged, or the device rebooted onto a new port.
                self.error = str(e)
                self._note(f"# monitor: read failed ({e}); closed")
                with self._lock:
                    if self._ser is ser:
                        self._ser = None
                try:
                    ser.close()
                except Exception:
                    pass
                break
            if not chunk:
                continue
            buf.extend(chunk)
            while True:
                nl = buf.find(b"\n")
                if nl < 0:
                    if len(buf) > MAX_LINE_CHARS * 4:
                        self._note(buf.decode("utf-8", errors="replace"))
                        buf.clear()
                    break
                raw = bytes(buf[:nl]).rstrip(b"\r")
                del buf[: nl + 1]
                self._note(raw.decode("utf-8", errors="replace"))

    def state(self) -> dict:
        with self._lock:
            return {"port": self.port, "baud": self.baud, "open": self._ser is not None,
                    "error": self.error, "latest": self._seq}

    def tail(self, since: int) -> dict:
        with self._lock:
            if since > self._seq:
                # The bridge restarted and the sequence began again.
                since = 0
            lines = [l for l in self._ring if l[0] > since]
            oldest = self._ring[0][0] if self._ring else self._seq + 1
            dropped = max(0, oldest - since - 1) if since > 0 else 0
            if len(lines) > MAX_TAIL_LINES:
                lines = lines[:MAX_TAIL_LINES]
            nxt = lines[-1][0] if lines else max(since, 0)
            return {
                "lines": [list(l) for l in lines],
                "next": nxt,
                "latest": self._seq,
                "port": self.port,
                "baud": self.baud,
                "open": self._ser is not None,
                "error": self.error,
                "dropped": dropped,
            }


class SerialMonitorHub:
    """One SerialMonitor per port. A monitor whose port failed (unplugged,
    rebooted onto a new port) stays listed, closed, so its lines can still be
    read; `stop` removes it."""

    def __init__(self, dongle_port: Callable[[], str]):
        self._dongle_port = dongle_port
        self._lock = threading.Lock()
        self._mons: dict[str, SerialMonitor] = {}

    def start(self, port: str, baud: int = 115200) -> tuple[bool, str]:
        with self._lock:
            mon = self._mons.get(port)
            if mon is None:
                if len(self._mons) >= MAX_MONITORS:
                    return False, f"at most {MAX_MONITORS} serial monitors at once"
                mon = SerialMonitor(self._dongle_port)
                self._mons[port] = mon
        ok, msg = mon.start(port, baud)
        if not ok:
            with self._lock:
                # Keep a monitor that already has lines; drop a fresh failure.
                if self._mons.get(port) is mon and mon.state()["latest"] == 0:
                    del self._mons[port]
        return ok, msg

    def stop(self, port: str) -> None:
        with self._lock:
            mon = self._mons.pop(port, None)
        if mon is not None:
            mon.stop()

    def stop_all(self) -> None:
        for port in list(self._mons):
            self.stop(port)

    def send(self, port: str, line: str) -> tuple[bool, str]:
        mon = self._mons.get(port)
        if mon is None:
            return False, f"no monitor on {port}"
        return mon.send(line)

    def tail(self, port: str, since: int) -> dict:
        mon = self._mons.get(port)
        if mon is None:
            return {"lines": [], "next": 0, "latest": 0, "port": port, "baud": None,
                    "open": False, "error": "not monitored", "dropped": 0}
        return mon.tail(since)

    def list(self) -> list[dict]:
        return [{**mon.state(), "port": port} for port, mon in list(self._mons.items())]
