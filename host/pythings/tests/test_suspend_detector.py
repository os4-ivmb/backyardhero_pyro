"""Show-loop suspend detection: real suspensions abort, wall-clock steps don't."""
import sys

import pytest


@pytest.fixture
def h(modules):
    return sys.modules['protocol_handler.BYHProtocolHandler']


class _Clocks:
    def __init__(self):
        self.mono = 1000.0
        self.sleep = 5000.0
        self.wall = 1.7e9


@pytest.fixture
def clocks(h, monkeypatch):
    c = _Clocks()
    monkeypatch.setattr(h.time, 'monotonic', lambda: c.mono)
    monkeypatch.setattr(h.time, 'time', lambda: c.wall)
    monkeypatch.setattr(h, '_sleep_clock', lambda: c.sleep)
    return c


def test_wall_clock_step_is_not_a_suspension(h, clocks):
    d = h._SuspendDetector()
    clocks.mono += 0.5
    clocks.sleep += 0.5
    clocks.wall += 30.0     # NTP / OS time step forward
    assert d.gap(0.5) is None
    clocks.mono += 0.5
    clocks.sleep += 0.5
    clocks.wall -= 60.0     # and backward
    assert d.gap(0.5) is None


def test_sleep_not_seen_by_monotonic_is_detected(h, clocks):
    # macOS / Linux: time.monotonic() stops during sleep, the sleep clock doesn't.
    d = h._SuspendDetector()
    clocks.mono += 0.5
    clocks.sleep += 120.0
    assert d.gap(0.5) is not None


def test_frozen_process_is_detected(h, clocks):
    # Windows sleep / a frozen process: monotonic time jumps too.
    d = h._SuspendDetector()
    clocks.mono += 60.0
    clocks.sleep += 60.0
    assert d.gap(0.5) is not None


def test_sleep_clock_is_monotonic_and_real(h):
    a = h._sleep_clock()
    b = h._sleep_clock()
    assert b >= a
