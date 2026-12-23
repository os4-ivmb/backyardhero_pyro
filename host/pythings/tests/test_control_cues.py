"""Control actions: compiling them, loading them and switching by hand,
against the simulated receiver."""

import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mock_bridge"))
sys.path.insert(0, str(ROOT / "pc_daemon"))

import control_compile as cc  # noqa: E402
from mock_control import ControlReceiverSim  # noqa: E402

SUSTAINED = {"mode": "sustained"}


def blink(hz=10, duty=50):
    return {"mode": "intermittent", "hz": hz, "duty": duty}


def action(start, duration, cue, control=SUSTAINED, zone="RX301", **over):
    return {"id": f"{zone}-{cue}-{start}", "type": "CONTROL", "name": f"Relay {cue}", "zone": zone,
            "startTime": start, "duration": duration, "control": {"cue": cue, **control}, **over}


# --- Compiling ---------------------------------------------------------------

@pytest.mark.parametrize("hz, duty, phases", [
    (30, 50, (16, 17)), (30, 5, (10, 23)), (30, 95, (23, 10)), (20, 20, (10, 40)),
    (10, 10, (10, 90)), (1, 50, (500, 500)), (0.1, 10, (1000, 9000)),
])
def test_switching_keeps_ten_milliseconds_each_way(hz, duty, phases):
    assert cc.switching(blink(hz, duty)) == phases


@pytest.mark.parametrize("control", [
    None, {}, {"mode": "pulse"}, blink(31), blink(0.05), blink(5, 0), blink(5, 100),
    blink("fast"), {"mode": "intermittent"}, blink(float("nan")),
])
def test_bad_settings_are_refused(control):
    with pytest.raises(cc.ControlError):
        cc.switching(control)


def test_a_sliver_of_a_last_pulse_is_dropped():
    assert cc.compile_event(1, 0.505, 3, blink(10, 50)) == (1000, 500, 2, 50, 50)
    assert cc.compile_event(1, 0.515, 3, blink(10, 50)) == (1000, 515, 2, 50, 50)


def test_overlap_and_bad_items_stop_the_load():
    with pytest.raises(cc.ControlError, match="overlap on cue 2"):
        cc.plan_events(cc.show_controls([action(1, 5, 2), action(5, 1, 2)]))
    assert len(cc.plan_events(cc.show_controls([action(1, 4, 2), action(5, 1, 2), action(1, 9, 3)]))) == 3
    with pytest.raises(cc.ControlError, match="Relay 2: the duration is missing"):
        cc.show_controls([action(1, None, 2)])
    assert cc.show_controls([{"type": "CAKE_FOUNTAIN", "zone": "RX301", "target": 1}, "junk"]) == []


def test_an_older_host_never_fires_a_control_action(daemon):
    """It reads `target`, which a control action does not have."""
    assert daemon.process_display_payload([action(1, 5, 2)]) == []


# --- Against a receiver ------------------------------------------------------

class Base:
    """A command window wired straight to simulated receivers."""

    def __init__(self, window_class):
        self.sims, self.lines, self.lose, self.queue = {}, [], [], []
        self.handler, self.running = None, True
        self.window = window_class(self.queue.append)
        self.window.note_caps(0x401)
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        while self.running:
            time.sleep(0.001)
            if not self.queue:
                continue
            line = self.queue.pop(0)
            seq, _, text = line[1:].partition(" ")
            cmd, ident, *args = text.split()
            self.lines.append(text)
            lost = next((p for p in self.lose if text.startswith(p)), None)
            if lost:
                self.lose.remove(lost)
                self.window.on_ack(int(seq), 0)
                continue
            self.window.on_ack(int(seq), 1 if self.sims[ident].handle(cmd, args) else 3)
            self.report(ident)

    def report(self, ident):
        sim, status = self.sims[ident], self.handler.receivers[ident]["status"]
        playing = sim.playing()
        status.update(showId=sim.show_id, loadComplete=bool(sim.loaded()), startReady=sim.start_ms is not None,
                      playing=playing, controlOn=bool(sim.active()))
        self.handler.updateRelevantStates()

    def sent(self, prefix):
        return [line for line in self.lines if line.startswith(prefix)]


