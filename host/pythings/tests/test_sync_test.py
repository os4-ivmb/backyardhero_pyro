"""Sync test: a blank show with flashes and a click track."""
import asyncio
import importlib.util
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
READY = {'showId': 0, 'loadComplete': 0, 'startReady': 0, 'rxCaps': 0x27, 'cuesAvailable': 8,
         'battery': 5, 'continuity': [0b01111111, 0]}


def receiver(ident, **status):
    return {'type': 'BKYD_TS_24_1', 'cues': {ident: list(range(1, 17))}, 'status': {**READY, **status}}


@pytest.fixture
def rig(daemon, monkeypatch):
    """The daemon's own load and run code, with receivers that do as told."""
    sync = sys.modules['protocol_handler.sync_test']
    module = sys.modules['protocol_handler.BYHProtocolHandler']
    monkeypatch.setattr(sync, 'START_LEAD_S', 2)
    monkeypatch.setattr(sync, 'ABORT_PRE_START_S', 0.2)
    cls = module.BYHProtocolHandler
    for name in ('load_initial_receiver_cfg', '_register_all_receivers_with_dongle', 'sync_tx_clock'):
        monkeypatch.setattr(cls, name, lambda self: None)
    daemon.protocol_handler = None
    handler = cls(daemon)
    handler.receivers = {
        'RX1': receiver('RX1'), 'RX2': receiver('RX2'),
        'FULL': receiver('FULL', continuity=[0xFF, 0]),
        'OLD': receiver('OLD', rxCaps=0x07),
        'DMX': {**receiver('DMX'), 'dmx': {'st': 0}},
        'OFF': receiver('OFF'),
        'BIL': {'type': 'BILUSOCN_433_TX_ONLY', 'cues': {'1': [1, 2, 3, 4]}},
    }
    handler.receiver_is_connected = lambda ident: ident != 'OFF'
    handler.is_receiver_ignored = lambda ident: False
    handler.sent, handler.deaf = [], set()

    def bridge(cmd):
        handler.sent.append(cmd)
        name, ident, *args = cmd.split()
        if ident in handler.deaf or ident not in handler.receivers:
            return
        status = handler.receivers[ident].get('status') or {}
        if name == 'startload':
            # A receiver reports 14 bits of the ID it was given.
            status.update(showId=int(args[1]) & 0x3FFF, loadComplete=0, startReady=0)
        elif name == 'showloadn':
            status['loadComplete'] = 1
        elif name == 'showstart':
            status['startReady'] = 1
        elif name == 'reset':
            status.update(showId=0, loadComplete=0, startReady=0)
    handler._window = lambda: None      # a line at a time, straight to the bridge
    daemon.send_serial_command = bridge
    daemon.errors = []
    daemon.write_error = daemon.errors.append
    daemon.dongle_caps = 0x11
    daemon.dongle_clock_sync_interval_ms = 100
    daemon.protocol_handler = handler
    yield daemon, handler
    handler.sync_test.stop(wait_s=5)


def start(daemon, **extra):
    daemon._handle_command_now({'type': 'sync_test_start', 'id': 42, 'duration_s': 60, 'offset_ms': 50, **extra})


def finish(handler):
    handler.sync_test._thread.join(timeout=15)
    assert not handler.sync_test._thread.is_alive()


def until(check, timeout=8):
    end = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < end, 'timed out'
        time.sleep(0.01)


