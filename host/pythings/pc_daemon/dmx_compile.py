"""Turn DMX looks into channel levels, for shows and for manual looks.

Nothing here touches the serial port, the database or a clock, so all of it
can be tested on its own. The wire formats are in dmx/FIRMWARE_SPEC.md
sections 5 (show data) and 7.1 (dmxset).

A look is one fixture and one or more of its channel groups:

    {"fixture": "f1", "groups": [
        {"group": "color", "value": {"r": 255}, "fadeMs": 100,
         "holdMs": 5000, "then": "off"}]}

A fixture carries its own copy of the device type, cut down to one mode:

    {"id": "f1", "name": "Head 1", "address": 1, "type": {
        "id": ..., "mode": {"name": ..., "channels": [...], "groups": [...]}}}

Channel numbers in this module are 1 to 512, as printed on fixtures. Only
encode_events() converts to the 0 to 511 the radio uses.
"""

import binascii
import struct
from collections import namedtuple

UNIVERSE = 512
SHOW_MAX_BYTES = 131072
MAX_TIME_MS = 655350          # fade and hold: a 16-bit count of 10 ms
MAX_EVENT_CHANNELS = 256

KIND_SEPARATE = 0
KIND_SAME = 1
KIND_PAIRS = 2

# Values that fit in one radio message, by dongle_radio (0 nRF24, 1 SX1280).
SET_LIMITS = {0: 23, 1: 113}
PIECE_SIZES = {0: 28, 1: 118}

COLOR_KEYS = ("r", "g", "b", "w", "a", "uv")


class DmxError(ValueError):
    """A look or fixture that cannot be turned into DMX."""


# Consecutive channels that change together. `values` always has one byte per
# channel; `kind` is how they go on the wire.
Run = namedtuple("Run", "channel values kind fade_ms hold_ms")
Event = namedtuple("Event", "time_ms run")


def _number(value, fallback=0.0):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    # NaN and infinities would survive float() and break the integer maths.
    return number if number == number and abs(number) != float("inf") else fallback


def _byte(value):
    return max(0, min(255, int(round(_number(value)))))


def wire_time(ms):
    """Round to the 10 ms steps the receiver keeps, within its limit."""
    return max(0, min(MAX_TIME_MS, int(round(_number(ms) / 10.0)) * 10))


# --- Fixtures and groups ----------------------------------------------------

class Fixture:
    """A validated view of one fixture entry."""

    def __init__(self, entry):
        entry = entry if isinstance(entry, dict) else {}
        self.id = str(entry.get("id") or "")
        self.name = str(entry.get("name") or self.id or "Fixture")
        dmx_type = entry.get("type")
        mode = dmx_type.get("mode") if isinstance(dmx_type, dict) else None
        if not isinstance(mode, dict) or not isinstance(mode.get("channels"), list):
            raise DmxError(f"{self.name} has no device type")
        self.channels = [c if isinstance(c, dict) else {} for c in mode["channels"]]
        self.address = int(_number(entry.get("address")))
        if not self.channels:
            raise DmxError(f"{self.name} has no channels")
        if self.address < 1 or self.address + len(self.channels) - 1 > UNIVERSE:
            raise DmxError(f"{self.name} does not fit at address {self.address}")
        self.groups = {
            str(g.get("id")): g for g in (mode.get("groups") or []) if isinstance(g, dict)
        }

    @property
    def span(self):
        return range(self.address, self.address + len(self.channels))

    def has(self, number):
        return 1 <= number <= len(self.channels)

    def channel(self, number):
        """Universe channel for a channel number within the mode."""
        number = int(_number(number))
        if not self.has(number):
            raise DmxError(f"{self.name} has no channel {number}")
        return self.address + number - 1

    def rest(self, channel):
        return _byte(self.channels[channel - self.address].get("rest"))

    def resting(self):
        return {ch: self.rest(ch) for ch in self.span}

    def ranges(self, channel):
        ranges = self.channels[channel - self.address].get("ranges")
        return [r for r in (ranges or []) if isinstance(r, dict)]

    def can_fade(self, channel, start, target):
        """Whether a fade stays inside one smooth range.

        Fading a shutter channel from closed to open runs through its strobe
        values, so anything that crosses a range jumps instead. `start` is
        None when the present level is not known.
        """
        ranges = self.ranges(channel)
        if not ranges:
            return True

        def find(level):
            for i, r in enumerate(ranges):
                if _number(r.get("from")) <= level <= _number(r.get("to"), 255):
                    return i
            return None

        index = find(target)
        if index is None or ranges[index].get("step"):
            return False
        if start is None:
            return len(ranges) == 1
        return find(start) == index


