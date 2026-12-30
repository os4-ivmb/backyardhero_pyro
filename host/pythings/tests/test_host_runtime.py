"""Desktop host runtime fixes (docs/host_runtime_tasks T02 T03 T06 T25 T26)."""
import json
import os
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest


# --- T03: replace with retry, cursor never raises --------------------------

def test_replace_with_retry_survives_transient_lock(modules, tmp_path, monkeypatch):
    module, _ = modules
    real = os.replace
    calls = []

    def flaky(src, dst):
        calls.append(1)
        if len(calls) <= 2:
            raise PermissionError('locked')
        return real(src, dst)

    monkeypatch.setattr(module.os, 'replace', flaky)
    target = tmp_path / 'f'
    module.atomic_write(str(target), 'x')
    assert target.read_text() == 'x'
    assert len(calls) == 3
    assert not list(tmp_path.glob('.byh.*.tmp'))


def test_state_write_permanent_lock_leaves_no_temp(daemon, modules, monkeypatch):
    module, _ = modules

    def locked(*_):
        raise PermissionError('locked')

    monkeypatch.setattr(module.os, 'replace', locked)
    monkeypatch.setattr(daemon, '_publish_state_to_socket', lambda _: True)
    daemon.update_state_file(force_file=True)
    assert not list(Path(module._DATA_DIR).glob('.state.*.tmp'))


def test_time_cursor_never_raises(daemon, modules, monkeypatch):
    module, _ = modules

    def locked(*_):
        raise PermissionError('locked')

    monkeypatch.setattr(module.os, 'replace', locked)
    daemon.write_time_cursor(1.5)
    daemon.write_time_cursor(2.5)
    assert daemon.time_cursor == 2.5


# --- T02: show loop across a host suspend ---------------------------------

class FakeClock:
    def __init__(self):
        self.mono = 1000.0
        self.wall = 1_800_000_000.0
        # Suspend-aware clock (_sleep_clock): keeps counting through sleep.
        self.boot = 5000.0
        self.lock = threading.Lock()

    def monotonic(self):
        return self.mono

    def time(self):
        return self.wall

    def sleep_clock(self):
        return self.boot

    def sleep(self, s):
        self.mono += s
        self.wall += s
        self.boot += s


def _bare_handler(module, parent):
    h = object.__new__(module.BYHProtocolHandler)
    h.parent = parent
    h.errors = []
    h.firing_array = []
    h.config = {}
    h.running_show = False
    h.time_cursor = -1
    h.status = None
    h.soundtrack_end_s = 0.0
    h.schedule_stop_event = threading.Event()
    h.schedule_pause_event = threading.Event()
    return h


@pytest.fixture
def handler_env(modules, monkeypatch):
    phm = sys.modules['protocol_handler.BYHProtocolHandler']
    clock = FakeClock()
    # Replace the module's `time` binding, not the real time module, so
    # background threads from other tests keep a working clock.
    monkeypatch.setattr(phm, 'time', SimpleNamespace(
        monotonic=clock.monotonic, time=clock.time, sleep=clock.sleep))
    monkeypatch.setattr(phm, '_sleep_clock', clock.sleep_clock)
    errors = []
    parent = SimpleNamespace(
        write_error=errors.append,
        write_time_cursor=lambda tc: None,
        led_handler=SimpleNamespace(update=lambda *a: None),
        debug_enabled=lambda: False,
    )
    h = _bare_handler(phm, parent)
    fired, stops = [], []
    h.fire_item = lambda item: fired.append(item['startTime'])
    h._stop_from_show_thread = stops.append
    return phm, h, clock, fired, stops, errors


def _run_fire_loop(phm, h, clock, items, jump_at=None, jump=None, ready_after=0):
    """Drive just the in-show part of _run_show_body by stubbing the
    pre-start phases to return immediately."""
    h.firing_array = items
    h.sync_tx_clock = lambda: None
    h.invalidate_cached_start_ready = lambda: None
    h._broadcast = lambda *a: None
    h.send_to_active_nodes = lambda *a: None
    h._send_beat_flash = lambda *a: None
    ready_at = clock.monotonic() + 0.2 + ready_after  # includes clock sync
    h.get_async_load_targets_not_with_status = lambda *a: [] if clock.monotonic() >= ready_at else ['RX1']
    h.async_load_targets = {'RX1': {}} if ready_after else {}
    h.show_id = 1
    phm.SHOW_START_TIME_SECONDS_ORIG = phm.SHOW_START_TIME_SECONDS
    original_wait = h.schedule_stop_event.wait

    def wait(timeout=None):
        clock.sleep(timeout or 0)
        return original_wait(0)

    h.schedule_stop_event.wait = wait
    if jump_at is not None:
        real_fire = h.fire_item

        def fire(item):
            real_fire(item)
            if item['startTime'] == jump_at:
                jump(clock)

        h.fire_item = fire
    h._run_show_body()