def test_runs_a_blank_show_and_unloads_it(rig):
    daemon, handler = rig
    start(daemon)
    assert daemon.errors == []
    test = handler.sync_test.snapshot()['test']
    assert (test['count'], test['interval_ms'], test['bpm'], test['offset_ms']) == (80, 750, 80, 50)
    assert test['receivers'] == ['RX1', 'RX2'] and test['sst'] is None and test['show_id'] == 42
    until(lambda: handler.status.name == 'STARTED')
    test = handler.sync_test.snapshot()['test']
    assert test['sst'] == handler.show_start_time and abs(test['sst'] - time.time() * 1000) < 300
    # Exactly a show's commands, with its one cue on the free output.
    sent = handler.sent
    for ident in ('RX1', 'RX2'):
        for line in (f'startload {ident} 1 16383', f'showloadn {ident} 1 2000000000 7 2',
                     f"showstart {ident} {test['sst']} 0 16383 6", f'play {ident} 0 5',
                     f'beatflash {ident} 16383 750 750 80 2'):
            assert line in sent
    assert {c.split()[1] for c in sent if c[0] != '{'} == {'RX1', 'RX2'}
    assert handler.firing_array == []
    # Moving the audio does not touch the receivers.
    count = len(sent)
    daemon._handle_command_now({'type': 'sync_test_offset', 'offset_ms': -150})
    assert handler.sync_test.snapshot()['test']['offset_ms'] == -150 and len(sent) == count
    daemon._handle_command_now({'type': 'sync_test_stop'})
    finish(handler)
    assert handler.sync_test.snapshot()['test'] is None and handler.sync_test.snapshot()['problem'] is None
    assert any(c.startswith('stop RX1') for c in sent[count:]) and 'reset RX2 0 1' in sent
    assert handler.status.name == 'STANDBY' and not handler.show_loaded and not handler.running_show
    assert handler.beat_flash is None and daemon.loaded_show_id is None and daemon.errors == []


def test_ends_by_itself(rig, monkeypatch):
    daemon, handler = rig
    monkeypatch.setattr(sys.modules['protocol_handler.sync_test'], 'MIN_DURATION_S', 0)
    handler.config = {'show_end_grace_seconds': 30}
    start(daemon, duration_s=1)
    finish(handler)
    late = time.time() * 1000 - handler.show_start_time
    assert 1500 <= late < 2200 and daemon.errors == [] and not handler.sync_test.active()
    # The receivers still hold the blank show's cue, so they are told to stop.
    assert any(c.startswith('stop RX1') for c in handler.sent) and 'reset RX1 0 1' in handler.sent


def test_a_changed_clock_never_reaches_the_receivers(rig, monkeypatch):
    daemon, handler = rig
    monkeypatch.undo()          # the real sync_tx_clock
    start(daemon)
    until(lambda: handler.show_loaded)
    handler.sync_tx_clock()
    assert any(c.startswith('msync') for c in handler.sent) and handler.sync_test.active()
    count = len(handler.sent)
    handler.sync_test._clock -= 30 * 86400
    handler.sync_tx_clock()
    finish(handler)
    assert not any(c.startswith('msync') for c in handler.sent[count:])
    assert "clock was changed" in daemon.errors[0]


@pytest.mark.parametrize('seconds', [None, 5])
def test_a_real_show_uses_the_countdown_saved_before_start(rig, monkeypatch, seconds):
    daemon, handler = rig
    module = sys.modules['protocol_handler.BYHProtocolHandler']
    handler.receivers['RX1']['status']['continuity'] = [0xFF, 0]
    handler.load_show([{'startTime': 1, 'duration': 0, 'zone': 'RX1', 'target': 1, 'id': 'a'}], 7)
    until(lambda: handler.show_loaded)
    if seconds is not None:
        config = {'show_start_countdown_seconds': seconds}
        monkeypatch.setattr(module, 'load_system_config', lambda: {
            'protocols': {handler.protocol: {'config': config}}})
    thread = threading.Thread(target=handler.run_show, daemon=True)
    thread.start()
    until(lambda: any(c.startswith('showstart RX1') for c in handler.sent))
    ahead = handler.show_start_time / 1000 - time.time()
    # The start is rounded to a whole millisecond, so it can be up to 0.5 ms over.
    expected = seconds or 25
    assert expected - 1 < ahead <= expected + 0.001
    handler.schedule_stop_event.set()
    thread.join(timeout=5)
    assert not thread.is_alive()