# One channel's part in a look. `fine` is the channel holding the low byte
# when the two move as one 16-bit number.
Write = namedtuple("Write", "channel value fine fine_value jump")


def _axis_writes(fixture, axis, degrees):
    low, high = _number(axis.get("min")), _number(axis.get("max"), 360.0)
    if high <= low:
        raise DmxError(f"{fixture.name} has no movement range")
    share = max(0.0, min(1.0, (_number(degrees) - low) / (high - low)))
    coarse = fixture.channel(axis.get("channel"))
    if not axis.get("fine"):
        return [Write(coarse, int(round(share * 255)), None, None, False)]
    fine = fixture.channel(axis["fine"])
    level = int(round(share * 65535))
    if fine == coarse + 1:
        return [Write(coarse, level >> 8, fine, level & 0xFF, False)]
    # The receiver only pairs neighbors. Fading a separated low byte on its
    # own would run it back and forth, so it goes straight to its value.
    return [
        Write(coarse, level >> 8, None, None, False),
        Write(fine, level & 0xFF, None, None, True),
    ]


def group_writes(fixture, group, value):
    """Channel levels for one group. Missing values rest at zero."""
    kind = group.get("type")
    value = value if isinstance(value, dict) else {}
    if kind == "color":
        channels = group.get("channels") or {}
        return [
            Write(fixture.channel(channels[key]), _byte(value.get(key)), None, None, False)
            for key in COLOR_KEYS if channels.get(key)
        ]
    if kind == "position":
        writes = []
        for name in ("pan", "tilt"):
            if isinstance(group.get(name), dict) and value.get(name) is not None:
                writes += _axis_writes(fixture, group[name], value[name])
        return writes
    if kind == "level":
        low, high = _byte(group.get("from")), _byte(group.get("to", 255))
        share = max(0.0, min(100.0, _number(value.get("level")))) / 100.0
        level = int(round(low + (high - low) * share))
        return [Write(fixture.channel(group.get("channel")), level, None, None, False)]
    if kind == "choice":
        return [Write(fixture.channel(group.get("channel")), _byte(value.get("value")),
                      None, None, True)]
    if kind == "custom":
        return [
            Write(fixture.channel(number), _byte(value.get(str(number))), None, None, False)
            for number in (group.get("channels") or [])
        ]
    raise DmxError(f"{fixture.name} has an unknown group type")


# One group of one look, resolved to levels. `end` is when the hold runs out,
# or None if the group stays. `back_ms` is the fade of its return.
Part = namedtuple("Part", "key start end fade_ms back_ms writes opens")


def look_parts(fixture, look, start=0):
    """Resolve every group of a look. Raises DmxError on anything unusable."""
    groups = look.get("groups") if isinstance(look, dict) else None
    if not isinstance(groups, list) or not groups:
        raise DmxError(f"{fixture.name}: the look has no channel groups")
    chosen = []
    for entry in groups:
        entry = entry if isinstance(entry, dict) else {}
        group = fixture.groups.get(str(entry.get("group")))
        if group is None:
            raise DmxError(f"{fixture.name} has no group {entry.get('group')}")
        chosen.append((entry, group, group_writes(fixture, group, entry.get("value"))))

    # A channel the look sets itself is never also "opened" by a color.
    own = {ch for _, _, writes in chosen for w in writes for ch in (w.channel, w.fine) if ch}
    parts = []
    for entry, group, writes in chosen:
        fade = wire_time(entry.get("fadeMs"))
        then = entry.get("then") or "off"
        hold = entry.get("holdMs")
        if group.get("holdRequired"):
            # Fog and haze keep running if a stop is missed, so they always end.
            if hold is None or wire_time(hold) == 0:
                raise DmxError(f"{fixture.name}: {group.get('name') or 'this group'} needs a hold time")
            then = "off"
        stays = then == "stay" or hold is None
        opens = {}
        for item in group.get("opens") or []:
            channel = fixture.channel(item.get("channel"))
            if channel not in own:
                opens[channel] = _byte(item.get("value"))
        parts.append(Part(
            key=(fixture.id, str(entry.get("group"))),
            start=start,
            end=None if stays else start + fade + wire_time(hold),
            fade_ms=fade,
            back_ms=fade if then == "home" else 0,
            writes=writes,
            opens=opens,
        ))
    return parts


