"""Sync test: a click track and matching flashes, to set a show's audio offset
before that show is loaded.

It is a blank show. handler.load_show() and handler.run_show() load, start and
time it, and the flashes are a show's own beat sync flashes, so an offset that
is right here is right for the real show. What differs is only around that: a
shorter countdown, an end after the asked time, and an unload when it is over.

It cannot fire a cue. A receiver does not start a show that holds nothing, so
the blank one has a single cue for each receiver, 23 days in and on an output
with nothing connected. The host's own list of cues to fire is empty. A
receiver that has no free output is left out. A test does not start while
anything on the field holds a show.

BPM, first beat and length have to match SYNC_TEST in the web app's
util/syncTest.js and the click track (scripts/make-sync-click.py).
"""

import threading
import time

BPM = 80
INTERVAL_MS = 750
FIRST_BEAT_MS = 750      # the click track starts with one silent beat
MIN_DURATION_S = 5
MAX_DURATION_S = 60
MAX_OFFSET_MS = 5000

MAX_CLOCK_JUMP_S = 60    # nowhere near BLANK_CUE_MS

# What the receivers know the blank show as. Their status frame has 14 bits for
# the ID, so a higher one would never be reported back as loaded.
SHOW_ID = 0x3FFF
BLANK_CUE_MS = 2_000_000_000
# In place of SHOW_START_TIME_SECONDS and ABORT_PRE_START_SECONDS. There is
# nobody to clear away from the flashes.
START_LEAD_S = 10
ABORT_PRE_START_S = 3

DONGLE_CAP_BEAT_FLASH = 0x10
RX_CAP_BEAT_FLASH = 0x20


class SyncTestError(Exception):
    pass