@pytest.mark.parametrize('when', ['LOADING', 'START_PENDING', 'START_CONFIRMED'])
def test_can_be_stopped_at_any_point(rig, when):
    daemon, handler = rig
    if when == 'LOADING':
        handler.deaf.add('RX2')
    start(daemon)
    until(lambda: handler.status.name == when)
    daemon._handle_command_now({'type': 'sync_test_stop'})
    finish(handler)
    assert not handler.sync_test.active() and not handler.show_loaded and handler.status.name == 'STANDBY'
    assert daemon.errors == [] and handler.receivers['RX1']['status']['showId'] == 0


@pytest.mark.parametrize('asked,count', [(600, 80), (30, 40), (1, 6)])
def test_length_is_at_most_a_minute(rig, asked, count):
    daemon, handler = rig
    start(daemon, duration_s=asked)
    assert handler.sync_test.snapshot()['test']['count'] == count


def test_only_a_free_output_is_used(rig):
    daemon, handler = rig
    assert handler.sync_test._survey()[0] == {'RX1': ('RX1', 8), 'RX2': ('RX2', 8)}
    skipped = {s['id']: s['reason'] for s in handler.sync_test.snapshot()['skipped']}
    assert skipped == {'FULL': 'wired', 'OLD': 'firmware', 'DMX': 'dmx'}
    # Without a continuity reading nothing is known to be free.
    handler.receivers['RX1']['status']['continuity'] = None
    handler.receivers['RX2']['status']['continuity'] = [0xFF, 0]
    assert 'nothing connected' in handler.sync_test.snapshot()['problem']
    start(daemon)
    assert handler.sent == [] and len(daemon.errors) == 1


@pytest.mark.parametrize('field,value', [('showId', 7), ('loadComplete', 1), ('startReady', 1), ('playing', True)])
def test_every_receiver_has_to_be_unloaded(rig, field, value):
    daemon, handler = rig
    # Also one that could not flash anyway.
    handler.receivers['OLD']['status'][field] = value
    assert handler.sync_test.snapshot()['loaded'] == ['OLD']
    start(daemon)
    assert not handler.sync_test.active() and handler.sent == []
    assert 'OLD still holds a show' in daemon.errors[0]


def test_refusals(rig):
    daemon, handler = rig
    steps = type(handler.status)

    def problem():
        return handler.sync_test.snapshot()['problem']
    assert problem() is None
    # A blank show left behind by a test does not count.
    handler.receivers['RX1']['status'].update(showId=0x3FFF, loadComplete=1)
    assert problem() is None
    for attr in ('show_loaded', 'load_waiting', 'running_show'):
        setattr(handler, attr, True)
        assert 'Unload it first' in problem()
        setattr(handler, attr, False)
    for status in ('LOADING', 'START_PENDING', 'START_CONFIRMED', 'STARTED'):
        handler.status = steps[status]
        assert 'Unload it first' in problem()
    handler.status = steps.STANDBY
    handler.receivers['RX2']['status']['controlOn'] = True
    assert 'switched on' in problem()
    handler.receivers['RX2']['status']['controlOn'] = False
    daemon.dongle_caps = 0x01
    assert 'base' in problem()
    daemon.dongle_caps = 0x11
    handler.receiver_is_connected = lambda ident: ident == 'OLD'
    assert 'firmware' in problem()
    handler.receiver_is_connected = lambda ident: False
    assert problem() == 'no cue receivers are connected'


