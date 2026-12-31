"""Virtual Show start / Arm / Manual fire switches for a switchless Omni base.

A switchless base has no physical switches, so this panel supplies the three
levels GPIOHandler.read_key() hands to the rest of the daemon. A Settings
override still wins over it, input by input, and nothing here can create,
change or clear one.

A base that is a WiFi hub holds the switches itself (byh_omni v60), because a
phone can use them too. Then this is only the panel: `remote` is set, edits go
to the base as `vsw` lines, and the levels are whatever the base reports.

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
BASE_NAMES = {"switch": "start", "arm": "arm", "manfire": "manual"}
# Status `caps` bit: the base holds its own virtual switches.
CAPS_BASE_SWITCHES = 0x800
RESULTS_KEPT = 8


class VirtualSwitchError(Exception):
    """A refused command. The message is shown to the operator."""


class VirtualSwitches:
    def __init__(self):
        self._lock = threading.Lock()
        self._clear()

    def _clear(self):
        self._session = None
        self._remote = False
        self._pending = {}
        self._values = dict.fromkeys(KEYS, False)
        self._lock_id = None
        self._digest = None
        self._results = deque(maxlen=RESULTS_KEPT)

    def begin(self, remote=False):
        """The switchless role was confirmed. True when a session started,
        False when one is already in progress (values and lock are kept)."""
        with self._lock:
            if self._session is not None:
                return False
            self._clear()
            self._session = uuid.uuid4().hex
            self._remote = remote
            return True

    @property
    def remote(self):
        with self._lock:
            return self._remote

    def end(self):
        """Discard the values and the lock. True when a session ended."""
        with self._lock:
            ended = self._session is not None
            self._clear()
            return ended

    def value(self, key):
        """True / False for a virtual switch. None when the level the base
        reports applies: no session, or a base that holds the switches."""
        with self._lock:
            if self._session is None or self._remote:
                return None
            return self._values.get(key)

    def _require_session(self, session):
        # A command written for an earlier session must never land on this one.
        if self._session is None or session != self._session:
            raise VirtualSwitchError("The base connection changed. Check the switches and try again.")

    def set(self, session, key, on, cmd_id=None):
        """Change a switch. For a base that holds them, returns the line to
        send; its reply goes to base_reply()."""
        with self._lock:
            self._require_session(session)
            if key not in self._values or not isinstance(on, bool):
                raise VirtualSwitchError("Invalid virtual switch.")
            if self._lock_id is not None:
                raise VirtualSwitchError("Virtual switches are locked.")
            if not self._remote:
                self._values[key] = on
                return None
            token = uuid.uuid4().hex[:16]
            while len(self._pending) >= RESULTS_KEPT:
                self._pending.pop(next(iter(self._pending)))
            self._pending[token] = cmd_id
            return f"vsw {BASE_NAMES[key]} {int(on)} {token}"

    def base_reply(self, token, ok, error):
        """The base answered a `vsw` line. True when it was one of ours."""
        with self._lock:
            if not isinstance(token, str) or token not in self._pending:
                return False
            cmd_id = self._pending.pop(token)
        self.note_result(cmd_id, None if ok is True else str(error or "The base refused the change."))
        return True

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

    def snapshot(self, reported=None):
        """State for the UI. The digest is never part of it. `reported` is
        the base's own levels, used when it holds the switches."""
        with self._lock:
            if self._session is None:
                return None
            return {
                "session": self._session,
                "values": dict(reported or {}) if self._remote else dict(self._values),
                "locked": self._lock_id is not None,
                "lock_id": self._lock_id,
                "results": list(self._results),
            }
