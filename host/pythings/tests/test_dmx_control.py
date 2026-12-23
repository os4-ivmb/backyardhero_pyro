"""The daemon's DMX side against the simulated receiver."""

import random
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "mock_bridge"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import mock_dmx  # noqa: E402
from dmx_fixtures import color, fogger, head, look, position  # noqa: E402


class Link:
    """A command window wired straight to simulated receivers. Pieces can be
    lost, refused for want of a slot, or overtaken by the next one."""

    def __init__(self, window_class):
        self.sims, self.sent, self.log = {}, [], []
        self.script = {}            # line prefix -> list of results to give
        self.overtake = 0.0
        self.held = None
        self.most_live = self.live = 0
        self.lock = threading.Lock()
        self.queue = []
        self.window = window_class(self._line)
        self.window.note_caps(0x201)
        self.feed = None
        self.running = True
        threading.Thread(target=self._pump, daemon=True).start()

    def _line(self, line):
        with self.lock:
            self.queue.append(line)
            self.live += " dmxset " in line
            self.most_live = max(self.most_live, self.live)

    def _pump(self):
        while self.running:
            time.sleep(0.001)
            with self.lock:
                if not self.queue:
                    continue
                line = self.queue.pop(0)
                if " dmxdata " in line and self.queue and random.random() < self.overtake:
                    line, self.queue[0] = self.queue[0], line
            seq, _, text = line[1:].partition(" ")
            cmd, ident, *args = text.split()
            result = next((r.pop(0) for prefix, r in self.script.items()
                           if text.startswith(prefix) and r), 1)
            sim = self.sims[ident]
            if result == 1:
                self.sent.append(text)
                if cmd in ("stop", "reset"):
                    sim.show_command(cmd, args)
                elif cmd.startswith("dmx") and not sim.handle(cmd, args):
                    result = 3
            with self.lock:
                self.live -= cmd == "dmxset"
            self.window.on_ack(int(seq), result)
            self.feed(sim.status())

    def dmxsets(self):
        return [line for line in self.sent if line.startswith("dmxset")]


@pytest.fixture
def rig(daemon, modules, monkeypatch):
    protocol = sys.modules["protocol_handler.BYHProtocolHandler"]
    window = sys.modules["protocol_handler.CommandWindow"].CommandWindow
    random.seed(3)
    link = Link(window)
    daemon.command_window = link.window
    daemon.dongle_caps, daemon.dongle_radio = 0x201, 1
    daemon.errors_seen = []
    monkeypatch.setattr(daemon, "write_error", daemon.errors_seen.append)
    handler = protocol.BYHProtocolHandler.__new__(protocol.BYHProtocolHandler)
    handler.parent, handler.receivers, handler.config = daemon, {}, {}
    handler.async_load_targets, handler.firing_array, handler.errors = {}, [], []
    handler.show_id, handler.show_loaded, handler.load_waiting = 0, False, False
    handler._load_abort, handler._load_state = threading.Event(), {}
    handler._load_lock, handler._stop_generation = threading.RLock(), 0
    handler.ephemeral_receiver_idents = set()
    handler.load_start_ts = handler.async_retry_ct = 0
    handler._htrace_online = {}
    daemon.protocol_handler = handler
    for node, ident in enumerate(("RX12", "RX14"), start=1):
        link.sims[ident] = mock_dmx.DmxReceiverSim(ident, node)
        handler.receivers[ident] = {"label": ident, "type": "BKYD_TS_24_1", "cues": {}, "enabled": True,
                                    "status": {"lmt": int(time.time() * 1000) + 60000, "showId": 0}}

    def feed(status):
        handler.dmx.feed(status)
        handler.updateRelevantStates()

    link.feed = feed
    for sim in link.sims.values():
        feed(sim.status())
    yield handler, link, daemon
    link.running = False
    handler._load_abort.set()
    handler.dmx.close()


def until(check, timeout=8.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.01)
    return False


def show(looks=40, ident="RX12"):
    entry = {"fixtures": [head()], "extra": [], "looks": [
        (i * 500, look(color(100, 300, r=i % 256, g=1, b=2), position(i, i, 200, 100))) for i in range(looks)]}
    return {ident: entry}


def test_a_show_with_only_lights_loads(rig):
    handler, link, daemon = rig
    assert handler.load_show([], 41, dmx=show()) is False       # waits for the receiver
    assert until(lambda: handler.show_loaded), daemon.errors_seen
    sim = link.sims["RX12"]
    assert sim.state == mock_dmx.LOADED and sim.show_id == 41
    assert bytes(sim.data) == handler.dmx.show["RX12"]["data"]
    assert handler.get_fc_failures() == []
    assert set(handler.async_load_targets) == {"RX12"}
    assert not any(line.startswith(("startload", "showload")) for line in link.sent)
    assert handler.dmx.end_seconds() == pytest.approx(19.9)


def test_two_receivers_load_one_after_the_other(rig):
    handler, link, daemon = rig
    handler.load_show([], 41, dmx={**show(5), **show(5, "RX14")})
    assert until(lambda: handler.show_loaded), daemon.errors_seen
    order = [line.split()[1] for line in link.sent if line.startswith("dmx")]
    assert order == sorted(order)