# --- Runs -------------------------------------------------------------------

def _runs(levels, pairs, fade_ms, hold_ms=0):
    """Group {channel: value} into runs of neighbors with the same timing.

    `pairs` holds the coarse channels that fade as 16-bit numbers. A jump has
    nothing to interpolate, so its pairs are sent as plain channels and can
    share a run with their neighbors.
    """
    pairs = {ch for ch in pairs if ch in levels and ch + 1 in levels} if fade_ms else set()
    halves = pairs | {ch + 1 for ch in pairs}
    out = []
    for paired in (True, False):
        run = []
        for ch in sorted(c for c in levels if (c in halves) == paired) + [None]:
            if run and (ch != run[-1] + 1 if ch else True) or len(run) == MAX_EVENT_CHANNELS:
                values = bytes(levels[c] for c in run)
                same = len(values) > 1 and len(set(values)) == 1
                kind = KIND_PAIRS if paired else KIND_SAME if same else KIND_SEPARATE
                out.append(Run(run[0], values, kind, fade_ms, hold_ms))
                run = []
            if ch:
                run.append(ch)
    return out


# --- Shows ------------------------------------------------------------------

class _Level:
    """Follows one channel, to tell where a fade would start from."""

    __slots__ = ("start", "target", "since", "fade")

    def __init__(self):
        self.start = self.target = self.since = self.fade = 0

    def at(self, t):
        if not self.fade or t >= self.since + self.fade:
            return self.target
        return self.start + (self.target - self.start) * (t - self.since) / self.fade

    def set(self, t, target, fade):
        self.start, self.target, self.since, self.fade = self.at(t), target, t, fade


