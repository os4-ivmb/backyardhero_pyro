"""Device types and a small receiver model shared by the DMX tests."""

import struct


def moving_head():
    channels = [
        {"name": "Pan", "rest": 127}, {"name": "Pan fine", "rest": 255},
        {"name": "Tilt", "rest": 127}, {"name": "Tilt fine", "rest": 255},
        {"name": "Speed", "rest": 0},
        {"name": "Dimmer/strobe", "rest": 0, "ranges": [
            {"from": 0, "to": 7, "label": "Closed", "step": True},
            {"from": 8, "to": 134, "label": "Dimmer"},
            {"from": 135, "to": 239, "label": "Strobe"},
            {"from": 240, "to": 255, "label": "Open", "step": True}]},
        {"name": "Red"}, {"name": "Green"}, {"name": "Blue"}, {"name": "White"},
        {"name": "Macros", "ranges": [{"from": 0, "to": 7, "step": True},
                                      {"from": 8, "to": 255, "step": True}]},
        {"name": "Macro speed"}, {"name": "Auto"}, {"name": "Reset"},
    ]
    groups = [
        {"id": "color", "name": "Color", "type": "color",
         "channels": {"r": 7, "g": 8, "b": 9, "w": 10}, "opens": [{"channel": 6, "value": 255}]},
        {"id": "position", "name": "Position", "type": "position",
         "pan": {"channel": 1, "fine": 2, "min": 0, "max": 540},
         "tilt": {"channel": 3, "fine": 4, "min": 0, "max": 180}},
        {"id": "output", "name": "Light output", "type": "level", "channel": 6, "from": 8, "to": 134},
        {"id": "strobe", "name": "Strobe", "type": "level", "channel": 6, "from": 135, "to": 239},
        {"id": "macro", "name": "Macro", "type": "choice", "channel": 11,
         "options": [{"label": "Off", "value": 0}, {"label": "One", "value": 20}]},
        {"id": "raw", "name": "Raw", "type": "custom", "channels": [5, 12]},
    ]
    return {"id": "betopper/lm70s", "manufacturer": "Betopper", "model": "LM70S", "kind": "moving-head",
            "mode": {"name": "14-channel", "channels": channels, "groups": groups}}


def head(fixture_id="f1", address=1):
    return {"id": fixture_id, "name": "Head 1", "address": address, "type": moving_head()}


def fogger(fixture_id="fog", address=100):
    return {"id": fixture_id, "name": "Fogger", "address": address, "type": {
        "id": "x/fog", "mode": {"name": "1-channel", "channels": [{"name": "Fog"}], "groups": [
            {"id": "fog", "name": "Fog", "type": "level", "channel": 1, "from": 0, "to": 255,
             "holdRequired": True}]}}}


def look(*groups, fixture="f1"):
    return {"fixture": fixture, "groups": list(groups)}


def color(fade=0, hold=1000, then="off", **value):
    return {"group": "color", "value": value, "fadeMs": fade, "holdMs": hold, "then": then}


def position(pan, tilt, fade=0, hold=1000, then="stay"):
    return {"group": "position", "value": {"pan": pan, "tilt": tilt},
            "fadeMs": fade, "holdMs": hold, "then": then}


class Player:
    """Plays an encoded show the way FIRMWARE_SPEC.md sections 5 and 6 say."""

    def __init__(self, data):
        self.events, pos, last = [], 0, 0
        while pos < len(data):
            t, fade, chan_kind, count_m1 = struct.unpack_from("<IHHB", data, pos)
            pos += 9
            first, kind, count = chan_kind & 0x1FF, chan_kind >> 9, count_m1 + 1
            size = 1 if kind == 1 else count
            values = data[pos:pos + size] * (count if kind == 1 else 1)
            pos += size
            assert kind in (0, 1, 2) and first + count <= 512 and t >= last
            assert len(values) == count and (kind != 2 or count % 2 == 0)
            self.events.append((t, fade * 10, first, kind, values))
            last = t
        assert pos == len(data)

    def levels(self, at):
        """512 levels at a time, channel 1 at index 1."""
        state = [(0, 0, 0, 0)] * 512            # start, target, since, fade
        halves = {}                             # fine -> coarse

        def level(ch, t):
            start, target, since, fade = state[ch]
            return target if t >= since + fade else start + (target - start) * (t - since) // fade

        def out(ch, t):
            if ch in halves:
                return level(halves[ch], t) & 0xFF
            return level(ch, t) >> 8 if ch in halves.values() else level(ch, t)

        for t, fade, first, kind, values in self.events:
            if t > at:
                break
            now = [out(ch, t) for ch in range(512)]
            chans = range(first, first + len(values))
            for fine, coarse in list(halves.items()):
                if fine in chans or coarse in chans:
                    del halves[fine]
                    state[coarse], state[fine] = (now[coarse],) * 2 + (t, 0), (now[fine],) * 2 + (t, 0)
            if kind == 2:
                for i in range(0, len(values), 2):
                    ch = first + i
                    state[ch] = (now[ch] * 256 + now[ch + 1], values[i] * 256 + values[i + 1], t, fade)
                    halves[ch + 1] = ch
            else:
                for ch, value in zip(chans, values):
                    state[ch] = (now[ch], value, t, fade)
        return [None] + [out(ch, at) for ch in range(512)]
