"""DMX receivers: status, show loading and manual looks.

The radio side is specified in dmx/FIRMWARE_SPEC.md. What matters here:

- A delivered command (result 1) only means the radio message arrived. What
  the receiver made of it is in its next `dmxupd` line.
- The host omni has 8 message slots for loading and 4 for live commands.
- A receiver's own hold can only end at zero. Any other ending, such as a
  head going home, is a second command sent from here.
- Stop, reset and show start zero every channel, so each also cancels the
  second commands still waiting here.
"""

import random
import threading
import time
from collections import deque

from dmx_compile import (
    PIECE_SIZES, SET_LIMITS, UNIVERSE, DmxError, Fixture, compile_manual,
    compile_show, encode_events, end_ms, runs_for, set_lines, show_crc, wire_time,
)

from .CommandWindow import (
    RESULT_DELIVERED, RESULT_DROPPED, RESULT_NAMES, RESULT_REJECTED,
)

DONGLE_CAP_DMX = 0x200

(STATE_EMPTY, STATE_LOADING, STATE_LOADED, STATE_PLAYING,
 STATE_PAUSED, STATE_ENDED, STATE_FAILED) = range(7)
ERROR_NO_MEMORY, ERROR_INCOMPLETE = 2, 3
LOAD_ERRORS = {1: "refused the show", 2: "has no memory for a show", 3: "is missing data",
               4: "got damaged data", 5: "found a bad event"}

LOAD_IN_FLIGHT = 8
LIVE_IN_FLIGHT = 4
# How far to send ahead of what the receiver has confirmed. A piece that
# arrives out of order is delivered but ignored, and only dmxupd shows it.
LOAD_AHEAD = 64
LOAD_ATTEMPTS = 3
LOAD_STALL_S = 15.0
STATUS_WAIT_S = 3.0
LIVE_RETRIES = 3

_FIELDS = {"st": "state", "flt": "fault", "err": "error", "fps": "fps", "gen": "gen",
           "seq": "seq", "crc": "crc", "ev": "events", "lit": "lit", "rdm": "rdm"}


class _Aborted(Exception):
    pass


