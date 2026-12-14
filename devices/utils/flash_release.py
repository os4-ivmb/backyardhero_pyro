"""Shared USB update checks. Keep build selection independent of directory history."""
import json
from pathlib import Path
import re
import time

from firmware import profile, validate_app


def select_app(product, directory, explicit=None):
    meta = profile(product)
    path = Path(explicit).resolve() if explicit else directory / f"{meta['project']}_v{meta['version']}.bin"
    if not path.is_file():
        raise SystemExit(f"Missing {path}. Build {product} or use --bin with an exact release.")
    image = path.read_bytes()
    if explicit:
        match = re.match(rb"byh-[a-z]+ ([1-9]\d{0,2})\b", image[48:80])
        if not match or int(match[1]) > 255:
            raise SystemExit("Missing firmware version. Select a current release.")
        meta["version"] = match[1].decode()
    try:
        validate_app(image, meta)
    except ValueError as e:
        raise SystemExit(str(e)) from e
    return path, int(meta["version"])


def reported_version(product, line):
    if product == "dongle":
        try:
            data = json.loads(line)
        except ValueError:
            return None
        if isinstance(data, dict) and data.get("bt") == 0 and "timestamp" in data:
            return data.get("fw")
    elif line.startswith("NODE_ID=") and (" RADIO=" in line) == (product == "omni"):
        match = re.search(r"\bFW=(\d+)\b", line)
        if match:
            return int(match[1])
    return None


def confirm_version(product, port, wanted, timeout=15):
    """Only claim a running version. USB reports cannot attest the build digest."""
    import serial
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        try:
            with serial.Serial(port, baudrate=115200, timeout=0.5, write_timeout=1) as stream:
                stream.reset_input_buffer()
                query_at = 0
                while time.monotonic() < until:
                    if product != "dongle" and time.monotonic() >= query_at:
                        stream.write(b"GETID\n")
                        query_at = time.monotonic() + 1
                    line = stream.readline().decode("ascii", "replace").strip()
                    actual = reported_version(product, line)
                    if actual is None:
                        continue
                    if actual != wanted:
                        raise SystemExit(f"Transfer finished. Expected {product} v{wanted}, reported v{actual}.")
                    print(f"Confirmed {product} reports v{actual} on {port}.")
                    return
        except (OSError, serial.SerialException):
            time.sleep(0.4)
    raise SystemExit(f"Transfer finished. Running {product} version unconfirmed on {port}.")