@pytest.mark.parametrize('value, expected', [
    (5, (5, 3)), (10, (10, 5)), (25, (25, 10)), (60, (60, 10)),
    (4, (25, 10)), (False, (25, 10)), (5.5, (25, 10)), ('5', (25, 10)), (None, (25, 10)),
])
def test_show_start_times(handler_env, value, expected):
    phm, *_ = handler_env
    assert phm.show_start_times({'show_start_countdown_seconds': value}) == expected


@pytest.mark.parametrize('seconds', [5, 10, 40])
def test_configured_countdown_sets_both_clocks(handler_env, seconds):
    phm, h, clock, fired, stops, errors = handler_env
    h.config['show_start_countdown_seconds'] = seconds
    start_wall, start_mono = clock.wall, clock.mono
    h.fire_item = lambda item: fired.append(clock.mono - start_mono)
    _run_fire_loop(phm, h, clock, [{'startTime': 0}], ready_after=0.5)
    assert h.show_start_time == round((start_wall + 0.2 + seconds) * 1000)
    assert fired == pytest.approx([0.2 + seconds])
    assert not stops and not errors


def test_minimum_countdown_aborts_if_receiver_has_not_confirmed(handler_env):
    phm, h, clock, fired, stops, errors = handler_env
    h.config['show_start_countdown_seconds'] = 5
    h.stop_all = stops.append
    _run_fire_loop(phm, h, clock, [{'startTime': 0}], ready_after=2.5)
    assert h.status == phm.START_SEQUENCE_STEPS.ABORTED
    assert not fired and stops == ['start not confirmed']
    assert h.show_start_time / 1000 - clock.wall == pytest.approx(3)
    assert 'RX1' in h.errors[0]


def test_show_runs_normally_without_suspend(handler_env):
    phm, h, clock, fired, stops, errors = handler_env
    items = [{'startTime': t} for t in (0.0, 1.0, 2.0, 5.0)]
    _run_fire_loop(phm, h, clock, items)
    assert fired == [0.0, 1.0, 2.0, 5.0]
    assert not stops
    assert not errors
    # The console shows "Show finished" on STOPPED.
    assert h.status == phm.START_SEQUENCE_STEPS.STOPPED
    assert h.running_show is False


def test_monotonic_jump_aborts_without_burst(handler_env):
    """Windows: monotonic time keeps counting through sleep."""
    phm, h, clock, fired, stops, errors = handler_env
    items = [{'startTime': t} for t in (0.0, 1.0, 10.0, 20.0, 30.0)]

    def jump(c):
        c.mono += 60
        c.wall += 60
        c.boot += 60

    _run_fire_loop(phm, h, clock, items, jump_at=1.0, jump=jump)
    assert fired == [0.0, 1.0]
    assert len(stops) == 1
    assert h.running_show is False
    assert any('suspended' in e for e in errors)


def test_sleep_clock_jump_alone_aborts(handler_env):
    """macOS / Linux: monotonic stops during sleep, the suspend-aware clock
    (and the wall clock) does not."""
    phm, h, clock, fired, stops, errors = handler_env
    items = [{'startTime': t} for t in (0.0, 1.0, 10.0)]

    def jump(c):
        c.wall += 60
        c.boot += 60

    _run_fire_loop(phm, h, clock, items, jump_at=1.0, jump=jump)
    assert fired == [0.0, 1.0]
    assert len(stops) == 1


def test_wall_clock_step_does_not_abort(handler_env):
    """An NTP / OS time step mid-show is not a suspension."""
    phm, h, clock, fired, stops, errors = handler_env
    items = [{'startTime': t} for t in (0.0, 1.0, 3.0)]

    def jump(c):
        c.wall += 60

    _run_fire_loop(phm, h, clock, items, jump_at=1.0, jump=jump)
    assert fired == [0.0, 1.0, 3.0]
    assert not stops