@pytest.fixture
def rig(daemon, modules, monkeypatch):
    protocol = sys.modules["protocol_handler.BYHProtocolHandler"]
    base = Base(sys.modules["protocol_handler.CommandWindow"].CommandWindow)
    daemon.command_window, daemon.dongle_caps, daemon.dongle_radio = base.window, 0x401, 1
    daemon.errors_seen = []
    monkeypatch.setattr(daemon, "write_error", daemon.errors_seen.append)
    handler = protocol.BYHProtocolHandler.__new__(protocol.BYHProtocolHandler)
    handler.parent, handler.receivers, handler.config = daemon, {}, {}
    handler.async_load_targets, handler.firing_array, handler.errors = {}, [], []
    handler.show_id, handler.show_loaded, handler.load_waiting, handler.running_show = 0, False, False, False
    handler._load_abort, handler._load_state = threading.Event(), {}
    handler._load_lock, handler._stop_generation = threading.RLock(), 0
    handler.ephemeral_receiver_idents = set()
    handler.load_start_ts = handler.async_retry_ct = 0
    handler._htrace_online = {}
    daemon.protocol_handler = base.handler = handler
    for ident in ("RX301", "RX302"):
        base.sims[ident] = ControlReceiverSim(ident)
        handler.receivers[ident] = {
            "label": ident, "type": "BKYD_TS_24_1", "cues": {ident: list(range(1, 9))}, "enabled": True,
            "status": {"lmt": int(time.time() * 1000) + 60000, "showId": 0, "rxCaps2": 2, "battery": 100}}
    yield handler, base, daemon
    base.running = False
    handler._load_abort.set()


def until(check, timeout=8.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.01)
    return False


def load(handler, items, fire=(), show_id=7):
    firing = [{"startTime": t, "duration": 1, "zone": z, "target": c, "id": f"{z}{c}"} for t, z, c in fire]
    return handler.load_show(firing, show_id, controls=cc.show_controls(items))


def test_a_show_with_cues_and_control_actions_loads(rig):
    handler, base, daemon = rig
    items = [action(i, 0.5, 2 + i % 2, blink()) for i in range(9)] + [action(0, 60, 1, zone="RX302")]
    assert load(handler, items, fire=[(3, "RX301", 1)]) is False
    assert until(lambda: handler.show_loaded), daemon.errors_seen
    one, two = base.sims["RX301"], base.sims["RX302"]
    assert one.fire == {0: 3000} and len(one.events) == 9
    assert two.fire == {} and two.events == [(0, 60000, 0, 1000, 0)]
    # The plain startload would load the cues on firmware that has no
    # control actions, so it is never sent to these receivers.
    assert not base.sent("startload")
    assert handler.control.end_seconds() == 60


def test_lost_data_is_sent_again(rig, monkeypatch):
    handler, base, daemon = rig
    monkeypatch.setattr(handler, "_load_resend_after_s", lambda: 0.2)
    base.lose = ["ctrlbegin", "ctrldata RX301", "ctrldata RX301"]
    load(handler, [action(i, 0.5, 1) for i in range(7)])
    assert until(lambda: handler.show_loaded), daemon.errors_seen


@pytest.mark.parametrize("change, message", [
    (lambda h, d: setattr(d, "dongle_caps", 1), "Update the base first"),
    (lambda h, d: h.receivers["RX301"]["status"].update(rxCaps2=1), "Update the receiver first"),
    (lambda h, d: h.receivers["RX301"]["status"].pop("rxCaps2"), "Update the receiver first"),
    (lambda h, d: h.receivers["RX301"].update(type="BILUSOCN_433_TX_ONLY"), "can only fire"),
    (lambda h, d: h.receivers["RX301"]["status"].update(lmt=1), "not connected"),
])
def test_a_receiver_that_cannot_do_it_stops_the_load(rig, change, message):
    handler, base, daemon = rig
    change(handler, daemon)
    assert load(handler, [action(1, 5, 2)]) is False
    assert not handler.load_waiting and message in daemon.errors_seen[0]
    assert not base.lines


def test_a_cue_cannot_fire_and_switch(rig):
    handler, base, daemon = rig
    load(handler, [action(1, 5, 2)], fire=[(20, "RX301", 2)])
    assert not handler.load_waiting and "also fires" in daemon.errors_seen[0]


def test_by_hand_on_keep_and_off(rig):
    handler, base, _daemon = rig
    sim = base.sims["RX301"]
    handler.control.turn_on("RX301", 4, blink(30, 50))
    assert until(lambda: 3 in sim.manual)
    first = sim.manual[3]
    time.sleep(0.05)
    handler.control.keep([{"zone": "RX301", "target": 4, "cue": 4}, {"zone": "RX301", "cue": 5}])
    assert until(lambda: sim.manual[3][3] > first[3])
    assert sim.manual[3][2] == first[2]                 # the switching carries on
    assert set(sim.manual) == {3}                       # keep never turns one on
    assert handler.control.snapshot()["manual"][0]["cue"] == 4
    handler.control.turn_off("RX301", 4)
    assert until(lambda: not sim.manual)
    handler.control.keep([{"zone": "RX301", "cue": 4}])
    time.sleep(0.05)
    assert not sim.manual


def test_a_timed_action_ends_by_itself(rig):
    handler, base, _daemon = rig
    sim = base.sims["RX301"]
    handler.control.turn_on("RX301", 4, SUSTAINED, 300)
    assert until(lambda: sim.active())
    handler.control.keep([{"zone": "RX301", "cue": 4}])
    assert until(lambda: not sim.active(), 0.5)
    handler.control.keep([{"zone": "RX301", "cue": 4}])
    time.sleep(0.05)
    assert not sim.active() and handler.control.snapshot()["manual"] == []


