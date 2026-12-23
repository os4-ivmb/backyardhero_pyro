"""A simulated cue receiver with control cues, for the mock bridge.

Follows docs/CONTROL_CUES_FIRMWARE_SPEC.md closely enough to exercise the
host: loading, what a stop, reset and pause do, holds that run out, and the
rule that a cue never both fires and switches.
"""

import binascii
import struct
import time
import zlib

EVENT = struct.Struct("<IIBHH")
MIN_PHASE_MS, MAX_HOLD_MS, ALL_CUES = 10, 15000, 255


class ControlReceiverSim:
    def __init__(self, ident, cues=8):
        self.ident, self.cues = ident, cues
        self.manual = {}            # position -> (on, off, started, ends) monotonic s
        self.fired = []             # manual fires that were accepted
        self.reset()

    def reset(self):
        self.show_id = self.expected = 0
        self.want = None            # (events, crc) of the control load
        self.data, self.events = {}, []
        self.fire = {}              # position -> ms
        self.start_ms = self.paused_at = None
        self.ended = set()          # events cut short by a manual command
        self.manual = {}

    # --- What it reports ---

    def loaded(self):
        return bool(self.show_id) and (self.expected or self.want) and len(self.fire) >= self.expected \
            and (not self.want or bool(self.events))

    def _show_ms(self):
        if self.start_ms is None:
            return None
        return (self.paused_at or time.time() * 1000) - self.start_ms

    def playing(self):
        now = self._show_ms()
        if now is None or now < 0:
            return False
        end = max([*self.fire.values(), *(e[0] + e[1] for e in self.events)], default=0)
        if now > end:
            self.reset()            # the show is over
            return False
        return True

    def paused(self):
        return self.paused_at is not None

    def active(self):
        """{position: (on ms, off ms, ms into the action)} running now."""
        out, mono = {}, time.monotonic()
        self.manual = {p: m for p, m in self.manual.items() if m[3] > mono}
        for p, (on, off, started, _ends) in self.manual.items():
            out[p] = (on, off, (mono - started) * 1000)
        if self.playing() and not self.paused():
            now = self._show_ms()
            for i, (start, duration, p, on, off) in enumerate(self.events):
                if start <= now < start + duration and i not in self.ended:
                    out[p] = (on, off, now - start)
        return out

    def outputs(self):
        """Positions whose output is on at this instant."""
        return {p for p, (on, off, t) in self.active().items() if not off or t % (on + off) < on}

    # --- Commands ---

    def handle(self, cmd, args):
        """False if the base would refuse the line."""
        try:
            return getattr(self, "_" + cmd, lambda _args: True)(args) is not False
        except (ValueError, IndexError, struct.error):
            return False

    def _startload(self, args):
        self.reset()
        self.expected, self.show_id = int(args[0]), int(args[1])

    def _ctrlbegin(self, args):
        show_id, cues, events, crc = map(int, args)
        if not 1 <= events <= 255:
            return False
        self.reset()
        self.show_id, self.expected, self.want = show_id, cues, (events, crc)

    def _ctrldata(self, args):
        tag, first, data = int(args[0]), int(args[1]), binascii.unhexlify(args[2])
        if len(data) not in (EVENT.size, 2 * EVENT.size):
            return False
        if not self.want or tag != self.want[1] & 0xFF or first + len(data) // EVENT.size > self.want[0]:
            return True             # delivered and ignored
        for i in range(len(data) // EVENT.size):
            self.data[first + i] = data[i * EVENT.size:(i + 1) * EVENT.size]
        if len(self.data) == self.want[0]:
            self._check()

    def _check(self):
        raw = b"".join(self.data[i] for i in range(self.want[0]))
        events = [EVENT.unpack_from(raw, i) for i in range(0, len(raw), EVENT.size)]
        ends = {}
        good = zlib.crc32(raw) == self.want[1] and events == sorted(events, key=lambda e: e[0])
        for start, duration, p, on, off in events:
            good = good and (p < self.cues and p not in self.fire and duration >= MIN_PHASE_MS
                             and on >= MIN_PHASE_MS and (off == 0 or off >= MIN_PHASE_MS)
                             and start >= ends.get(p, 0))
            ends[p] = start + duration
        if good:
            self.events = events
        else:
            self.data = {}

    def _showloadn(self, args):
        for i in range(int(args[0])):
            ms, p = int(args[1 + 2 * i]), int(args[2 + 2 * i])
            if p not in {e[2] for e in self.events}:
                self.fire[p] = ms

    def _showstart(self, args):
        if self.loaded() and int(args[2]) == self.show_id:
            self.start_ms = int(args[0])

    def _stop(self, _args):
        self.start_ms = self.paused_at = None
        self.manual, self.ended = {}, set()

    def _reset(self, _args):
        self.reset()

    # Both may carry the time they take effect, or 0 for now.
    def _pause(self, args):
        if self.playing() and not self.paused():
            self.paused_at = int(args[0]) or time.time() * 1000

    def _play(self, args):
        if self.paused():
            self.start_ms += (int(args[0]) or time.time() * 1000) - self.paused_at
            self.paused_at = None

    def _fire(self, args):
        if int(args[0]) not in {e[2] for e in self.events}:
            self.fired.append(int(args[0]))

    def _ctrlset(self, args):
        p, on, off, hold = map(int, args)
        running = {i for i, e in enumerate(self.events)
                   if self._show_ms() is not None and e[0] <= self._show_ms() < e[0] + e[1]
                   and p in (e[2], ALL_CUES)}
        if p == ALL_CUES:
            if on:
                return False
            self.manual = {}
            self.ended |= running
            return True
        if on and (on < MIN_PHASE_MS or 0 < off < MIN_PHASE_MS or not hold):
            return False
        if p >= self.cues or p in self.fire:
            return True             # delivered and refused
        self.ended |= running
        if not on:
            self.manual.pop(p, None)
            return True
        now = time.monotonic()
        ends = now + min(hold, MAX_HOLD_MS) / 1000
        old = self.manual.get(p)
        started = old[2] if old and old[3] > now and old[:2] == (on, off) else now
        self.manual[p] = (on, off, started, ends)
