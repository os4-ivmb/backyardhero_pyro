"""Command acks, manual fire reporting, STOP broadcast and ack timeouts."""
import json
import sys
import time
from types import SimpleNamespace

import pytest


@pytest.fixture
def env(modules):
    phm = sys.modules['protocol_handler.BYHProtocolHandler']
    cw = sys.modules['protocol_handler.CommandWindow']
    lines, errors = [], []
    window = cw.CommandWindow(lines.append)
    window.note_caps(1)
    parent = SimpleNamespace(
        command_window=window, dongle_caps=0x105, dongle_radio=phm.RADIO_NRF24,
        write_error=errors.append, send_serial_command=lines.append, receiver_ignored=set())
    h = object.__new__(phm.BYHProtocolHandler)
    h.parent = parent
    h.config = {}
    h.receivers = {}
    h.async_load_targets = {}
    h._stop_generation = 0
    h._ignored_receivers = lambda: parent.receiver_ignored
    return SimpleNamespace(phm=phm, cw=cw, h=h, parent=parent, window=window,
                           lines=lines, errors=errors)


@pytest.mark.parametrize('result, text', [
    (0, 'not delivered'), (2, 'cancelled by a stop'), (3, 'rejected')])
def test_failed_manual_fire_is_reported_once_and_not_resent(env, result, text):
    env.h._send_manual_fire('RX1', 'A', 3)
    assert env.lines == ['#1 fire RX1 2']
    assert not env.errors
    env.window.handle_line(f'K 1 {result} 0')
    assert len(env.errors) == 1
    assert 'A:3 on RX1' in env.errors[0] and text in env.errors[0]
    assert env.lines == ['#1 fire RX1 2']


def test_delivered_manual_fire_is_silent(env):
    env.h._send_manual_fire('RX1', 'A', 3)
    env.window.handle_line('K 1 1 0')
    assert not env.errors


def test_unanswered_manual_fire_warns_it_may_have_fired(env):
    env.window.ack_timeout_s = 0.05
    env.h._send_manual_fire('RX1', 'A', 3)
    deadline = time.monotonic() + 3
    while not env.errors and time.monotonic() < deadline:
        time.sleep(0.02)
    assert len(env.errors) == 1 and 'may have fired' in env.errors[0]


def test_manual_fire_without_acks_or_to_an_ignored_receiver(env):
    env.window.note_caps(0)
    env.h._send_manual_fire('RX1', 'A', 3)
    assert env.lines == ['fire RX1 2'] and not env.errors
    # The daemon's own backstop drops this one; it must not get a sequence
    # number that would then time out as a false error.
    env.window.note_caps(1)
    env.parent.receiver_ignored = {'RX1'}
    env.h._send_manual_fire('RX1', 'A', 4)
    assert env.lines[-1] == 'fire RX1 3'


def test_an_answer_keeps_the_rest_waiting_up_to_a_limit(env):
    w = env.window
    w.ack_timeout_s = 1000.0   # the timeout thread stays out of the way
    first, second = w.submit('a'), w.submit('b')
    entry = w._outstanding[2]
    entry[2] -= 500
    w.handle_line('K 1 1 0')
    assert first.result(0) == 1 and not second.done()
    assert entry[2] - time.monotonic() > 990
    entry[4] = time.monotonic() + 5
    entry[2] = time.monotonic() + 1
    w.submit('c')
    w.handle_line('K 3 1 0')
    assert entry[2] <= entry[4]


def test_stop_cancels_433_even_without_receivers(env):
    env.h._nrf_receiver_idents = lambda targets: []
    env.h.stop_all('test')
    assert env.lines == ['433stop']
    env.lines.clear()
    env.parent.dongle_caps = 0x05   # older firmware rejects the command
    env.h.stop_all('test')
    assert env.lines == []


@pytest.mark.parametrize('sx, configured, caps, expected', [
    (True, False, 0x04, [True, True, False, False]),
    (False, False, 0x04, [False] * 4),
    (False, True, 0x04, [True] * 4),
    (True, True, 0x01, [False] * 4),
])
def test_broadcast_ops(env, sx, configured, caps, expected):
    p = env.phm
    env.parent.dongle_radio = p.RADIO_SX1280 if sx else p.RADIO_NRF24
    env.parent.dongle_caps = caps
    env.h.config = {'use_broadcast_control': configured}
    ops = (p.BCAST_STOP, p.BCAST_PAUSE, p.BCAST_PLAY, p.BCAST_SHOW_START)
    assert [env.h._broadcast_enabled(op) for op in ops] == expected


@pytest.mark.parametrize('radio, profile, timeout', [(1, 3, 6.0), (1, 1, 2.0), (0, None, 2.0)])
def test_status_tick_sets_the_ack_timeout(daemon, modules, radio, profile, timeout):
    phm = sys.modules['protocol_handler.BYHProtocolHandler']
    assert phm.RADIO_SX1280 == 1
    handler = object.__new__(phm.BYHProtocolHandler)
    handler.parent = daemon
    handler.process_status_msg = lambda msg: None
    tick = {'type': 'status', 'caps': 0x105, 'rd': radio, 'ch': 40}
    if profile is not None:
        tick['sxp'] = profile
    handler.process_serial_in(json.dumps(tick))
    assert daemon.command_window.ack_timeout_s == timeout
    assert daemon.dongle_caps == 0x105