@pytest.mark.parametrize("trouble", [
    lambda link: link.script.update({"dmxdata": [1, 1, 0, 1, 1, 1, 2, 1, 1, 0]}),
    lambda link: setattr(link, "overtake", 0.2),
    lambda link: link.script.update({"dmxbegin": [0], "dmxcommit": [0, 2]}),
])
def test_a_load_survives_a_bad_link(rig, trouble):
    handler, link, daemon = rig
    trouble(link)
    handler.load_show([], 41, dmx=show(120))
    assert until(lambda: handler.show_loaded, 30), daemon.errors_seen
    assert bytes(link.sims["RX12"].data) == handler.dmx.show["RX12"]["data"]


def test_a_reload_uses_the_next_load_number(rig):
    handler, link, _ = rig
    gens = []
    for _ in range(3):
        handler.show_loaded = False
        handler.load_show([], 41, dmx=show(3))
        assert until(lambda: handler.show_loaded)
        gens.append(link.sims["RX12"].gen)
    assert gens == [gens[0], gens[0] + 1, gens[0] + 2]
    handler.dmx._gen["RX12"] = 65535
    assert handler.dmx._next_gen("RX12") == 1


def test_a_receiver_without_a_dmx_board_fails_the_load(rig):
    handler, link, daemon = rig
    link.script["dmxbegin"] = [3]
    handler.load_show([], 41, dmx=show(3))
    assert until(lambda: daemon.errors_seen)
    assert "does not report a DMX board" in daemon.errors_seen[-1]
    assert not handler.load_waiting and not handler.dmx.show


def test_an_old_base_is_refused_before_anything_is_sent(rig):
    handler, link, daemon = rig
    daemon.dongle_caps = 1
    assert handler.load_show([], 41, dmx=show(3)) is False
    assert "Update the base" in daemon.errors_seen[-1] and not link.sent


def test_cancelling_a_load_stops_sending(rig):
    handler, link, _ = rig
    handler.load_show([], 41, dmx=show(2000))
    assert until(lambda: len(link.sent) > 20)
    assert handler.abort_show_load()[0]
    assert until(lambda: any(line.startswith("reset RX12") for line in link.sent))
    time.sleep(0.2)
    count = len(link.sent)
    time.sleep(0.2)
    assert len(link.sent) == count


def test_a_played_show_has_to_be_loaded_again(rig):
    handler, link, _ = rig
    handler.load_show([], 41, dmx=show(3))
    assert until(lambda: handler.show_loaded)
    assert handler.dmx.not_loaded() == []
    link.sims["RX12"].state = mock_dmx.ENDED
    link.feed(link.sims["RX12"].status())
    assert "Load the show again" in handler.run_precheck()[0]


# --- Manual looks

def run(handler, *groups, fixture=None, receiver="RX12"):
    handler.dmx.run_looks([{"receiver": receiver, "fixture": fixture or head(), "groups": list(groups)}])


def test_a_manual_look_reaches_the_light_and_ends(rig):
    handler, link, _ = rig
    run(handler, color(0, 150, r=255))
    assert until(lambda: len(link.dmxsets()) == 2)
    assert link.sims["RX12"].levels[5:10] == [255, 255, 0, 0, 0]
    assert until(lambda: link.sims["RX12"].status() and not link.sims["RX12"].lit(), 2)


def test_going_home_is_a_second_command(rig):
    handler, link, _ = rig
    run(handler, position(375, 130, 50, 100, "home"))
    assert until(lambda: len(link.dmxsets()) == 2, 2)
    assert link.dmxsets() == ["dmxset RX12 1 50 0 w:b1c6b8e3", "dmxset RX12 1 50 0 w:7fff7fff"]


def test_a_stop_cancels_the_return_home(rig):
    handler, link, _ = rig
    run(handler, position(375, 130, 0, 200, "home"))
    assert until(lambda: len(link.dmxsets()) == 1)
    handler.stop_all("test")
    assert until(lambda: not link.sims["RX12"].lit())
    time.sleep(0.4)
    assert len(link.dmxsets()) == 1 and not link.sims["RX12"].lit()


def test_the_next_look_takes_over_a_pending_return(rig):
    handler, link, _ = rig
    run(handler, position(375, 130, 0, 150, "home"))
    run(handler, position(10, 10, 0, None, "stay"))
    time.sleep(0.4)
    assert len(link.dmxsets()) == 2


def test_no_more_than_four_commands_wait_at_the_base(rig):
    handler, link, _ = rig
    fixtures = [fogger(f"f{i}", 1 + i * 3) for i in range(30)]
    for fixture in fixtures:
        fixture["type"]["mode"]["channels"][0]["rest"] = 5
    handler.dmx.release([{"receiver": "RX12", "fixtures": fixtures}])
    assert until(lambda: len(link.dmxsets()) == 30)
    assert link.most_live <= 4


