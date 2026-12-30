"""USB receiver jobs. The selected USB socket, never the base resolver, owns
the entire transaction, including the two possible changes of serial name."""
from __future__ import annotations

import hashlib
import os
import re
import subprocess
import time

from dongle_flasher import ESPRESSIF_VID, ROM_BOOTLOADER_PID

LOLIN_S2_MINI_PID = 0x80C2
MAX_BYTES = {"0x1000": 0x7000, "0x8000": 0x1000, "0xe000": 0x2000, "0x10000": 1310720}
BOOTLOADER_WAIT_S = 8
BOOTLOADER_SETUP_WAIT_S = 30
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
    seen = set()
    for p in list_ports.comports():
        if p.vid != ESPRESSIF_VID or p.pid not in (LOLIN_S2_MINI_PID, ROM_BOOTLOADER_PID):
            continue
        if not p.device:  # Windows can list the interface before assigning PortName.
            continue
        if p.device in seen:
            continue  # listed twice, the wait for one match would never end
        seen.add(p.device)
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
    if original["location"] and current["location"]:
        return original["location"] == current["location"]
    return original["device"] == current["device"]


def _scan_during_reset(scan):
    try:
        return scan()
    except OSError:
        # Windows enumeration can fail while a device is being removed.
        return None


def _present(original, candidates):
    return any(p["device"] == original["device"] and p["bootloader"] == original["bootloader"]
               for p in candidates)


def _in_use(original, p):
    """The base is remembered by COM name, even with no base connected. A
    bootloader port that appeared after our reset only reused that name."""
    reused = p["bootloader"] and p["device"] not in original["others"]
    return p["monitored"] or (p["base"] and not original["base"] and not reused)


def _new_port(original, candidates, bootloader):
    """Follow a COM number change when the OS gives no USB location.

    pyserial drops the location on Windows PCs with long USB paths (pyserial
    issue 748), and can do so for only one of the board's two ports.
    Only a port that was absent at the start counts, and only once the
    original is gone. Two known, different locations are never the same board.
    """
    if _present(original, candidates):
        return []
    return [p for p in candidates if p["bootloader"] == bootloader
            and p["device"] not in original["others"]
            and not (original["location"] and p["location"])
            and not _in_use(original, p)]


def _port_match(original, candidates, bootloader):
    """Return a unique port and whether the match relies on elimination."""
    if bootloader and _present(original, candidates):
        return None, False
    matching = [p for p in candidates if p["bootloader"] == bootloader and _same_socket(original, p)]
    # pyserial's shortened Windows location can coincide across USB controllers.
    # A different board that was already present cannot be the one we reset.
    if len(matching) > 1:
        matching = [p for p in matching if p["device"] not in original["others"]]
        if len(matching) > 1:
            return None, False
    if len(matching) == 1:
        p = matching[0]
        if _in_use(original, p):
            raise ValueError("Receiver port is now in use.")
        if p["device"] not in original["others"]:
            return p, False
    new = _new_port(original, candidates, bootloader)
    return (new[0], True) if len(new) == 1 else (None, False)


def _wait_for_port(job, original, scan, bootloader, deadline):
    pending = None
    started = time.monotonic()
    if bootloader:
        started = original.get("reset_at", started)
    while time.monotonic() < deadline and not job._abort_event.is_set():
        candidates = _scan_during_reset(scan)
        if (bootloader and candidates is not None and not _present(original, candidates)
                and not original.get("disconnected")):
            original["disconnected"] = True
            job._append_log(f"Firmware port {original['device']} disappeared after {time.monotonic() - started:.2f}s.")
        p, inferred = _port_match(original, candidates or [], bootloader)
        # Require two consecutive listings before following a changed COM number
        # without a location. A single Windows scan can be incomplete mid-reset.
        if p and (not inferred or pending == p):
            if not original["location"]:
                original["location"] = p["location"]  # Keep any location learned in ROM for GETID/SETID.
            with job._lock:
                job.port = p["device"]
            elapsed = time.monotonic() - started
            mode = "Bootloader" if bootloader else "Firmware"
            via = "same port" if original["device"] == p["device"] else "same USB location"
            if inferred:
                via = "only new port"
            job._append_log(f"{mode} on {p['device']} after {elapsed:.2f}s "
                            f"({via}, USB location {p['location'] or 'unknown'}).")
            return p["device"]
        pending = p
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


