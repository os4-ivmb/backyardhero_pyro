"""Cues that switch a relay or similar load instead of firing.

The radio side is specified in docs/CONTROL_CUES_FIRMWARE_SPEC.md.

A cue turned on by hand stays on only while the app keeps asking for it
(`keep`). If the app, this daemon or the radio link goes away, the receiver
turns it off by itself after MAX_HOLD_MS.
"""

import threading
import time

from control_compile import (
    MAX_HOLD_MS, MIN_PHASE_MS, ControlError, cue_number, load_lines, plan_events, switching,
)

from .CommandWindow import RESULT_NAMES, result_ok

DONGLE_CAP_CONTROL = 0x400
RX_CAP2_CONTROL = 0x02
ALL_CUES = 255
HOLD_S = MAX_HOLD_MS / 1000.0
# When to repeat an "off" that is not confirmed, after the first one.
OFF_REPEATS_S = (0.4, 1.2, 2.5)
OFF_CONFIRM_S = 4.0


class CueControl:
    def __init__(self, handler):
        self.handler = handler
        self.show = {}          # ident -> events of the show being loaded or loaded
        self.show_cues = {}     # ident -> 0-based positions those events use
        # _lock covers _on. Results arrive with the command window's lock
        # held, so nothing may be sent with _lock held. _order is held from
        # looking at _on to sending, so an "on" never follows the stop that
        # cancelled it. Results never take it.
        self._lock = threading.Lock()
        self._order = threading.RLock()
        self._on = {}           # (ident, position) -> {"on", "off", "until", ...}

    # --- Capability and status --------------------------------------------

    def supported(self):
        return bool(int(getattr(self.handler.parent, "dongle_caps", 0) or 0) & DONGLE_CAP_CONTROL)

    def _status(self, ident):
        return (self.handler.receivers.get(ident) or {}).get("status") or {}

    def receiver_supported(self, ident):
        try:
            return bool(int(self._status(ident).get("rxCaps2") or 0) & RX_CAP2_CONTROL)
        except (TypeError, ValueError):
            return False

    def reports_on(self, ident):
        """The receiver says that a control action is running."""
        return bool(self._status(ident).get("controlOn"))

    def label(self, ident):
        name = (self.handler.receivers.get(ident) or {}).get("label")
        return f"{name} ({ident})" if name and name != ident else str(ident)

    def snapshot(self):
        now = time.monotonic()
        with self._lock:
            manual = [{"zone": e["zone"], "cue": e["cue"], "receiver": ident,
                       "mode": e["control"]["mode"], "hz": e["control"].get("hz"),
                       "duty": e["control"].get("duty")}
                      for (ident, _pos), e in self._on.items() if e["until"] > now]
        return {
            "supported": self.supported(),
            "receivers": [i for i in list(self.handler.receivers) if self.receiver_supported(i)],
            "manual": manual,
            "show": {i: len(events) for i, events in list(self.show.items())},
        }

    def _resolve(self, zone, cue):
        """The receiver for a cue, checked for whether it can be controlled."""
        handler = self.handler
        ident = handler.resolve_zone_target_to_device_id(zone, cue)
        if not ident:
            raise ControlError(f"no receiver has cue {zone}:{cue}")
        if handler.receivers[ident].get("type") == "BILUSOCN_433_TX_ONLY":
            raise ControlError(f"{zone}:{cue} is on a 433 MHz receiver, which can only fire")
        if handler.is_receiver_ignored(ident):
            raise ControlError(f"{self.label(ident)} is ignored")
        if not handler.receiver_is_connected(ident):
            raise ControlError(f"{self.label(ident)} is not connected")
        if not self.supported():
            raise ControlError("the base's firmware does not support control actions. Update the base first")
        if not self.receiver_supported(ident):
            raise ControlError(f"the firmware on {self.label(ident)} does not support control actions. "
                               "Update the receiver first")
        return ident

    # --- Shows ------------------------------------------------------------

    def prepare(self, actions, firing_array):
        """Check and plan a show's control actions, from show_controls()."""
        self.clear_show()
        firing = {(self.handler.resolve_zone_target_to_device_id(c["zone"], c["target"]), c["target"])
                  for c in firing_array}
        by_receiver = {}
        for action in actions:
            try:
                ident = self._resolve(action["zone"], action["cue"])
            except ControlError as e:
                raise ControlError(f"{action['name']}: {e}") from None
            if (ident, action["cue"]) in firing:
                raise ControlError(f"{action['name']}: cue {action['zone']}:{action['cue']} also fires in this show")
            by_receiver.setdefault(ident, []).append(action)
        show = {}
        for ident, own in by_receiver.items():
            try:
                show[ident] = plan_events(own)
            except ControlError as e:
                raise ControlError(f"{self.label(ident)}: {e}") from None
        self.show_cues = {ident: {e[2] for e in events} for ident, events in show.items()}
        self.show = show

    def clear_show(self):
        self.show, self.show_cues = {}, {}

    def load_lines(self, ident, show_id, num_cues):
        return load_lines(ident, show_id, num_cues, self.show[ident])

    def end_seconds(self):
        return max((e[0] + e[1] for events in list(self.show.values()) for e in events), default=0) / 1000.0

    def in_show(self, ident, cue):
        return cue - 1 in self.show_cues.get(ident, ())

    # --- By hand ----------------------------------------------------------

    def turn_on(self, zone, cue, control, for_ms=None):
        """Turn a cue on until turn_off(), a stop, or keep() stops coming.
        With `for_ms` it also ends by itself after that long."""
        handler = self.handler
        cue = cue_number(cue)
        on_ms, off_ms = switching(control)
        if handler.load_waiting:
            raise ControlError("a show is loading")
        ident = self._resolve(zone, cue)
        if handler.show_loaded:
            if any(c.get("device_id") == ident and c.get("target") == cue for c in handler.firing_array):
                raise ControlError(f"cue {zone}:{cue} is loaded to fire")
            if self.in_show(ident, cue):
                raise ControlError(f"the loaded show controls cue {zone}:{cue}")
        key = (ident, cue - 1)
        now = time.monotonic()
        end = float("inf")
        if for_ms is not None:
            if not isinstance(for_ms, (int, float)) or not for_ms >= MIN_PHASE_MS:
                raise ControlError(f"it must last at least {MIN_PHASE_MS} ms")
            end = now + for_ms / 1000.0
        entry = {"zone": zone, "cue": cue, "control": dict(control), "on": on_ms, "off": off_ms,
                 "end": end, "until": min(now + HOLD_S, end)}
        with self._lock:
            self._on[key] = entry
        self._send_on(key, entry, first=True)

    def keep(self, cues):
        """The app still wants these on. Never turns on one that is off."""
        now, live = time.monotonic(), []
        wanted = {(str(c.get("zone")), str(c.get("cue"))) for c in cues if isinstance(c, dict)}
        with self._lock:
            self._on = {k: e for k, e in self._on.items() if e["until"] > now}
            for key, entry in self._on.items():
                if (str(entry["zone"]), str(entry["cue"])) in wanted:
                    entry["until"] = min(now + HOLD_S, entry["end"])
                    live.append((key, entry))
        for key, entry in live:
            self._send_on(key, entry)

    def _send_on(self, key, entry, first=False):
        def report(future):
            # A lost repeat is covered by the next one.
            result = future.result()
            if result_ok(result) or not first:
                return
            with self._lock:
                if self._on.get(key) is not entry:
                    return      # turned off meanwhile, or stopped
                del self._on[key]
            self.handler.parent.mark_state_dirty()
            threading.Thread(target=self._off, args=([key],), daemon=True).start()
            self.handler.parent.write_error(
                f"Control {entry['zone']}:{entry['cue']} on {self.label(key[0])} was not turned on "
                f"({RESULT_NAMES.get(result, result)}).")

        with self._order:
            with self._lock:
                if self._on.get(key) is not entry:
                    return
            hold = max(1, round((entry["until"] - time.monotonic()) * 1000))
            self._submit(f"ctrlset {key[0]} {key[1]} {entry['on']} {entry['off']} {hold}", report)

    def _submit(self, line, done=None):
        window = self.handler._window()
        if window is None:
            self.handler.parent.send_serial_command(line)
            return None
        future = window.submit(line, priority=True)
        if done:
            future.add_done_callback(done)
        return future

    def turn_off(self, zone, cue):
        cue = cue_number(cue)
        ident = self.handler.resolve_zone_target_to_device_id(zone, cue)
        if not ident:
            raise ControlError(f"no receiver has cue {zone}:{cue}")
        if self.handler.show_loaded and self.in_show(ident, cue):
            raise ControlError(f"the loaded show controls cue {zone}:{cue}. Use All off or stop the show")
        self._drop({(ident, cue - 1)})
        self._off([(ident, cue - 1)])

    def release_manual(self):
        """Turn off what was turned on by hand, and leave a show's own
        actions alone. Needs no switches."""
        with self._lock:
            keys = list(self._on)
        if keys:
            self._drop(keys)
            self._off(keys)

    def all_off(self):
        """Every control cue off now, a running show's included. Its later
        actions still run."""
        with self._order, self._lock:
            idents = {ident for ident, _pos in self._on}
            self._on.clear()
        idents |= {i for i in list(self.handler.receivers) if self.reports_on(i) or (
            self.receiver_supported(i) and self.handler.receiver_is_connected(i))}
        self._off([(ident, ALL_CUES) for ident in idents if not self.handler.is_receiver_ignored(ident)])

    def _drop(self, keys):
        with self._order, self._lock:
            for key in keys:
                self._on.pop(key, None)

    def _off(self, keys):
        if not keys:
            return
        sent = self._send_off(keys)
        threading.Thread(target=self._confirm_off, args=(keys, sent), name="control-off", daemon=True).start()

    def _send_off(self, keys):
        return {key: self._submit(f"ctrlset {key[0]} {key[1]} 0 0 0") for key in keys}

    def _not_off(self, keys, sent):
        """The keys, not turned on again since, whose "off" did not arrive or
        whose receiver still reports a control action nothing else explains."""
        with self._lock:
            on = set(self._on)
        busy = {ident for ident, _pos in on}
        if self.handler.running_show:
            busy |= set(self.show)

        def lost(key):
            future = sent.get(key)
            return future is not None and future.done() and not result_ok(future.result())
        return [k for k in keys if k not in on
                and (lost(k) or (k[0] not in busy and self.reports_on(k[0])))]

    def _confirm_off(self, keys, sent):
        started = time.monotonic()
        for at in OFF_REPEATS_S:
            time.sleep(max(0.0, started + at - time.monotonic()))
            left = self._not_off(keys, sent)
            if not left:
                break
            sent = {**sent, **self._send_off(left)}
        time.sleep(max(0.0, started + OFF_CONFIRM_S - time.monotonic()))
        left = self._not_off(keys, sent)
        if left:
            names = ", ".join(sorted({self.label(ident) for ident, _pos in left}))
            self.handler.parent.write_error(
                f"Turning off control cues was not confirmed by {names}. "
                f"Cues turned on by hand turn off by themselves within {HOLD_S:.0f} seconds.")

    def stopped(self, idents):
        """These receivers get a stop or reset, which turns every control cue
        off. Nothing may turn one back on."""
        idents = set(idents)
        with self._order, self._lock:
            self._on = {k: e for k, e in self._on.items() if k[0] not in idents}

    def show_started(self):
        """The show's cues belong to the show from here on."""
        with self._lock:
            keys = [k for k in self._on if k[1] in self.show_cues.get(k[0], ())]
        if keys:
            self._drop(keys)
            self._off(keys)