def compile_show(fixtures, looks, extra_fixtures=()):
    """Compile the looks on one receiver.

    `looks` is [(start_ms, look), ...]. `extra_fixtures` are saved on the
    receiver but not in the show; they are held at rest. Returns
    (events, warnings). A fixture or look that cannot be used is left out
    with a warning, so a lighting mistake never holds up the cues.
    """
    warnings = []
    usable, resting = {}, {}
    for entry in fixtures or []:
        try:
            fixture = Fixture(entry)
        except DmxError as e:
            warnings.append(str(e))
            continue
        usable[fixture.id] = fixture
        for ch, level in fixture.resting().items():
            resting.setdefault(ch, level)
    for entry in extra_fixtures or []:
        try:
            fixture = Fixture(entry)
        except DmxError:
            continue
        # The show's own addresses win over what the receiver has saved.
        if not any(ch in resting for ch in fixture.span):
            resting.update(fixture.resting())

    parts, owner = [], {}
    for start, look in looks or []:
        fixture = usable.get(str(look.get("fixture"))) if isinstance(look, dict) else None
        if fixture is None:
            warnings.append(f"A look at {_number(start) / 1000:.1f} s has no fixture")
            continue
        try:
            parts += look_parts(fixture, look, max(0, int(round(_number(start)))))
        except DmxError as e:
            warnings.append(str(e))
            continue
        for ch in fixture.span:
            owner[ch] = fixture

    # The next look on the same group takes over, so an earlier one is over
    # the moment it starts. That includes the channels it was holding open.
    parts = sorted(parts, key=lambda p: p.start)
    ends, following = {}, {}
    for i in range(len(parts) - 1, -1, -1):
        part, later = parts[i], following.get(parts[i].key)
        ends[i] = later if later is not None and (part.end is None or later <= part.end) else part.end
        following[part.key] = part.start

    claims, opened = {}, {}
    for i, part in enumerate(parts):
        for w in part.writes:
            claims.setdefault(w.channel, []).append(
                (part.start, part.end, part.fade_ms, part.back_ms, w.value, w.fine, w.jump))
            if w.fine:
                claims.setdefault(w.fine, []).append(
                    (part.start, part.end, part.fade_ms, part.back_ms, w.fine_value, None, w.jump))
        for ch, level in part.opens.items():
            opened.setdefault(ch, []).append((part.start, ends[i], level))

    # changes[time][channel] = (value, fade, coarse channel of a pair?, jump)
    changes = {}

    def change(t, ch, value, fade, paired=False, jump=False):
        changes.setdefault(t, {})[ch] = (value, fade, paired, jump)

    for ch in set(claims) | set(opened):
        holds = opened.get(ch, [])
        rest = resting.get(ch, 0)
        # When each look gives this channel up: at its end, or when another
        # look takes over. A look starting exactly at the end also takes over,
        # which is what lets it blend from the level it finds.
        spans = []
        mine = claims.get(ch, [])
        for i, (start, end, fade, back, value, fine, jump) in enumerate(mine):
            later = mine[i + 1][0] if i + 1 < len(mine) else None
            taken = later is not None and (end is None or later <= end)
            spans.append((start, later if taken else end))
            if not taken and end is not None:
                still = [h for h in holds if h[0] <= end and (h[1] is None or end < h[1])]
                if still:
                    change(end, ch, still[-1][2], 0)
                else:
                    change(end, ch, rest, back, fine is not None, jump)

        def busy(t):
            return any(s <= t and (e is None or t < e) for s, e in spans)

        for start, end, level in holds:
            if end is not None and end > start and not busy(end):
                still = [h for h in holds if h[0] <= end and (h[1] is None or end < h[1])]
                change(end, ch, still[-1][2] if still else rest, 0)
        for start, end, level in holds:
            if (end is None or end > start) and not busy(start):
                change(start, ch, level, 0)
        for start, end, fade, back, value, fine, jump in mine:
            change(start, ch, value, fade, fine is not None, jump)

    events = [Event(0, run) for run in _runs(resting, (), 0)]
    levels = {}
    for ch, level in resting.items():
        levels[ch] = _Level()
        levels[ch].target = level
    for t in sorted(changes):
        by_fade, pairs, jumped = {}, set(), set()
        for ch in sorted(changes[t]):
            value, fade, paired, jump = changes[t][ch]
            state = levels.setdefault(ch, _Level())
            # The low byte of a pair follows its coarse channel.
            if ch - 1 in pairs and ch - 1 in jumped:
                fade = 0
            elif ch - 1 not in pairs and fade and (
                    jump or not owner[ch].can_fade(ch, state.at(t), value)):
                fade = 0
                jumped.add(ch)
            if paired and changes[t].get(ch + 1, (0, None))[1] == changes[t][ch][1]:
                pairs.add(ch)
            state.set(t, value, fade)
            by_fade.setdefault(fade, {})[ch] = value
        for fade in sorted(by_fade):
            events += [Event(t, run) for run in _runs(by_fade[fade], pairs, fade)]
    return events, warnings


def encode_events(events):
    """Pack events into the show format. Raises DmxError if it is too big."""
    out = bytearray()
    for event in events:
        run = event.run
        out += struct.pack("<IHHB", event.time_ms, run.fade_ms // 10,
                           (run.kind << 9) | (run.channel - 1), len(run.values) - 1)
        out += run.values[:1] if run.kind == KIND_SAME else run.values
    if len(out) > SHOW_MAX_BYTES:
        raise DmxError(f"The lighting needs {len(out)} bytes and a receiver holds {SHOW_MAX_BYTES}")
    return bytes(out)