def test_a_lost_off_is_repeated(rig):
    handler, base, _daemon = rig
    sim = base.sims["RX301"]
    handler.control.turn_on("RX301", 4, SUSTAINED)
    handler.control.turn_on("RX301", 5, SUSTAINED)
    assert until(lambda: len(sim.manual) == 2)
    base.lose = ["ctrlset RX301 3 0"]
    handler.control.turn_off("RX301", 4)
    assert until(lambda: set(sim.manual) == {4}, 2)


def test_an_on_that_fails_is_not_shown_as_on(rig):
    handler, base, daemon = rig
    base.lose = ["ctrlset"]
    handler.control.turn_on("RX301", 4, SUSTAINED)
    assert until(lambda: daemon.errors_seen)
    assert "was not turned on" in daemon.errors_seen[0]
    assert handler.control.snapshot()["manual"] == []
    assert until(lambda: base.sent("ctrlset RX301 3 0"))    # it may have arrived after all


def test_loading_a_show_turns_everything_off(rig):
    handler, base, _daemon = rig
    for ident in base.sims:
        handler.control.turn_on(ident, 4, SUSTAINED)
    assert until(lambda: all(s.manual for s in base.sims.values()))
    load(handler, [action(1, 5, 2)])        # RX302 is not in this show
    assert until(lambda: handler.show_loaded)
    assert until(lambda: not any(s.manual for s in base.sims.values()))
    assert handler.control.snapshot()["manual"] == []


def test_stop_and_unload_turn_everything_off(rig):
    handler, base, _daemon = rig
    sim = base.sims["RX301"]
    for stop in (lambda: handler.stop_all("test"), handler.unload_show, handler.control.all_off):
        handler.control.turn_on("RX301", 4, SUSTAINED)
        assert until(lambda: sim.manual)
        stop()
        assert until(lambda: not sim.manual)
        assert handler.control.snapshot()["manual"] == []


def test_stop_repeats_while_a_control_cue_is_still_on(rig):
    handler, base, _daemon = rig
    sim = base.sims["RX301"]
    handler._last_stop_all_mono = 0
    handler.control.turn_on("RX301", 4, SUSTAINED)
    assert until(lambda: handler.control.reports_on("RX301"))
    base.lose = ["stop RX301"]
    handler.stop_all("test")
    assert until(lambda: not sim.manual, 3)


def test_a_loaded_show_keeps_its_cues(rig):
    handler, base, daemon = rig
    load(handler, [action(1, 5, 2)], fire=[(3, "RX301", 1)])
    assert until(lambda: handler.show_loaded)
    for cue, message in ((1, "loaded to fire"), (2, "loaded show controls")):
        with pytest.raises(cc.ControlError, match=message):
            handler.control.turn_on("RX301", cue, SUSTAINED)
    handler.handle_manual_fire("RX301", 2)
    assert "control action" in daemon.errors_seen[-1] and not base.sent("fire")
    handler.control.turn_on("RX301", 3, SUSTAINED)
    assert until(lambda: 2 in base.sims["RX301"].manual)


def test_the_switches_gate_turning_on_but_not_off(rig, daemon, modules, monkeypatch):
    module, _ = modules
    handler, base, _daemon = rig
    sim = base.sims["RX301"]
    command = {"type": "control_set", "zone": "RX301", "target": 4, "on": True, **blink()}

    def switches(**on):
        module.gpio_handler.set_gpio({k: module.LOW if on.get(k, True) else module.HIGH
                                      for k in ("arm", "switch", "manfire")})
        daemon.last_switch_state = module.gpio_handler.read_key("switch")
        daemon.last_man_fire_state = module.gpio_handler.read_key("manfire")

    for off in ("arm", "switch", "manfire"):
        switches(**{off: False})
        with pytest.raises(ValueError, match="Cannot turn on cue RX301:4"):
            daemon.handle_command(command)
    assert not base.lines
    switches()
    daemon.handle_command(command)
    assert until(lambda: sim.manual)
    switches(arm=False)
    daemon.handle_command({"type": "control_set", "zone": "RX301", "target": 4, "on": False})
    assert until(lambda: not sim.manual)


def test_precheck_ignores_continuity_but_not_battery(rig, modules, monkeypatch):
    handler, _base, _daemon = rig
    protocol = sys.modules["protocol_handler.BYHProtocolHandler"]
    handler.protocol = "test"
    config = {"require_continuity": True, "min_battery_to_fire_pct": 30}
    monkeypatch.setattr(protocol, "load_system_config", lambda: {"protocols": {"test": {"config": config}}})
    load(handler, [action(1, 5, 2)])
    assert until(lambda: handler.show_loaded)
    assert handler.run_precheck() == []
    handler.receivers["RX301"]["status"]["battery"] = 1
    assert "battery" in handler.run_precheck()[0]
