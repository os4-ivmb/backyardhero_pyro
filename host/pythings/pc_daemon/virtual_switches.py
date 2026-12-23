"""Virtual Show start / Arm / Manual fire switches for a switchless Omni base.

A switchless base has no physical switches, so this panel supplies the three
levels GPIOHandler.read_key() hands to the rest of the daemon. A Settings
override still wins over it, input by input, and nothing here can create,
change or clear one.

One session lasts from the first report of the switchless role until the link
is reopened or physical switches are reported. Every session starts with all
three switches off and no lock. Like the overrides, it lives in memory only.

The password never reaches the daemon. The web API hashes it with the lock's
salt (`lock_id`) and sends the digest; see util/virtualSwitchLock.js.
"""
import hmac
import threading
import uuid
from collections import deque

KEYS = ("switch", "arm", "manfire")
RESULTS_KEPT = 8


class VirtualSwitchError(Exception):
    """A refused command. The message is shown to the operator."""


class VirtualSwitches:
    def __init__(self):
        self._lock = threading.Lock()
        self._clear()

    def _clear(self):
        self._session = None
        self._values = dict.fromkeys(KEYS, False)
        self._lock_id = None
        self._digest = None
        self._results = deque(maxlen=RESULTS_KEPT)

    def begin(self):
        """The switchless role was confirmed. True when a session started,
        False when one is already in progress (values and lock are kept)."""
        with self._lock:
            if self._session is not None:
                return False
            self._clear()
            self._session = uuid.uuid4().hex
            return True

    def end(self):
        """Discard the values and the lock. True when a session ended."""
        with self._lock:
            ended = self._session is not None
            self._clear()
            return ended

    def value(self, key):
        """True / False for a virtual switch, None when no session exists and
        the physical reading applies."""
        with self._lock:
            return self._values.get(key) if self._session is not None else None

    def _require_session(self, session):
        # A command written for an earlier session must never land on this one.
        if self._session is None or session != self._session:
            raise VirtualSwitchError("The base connection changed. Check the switches and try again.")

    def set(self, session, key, on):
        with self._lock:
            self._require_session(session)
            if key not in self._values or not isinstance(on, bool):
                raise VirtualSwitchError("Invalid virtual switch.")
            if self._lock_id is not None:
                raise VirtualSwitchError("Virtual switches are locked.")
            self._values[key] = on

    def lock(self, session, lock_id, digest):
        with self._lock:
            self._require_session(session)
            if self._lock_id is not None:
                raise VirtualSwitchError("Virtual switches are already locked.")
            if not (isinstance(lock_id, str) and lock_id and isinstance(digest, str) and digest):
                raise VirtualSwitchError("Could not lock the virtual switches.")
            self._lock_id, self._digest = lock_id, digest

    def unlock(self, session, lock_id, digest):
        with self._lock:
            self._require_session(session)
            if self._lock_id is None:
                raise VirtualSwitchError("Virtual switches are already unlocked.")
            if lock_id != self._lock_id:
                raise VirtualSwitchError("The lock changed. Try again.")
            if not isinstance(digest, str) or not hmac.compare_digest(
                    digest.encode(), self._digest.encode()):
                raise VirtualSwitchError("Incorrect password. Switches remain locked.")
            self._lock_id = self._digest = None

    def note_result(self, cmd_id, error=None):
        """Remember how a command ended so the view that sent it can tell."""
        with self._lock:
            if self._session is not None and cmd_id:
                self._results.append({"cmd_id": cmd_id, "ok": error is None, "error": error})

    def snapshot(self):
        """State for the UI. The digest is never part of it."""
        with self._lock:
            if self._session is None:
                return None
            return {
                "session": self._session,
                "values": dict(self._values),
                "locked": self._lock_id is not None,
                "lock_id": self._lock_id,
                "results": list(self._results),
            }
