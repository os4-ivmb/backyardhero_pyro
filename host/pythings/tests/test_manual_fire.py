"""Exercise the host switch monitor with synthetic inputs and no radio."""
import json
import sqlite3
import threading
import time
from unittest.mock import Mock

import pytest


@pytest.fixture
def poll(daemon, modules, monkeypatch):
    module, _ = modules
    daemon.protocol_handler = Mock(
        protocol='test', show_loaded=False, running_show=False,
        schedule_stop_event=threading.Event(), schedule_pause_event=threading.Event(),
    )
    daemon.protocol_handler.get_fc_failures.return_value = []
    daemon.last_serial_received_mono = time.monotonic()
    daemon.write_error = Mock()
    # End the monitor after exactly one sample, preserving edge history.
    clock = Mock(wraps=time)
    clock.sleep.side_effect = lambda _: setattr(daemon, 'running', False)
    monkeypatch.setattr(module, 'time', clock)

    def sample(*, manual, start=False, armed=True):
        module.gpio_handler.set_gpio({
            'arm': module.LOW if armed else module.HIGH,
            'switch': module.LOW if start else module.HIGH,
            'manfire': module.LOW if manual else module.HIGH,
        })
        daemon.running = True
        daemon.monitor_switch()

    return sample


@pytest.mark.parametrize('manual', [False, True])
@pytest.mark.parametrize('delegated', [False, True])
def test_load_and_start_independent_of_manual_key(daemon, modules, poll, manual, delegated):
    module, _ = modules
    handler = daemon.protocol_handler
    daemon.delegate_start_to_client = delegated
    with sqlite3.connect(module.DB_PATH) as db:
        db.execute('CREATE TABLE Show (id, name, display_payload, protocol, show_receivers, '
                   'show_config, audio_file, runtime_payload)')
        items = [{'id': 1, 'zone': 'RX1', 'target': 1, 'startTime': 1}]
        db.execute("INSERT INTO Show (id, name, display_payload, protocol) VALUES (7, 'Test', ?, 'test')",
                   (json.dumps(items),))
    poll(manual=manual)
    handler.load_show.return_value = False
    handler.load_waiting = True
    daemon.load_show(7)
    handler.load_show.assert_called_once()
    handler.show_loaded = True
    handler.load_waiting = False
    daemon.signal_show_loaded(7)
    assert daemon.led_handler.led_states['show_run_state'] == module.RUN_STATE.ARMED.value
    handler.run_show.assert_not_called()

    poll(manual=manual, start=True)
    if delegated:
        assert daemon.waiting_for_client_start
        poll(manual=not manual, start=True)
        assert daemon.led_handler.led_states['show_run_state'] == module.RUN_STATE.DELEGATE_WAIT.value
        handler.run_show.assert_not_called()
        daemon.handle_command({'type': 'start_show'})
    for thread in daemon.command_timer_threads:
        thread.join(1)
    handler.run_show.assert_called_once()
    handler.stop_all.assert_not_called()
    daemon.write_error.assert_not_called()


def test_manual_cue_during_show_does_not_change_timeline(daemon, modules, poll):
    module, _ = modules
    handler = daemon.protocol_handler
    handler.show_loaded = True
    poll(manual=False, start=True)
    daemon.waiting_for_client_start = False
    handler.running_show = True
    daemon.led_handler.update('show_run_state', module.RUN_STATE.RUNNING.value)
    poll(manual=True, start=True)
    daemon.handle_manual_fire('RX1', 2, kind='native')
    handler.handle_manual_fire.assert_called_once_with('RX1', 2, kind='native')
    poll(manual=False, start=True)
    daemon.write_error.assert_not_called()
    assert daemon.led_handler.led_states['show_run_state'] == module.RUN_STATE.RUNNING.value
    assert not handler.schedule_stop_event.is_set()
    assert not handler.schedule_pause_event.is_set()
    handler.stop_all.assert_not_called()
    handler.run_show.assert_not_called()
    daemon.handle_manual_fire('RX1', 2)
    handler.handle_manual_fire.assert_called_once()
    daemon.write_error.assert_called_once()

    poll(manual=True, start=True, armed=False)
    handler.stop_all.assert_called_once()
    assert handler.schedule_stop_event.is_set()


@pytest.mark.parametrize('key', ['arm', 'switch', 'manfire'])
def test_manual_fire_rechecks_switch_release_before_next_poll(daemon, modules, poll, key):
    poll(manual=True, start=True)
    modules[0].gpio_handler.set_override(key, True, False)
    daemon.handle_manual_fire('RX1', 2)
    daemon.protocol_handler.handle_manual_fire.assert_not_called()
    daemon.write_error.assert_called_once()


def test_manual_only_start_still_blocks_loading(daemon, modules, poll):
    poll(manual=True, start=True)
    daemon.write_error.assert_not_called()
    daemon.protocol_handler.run_show.assert_not_called()
    assert daemon.led_handler.led_states['show_run_state'] == modules[0].RUN_STATE.MANUAL_FIRE.value
    daemon.load_show(7)
    daemon.protocol_handler.load_show.assert_not_called()
    assert 'START button is active' in daemon.write_error.call_args.args[0]


def test_manual_key_does_not_bypass_show_checks(daemon, poll):
    handler = daemon.protocol_handler
    handler.show_loaded = True
    handler.get_fc_failures.return_value = ['Precheck failed']
    daemon.delegate_start_to_client = False
    poll(manual=True)
    poll(manual=True, start=True)
    handler.run_show.assert_not_called()
    assert 'pre-fire check failures' in daemon.write_error.call_args.args[0]