def test_small_wall_step_does_not_abort(handler_env):
    phm, h, clock, fired, stops, errors = handler_env
    items = [{'startTime': t} for t in (0.0, 1.0, 3.0)]

    def jump(c):
        c.wall += 0.5

    _run_fire_loop(phm, h, clock, items, jump_at=1.0, jump=jump)
    assert fired == [0.0, 1.0, 3.0]
    assert not stops


# --- T06: watchdog across a suspend ----------------------------------------

def test_watchdog_ignores_suspension(daemon, modules, monkeypatch):
    module, _ = modules
    exits = []
    monkeypatch.setattr(module.os, '_exit', exits.append)
    for name in ('poll_command_dir', 'monitor_switch', 'state_flusher', 'read_from_tcp'):
        daemon._beats[name] = time.monotonic() - 3600
    daemon._reset_worker_beats()
    daemon._check_worker_health()
    assert not exits
    assert not Path(module.ERR_LOG_PATH).exists()


def test_watchdog_keeps_running_with_show_loaded(daemon, modules, monkeypatch):
    module, _ = modules
    exits = []
    monkeypatch.setattr(module.os, '_exit', exits.append)
    daemon.protocol_handler = SimpleNamespace(show_loaded=True)
    daemon._beats['monitor_switch'] = time.monotonic() - 60
    daemon._check_worker_health()
    daemon._stall_strikes['monitor_switch'] -= module.WATCHDOG_CONFIRM_S + 1
    daemon._check_worker_health()
    assert not exits
    assert 'show is loaded' in Path(module.ERR_LOG_PATH).read_text()
    daemon.protocol_handler = None


def test_error_log_uses_utc(daemon, modules):
    module, _ = modules
    daemon.write_error('x')
    line = Path(module.ERR_LOG_PATH).read_text().strip()
    from datetime import datetime, timezone
    assert line.startswith(datetime.now(timezone.utc).strftime('[%Y-%m-%d'))


# --- T26: command files are claimed, never dispatched twice -----------------

def test_command_dispatched_once_when_unlink_fails(daemon, modules, monkeypatch):
    module, _ = modules
    called = []
    monkeypatch.setattr(daemon, 'handle_command', called.append)

    def locked(*_):
        raise PermissionError('locked')

    monkeypatch.setattr(module.os, 'unlink', locked)
    file = Path(module.COMMAND_DIR) / 'a.json'
    file.write_text(json.dumps({'type': 'set_brightness', 'cmd_id': 'a'}))
    daemon._consume_command_file(str(file))
    # The poll loop skips dot-names, so the leftover claim is never re-run.
    leftovers = sorted(p.name for p in Path(module.COMMAND_DIR).iterdir())
    assert leftovers == ['.claimed.a.json']
    assert len(called) == 1
    assert daemon.last_command_ack['ok'] is True


def test_locked_command_is_left_for_next_poll(daemon, modules, monkeypatch):
    module, _ = modules
    called = []
    monkeypatch.setattr(daemon, 'handle_command', called.append)
    real = os.replace
    state = {'locked': True}

    def replace(src, dst):
        if state['locked']:
            raise PermissionError('locked')
        return real(src, dst)

    monkeypatch.setattr(module.os, 'replace', replace)
    monkeypatch.setattr(module, 'REPLACE_RETRY_DELAY_S', 0)
    file = Path(module.COMMAND_DIR) / 'b.json'
    file.write_text(json.dumps({'type': 'set_brightness', 'cmd_id': 'b'}))
    daemon._consume_command_file(str(file))
    assert file.exists() and not called
    state['locked'] = False
    daemon._consume_command_file(str(file))
    assert len(called) == 1 and not file.exists()


def test_utf8_command_file(daemon, modules, monkeypatch):
    module, _ = modules
    called = []
    monkeypatch.setattr(daemon, 'handle_command', called.append)
    file = Path(module.COMMAND_DIR) / 'c.json'
    file.write_text(json.dumps({'type': 'x', 'name': 'Café “Finale” 🎆'}, ensure_ascii=False), encoding='utf-8')
    daemon._consume_command_file(str(file))
    assert called[0]['name'] == 'Café “Finale” 🎆'