class DmxControl:
    def __init__(self, handler):
        self.handler = handler
        self.show = {}              # ident -> plan of the show being loaded or loaded
        self.warnings = []          # from compiling that show
        self._seen = threading.Condition()
        self._status = {}           # ident -> (monotonic, {...})
        self._gen = {}              # ident -> last load number used
        # Live commands and timed returns share one lock, so a stop can never
        # land between a return being due and it being sent. Results arrive
        # with the command window's lock held. That lock is taken inside this
        # one when sending, so results only go on _done and never lock here.
        self._live = threading.RLock()
        self._wake = threading.Event()
        self._done = deque()        # (item, stop count, result)
        self._queue = deque()       # [ident, line, key, retries]
        self._in_flight = 0
        self._stops = {}            # ident -> times its queue was dropped
        self._returns = []          # [due, ident, levels, pairs, fade]
        self._levels = {}           # ident -> {channel: (value, until, opened)}
        self._zeroed = set()        # idents whose other channels are known to be zero
        self._touched = set()       # idents sent to since the last stop
        self._worker = None

    # --- Status -----------------------------------------------------------

    def supported(self):
        return bool(int(getattr(self.handler.parent, "dongle_caps", 0) or 0) & DONGLE_CAP_DMX)

    def _radio(self):
        return 1 if getattr(self.handler.parent, "dongle_radio", 0) == 1 else 0

    def feed(self, msg):
        """A dmxupd line from the host omni."""
        ident = msg.get("i")
        receiver = self.handler.receivers.get(ident)
        if receiver is None or self.handler.is_receiver_ignored(ident):
            return
        try:
            status = {name: int(msg.get(key) or 0) for key, name in _FIELDS.items()}
        except (TypeError, ValueError):
            print(f"DMX: bad status {msg!r}")
            return
        with self._seen:
            self._status[ident] = (time.monotonic(), status)
            self._seen.notify_all()
        receiver["dmx"] = {**status, "at": int(time.time() * 1000)}

    def status(self, ident):
        entry = self._status.get(ident)
        return entry[1] if entry else None

    def label(self, ident):
        name = (self.handler.receivers.get(ident) or {}).get("label")
        return f"{name} ({ident})" if name and name != ident else str(ident)

    def lit_since_stop(self, ident):
        """Still lit although nothing was sent to it since the last stop."""
        status = self.status(ident)
        return bool(status and status["lit"] and ident not in self._touched)

    def snapshot(self):
        return {
            "supported": self.supported(),
            "warnings": list(self.warnings),
            "show": {ident: {"pieces": plan["pieces"], "bytes": len(plan["data"]), "gen": plan["gen"]}
                     for ident, plan in list(self.show.items())},
        }

    # --- Shows ------------------------------------------------------------

    def prepare(self, receivers):
        """Compile a show's looks. `receivers` is
        {ident: {"fixtures": [...], "looks": [(start_ms, look)], "extra": [...]}}.
        """
        self.clear_show()
        plans, warnings = {}, []
        for ident, entry in receivers.items():
            if ident not in self.handler.receivers:
                raise DmxError(f"DMX receiver {ident} is missing or disabled")
            events, notes = compile_show(entry.get("fixtures"), entry.get("looks"), entry.get("extra"))
            warnings += [f"{self.label(ident)}: {note}" for note in notes]
            if not events:
                # The receiver refuses an empty show, and has nothing to light.
                warnings.append(f"{self.label(ident)} has no fixtures, so nothing is loaded on it")
                continue
            data = encode_events(events)
            size = PIECE_SIZES[self._radio()]
            plans[ident] = {"data": data, "crc": show_crc(data), "end": end_ms(events) / 1000.0,
                            "size": size, "pieces": -(-len(data) // size), "gen": 0}
        if plans and not self.supported():
            raise DmxError("The base's firmware does not support DMX. Update the base first")
        self.show, self.warnings = plans, warnings
        return plans

    def clear_show(self):
        self.show, self.warnings = {}, []

    def end_seconds(self):
        return max((plan["end"] for plan in list(self.show.values())), default=0)

    def load_allowance_s(self):
        """Extra time a show load may take because of its lighting."""
        return sum(10 + len(plan["data"]) / 1500.0 for plan in list(self.show.values()))

    def loaded(self, ident):
        plan, status = self.show.get(ident), self.status(ident)
        return bool(plan and status and plan["gen"] and status["state"] == STATE_LOADED
                    and status["gen"] == plan["gen"] and status["crc"] == plan["crc"])

    def not_loaded(self):
        return [ident for ident in list(self.show) if not self.loaded(ident)]

    def start_load(self, show_id, abort, on_fail):
        threading.Thread(target=self._load_all, args=(dict(self.show), show_id, abort, on_fail),
                         name="dmx-load", daemon=True).start()

    def _load_all(self, plans, show_id, abort, on_fail):
        # One at a time: the host omni's loading slots are shared by them all.
        for ident, plan in plans.items():
            try:
                self._load_one(ident, plan, show_id, abort)
            except _Aborted:
                return
            except Exception as e:
                if not isinstance(e, DmxError):
                    import traceback
                    traceback.print_exc()
                if not abort.is_set():
                    on_fail(f"Loading the lights on {self.label(ident)} failed: {e}")
                return

    def _next_gen(self, ident):
        """One higher than the last load, so the low byte always changes.
        A restarted daemon carries on from what the receiver reports."""
        status = self.status(ident)
        last = self._gen.get(ident) or (status or {}).get("gen") or random.randrange(1, 65535)
        self._gen[ident] = last % 65535 + 1
        return self._gen[ident]

    def _submit(self, line, priority=False):
        window = self.handler._window()
        if window is None or not window.enabled:
            raise DmxError("the base is not answering")
        return window.submit(line, priority=priority)

    def _wait_status(self, ident, accept, timeout, abort, after=0.0):
        """The next status newer than `after` that `accept` takes, or None."""
        deadline = time.monotonic() + timeout
        with self._seen:
            while True:
                if abort.is_set():
                    raise _Aborted()
                at, status = self._status.get(ident, (0.0, None))
                if status and at >= after and accept(status):
                    return status
                left = deadline - time.monotonic()
                if left <= 0:
                    return None
                self._seen.wait(min(left, 0.1))

    def _deliver(self, line, abort):
        """Send one load command, trying again if it does not arrive."""
        result = None
        for _ in range(3):
            if abort.is_set():
                raise _Aborted()
            result = self._submit(line).result(timeout=30)
            if result == RESULT_DELIVERED:
                return
            if result == RESULT_REJECTED:
                raise DmxError("it does not report a DMX board, or it is not connected")
            abort.wait(0.2)
        raise DmxError(RESULT_NAMES.get(result, str(result)))

    def _load_one(self, ident, plan, show_id, abort):
        data, crc = plan["data"], plan["crc"]
        problem = "it did not confirm the show"
        for _ in range(LOAD_ATTEMPTS):
            gen = plan["gen"] = self._next_gen(ident)
            print(f"DMX: loading {len(data)} bytes on {ident} (load {gen})")
            sent = time.monotonic()
            self._deliver(f"dmxbegin {ident} {show_id} {gen} {len(data)} {crc} 0", abort)
            status = self._wait_status(ident, lambda s: s["gen"] == gen, STATUS_WAIT_S, abort, sent)
            if status is None:
                # A begin it refuses does not change the load number.
                status = self.status(ident)
                if status and status["state"] == STATE_FAILED:
                    problem = "it " + LOAD_ERRORS.get(status["error"], "refused the show")
                    if status["error"] == ERROR_NO_MEMORY:
                        break
                continue
            for _resume in range(20):
                if status is None or status["state"] == STATE_FAILED:
                    break
                self._send_pieces(ident, plan, gen, status["seq"], abort)
                sent = time.monotonic()
                self._deliver(f"dmxcommit {ident} {gen} {crc}", abort)
                status = self._wait_status(
                    ident, lambda s: s["gen"] == gen and (
                        s["state"] in (STATE_LOADED, STATE_FAILED) or s["error"] == ERROR_INCOMPLETE),
                    STATUS_WAIT_S, abort, sent)
                if status and status["state"] == STATE_LOADED and status["crc"] == crc:
                    self.handler.updateRelevantStates()
                    return
                if status and status["error"] != ERROR_INCOMPLETE:
                    break
            if status:
                problem = "it " + LOAD_ERRORS.get(status["error"], "refused the show")
                if status["error"] == ERROR_NO_MEMORY:
                    break
        raise DmxError(problem)

    def _send_pieces(self, ident, plan, gen, seq, abort):
        data, size, count = plan["data"], plan["size"], plan["pieces"]
        in_flight = deque()
        confirmed, moved, answered = seq, time.monotonic(), time.monotonic()
        while True:
            if abort.is_set():
                raise _Aborted()
            now = time.monotonic()
            lost = False
            while in_flight and in_flight[0].done():
                result = in_flight.popleft().result()
                answered = now
                if result == RESULT_REJECTED:
                    raise DmxError("the base refused the data")
                lost = lost or result != RESULT_DELIVERED
            at, status = self._status.get(ident, (0.0, None))
            if status and status["gen"] == gen:
                if status["state"] == STATE_FAILED:
                    return
                if status["seq"] != confirmed:
                    confirmed, moved = status["seq"], now
            if confirmed >= count and not in_flight:
                return
            if now - moved > LOAD_STALL_S:
                raise DmxError(f"no progress after {confirmed} of {count} pieces")
            if lost:
                # Let the rest land, then resume where the receiver says.
                for future in in_flight:
                    future.result(timeout=30)
                in_flight.clear()
                fresh = self._wait_status(ident, lambda s: s["gen"] == gen, STATUS_WAIT_S,
                                          abort, time.monotonic())
                seq = fresh["seq"] if fresh else confirmed
                answered = time.monotonic()
                continue
            if seq < count and seq - confirmed < LOAD_AHEAD:
                if len(in_flight) < LOAD_IN_FLIGHT:
                    piece = data[seq * size:(seq + 1) * size]
                    in_flight.append(self._submit(f"dmxdata {ident} {gen} {seq} {piece.hex()}"))
                    seq += 1
                    continue
            elif not in_flight and (at > answered + 0.25 or now - answered > 1.5):
                # Everything was delivered and the receiver still wants more,
                # so a piece arrived out of order and was ignored.
                seq, answered = confirmed, now
                continue
            with self._seen:
                self._seen.wait(0.01)

    # --- Manual looks -----------------------------------------------------

    def _reachable(self, ident):
        if not self.supported():
            raise DmxError("The base's firmware does not support DMX. Update the base first")
        if ident not in self.handler.receivers:
            raise DmxError(f"{ident} is missing or disabled")
        if self.handler.is_receiver_ignored(ident) or not self.handler.receiver_is_connected(ident):
            raise DmxError(f"{self.label(ident)} is not connected")
        if self.status(ident) is None:
            raise DmxError(f"{self.label(ident)} does not report a DMX board")

    def run_looks(self, looks):
        """Run looks now. `looks` is [{"receiver", "fixture", "groups"}]. All
        of them are checked before any is sent."""
        if not isinstance(looks, list) or not looks:
            raise DmxError("There is no look to run")
        now = time.monotonic()
        plans = []
        for entry in looks:
            ident = str(entry.get("receiver") or "")
            self._reachable(ident)
            plans.append((ident, *compile_manual(
                Fixture(entry.get("fixture")), {"groups": entry.get("groups")},
                level_of=lambda ch, i=ident: self._level(i, ch, now),
                opened_until=lambda ch, value, i=ident: self._opened_until(i, ch, value, now),
            )))
        with self._live:
            for ident, runs, returns, opened in plans:
                self._send(ident, runs, opened)
                for item in returns:
                    self._returns.append([now + item.delay_ms / 1000.0, ident,
                                          dict(item.levels), set(item.pairs), item.fade_ms])
            self._start_worker()

    def release(self, targets):
        """Put fixtures back at rest. `targets` is [{"receiver", "fixtures"}].
        One unreachable receiver does not keep the others lit."""
        problems = []
        with self._live:
            for target in targets or []:
                ident = str(target.get("receiver") or "")
                try:
                    self._reachable(ident)
                    levels = {}
                    for entry in target.get("fixtures") or []:
                        levels.update(Fixture(entry).resting())
                    self._send(ident, runs_for(levels))
                except DmxError as e:
                    problems.append(str(e))
            self._start_worker()
        if problems:
            raise DmxError("; ".join(problems))

    def set_channels(self, ident, channel, values, hold_ms=0):
        """Raw levels, for checking a device type against a real light. Only
        the newest of a dragged fader's values is worth sending."""
        ident = str(ident or "")
        self._reachable(ident)
        try:
            channel, values = int(channel), [max(0, min(255, int(v))) for v in values]
        except (TypeError, ValueError):
            raise DmxError("Bad channel or level") from None
        if not values or channel < 1 or channel + len(values) - 1 > UNIVERSE:
            raise DmxError("Channels run from 1 to 512")
        levels = {channel + i: v for i, v in enumerate(values)}
        with self._live:
            self._send(ident, runs_for(levels, hold_ms=wire_time(hold_ms)),
                       key=(ident, channel, len(values)))
            self._start_worker()

    # The rest of this section runs with self._live held.

    def _send(self, ident, runs, opened=(), key=None):
        now = time.monotonic()
        levels = self._levels.setdefault(ident, {})
        taken = set()
        for run in runs:
            until = now + (run.fade_ms + run.hold_ms) / 1000.0 if run.hold_ms else None
            for i, value in enumerate(run.values):
                levels[run.channel + i] = (value, until, run.channel + i in opened)
                taken.add(run.channel + i)
        # Whatever takes a channel also takes over its pending return.
        for item in self._returns:
            if item[1] == ident:
                for ch in taken & set(item[2]):
                    del item[2][ch]
        self._returns = [item for item in self._returns if item[2]]
        self._touched.add(ident)
        if key is not None:
            self._queue = deque(item for item in self._queue if item[2] != key)
        for line in set_lines(ident, runs, SET_LIMITS[self._radio()]):
            self._queue.append([ident, line, key, LIVE_RETRIES])

    def _start_worker(self):
        if self._worker is None:
            self._worker = threading.Thread(target=self._live_loop, name="dmx-live", daemon=True)
            self._worker.start()
        self._wake.set()

    def _live_loop(self):
        """Sends live commands, no more at once than the host omni has slots
        for, and each return when it is due. Ends when there is nothing left."""
        while True:
            self._wake.clear()
            problems = []
            with self._live:
                while self._done:
                    problems += self._finish(*self._done.popleft())
                now = time.monotonic()
                due = [item for item in self._returns if item[0] <= now]
                self._returns = [item for item in self._returns if item[0] > now]
                for _at, ident, levels, pairs, fade in due:
                    self._send(ident, runs_for(levels, pairs, fade))
                while self._queue and self._in_flight < LIVE_IN_FLIGHT:
                    item = self._queue.popleft()
                    try:
                        future = self._submit(item[1], priority=True)
                    except DmxError as e:
                        self._queue.clear()
                        problems.append(f"Lights on {self.label(item[0])}: {e}.")
                        break
                    self._in_flight += 1
                    future.add_done_callback(self._note_result(item, self._stops.get(item[0], 0)))
                idle = not (self._queue or self._returns or self._in_flight or self._done)
                if idle:
                    self._worker = None
                next_due = min((item[0] for item in self._returns), default=None)
            for problem in problems:
                self.handler.parent.write_error(problem)
            if idle:
                return
            self._wake.wait(None if next_due is None else max(0.0, next_due - time.monotonic()))

    def _note_result(self, item, stops):
        def done(future):
            self._done.append((item, stops, future.result()))
            self._wake.set()
        return done

    def _finish(self, item, stops, result):
        self._in_flight -= 1
        # A stop drops queued commands on purpose, and they must stay gone.
        if result == RESULT_DELIVERED or stops != self._stops.get(item[0], 0):
            return []
        if result == RESULT_DROPPED and item[3] > 0:
            item[3] -= 1
            self._queue.appendleft(item)
            return []
        return [f"Lights on {self.label(item[0])}: a command was not delivered "
                f"({RESULT_NAMES.get(result, result)})."]

    # --- Levels -----------------------------------------------------------

    def _level(self, ident, ch, now):
        entry = self._levels.get(ident, {}).get(ch)
        if entry:
            return 0 if entry[1] is not None and entry[1] <= now else entry[0]
        status = self.status(ident)
        return 0 if ident in self._zeroed or (status and not status["lit"]) else None

    def _opened_until(self, ident, ch, value, now):
        entry = self._levels.get(ident, {}).get(ch)
        if not entry or not entry[2] or entry[0] != value:
            return 0
        return None if entry[1] is None else max(0, int((entry[1] - now) * 1000))

    def zeroed(self, idents):
        """Stop or reset: drop everything still to be sent to these receivers.
        Their channels are zero from here on."""
        idents = set(idents)
        with self._live:
            self._queue = deque(item for item in self._queue if item[0] not in idents)
            self._returns = [item for item in self._returns if item[1] not in idents]
            for ident in idents:
                self._stops[ident] = self._stops.get(ident, 0) + 1
                self._levels.pop(ident, None)
            self._zeroed |= idents
            self._touched -= idents
        self._wake.set()

    def show_started(self):
        """The show owns its receivers' channels now, so their levels are no
        longer known from what was sent by hand."""
        self.zeroed(self.show)
        with self._live:
            self._zeroed -= set(self.show)

    def close(self):
        """The handler is being replaced, so nothing more may go out."""
        self.zeroed(self.handler.receivers)
