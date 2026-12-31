"""Virtual switches of a switchless Omni base. Synthetic reports only."""
import json
from unittest.mock import Mock, patch

import pytest

HEARTBEAT = {"bt": 1, "bv": 12, "fw": 56, "switchless_base": True,
             "board_sense_hint": "grounded", "receivers": []}


@pytest.fixture
def panel(daemon, modules):
    module, _ = modules
    handler = module.BYHProtocolHandler.__new__(module.BYHProtocolHandler)
    handler.parent = daemon
    handler.process_status_msg = Mock()
    daemon.tcp_socket = Mock()
    daemon.write_error = Mock()
    snapshots = []
    daemon._publish_state_to_socket = lambda data: snapshots.append(json.loads(data)) or True
    # Physical readings that would arm the system if they ever leaked through.
    module.gpio_handler.set_gpio(dict.fromkeys(("arm", "switch", "manfire"), module.LOW))

    class Panel:
        gpio = module.gpio_handler
        sent = 0
        handler = None

        def report(self, **changes):
            handler.process_serial_in(json.dumps({**HEARTBEAT, **changes}))
            return self.state()

        def state(self):
            daemon.update_state_file()
            return snapshots[-1]

        def send(self, kind, session=None, **fields):
            """Run one command. Returns its published error (None = accepted)."""
            self.sent += 1
            cmd_id = f"cmd-{self.sent}"
            current = self.gpio.virtual.snapshot()
            daemon.handle_command({
                "type": kind, "cmd_id": cmd_id,
                "session": session or (current or {}).get("session"), **fields})
            results = (self.gpio.virtual.snapshot() or {}).get("results", [])
            return next((r["error"] for r in results if r["cmd_id"] == cmd_id), "no result")

        def flip(self, key, on, **kwargs):
            return self.send("set_virtual_switch", key=key, on=on, **kwargs)

        def effective(self):
            return self.state()["gpio"]["effective"]

    result = Panel()
    result.handler = handler
    return result


OFF = {"arm": False, "switch": False, "manfire": False}


def test_new_panel_is_off_unlocked_and_replaces_physical_readings(panel):
    state = panel.report()
    assert state["virtual_switches"]["values"] == OFF
    assert state["virtual_switches"]["locked"] is False
    assert state["gpio"]["effective"] == OFF
    assert state["device_is_armed"] is False
    assert panel.flip("arm", True) is None
    assert panel.effective() == {**OFF, "arm": True}
    # A later heartbeat, even with a changed ground hint, keeps the session.
    after = panel.report(board_sense_hint="open_or_promoter")
    assert after["virtual_switches"]["session"] == state["virtual_switches"]["session"]
    assert after["gpio"]["effective"]["arm"] is True


def test_lock_keeps_mixed_values_and_needs_its_password(panel):
    panel.report()
    panel.flip("arm", True)
    assert panel.send("lock_virtual_switches", lock_id="salt", digest="digest-1") is None
    assert "locked" in panel.flip("arm", False)
    assert "locked" in panel.flip("switch", True)
    # Another view can neither replace the lock nor open it with a guess.
    assert "already locked" in panel.send("lock_virtual_switches", lock_id="mine", digest="mine")
    assert "Incorrect password" in panel.send("unlock_virtual_switches", lock_id="salt", digest="wrong")
    state = panel.report(board_sense_hint="open_or_promoter")
    assert state["virtual_switches"]["locked"] is True
    assert state["virtual_switches"]["values"] == {**OFF, "arm": True}
    assert "digest-1" not in json.dumps(state)
    assert panel.send("unlock_virtual_switches", lock_id="salt", digest="digest-1") is None
    assert panel.effective() == {**OFF, "arm": True}
    assert panel.flip("arm", False) is None


def test_override_wins_for_its_own_input_only(panel):
    panel.report()
    panel.flip("arm", True)
    panel.gpio.set_override("arm", True, False)
    assert panel.effective() == OFF
    assert "override" in panel.flip("arm", False)
    assert panel.flip("manfire", True) is None
    assert panel.send("lock_virtual_switches", lock_id="salt", digest="d") is None
    panel.gpio.set_override("arm", True, True)
    assert panel.effective() == {"arm": True, "switch": False, "manfire": True}
    # Clearing it reveals the value from before, not the refused edit.
    panel.gpio.set_override("arm", False, False)
    assert panel.effective() == {"arm": True, "switch": False, "manfire": True}


def test_physical_switches_discard_the_panel_but_not_overrides(panel):
    first = panel.report()["virtual_switches"]["session"]
    panel.flip("arm", True)
    panel.send("lock_virtual_switches", lock_id="salt", digest="d")
    panel.gpio.set_override("switch", True, False)
    state = panel.report(switchless_base=False)
    assert state["virtual_switches"] is None
    assert state["gpio"]["effective"] == {"arm": True, "switch": False, "manfire": True}
    assert state["gpio"]["overrides"]["switch"]["active"] is True
    # A stale command from the old session lands nowhere.
    again = panel.report()["virtual_switches"]
    assert again["session"] != first
    assert (again["locked"], again["values"]) == (False, OFF)
    assert "connection changed" in panel.flip("arm", True, session=first)
    assert panel.effective()["arm"] is False


@pytest.mark.parametrize("report", [
    {"switchless_base": "true"}, {"switchless_base": None}, {"bt": 0},
])
def test_unconfirmed_report_withdraws_without_guessing(panel, report):
    session = panel.report()["virtual_switches"]["session"]
    panel.flip("switch", True)
    state = panel.report(**report)
    assert state["virtual_switches"] is None
    # Physical readings (all on here) must not take over.
    assert state["gpio"]["effective"] == {**OFF, "switch": True}
    assert "not confirmed" in panel.flip("arm", True)
    assert panel.report()["virtual_switches"]["session"] == session


