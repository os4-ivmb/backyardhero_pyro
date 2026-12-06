"""byh_omni v45 RF2 network key (docs/SX_RF2_PLAN.md 4.2, task T9).

One 128-bit key per installation, generated here on first use and kept in
$BYH_CONFIG_DIR/rf_network_key (hex, mode 0600). It is provisioned into the
base and every omni over USB serial (`SETKEY`, flash_omni.py --rf-key auto).
Devices only ever report its fingerprint, which this module computes the
same way as the firmware (rf2::keyFingerprint).
"""
from __future__ import annotations

import hashlib
import os
import re
import secrets

_HEX32 = re.compile(r"[0-9a-f]{32}")


def key_path() -> str:
    return os.path.join(os.environ.get("BYH_CONFIG_DIR", "/config"), "rf_network_key")


def fingerprint(hex_key: str) -> str:
    """SHA-256("byh-rf2-fp" || key), first 2 bytes as 4 hex digits."""
    return hashlib.sha256(b"byh-rf2-fp" + bytes.fromhex(hex_key)).digest()[:2].hex()


def load(path: str | None = None) -> str | None:
    """The stored key (lower-case hex), or None if there is none or it's
    malformed."""
    try:
        with open(path or key_path(), encoding="ascii") as f:
            value = f.read().strip().lower()
    except OSError:
        return None
    return value if _HEX32.fullmatch(value) else None


def load_or_create(path: str | None = None) -> str:
    """The stored key, generating and saving a new one if there is none.
    Never overwrites an existing file."""
    path = path or key_path()
    existing = load(path)
    if existing:
        return existing
    value = secrets.token_hex(16)
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    # Write a temp file, then link it into place: a crash mid-write never
    # leaves a half-written key, and os.link fails rather than overwrite.
    tmp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="ascii") as f:
            f.write(value + "\n")
            f.flush()
            os.fsync(f.fileno())
        if os.path.exists(path):
            # A malformed leftover (e.g. empty after a crash on an older
            # build): keep it as .bad and replace it with the new key.
            os.replace(path, path + ".bad")
        os.link(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass
    return value


def status(host_fp: str | None, device_fp: str | None) -> str:
    """'match' / 'mismatch' / 'unprovisioned' (device has no key) /
    'unknown' (device doesn't report one: older firmware or not heard)."""
    if device_fp is None:
        return "unknown"
    if device_fp == "none":
        return "unprovisioned"
    return "match" if host_fp and device_fp == host_fp else "mismatch"