# --- T25: temp sweep --------------------------------------------------------

def test_temp_sweep(daemon, modules, monkeypatch):
    module, _ = modules
    old = time.time() - 600
    made = []
    for d in (module._DATA_DIR, module._RUN_DIR):
        for prefix in module.TEMP_FILE_PREFIXES:
            p = Path(d) / f'{prefix}abc.tmp'
            p.write_text('x')
            os.utime(p, (old, old))
            made.append(p)
    fresh = Path(module._DATA_DIR) / '.state.fresh.tmp'
    fresh.write_text('x')
    daemon._sweep_temp_files()
    assert not any(p.exists() for p in made)
    assert fresh.exists()


def test_config_loader_never_raises_on_bad_bytes(modules, tmp_path, monkeypatch):
    cl = sys.modules['config_loader']
    bad = Path(cl.BASE_CFG_PATH)
    bad.write_bytes(b'{"system": {"x": "\xff\xfe"}}')
    assert isinstance(cl.load_system_config(), dict)


# --- T19: Windows state channel -------------------------------------------

def test_large_snapshot_fits_udp_when_compressed(daemon, modules, monkeypatch):
    import socket as socket_mod
    module, ws = modules
    rx = socket_mod.socket(socket_mod.AF_INET, socket_mod.SOCK_DGRAM)
    rx.bind(('127.0.0.1', 0))
    rx.settimeout(2)
    monkeypatch.setattr(module, 'STATE_UDP_PORT', rx.getsockname()[1])
    from types import SimpleNamespace
    # Force the Windows (no AF_UNIX) path without touching the real module.
    monkeypatch.setattr(module, 'socket', SimpleNamespace(
        **{n: getattr(socket_mod, n) for n in dir(socket_mod) if n != 'AF_UNIX'}))
    try:
        receivers = {f'RX{i}': {'label': f'r{i}', 'cues': list(range(64)), 'status': {'v': i}} for i in range(300)}
        payload = json.dumps({'daemon_lup': int(time.time() * 1000), 'receivers': receivers}).encode()
        assert len(payload) > 60000
        assert daemon._publish_state_to_socket(payload) is True
        data, _ = rx.recvfrom(1 << 20)
        assert data[0] == module.STATE_ZLIB_MARKER
        ws._ingest_state_datagram(data)
        assert len(ws.LATEST_FW_STATE['receivers']) == 300
    finally:
        rx.close()


def test_ws_udp_bind_failure_closes_socket(modules, monkeypatch):
    import asyncio
    import socket as socket_mod
    from types import SimpleNamespace
    _, ws = modules
    holder = socket_mod.socket(socket_mod.AF_INET, socket_mod.SOCK_DGRAM)
    holder.bind(('127.0.0.1', 0))
    created = []

    def make(*a, **k):
        sock = socket_mod.socket(*a, **k)
        created.append(sock)
        return sock

    names = {n: getattr(socket_mod, n) for n in dir(socket_mod) if n != 'AF_UNIX'}
    names['socket'] = make
    monkeypatch.setattr(ws, 'socket', SimpleNamespace(**names))
    monkeypatch.setattr(ws, 'STATE_UDP_PORT', holder.getsockname()[1])
    try:
        for _ in range(5):
            assert asyncio.run(ws._bind_state_socket()) is None
        assert len(created) == 5 and all(s.fileno() == -1 for s in created)
    finally:
        holder.close()


def test_ws_bind_default_and_override(modules, monkeypatch):
    import importlib
    _, ws = modules
    assert ws.WS_BIND == '0.0.0.0'
    monkeypatch.setenv('BYH_WS_BIND', '127.0.0.1')
    importlib.reload(ws)
    assert ws.WS_BIND == '127.0.0.1'


def test_resync_dongle_command_reruns_dongle_resync(daemon, monkeypatch):
    calls = []
    monkeypatch.setattr(daemon, '_handle_serial_reopened', lambda msg=None: calls.append(msg))
    daemon._last_dongle_resync_ts = 10**9
    daemon.handle_command({'type': 'resync_dongle', 'reason': 'resume'})
    assert calls == [{'port': 'resume'}]
    assert daemon._last_dongle_resync_ts == 0.0
