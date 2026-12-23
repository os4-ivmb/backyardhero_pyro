"""Control actions: a cue output held on, or switched on and off, for a time.

Turns the actions of a show, and what an operator asks for by hand, into what
the radio carries. The format is in docs/CONTROL_CUES_FIRMWARE_SPEC.md. The
limits are repeated in the app's util/control.js.

A stored action keeps its cue in `control.cue`. It has no `target`, so a host
from before control actions skips the item instead of firing the cue.
"""

import struct
import zlib

ITEM_TYPE = "CONTROL"
MIN_PHASE_MS = 10
MIN_HZ, MAX_HZ = 0.1, 30.0
MAX_EVENTS = 255
MAX_HOLD_MS = 15000
EVENTS_PER_LINE = 2
_EVENT = struct.Struct("<IIBHH")


class ControlError(ValueError):
    pass


def _number(value, what):
    try:
        value = float(value)
    except (TypeError, ValueError):
        raise ControlError(f"{what} is missing") from None
    if value != value or value in (float("inf"), float("-inf")):
        raise ControlError(f"{what} is missing")
    return value


def cue_number(value):
    if isinstance(value, bool) or not str(value).strip().isdigit() or not 1 <= int(value) <= 128:
        raise ControlError("the cue number is missing")
    return int(value)


def switching(control):
    """(on ms, off ms) for {"mode", "hz", "duty"}. Off is 0 when sustained."""
    if not isinstance(control, dict):
        raise ControlError("it has no settings")
    mode = control.get("mode")
    if mode == "sustained":
        return 1000, 0
    if mode != "intermittent":
        raise ControlError("its type is neither sustained nor intermittent")
    hz, duty = _number(control.get("hz"), "the frequency"), _number(control.get("duty"), "the duty cycle")
    if not MIN_HZ <= hz <= MAX_HZ:
        raise ControlError(f"the frequency must be {MIN_HZ:g} to {MAX_HZ:g} Hz")
    if not 0 < duty < 100:
        raise ControlError("the duty cycle must be between 0 and 100%")
    period = round(1000 / hz)
    on = min(max(round(period * duty / 100), MIN_PHASE_MS), period - MIN_PHASE_MS)
    return on, period - on


def compile_event(start_s, duration_s, cue, control):
    """(start ms, duration ms, position, on ms, off ms)."""
    start = round(_number(start_s, "the start time") * 1000)
    duration = round(_number(duration_s, "the duration") * 1000)
    if start < 0:
        raise ControlError("it starts before the show")
    on, off = switching(control)
    if off and 0 < duration % (on + off) < MIN_PHASE_MS and duration > on + off:
        # Too short a last pulse for a relay to follow.
        duration -= duration % (on + off)
    if duration < MIN_PHASE_MS:
        raise ControlError(f"it must last at least {MIN_PHASE_MS} ms")
    if start + duration > 0xFFFFFFFF:
        raise ControlError("it ends too late")
    return start, duration, cue_number(cue) - 1, on, off


def show_controls(display_payload):
    """The show's control actions, for CueControl.prepare(). One that cannot
    be understood stops the load, because a relay that quietly stays off can
    matter as much as one that stays on."""
    out = []
    for item in display_payload:
        if not isinstance(item, dict) or item.get("type") != ITEM_TYPE:
            continue
        control = item.get("control") if isinstance(item.get("control"), dict) else {}
        name = item.get("name") or f"Control action {item.get('id')}"
        try:
            event = compile_event(item.get("startTime"), item.get("duration"), control.get("cue"), control)
        except ControlError as e:
            raise ControlError(f"{name}: {e}") from None
        out.append({"name": name, "zone": item.get("zone"), "cue": event[2] + 1, "event": event})
    return out


def plan_events(actions):
    """Order one receiver's actions and refuse any two that share a cue at
    the same time."""
    actions = sorted(actions, key=lambda a: a["event"])
    if len(actions) > MAX_EVENTS:
        raise ControlError(f"a receiver takes at most {MAX_EVENTS} control actions in a show")
    last = {}
    for action in actions:
        start, duration, position, _on, _off = action["event"]
        before = last.get(position)
        if before and before["event"][0] + before["event"][1] > start:
            raise ControlError(f"{action['name']} and {before['name']} overlap on cue {position + 1}")
        last[position] = action
    return [a["event"] for a in actions]


def load_lines(ident, show_id, num_cues, events):
    """(begin line, [data lines]) that load `events` on a receiver."""
    data = b"".join(_EVENT.pack(*event) for event in events)
    crc = zlib.crc32(data)
    size = EVENTS_PER_LINE * _EVENT.size
    lines = [f"ctrldata {ident} {crc & 0xFF} {i // _EVENT.size} {data[i:i + size].hex()}"
             for i in range(0, len(data), size)]
    return f"ctrlbegin {ident} {show_id} {num_cues} {len(events)} {crc}", lines