def test_stale_report_blocks_edits_then_resumes(panel, modules):
    with patch.object(modules[0].time, "monotonic", return_value=100) as clock:
        session = panel.report()["virtual_switches"]["session"]
        panel.send("lock_virtual_switches", lock_id="salt", digest="d")
        clock.return_value = 104
        assert panel.state()["virtual_switches"] is None
        assert "not confirmed" in panel.send("unlock_virtual_switches", lock_id="salt", digest="d")
        resumed = panel.report()["virtual_switches"]
        assert (resumed["session"], resumed["locked"]) == (session, True)


def test_reopened_link_starts_over_but_wake_resync_does_not(panel, daemon):
    first = panel.report()["virtual_switches"]["session"]
    panel.flip("arm", True)
    panel.send("lock_virtual_switches", lock_id="salt", digest="d")
    daemon.protocol_handler = None
    daemon.handle_command({"type": "resync_dongle", "reason": "resume"})
    assert panel.report()["virtual_switches"]["session"] == first
    daemon._close_tcp_socket()
    daemon.tcp_socket = Mock()
    fresh = panel.report()["virtual_switches"]
    assert fresh["session"] != first
    assert (fresh["locked"], fresh["values"]) == (False, OFF)


def test_wireless_hub_has_no_virtual_switches(panel, daemon):
    daemon.dongle_link = "wireless"
    assert panel.report()["virtual_switches"] is None
    assert panel.gpio.virtual.snapshot() is None


CAPS = {"fw": 60, "caps": 0x800, "board_sense_hint": "grounded"}


@pytest.fixture
def hub(panel, daemon, modules):
    """A base on WiFi that holds the switches itself, as byh_omni v60 does."""
    module, _ = modules
    daemon.dongle_link = "wireless"
    daemon.send_serial_command = Mock()

    class Hub:
        def levels(self, ok=True, by=0, **on):
            """What the socket reader does with one gpio_status line."""
            module.gpio_handler.set_gpio({k: module.LOW if on.get(k) else module.HIGH for k in OFF})
            daemon.base_switches = {"ok": ok, "by": by}

        def report(self):
            return panel.report(**CAPS)

        def line(self):
            return daemon.send_serial_command.call_args.args[0]

        def reply(self, token, ok=True, **fields):
            panel.handler.process_serial_in(json.dumps({"type": "vsw", "t": token, "ok": ok, **fields}))

    return Hub()


def test_wireless_base_holds_the_switches(panel, hub, daemon):
    # Nothing to show until the base has said where they stand. The levels
    # left over here (all on) are from an earlier link.
    assert hub.report()["virtual_switches"] is None
    hub.levels()
    state = hub.report()["virtual_switches"]
    assert state["values"] == OFF and state["can_enable"] is True

    # An edit goes to the base. Its report and its reply decide the outcome.
    assert panel.flip("switch", True) == "no result"
    name, value, token = hub.line().split()[1:]
    assert hub.line().startswith("vsw ") and (name, value) == ("start", "1")
    assert panel.effective() == OFF
    hub.levels(switch=True, by=4)
    hub.reply("someone-elses", ok=False, err="no")
    assert panel.state()["virtual_switches"]["results"] == []
    hub.reply(token)
    state = panel.state()
    assert state["virtual_switches"]["results"][-1]["ok"] is True
    assert state["gpio"]["effective"] == state["virtual_switches"]["values"] == {**OFF, "switch": True}

    panel.flip("arm", True)
    hub.reply(hub.line().split()[3], ok=False, err="Another device controls the switches.")
    result = panel.state()["virtual_switches"]["results"][-1]
    assert (result["ok"], result["error"]) == (False, "Another device controls the switches.")

    # A phone's change shows here too, and the local lock sends nothing.
    hub.levels(arm=True, by=5)
    assert panel.effective() == {**OFF, "arm": True}
    assert panel.send("lock_virtual_switches", lock_id="salt", digest="d") is None
    daemon.send_serial_command.reset_mock()
    assert "locked" in panel.flip("arm", False)
    daemon.send_serial_command.assert_not_called()


def test_wireless_default_password_and_reconnect(panel, hub, daemon):
    hub.levels(ok=False)
    first = hub.report()["virtual_switches"]
    assert first["can_enable"] is False
    daemon._close_tcp_socket()
    daemon.tcp_socket = Mock()
    assert hub.report()["virtual_switches"] is None
    hub.levels()
    assert hub.report()["virtual_switches"]["session"] != first["session"]


def test_usb_base_keeps_its_switches_in_the_daemon(panel, daemon):
    daemon.send_serial_command = Mock()
    assert panel.report(**CAPS)["virtual_switches"]["can_enable"] is True
    assert panel.flip("arm", True) is None
    assert panel.effective()["arm"] is True
    daemon.send_serial_command.assert_not_called()


def test_virtual_arm_drives_the_same_edges_as_a_switch(panel, daemon, modules, monkeypatch):
    module, _ = modules
    clock = Mock(wraps=module.time)
    clock.sleep.side_effect = lambda _: setattr(daemon, "running", False)
    monkeypatch.setattr(module, "time", clock)
    daemon.stop_schedule = Mock()
    monitored = Mock(show_loaded=False)

    def poll():
        daemon.running, daemon.protocol_handler = True, monitored
        daemon.monitor_switch()
        daemon.protocol_handler = None  # a Mock can't be published

    panel.report()
    poll()
    assert daemon.is_armed is False
    panel.flip("arm", True)
    poll()
    assert daemon.is_armed is True
    daemon._end_virtual_session()
    panel.report()
    poll()
    assert daemon.is_armed is False
    daemon.stop_schedule.assert_called_once()
