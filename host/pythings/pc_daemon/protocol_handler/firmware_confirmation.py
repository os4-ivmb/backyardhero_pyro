"""Confirm the version reported *after* a firmware transfer, never a cached status."""
import hashlib
import time


def check_staged(expected, data, key="sha256"):
    return hashlib.sha256(data).hexdigest() == expected.get(key)


def report(message):
    # Older dedicated bases don't forward rd and can only use nRF24.
    return time.monotonic(), message.get("fw"), message.get("bt"), message.get("rd", 0)


def confirm(expected, running, read, request=None, timeout=12):
    """read() is scoped to one receiver ident or to the connected USB base."""
    start = time.monotonic()
    reported = None
    wanted = (expected or {}).get("version")
    reason = "no fresh version report"
    if not wanted:
        reason = "no expected version"
    else:
        next_query = start
        while time.monotonic() < start + timeout:
            if request and time.monotonic() >= next_query:
                request()
                next_query = time.monotonic() + 2
            sample = read()
            if sample and sample[0] > start:
                _, reported, board, radio = sample
                if board != int(expected["product"] == "omni") or radio != expected["radio"]:
                    reason = "board or radio missing or changed"
                elif reported != wanted:
                    reason = f"expected v{wanted}, reported {reported}"
                elif running == wanted:
                    reason = f"v{wanted} reported again. Cannot distinguish same-version builds"
                    break
                else:
                    return {"verified": True, "reported_version": reported, "error": None}
            time.sleep(0.2)
    return {"verified": False, "reported_version": reported,
            "error": f"Transfer finished. Update unconfirmed ({reason})."}
