"""USB receiver jobs. The selected USB socket, never the base resolver, owns
the entire transaction, including the two possible changes of serial name."""
from __future__ import annotations

import hashlib
import os
import re
import time

from dongle_flasher import ESPRESSIF_VID, ROM_BOOTLOADER_PID

LOLIN_S2_MINI_PID = 0x80C2
MAX_BYTES = {"0x1000": 0x7000, "0x8000": 0x1000, "0xe000": 0x2000, "0x10000": 1310720}
GETID = re.compile(r"^NODE_ID=(\d+) IDENT=(\S*) BOARD_VERSION=(\d+)(?: RADIO=(\w+))?(?: FW=(\d+))?")


def validate(mode, expected, files):
    if not isinstance(expected, dict) or expected.get("product") not in ("receiver", "omni"):
        raise ValueError("Select a receiver board.")
    if type(expected.get("version")) is not int or not 1 <= expected["version"] <= 255:
        raise ValueError("Invalid firmware version.")
    offsets = set(MAX_BYTES) if mode == "full" else {"0xe000", "0x10000"}
    if set(files) != offsets or set(expected.get("digests") or {}) != offsets:
        raise ValueError("Unexpected USB receiver image set.")
    identity = expected.get("identity")
    if mode == "full":
        if not (isinstance(identity, dict) and type(identity.get("node")) is int
                and 1 <= identity["node"] <= 65535 and type(identity.get("board")) is int
                and 1 <= identity["board"] <= 255 and isinstance(identity.get("ident"), str)
                and re.fullmatch(r"[!-~]{1,8}", identity["ident"])):
            raise ValueError("Invalid receiver identity.")
    elif identity is not None:
        raise ValueError("Updates cannot change identity.")


def _canonical(port):
    # macOS exposes call-in and call-out names for the same CDC interface.
    return os.path.normcase(os.path.realpath(port)).replace("/dev/tty.", "/dev/cu.")


def ports(base, monitors):
    from serial.tools import list_ports
    busy = {_canonical(m["port"]) for m in monitors if m["open"]}
    result = []
    for p in list_ports.comports():
        if p.vid != ESPRESSIF_VID or p.pid not in (LOLIN_S2_MINI_PID, ROM_BOOTLOADER_PID):
            continue
        device = _canonical(p.device)
        location = (p.location or "").split(":")[0]
        key = (p.device, location, p.serial_number, p.vid, p.pid)
        result.append(dict(device=p.device, desc=p.description, location=location,
                           token=hashlib.sha256(repr(key).encode()).hexdigest(),
                           bootloader=p.pid == ROM_BOOTLOADER_PID,
                           base=bool(base and device == _canonical(base)), monitored=device in busy))
    return result


def selected(candidates, expected):
    for p in candidates:
        if p["device"] == expected.get("port") and p["token"] == expected.get("token"):
            if p["monitored"]:
                raise ValueError("Close the serial monitor on the selected port first.")
            if p["base"] and not (p["bootloader"] and expected.get("releaseBase") is True):
                raise ValueError("That port is reserved for the base.")
            return p
    raise ValueError("USB device changed. Refresh the ports and select the board again.")


def _same_socket(original, current):
    # ROM and app can have different USB descriptors and COM numbers.
    if original["location"]:
        return original["location"] == current["location"]
    return original["device"] == current["device"]


def _wait_for_port(job, original, scan, bootloader, deadline):
    while time.monotonic() < deadline and not job._abort_event.is_set():
        matching = [p for p in scan() if _same_socket(original, p) and p["bootloader"] == bootloader]
        if len(matching) == 1:
            p = matching[0]
            if p["monitored"] or (p["base"] and not original["base"]):
                raise ValueError("Receiver port is now in use.")
            with job._lock:
                job.port = p["device"]
            return p["device"]
        job._abort_event.wait(0.25)
    return None


def _query(ser, job, deadline):
    ser.reset_input_buffer()
    query_at = 0
    while time.monotonic() < deadline and not job._abort_event.is_set():
        if time.monotonic() >= query_at:
            ser.write(b"\nGETID\n")
            query_at = time.monotonic() + 0.6
        match = GETID.match(ser.readline(512).decode("ascii", "replace").strip())
        if match:
            return match
    return None