def _log_windows_usb(job):
    """Record what Windows sees, including a board with no COM port or a
    driver error. Serial numbers are left out: these logs go in bug reports."""
    if os.name != "nt":
        return
    script = ("$ErrorActionPreference = 'Stop'; Get-PnpDevice -PresentOnly | "
              "Where-Object { $_.InstanceId -match 'VID_303A|VID_0000' } | "
              "ForEach-Object { 'Windows: ' + $_.Status + ', ' + $_.ConfigManagerErrorCode + ', ' + "
              "$_.Class + ', ' + $_.FriendlyName + ', ' + ($_.InstanceId -replace '\\\\[^\\\\]*$', '') }")
    try:
        result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=20, check=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError) as exc:
        job._append_log(f"Windows device check failed: {type(exc).__name__}")
        return
    lines = [line.strip() for line in result.stdout.decode("utf-8", "replace").splitlines() if line.strip()]
    for line in lines[:12] or ["Windows: no ESP32 USB device is present"]:
        job._append_log(line)


def _enter_bootloader(job, original, scan):
    """Use the Arduino native USB reset sequence used by flash_omni.py."""
    import serial
    job._set_phase("connecting")
    job._append_log("Requesting the ROM bootloader on " + original["device"])
    original["reset_at"] = time.monotonic()
    job._append_log(f"1200 baud reset, USB location {original['location'] or 'unknown'}. "
                    "Waiting for the ESP32-S2 bootloader (303A:0002).")
    try:
        with serial.Serial(original["device"], baudrate=1200):
            pass
    except (serial.SerialException, OSError) as exc:
        # The port can disappear during open as the chip resets.
        job._append_log(f"Reset request: {exc}")
    port = _wait_for_port(job, original, scan, True, time.monotonic() + BOOTLOADER_WAIT_S)
    if port or job._abort_event.is_set():
        return port
    candidates = _scan_during_reset(scan)
    if candidates is not None and _present(original, candidates):
        # The board ignored the request. The caller tries esptool's reset.
        job._append_log(f"{original['device']} still shows firmware. Trying esptool reset.")
        return None
    # The board did reset. Windows can take much longer than a normal
    # enumeration the first time it sets up the bootloader's COM port.
    job._append_log(original["device"] + " disconnected. Waiting for the bootloader port. "
                    "If nothing happens, hold BOOT, tap RESET, then release BOOT.")
    port = _wait_for_port(job, original, scan, True, time.monotonic() + BOOTLOADER_SETUP_WAIT_S)
    if port or job._abort_event.is_set():
        return port
    candidates = _scan_during_reset(scan) or []
    if _present(original, candidates):
        return None
    job._append_log(f"No bootloader port matched {original['device']} (USB location {original['location'] or 'unknown'}).")
    for p in candidates:
        job._append_log(f"Found {p['device']}: {'bootloader' if p['bootloader'] else 'firmware'}, "
                        f"USB location {p['location'] or 'unknown'}, {p['desc']}")
    if not candidates:
        job._append_log("Found no other boards.")
    _log_windows_usb(job)
    raise ValueError("The board restarted, but its bootloader port was not found. Refresh the ports. If one is "
                     "marked Bootloader, select it and retry. If not, hold BOOT, tap RESET, release BOOT, then refresh.")


def run(job, scan, write):
    candidates = scan()
    original = dict(selected(candidates, job.receiver))
    original["others"] = {p["device"] for p in candidates} - {original["device"]}
    with job._lock:
        job.port = original["device"]
    previous = None
    boot_port = job.port if original["bootloader"] else None
    if not boot_port:
        previous = _preflight(job, job.port)
        if job._abort_event.is_set():
            return
        candidates = scan()
        selected(candidates, job.receiver)
        original["others"].update(p["device"] for p in candidates if p["device"] != original["device"])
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