def test_a_full_base_is_tried_again_but_a_stop_is_final(rig):
    handler, link, daemon = rig
    link.script["dmxset"] = [2, 2]
    run(handler, color(0, None, r=255))
    assert until(lambda: len(link.dmxsets()) == 2)
    assert not daemon.errors_seen
    link.script["dmxset"] = [0]
    run(handler, color(0, None, r=255))
    assert until(lambda: daemon.errors_seen)
    assert "not delivered" in daemon.errors_seen[0]


def test_a_dragged_fader_sends_only_the_newest_level(rig):
    handler, link, _ = rig
    for level in range(200):
        handler.dmx.set_channels("RX12", 6, [level])
    assert until(lambda: link.sims["RX12"].levels[5] == 199)
    assert len(link.dmxsets()) < 60


def test_release_reaches_the_others_when_one_receiver_is_missing(rig):
    handler, link, _ = rig
    dmx_error = sys.modules["protocol_handler.dmx_control"].DmxError
    with pytest.raises(dmx_error, match="RX99"):
        handler.dmx.release([{"receiver": "RX99", "fixtures": [head()]},
                             {"receiver": "RX14", "fixtures": [head()]}])
    assert until(lambda: link.sims["RX14"].levels[:4] == [127, 255, 127, 255])


def test_a_bad_look_sends_nothing(rig):
    handler, link, _ = rig
    dmx_error = sys.modules["protocol_handler.dmx_control"].DmxError
    good = {"receiver": "RX12", "fixture": head(), "groups": [color(0, 100, r=1)]}
    with pytest.raises(dmx_error):
        handler.dmx.run_looks([good, {**good, "groups": [{"group": "gone"}]}])
    time.sleep(0.05)
    assert not link.dmxsets()


def test_a_manual_look_after_a_stop_is_not_stopped_again(rig):
    handler, link, _ = rig
    run(handler, color(0, None, r=255))
    assert until(lambda: link.sims["RX12"].lit())
    handler.stop_all("test")
    assert until(lambda: not link.sims["RX12"].lit())
    run(handler, color(0, None, b=255))
    assert until(lambda: link.sims["RX12"].lit())
    assert not handler.dmx.lit_since_stop("RX12")


# --- The daemon's own part

def test_the_daemon_builds_the_show_from_the_database(daemon, modules, monkeypatch):
    import json
    import sqlite3
    from unittest.mock import Mock
    kind = head()["type"]
    with sqlite3.connect(modules[0].DB_PATH) as db:
        db.execute("CREATE TABLE Show (id INTEGER, name TEXT, display_payload TEXT, protocol TEXT, "
                   "show_receivers TEXT, show_config TEXT, audio_file TEXT, runtime_payload TEXT)")
        db.execute("CREATE TABLE Receivers (id TEXT, fixtures TEXT)")
        db.execute("CREATE TABLE DmxDeviceTypes (id TEXT, data TEXT)")
        db.execute("INSERT INTO DmxDeviceTypes VALUES (?, ?)", (kind["id"], json.dumps({"modes": [kind["mode"]]})))
        saved = [{"id": "f1", "name": "Head 1", "address": 1, "type": kind["id"], "mode": "14-channel"},
                 {"id": "f7", "name": "Spare", "address": 50, "type": kind["id"], "mode": "14-channel"}]
        db.execute("INSERT INTO Receivers VALUES ('RX12', ?)", (json.dumps(saved),))
        payload = [{"id": 1, "startTime": 2, "delay": 0, "zone": "RX1", "target": 1},
                   {"id": 2, "type": "DMX", "startTime": 1.5, "zone": "RX12", "dmx": look(color(r=1))},
                   {"id": 3, "type": "DMX", "name": "Lost", "startTime": 1, "zone": "RX1", "dmx": look(color())}]
        receivers = [{"id": "RX1", "cues": 8}, {"id": "RX12", "kind": "dmx", "fixtures": [head()]}]
        db.execute("INSERT INTO Show VALUES (5, 'x', ?, 'P', ?, NULL, NULL, NULL)",
                   (json.dumps(payload), json.dumps(receivers)))
    errors = []
    monkeypatch.setattr(daemon, "write_error", errors.append)
    daemon.protocol_handler = Mock(protocol="P", receivers={}, async_load_targets={})
    daemon.load_show(5)
    [call] = daemon.protocol_handler.load_show.call_args_list
    assert [c["id"] for c in call.args[0]] == [1]
    lights = call.kwargs["dmx"]["RX12"]
    assert [start for start, _ in lights["looks"]] == [1500.0]
    assert [f["id"] for f in lights["extra"]] == ["f7"]
    assert errors == ["Lights: Lost is not on a DMX receiver of this show."]


def test_manual_commands_need_no_keys(daemon):
    from unittest.mock import Mock
    daemon.protocol_handler = Mock()
    daemon._handle_command_now({"type": "dmx_look", "looks": [1]})
    daemon._handle_command_now({"type": "dmx_release", "targets": [2]})
    daemon.protocol_handler.dmx.run_looks.assert_called_once_with([1])
    daemon.protocol_handler.dmx.release.assert_called_once_with([2])