def test_nothing_loads_or_fires_during_a_test(rig, monkeypatch):
    daemon, handler = rig
    levels = sys.modules['pc_daemon']
    monkeypatch.setattr(levels.gpio_handler, 'read_key', lambda key: levels.LOW)
    daemon.last_switch_state = daemon.last_man_fire_state = levels.LOW
    fired = []
    handler.handle_manual_fire = lambda *a, **kw: fired.append(a)
    start(daemon)
    until(lambda: handler.show_loaded)
    daemon.handle_manual_fire('1', 1)
    daemon.load_show(42)
    until(lambda: handler.status.name == 'STARTED')
    daemon.start_schedule()
    daemon.pause_schedule()
    assert daemon.command_timer_threads == [] and not daemon.waiting_for_client_start
    assert not handler.schedule_pause_event.is_set()
    assert fired == [] and len(daemon.errors) == 3 and all('sync test' in e for e in daemon.errors)
    handler.sync_test.stop(wait_s=5)
    daemon.handle_manual_fire('1', 1)
    assert fired == [('1', 1)]


def test_a_load_waits_for_a_stopped_test(rig):
    daemon, handler = rig
    start(daemon)
    until(lambda: handler.show_loaded)
    handler.sync_test.stop()
    daemon.load_show(42)        # there is no such show, but it got that far
    assert not handler.sync_test.active() and not any('sync test' in e for e in daemon.errors)


@pytest.mark.parametrize('end', ['stop_schedule', '_halt_show_for_handler_swap', 'unload_show'])
def test_stop_disarm_and_unload_end_the_test(rig, end):
    daemon, handler = rig
    start(daemon)
    until(lambda: handler.show_loaded)
    getattr(daemon, end)()
    finish(handler)
    assert not handler.sync_test.active() and not handler.show_loaded


def test_a_receiver_that_does_not_load_fails_it_like_a_show(rig, monkeypatch):
    daemon, handler = rig
    monkeypatch.setattr(sys.modules['protocol_handler.BYHProtocolHandler'], 'LOAD_RESEND_MIN_S', 0.1)
    handler.deaf.add('RX2')
    start(daemon)
    finish(handler)
    assert 'RX2 did not report loaded' in ' '.join(daemon.errors)
    assert not handler.sync_test.active() and handler.status.name == 'STANDBY'


# --- Host audio -------------------------------------------------------------

@pytest.fixture
def player_module(modules):
    spec = importlib.util.spec_from_file_location('byh_audio_player', ROOT / 'audio_player/audio_player.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


TEST = {'sst': 100_000, 'offset_ms': 0, 'interval_ms': 750, 'count': 80, 'stopping': False}


def test_moved_audio_stays_on_the_beat(player_module):
    at = player_module.sync_test_start
    assert at(TEST, 0, 95_000) == 100_000
    assert at({**TEST, 'offset_ms': 50}, 0, 110_200) == 100_000 + 14 * 750
    assert at({**TEST, 'offset_ms': -50}, 200, 99_860) == 100_750
    assert at(TEST, 0, 160_000) is None


def test_player_plays_it_like_a_show(player_module, monkeypatch):
    runs = []

    async def play(self, url, device_id='default', seek_sec=0.0):
        runs.append((url, seek_sec, time.time() * 1000))
    monkeypatch.setattr(player_module.AudioPlayer, '_play_one', play)
    monkeypatch.setattr(player_module, 'read_host_audio_config',
                        lambda: {'enabled': True, 'deviceLatencyMs': 0, 'deviceId': 'default'})

    async def go():
        player = player_module.AudioPlayer()
        test = {**TEST, 'sst': int(time.time() * 1000) + 80}
        await player.arm_sync_test(test)
        await player.arm_sync_test(test)      # the same state again
        await asyncio.sleep(0.2)
        assert len(runs) == 1 and runs[0][:2] == (player_module.CLICK_TRACK['url'], 0.0)
        assert abs(runs[0][2] - test['sst']) < 40
        await player.arm_sync_test({**test, 'offset_ms': 50})
        await asyncio.sleep(0.85)
        assert len(runs) == 2 and runs[1][1] == 0.0
        assert abs(runs[1][2] - (test['sst'] - 50 + 750)) < 40
        await player.stop()
    asyncio.run(go())
