"""A simulated DMX receiver behind a host omni, for the mock bridge.

Follows dmx/FIRMWARE_SPEC.md closely enough to exercise the host: loading by
numbered piece, the states in dmxupd, manual levels with holds, and the rules
for what a stop, a reset and a show start clear. Fades are not simulated; a
channel is at its target as soon as a command lands.
"""

import binascii
import struct
import time

EMPTY, LOADING, LOADED, PLAYING, PAUSED, ENDED, FAILED = range(7)
PIECE = {0: 28, 1: 118}
SET_LIMIT = {0: 23, 1: 113}


def parse_events(data):
    """[(time_ms, fade_ms, first, values)], or None if a rule is broken."""
    events, pos, last = [], 0, 0
    while pos < len(data):
        if pos + 9 > len(data):
            return None
        t, fade, chan_kind, count_m1 = struct.unpack_from("<IHHB", data, pos)
        pos += 9
        first, kind, count = chan_kind & 0x1FF, chan_kind >> 9, count_m1 + 1
        size = 1 if kind == 1 else count
        if kind > 2 or first + count > 512 or t < last or (kind == 2 and count % 2) or pos + size > len(data):
            return None
        values = data[pos:pos + size] * (count if kind == 1 else 1)
        events.append((t, fade * 10, first, values))
        pos += size
        last = t
    return events or None


class DmxReceiverSim:
    def __init__(self, ident, node, radio=1):
        self.ident, self.node, self.radio = ident, node, radio
        self.state = EMPTY
        self.error = self.gen = self.seq = self.crc = self.show_id = 0
        self.want = None            # (show id, gen, bytes, crc) of the load
        self.data = bytearray()
        self.events = []
        self.start_ms = None
        self.applied = 0
        self.levels = [0] * 512
        self.holds = {}             # channel index -> monotonic end

    def lit(self):
        return any(self.levels)

    def zero(self):
        self.levels = [0] * 512
        self.holds = {}

    def tick(self):
        now = time.monotonic()
        for ch, end in list(self.holds.items()):
            if now >= end:
                self.levels[ch] = 0
                del self.holds[ch]
        if self.start_ms is None or self.state not in (LOADED, PLAYING):
            return
        show_ms = time.time() * 1000 - self.start_ms
        if show_ms < 0:
            return
        if self.state == LOADED:
            self.state = PLAYING
            self.applied = 0
            self.zero()
        while self.applied < len(self.events) and self.events[self.applied][0] <= show_ms:
            _t, _fade, first, values = self.events[self.applied]
            for i, value in enumerate(values):
                self.levels[first + i] = value
                self.holds.pop(first + i, None)
            self.applied += 1
        if show_ms > max(t + fade for t, fade, _f, _v in self.events):
            self.state, self.start_ms, self.show_id = ENDED, None, 0

    def status(self):
        self.tick()
        return {"type": "dmxupd", "i": self.ident, "n": self.node, "s": self.show_id, "st": self.state,
                "flt": 0, "err": self.error, "fps": 40, "gen": self.gen, "seq": self.seq,
                "crc": self.crc, "ev": len(self.events), "lit": int(self.lit()), "rdm": 0}

    # Each returns True if the line is well formed; what the receiver makes
    # of it shows in status(), as on the real link.

    def begin(self, args):
        show_id, gen, size, crc, flags = (int(a) for a in args)
        if flags or not 1 <= gen <= 65535:
            return False
        if self.want == (show_id, gen, size, crc) and self.state in (LOADING, LOADED):
            return True
        self.start_ms, self.events, self.crc = None, [], 0
        if not 1 <= show_id <= 16383 or not 10 <= size <= 131072:
            self.state, self.error = FAILED, 1
            return True
        self.want, self.gen, self.show_id = (show_id, gen, size, crc), gen, show_id
        self.data, self.seq, self.error, self.state = bytearray(), 0, 0, LOADING
        return True

    def piece(self, args):
        gen, seq, data = int(args[0]), int(args[1]), bytes.fromhex(args[2])
        if not 1 <= len(data) <= PIECE[self.radio]:
            return False
        if self.state != LOADING or gen & 0xFF != self.gen & 0xFF or seq != self.seq:
            return True
        if len(data) != min(PIECE[self.radio], self.want[2] - len(self.data)):
            return True
        self.data += data
        self.seq += 1
        return True

    def commit(self, args):
        gen, crc = int(args[0]), int(args[1])
        if self.state != LOADING or (gen, crc) != (self.want[1], self.want[3]):
            return True
        if len(self.data) < self.want[2]:
            self.error = 3
            return True
        events = parse_events(bytes(self.data))
        if binascii.crc32(self.data) != crc or events is None:
            self.state, self.error, self.show_id = FAILED, 5 if events is None else 4, 0
            return True
        self.events, self.crc, self.error, self.state = events, crc, 0, LOADED
        return True

    def set(self, args):
        channel, fade, hold, text = int(args[0]), int(args[1]), int(args[2]), args[3]
        if "*" in text:
            value, count = text.split("*")
            values = bytes.fromhex(value) * int(count)
        else:
            values = bytes.fromhex(text.removeprefix("w:"))
            if len(values) > SET_LIMIT[self.radio] or (text.startswith("w:") and len(values) % 2):
                return False
        if not 1 <= channel <= 513 - len(values) or not values or max(fade, hold) > 655350:
            return False
        for i, value in enumerate(values):
            self.levels[channel - 1 + i] = value
            self.holds.pop(channel - 1 + i, None)
            if hold:
                self.holds[channel - 1 + i] = time.monotonic() + (fade + hold) / 1000.0
        return True

    def show_command(self, cmd, args):
        if cmd == "showstart":
            if self.state in (LOADED, PLAYING) and int(args[2]) == self.show_id:
                self.start_ms = int(args[0])
        elif cmd == "stop":
            self.zero()
            self.start_ms = None
            if self.state in (PLAYING, PAUSED):
                self.state = LOADED
        elif cmd == "reset":
            self.zero()
            self.start_ms, self.events, self.want = None, [], None
            self.state = EMPTY
            self.show_id = self.crc = self.seq = self.error = 0
        elif cmd == "pause" and self.state == PLAYING:
            self.state = PAUSED
            self.paused_at = time.time() * 1000
        elif cmd == "play" and self.state == PAUSED:
            self.state = PLAYING
            self.start_ms += time.time() * 1000 - self.paused_at

    def handle(self, cmd, args):
        try:
            return {"dmxbegin": self.begin, "dmxdata": self.piece,
                    "dmxcommit": self.commit, "dmxset": self.set}[cmd](args)
        except (ValueError, IndexError):
            return False