def show_crc(data):
    return binascii.crc32(data) & 0xFFFFFFFF


def end_ms(events):
    return max((e.time_ms + e.run.fade_ms for e in events), default=0)


# --- Manual looks -----------------------------------------------------------

# A second command the daemon sends when a hold ends, for a return the
# receiver's own hold cannot make: it can only end at zero.
Return = namedtuple("Return", "delay_ms levels pairs fade_ms")


def compile_manual(fixture, look, level_of=None, opened_until=None):
    """Compile one look to run now. Returns (runs, returns, opened channels).

    `level_of(channel)` gives the present level, or None if unknown.
    `opened_until(channel, value)` gives the ms another look still needs an
    opened channel, 0 if none does, or None if it needs it until changed.
    """
    level_of = level_of or (lambda ch: None)
    opened_until = opened_until or (lambda ch, value: 0)
    runs, returns, opens = [], {}, {}

    def add_return(delay, fade, ch, paired=False):
        levels, pairs = returns.setdefault((delay, fade), ({}, set()))
        levels[ch] = fixture.rest(ch)
        if paired:
            pairs.add(ch)

    for part in look_parts(fixture, look):
        by_timing, pairs = {}, set()
        for w in part.writes:
            channels = [(w.channel, w.value)] + ([(w.fine, w.fine_value)] if w.fine else [])
            fade = part.fade_ms
            if fade and (w.jump or not fixture.can_fade(w.channel, level_of(w.channel), w.value)):
                fade = 0
            hold = 0
            if part.end is not None:
                if not part.back_ms and not any(fixture.rest(ch) for ch, _ in channels):
                    # A hold counts from the end of the fade, and 0 means stay.
                    hold = min(MAX_TIME_MS, max(10, part.end - fade))
                else:
                    back = 0 if w.jump else part.back_ms
                    add_return(part.end, back, w.channel, bool(w.fine))
                    if w.fine:
                        add_return(part.end, back, w.fine)
            if w.fine:
                pairs.add(w.channel)
            by_timing.setdefault((fade, hold), {}).update(channels)
        for (fade, hold), levels in by_timing.items():
            runs += _runs(levels, pairs, fade, hold)
        for ch, level in part.opens.items():
            known = opens.get(ch)
            if known is None or known[1] is not None and (part.end is None or part.end > known[1]):
                opens[ch] = (level, part.end)

    # Opened last, so the old color is never shown on the way.
    by_hold = {}
    for ch, (level, end) in opens.items():
        needed = opened_until(ch, level)
        if needed is None:
            end = None
        elif end is not None:
            end = max(end, needed)
        hold = 0
        if end is not None:
            if fixture.rest(ch):
                add_return(end, 0, ch)
            else:
                hold = min(MAX_TIME_MS, max(10, end))
        by_hold.setdefault(hold, {})[ch] = level
    for hold, levels in by_hold.items():
        runs += _runs(levels, (), 0, hold)
    timed = [Return(delay, levels, pairs, fade)
             for (delay, fade), (levels, pairs) in sorted(returns.items(), key=lambda r: r[0])]
    return runs, timed, set(opens)


def runs_for(levels, pairs=(), fade_ms=0, hold_ms=0):
    return _runs(levels, pairs, fade_ms, hold_ms)


def set_lines(ident, runs, limit):
    """The dmxset lines for some runs, split to what one message can hold."""
    lines = []
    for run in runs:
        if run.kind == KIND_SAME:
            lines.append(f"dmxset {ident} {run.channel} {run.fade_ms} {run.hold_ms} "
                         f"{run.values[0]:02x}*{len(run.values)}")
            continue
        size = limit - limit % 2 if run.kind == KIND_PAIRS else limit
        prefix = "w:" if run.kind == KIND_PAIRS else ""
        for i in range(0, len(run.values), size):
            lines.append(f"dmxset {ident} {run.channel + i} {run.fade_ms} {run.hold_ms} "
                         f"{prefix}{run.values[i:i + size].hex()}")
    return lines