def _preflight(job, port):
    """Reject a known mismatch before entering ROM. Older apps lack FW."""
    import serial
    with serial.Serial(port, 115200, timeout=0.2, write_timeout=1) as ser:
        reply = _query(ser, job, time.monotonic() + 2)
    if not reply:
        return
    expected = job.receiver
    if (reply[4] or reply[5]) and bool(reply[4]) != (expected["product"] == "omni"):
        raise ValueError("The connected board reports a different product. Check the hardware selection.")
    if expected.get("source") == "latest" and int(reply[5] or 0) > expected["version"]:
        raise ValueError("Running firmware is newer than the published version.")
    return {"node": int(reply[1]), "ident": reply[2], "board": int(reply[3])}


def _identity(job, original, scan, provision=None):
    """Poll a freshly opened port after reboot. Never match the SETID ack as a readback."""
    import serial
    sent = False
    deadline = time.monotonic() + 24
    while not job._abort_event.is_set():
        port = _wait_for_port(job, original, scan, False, deadline)
        if not port:
            break
        try:
            with serial.Serial(port, 115200, timeout=0.2, write_timeout=1) as ser:
                m = _query(ser, job, deadline)
                if not m:
                    break
                expected = job.receiver
                if int(m[5] or 0) != expected["version"] or bool(m[4]) != (expected["product"] == "omni"):
                    raise ValueError("Flash written, but USB did not confirm the expected product and version.")
                seen = {"node": int(m[1]), "ident": m[2], "board": int(m[3])}
                if provision and seen != provision:
                    if job._abort_event.is_set():
                        return None
                    line = "SETID {node} {ident} {board}\n".format(**provision)
                    ser.write(line.encode("ascii"))
                    sent = True
                    while time.monotonic() < deadline and not job._abort_event.is_set():
                        line = ser.readline(512)
                        if line.startswith(b"ERR SETID"):
                            raise ValueError("Flash written, but the board rejected the identity.")
                        if line.startswith(b"OK SETID"):
                            return None
                    raise ValueError("Flash written, but the board did not acknowledge setup.")
                return seen
        except (serial.SerialException, OSError):
            # A USB reset can close the handle before the acknowledgement.
            if sent:
                return None
            job._abort_event.wait(0.25)
    raise ValueError("Flash written, but the board did not answer GETID after reboot. Check the USB connection.")


def _enter_bootloader(job, original, scan):
    """Use the Arduino native USB reset sequence used by flash_omni.py."""
    import serial
    job._set_phase("connecting")
    job._append_log("Requesting the ROM bootloader on " + original["device"])
    try:
        with serial.Serial(original["device"], baudrate=1200):
            pass
    except (serial.SerialException, OSError):
        # The port can disappear during open as the chip resets.
        pass
    return _wait_for_port(job, original, scan, True, time.monotonic() + 8)


def run(job, scan, write):
    original = selected(scan(), job.receiver)
    with job._lock:
        job.port = original["device"]
    previous = None
    boot_port = job.port if original["bootloader"] else None
    if not boot_port:
        previous = _preflight(job, job.port)
        if job._abort_event.is_set():
            return
        selected(scan(), job.receiver)
        boot_port = _enter_bootloader(job, original, scan)
        if job._abort_event.is_set():
            return
        if not boot_port:
            # Only try esptool's fallback reset on the original application.
            selected(scan(), job.receiver)
    rc = write(boot_port or original["device"], "no_reset" if boot_port else "default_reset")
    if rc and not boot_port and not job.current_offset:
        # Some hosts assign a different COM port when the app resets into ROM.
        retry = _wait_for_port(job, original, scan, True, time.monotonic() + 4)
        if retry:
            rc = write(retry, "no_reset")
    if job._abort_event.is_set():
        return
    if rc:
        raise ValueError("Write failed. Hold BOOT, tap RESET, release BOOT, then refresh ports and retry.")
    job._set_phase("rebooting")
    job._abort_event.wait(1)
    requested = job.receiver.get("identity")
    if requested:
        job._set_phase("provisioning")
    seen = _identity(job, original, scan, requested)
    if seen is None and not job._abort_event.is_set():
        job._set_phase("rebooting")
        job._abort_event.wait(1.5)
        seen = _identity(job, original, scan)
    if (requested or previous) and seen != (requested or previous):
        raise ValueError("Flash written, but the board did not confirm the expected identity.")
    if not seen or not seen["node"]:
        raise ValueError("Firmware installed. This board has no identity. Use Full install to finish setup.")
    with job._lock:
        job.identity = seen
        job.overall_pct = 100