class SyncTest:
    def __init__(self, handler):
        self.handler = handler
        self._lock = threading.Lock()
        self._test = None        # what the UI and the host audio player follow
        self._stop = threading.Event()
        self._thread = None
        self._clock = 0.0        # wall clock minus monotonic, at the start

    # --- What could run ---------------------------------------------------

    def _free_cue(self, ident, receiver, status):
        """(zone, cue number) of an output with nothing connected, or None."""
        continuity = status.get("continuity")
        if not isinstance(continuity, (list, tuple)) or len(continuity) != 2:
            return None
        outputs = status.get("cuesAvailable")
        for zone, cues in (receiver.get("cues") or {}).items():
            for cue in sorted((int(c) for c in cues), reverse=True):
                if not 1 <= cue <= 128 or (outputs is not None and cue > int(outputs)):
                    continue
                if int(continuity[(cue - 1) // 64]) >> ((cue - 1) % 64) & 1:
                    continue
                if self.handler.resolve_zone_target_to_device_id(zone, cue) == ident:
                    return zone, cue
        return None

    def _survey(self):
        """({receiver that can flash: its free cue}, skipped [{id, reason}],
        ones holding a show, ones with a cue switched on by hand)"""
        handler = self.handler
        ready, skipped, loaded, on = {}, [], [], []
        for ident, receiver in list(handler.receivers.items()):
            if receiver.get("type") == "BILUSOCN_433_TX_ONLY" or not handler.receiver_is_connected(ident):
                continue
            status = receiver.get("status") or {}
            # A blank show left on a receiver that missed the unload is no
            # obstacle: the next load replaces it.
            if status.get("showId") != SHOW_ID and any(
                    status.get(k) for k in ("showId", "loadComplete", "startReady", "playing", "paused")):
                loaded.append(ident)
            elif status.get("controlOn"):
                on.append(ident)
            if receiver.get("dmx"):
                skipped.append({"id": ident, "reason": "dmx"})
            elif not int(status.get("rxCaps") or 0) & RX_CAP_BEAT_FLASH:
                skipped.append({"id": ident, "reason": "firmware"})
            else:
                cue = self._free_cue(ident, receiver, status)
                if cue:
                    ready[ident] = cue
                else:
                    skipped.append({"id": ident, "reason": "wired"})
        return ready, skipped, loaded, on

    def _problem(self, ready, skipped, loaded, on):
        """Why a test can't start now, or None."""
        handler, parent = self.handler, self.handler.parent
        if (handler.show_loaded or handler.load_waiting or handler.running_show
                or handler.status.name in ("LOADING", "START_PENDING", "START_CONFIRMED", "STARTED")):
            return "a show is loaded. Unload it first"
        if loaded:
            return f"{', '.join(loaded)} still {'hold' if len(loaded) > 1 else 'holds'} a show. Unload first"
        if on:
            return f"a cue on {', '.join(on)} is switched on. Turn it off first"
        if any(d is not None and d.is_busy() for d in (
                getattr(handler, "ota_driver", None), getattr(handler, "dongle_flash_driver", None))):
            return "a firmware update is in progress"
        if not int(getattr(parent, "dongle_caps", 0) or 0) & DONGLE_CAP_BEAT_FLASH:
            return "the base is not connected, or its firmware has no beat flashes"
        if not ready:
            reasons = {s["reason"] for s in skipped}
            if "wired" in reasons:
                return "it needs a receiver with at least one output that has nothing connected"
            if "firmware" in reasons:
                return "the receivers' firmware has no beat flashes"
            return "no cue receivers are connected"
        return None

    def active(self):
        return self._test is not None

    def snapshot(self):
        ready, skipped, loaded, on = self._survey()
        test = self._test
        if test:
            # Only from the confirmed start on: before, it is the last show's.
            started = self.handler.status.name in ("START_CONFIRMED", "STARTED")
            test = {**test, "sst": self.handler.show_start_time if started else None,
                    "stopping": self._stop.is_set()}
        return {
            "test": test,
            "problem": None if test else self._problem(ready, skipped, loaded, on),
            "receivers": sorted(ready),
            "skipped": skipped,
            "loaded": loaded,
        }

    # --- What run_show() asks ---------------------------------------------

    def start_times(self):
        """(countdown, how long before its end every receiver has to be ready)
        in seconds, or None when the show is not a test."""
        return (START_LEAD_S, ABORT_PRE_START_S) if self.active() else None

    def end_seconds(self):
        """Show time the test ends at, or None when the show is not a test."""
        test = self._test
        return (test["first_ms"] + test["count"] * test["interval_ms"]) / 1000 if test else None

    def clock_jumped(self):
        """Whether this computer's clock was changed during a test. The new
        time must not reach the receivers: weeks ahead, it would bring the
        blank show's cue due."""
        return self.active() and abs(time.time() - time.monotonic() - self._clock) > MAX_CLOCK_JUMP_S

    # --- Running ----------------------------------------------------------

    def start(self, show_id, duration_s, offset_ms=0):
        """Begin a test. Raises SyncTestError with the reason it can't."""
        if self.active():
            if not self._stop.is_set():
                raise SyncTestError("a sync test is already running")
            self.stop(wait_s=5)
        survey = self._survey()
        ready, problem = survey[0], self._problem(*survey)
        if problem:
            raise SyncTestError(problem)
        duration_s = min(MAX_DURATION_S, max(MIN_DURATION_S, int(duration_s)))
        test = {
            "show_id": show_id,      # the staged show it is for
            "bpm": BPM,
            "first_ms": FIRST_BEAT_MS,
            "interval_ms": INTERVAL_MS,
            "count": duration_s * 1000 // INTERVAL_MS,
            "duration_s": duration_s,
            "offset_ms": self._offset(offset_ms),
            "receivers": sorted(ready),
        }
        self._clock = time.time() - time.monotonic()
        stop = self._stop = threading.Event()
        with self._lock:
            self._test = test
        self._thread = threading.Thread(target=self._run, args=(test, ready, stop),
                                        name="sync-test", daemon=True)
        self._thread.start()

    @staticmethod
    def _offset(value):
        return min(MAX_OFFSET_MS, max(-MAX_OFFSET_MS, int(round(float(value or 0)))))

    def set_offset(self, offset_ms):
        """The operator moved the audio. The flashes stay where they are."""
        with self._lock:
            if self._test is not None:
                self._test = {**self._test, "offset_ms": self._offset(offset_ms)}

    def stop(self, wait_s=0):
        """End the test. It stops and unloads on its own thread; `wait_s` is
        how long to wait for that."""
        if not self.active():
            return
        self._stop.set()
        self.handler.request_load_abort()
        if wait_s and self._thread is not threading.current_thread():
            self._thread.join(timeout=wait_s)

    def _stop_show(self, stop, done):
        # Again and again, because run_show() clears the event as it begins.
        stop.wait()
        while not done.wait(0.05):
            self.handler.schedule_stop_event.set()

    def _run(self, test, ready, stop):
        handler, parent = self.handler, self.handler.parent
        done = threading.Event()
        threading.Thread(target=self._stop_show, args=(stop, done), name="sync-test-stop", daemon=True).start()
        try:
            handler.beat_flash = {k: test[k] for k in ("count", "first_ms", "interval_ms", "bpm")}
            handler.load_show([{"startTime": BLANK_CUE_MS / 1000, "duration": 0, "zone": zone, "target": cue,
                                "id": f"sync-test-{ident}"} for ident, (zone, cue) in ready.items()], SHOW_ID)
            while handler.load_waiting and not stop.wait(0.05):
                pass
            if handler.show_loaded and not stop.is_set():
                handler.firing_array = []       # nothing for the host to fire
                handler.run_show()
            if handler.errors and not stop.is_set():
                parent.write_error("The sync test stopped. " + " ".join(handler.errors))
        except Exception as e:
            parent.write_error(f"The sync test stopped: {e}")
        finally:
            stop.set()
            done.set()
            try:
                self._unload()
            except Exception as e:
                parent.write_error(f"Unloading after the sync test failed: {e}")
            with self._lock:
                self._test = None
            parent.mark_state_dirty()

    def _unload(self):
        handler, parent = self.handler, self.handler.parent
        # The same stop as a show's, repeated and checked, also when the test
        # ran its time. Skipped when one has just been sent.
        handler._stop_from_show_thread("sync test over")
        # A protocol change can have replaced this handler in the meantime.
        (parent if getattr(parent, "protocol_handler", None) is handler else handler).unload_show()
        handler.running_show = False
        handler.status = type(handler.status).STANDBY
