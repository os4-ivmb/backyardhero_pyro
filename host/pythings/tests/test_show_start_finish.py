"""Start check (433 MHz cues, battery units) and the post-show state."""
import sys
import threading
from types import SimpleNamespace

import pytest

CONT_ALL = [2 ** 64 - 1, 2 ** 64 - 1]
ZONE_5 = [{'id': 5, 'kind': 'bilusocn'}]


@pytest.fixture
def phm(modules):
    return sys.modules['protocol_handler.BYHProtocolHandler']


@pytest.fixture
def handler(phm, monkeypatch):
    monkeypatch.setattr(phm, 'load_system_config', lambda: {'protocols': {'P': {'config': {
        'min_battery_to_fire_pct': 30, 'require_continuity': True}}}})
    h = object.__new__(phm.BYHProtocolHandler)
    h.protocol = 'P'
    h.parent = SimpleNamespace(write_error=lambda *_: None, debug_enabled=lambda: False,
                               receiver_ignored=set())
    h.config, h.errors, h.firing_array = {}, [], []
    h.async_load_targets, h.receivers = {}, {}
    h.ephemeral_receiver_idents = set()
    h.show_loaded = h.load_waiting = False
    h._load_abort = threading.Event()
    return h


def native(h, battery):
    h.receivers['RX1'] = {'type': 'BKYD_TS_24_1', 'cues': {'RX1': [1]},
                          'status': {'battery': battery, 'continuity': CONT_ALL}}
    return {'device_id': 'RX1', 'type': 'BKYD_TS_24_1', 'async_fire': True,
            'zone': 'RX1', 'target': 1, 'startTime': 0, 'id': 'n'}


def test_433_cue_does_not_need_a_battery_reading(handler):
    entry = native(handler, 200)
    handler._materialize_show_bilusocn_receivers(ZONE_5)
    cue = handler.resolve_fire_target_to_entry(
        {'zone': '5', 'target': 1, 'startTime': 1, 'id': 'b'})
    handler.firing_array = [entry, cue]
    assert handler.run_precheck() == []


def test_native_receiver_still_needs_a_battery_reading(handler):
    handler.firing_array = [native(handler, None)]
    assert handler.run_precheck() == ["Precheck: No battery info for receiver 'RX1'."]


# Raw 5-253, threshold 30%. Raw 30 is about 11%; it used to pass.
@pytest.mark.parametrize('raw, percent, ok', [
    (5, 1, False), (30, 11, False), (76, 29, False), (77, 30, True), (253, 98, True)])
def test_battery_gate_compares_percent(handler, phm, raw, percent, ok):
    assert phm.battery_percent(raw) == percent
    handler.firing_array = [native(handler, raw)]
    errors = handler.run_precheck()
    assert (errors == []) is ok
    if not ok:
        assert f"battery at {percent}%" in errors[0]


def test_show_with_only_433_cues_loads(handler, phm):
    assert handler.load_show([{'zone': '5', 'target': 1, 'startTime': 1, 'id': 'b'}], 7,
                             show_receivers=ZONE_5)
    assert handler.show_loaded
    assert handler.status == phm.START_SEQUENCE_STEPS.LOADED


def _loaded_daemon(daemon, phm, status):
    daemon.protocol_handler = SimpleNamespace(
        show_loaded=True, running_show=False, status=status,
        schedule_stop_event=threading.Event(), schedule_pause_event=threading.Event(),
        get_fc_failures=lambda: [])
    daemon.led_handler = SimpleNamespace(update=lambda *_: None)
    daemon.delegate_start_to_client = True
    return daemon.protocol_handler


def test_starting_a_finished_show_again_offers_launch(daemon, phm):
    S = phm.START_SEQUENCE_STEPS
    h = _loaded_daemon(daemon, phm, S.STOPPED)
    daemon.start_schedule()
    assert daemon.waiting_for_client_start
    assert h.status == S.LOADED


@pytest.mark.parametrize('delegated', [True, False])
def test_an_aborted_show_must_be_reloaded(daemon, phm, monkeypatch, delegated):
    S = phm.START_SEQUENCE_STEPS
    h = _loaded_daemon(daemon, phm, S.ABORTED)
    daemon.delegate_start_to_client = delegated
    started, errors = [], []
    h.run_show = lambda: started.append(1)
    daemon.refresh_check_errors = lambda: None
    daemon.fire_check_failures = []
    monkeypatch.setattr(daemon, 'write_error', errors.append)
    daemon.start_schedule()
    daemon.start_schedule(True)
    assert not started and not daemon.waiting_for_client_start
    assert h.status == S.ABORTED
    assert 'load the show again' in errors[0]

    h.status = S.LOADED   # what a fresh load leaves behind
    daemon.start_schedule(True)
    for t in daemon.command_timer_threads:
        t.join(5)
    assert started


@pytest.mark.parametrize('step, stops', [
    ('LOADED', False), ('STOPPED', False), ('START_PENDING', True), ('START_CONFIRMED', True)])
def test_link_swap_stops_a_show_in_its_countdown(daemon, phm, step, stops):
    h = _loaded_daemon(daemon, phm, phm.START_SEQUENCE_STEPS[step])
    daemon._halt_show_for_handler_swap()
    assert h.schedule_stop_event.is_set() is stops
