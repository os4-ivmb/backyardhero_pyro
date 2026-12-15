import importlib
from pathlib import Path
import socket
import threading
import time
from types import SimpleNamespace

import pytest


def bridge_module(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / 'tcp_serial_bridge'))
    return importlib.import_module('tcp_serial_bridge')


@pytest.mark.parametrize("platform", ["win32", "linux"])
def test_serial_reader_backs_off_and_recovers_on_data(monkeypatch, platform):
    bridge = bridge_module(monkeypatch)
    class Serial:
        is_open = True
        polls = 0
        @property
        def in_waiting(self):
            self.polls += 1
            return int(self.polls == 56)
        def read(self, _):
            return b'x'
    class Stop:
        waits = []
        def is_set(self):
            return len(self.waits) >= 60
        def wait(self, interval):
            self.waits.append(interval)
    sent = []
    monkeypatch.setattr(bridge, 'serial_conn', Serial())
    monkeypatch.setattr(bridge, '_tx_drops', SimpleNamespace(flush=lambda _: None))
    monkeypatch.setitem(bridge.SERIAL_CONFIG, 'link', 'usb')
    stop = Stop()
    sleeps = []

    def sleep(interval):
        sleeps.append(interval)
        stop.wait(interval)

    monkeypatch.setattr(bridge, "sys", SimpleNamespace(platform=platform))
    monkeypatch.setattr(bridge, "time", SimpleNamespace(monotonic=time.monotonic, sleep=sleep))
    bridge.serial_to_tcp(SimpleNamespace(sendall=sent.append), stop)
    assert stop.waits[0] == .001
    assert .005 in stop.waits
    assert stop.waits[-1] == .001
    assert sleeps == ([.001] * stop.waits.count(.001) if platform == "win32" else [])
    assert sent == [b'x']


def test_disconnected_client_stops_both_workers(monkeypatch):
    bridge = bridge_module(monkeypatch)
    monkeypatch.setattr(bridge, 'serial_conn', SimpleNamespace(is_open=True, in_waiting=0))
    monkeypatch.setitem(bridge.SERIAL_CONFIG, 'link', 'usb')
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        client = socket.create_connection(listener.getsockname())
        accepted, _ = listener.accept()
    thread = threading.Thread(target=bridge.handle_client, args=(accepted,))
    thread.start()
    client.close()
    thread.join(timeout=3)
    assert not thread.is_alive()
    assert not [t for t in threading.enumerate() if t.name.endswith('(serial_to_tcp)')]


def _stop_after(n):
    class Stop:
        def __init__(self):
            self.checks = 0
        def is_set(self):
            self.checks += 1
            return self.checks > n
        def wait(self, interval):
            pass
        def set(self):
            self.checks = 10**9
    return Stop()


@pytest.mark.parametrize("short_write", [False, True])
def test_write_timeout_drops_line_and_closes_handle(monkeypatch, short_write):
    bridge = bridge_module(monkeypatch)
    import serial
    closed = []

    class Serial:
        is_open = True
        def write(self, line):
            if short_write:
                return len(line) - 1
            raise serial.SerialTimeoutException('Write timeout')
        def close(self):
            closed.append(1)

    notes = []
    monkeypatch.setattr(bridge, 'serial_conn', Serial())
    monkeypatch.setattr(bridge, '_tx_drops', SimpleNamespace(note=lambda c, r: notes.append(r), flush=lambda _: None))
    monkeypatch.setitem(bridge.SERIAL_CONFIG, 'link', 'usb')
    monkeypatch.setattr(bridge, 'flashing', False)
    chunks = [b'fire 1 1\n', b'']

    client = SimpleNamespace(recv=lambda n: chunks.pop(0), sendall=lambda d: None)
    bridge.tcp_to_serial(client, _stop_after(10))
    assert notes == ['dongle write timeout']
    assert closed and bridge.serial_conn is None


def test_repeated_read_errors_never_forward_stale_data(monkeypatch):
    bridge = bridge_module(monkeypatch)
    import serial
    reads = {'n': 0}

    class Serial:
        is_open = True
        @property
        def in_waiting(self):
            reads['n'] += 1
            if reads['n'] == 1:
                return 3
            raise serial.SerialException('device gone')
        def read(self, n):
            return b'abc'
        def close(self):
            pass

    conn = {'c': Serial()}
    monkeypatch.setattr(bridge, 'serial_conn', conn['c'])
    monkeypatch.setitem(bridge.SERIAL_CONFIG, 'link', 'usb')
    monkeypatch.setattr(bridge, 'flashing', False)
    monkeypatch.setattr(bridge, '_tx_drops', SimpleNamespace(flush=lambda _: None))
    sleeps = []
    monkeypatch.setattr(bridge.time, 'sleep', sleeps.append)

    def reopen():
        bridge.serial_conn = Serial()   # comes back, then errors again
        return False

    monkeypatch.setattr(bridge, '_try_auto_reopen', reopen)
    sent = []
    bridge.serial_to_tcp(SimpleNamespace(sendall=sent.append), _stop_after(20))
    assert sent == [b'abc']           # only the one real read, never re-sent
    assert sleeps and all(s == 0.05 for s in sleeps)   # backs off every error


def test_first_read_error_keeps_reader_alive(monkeypatch):
    bridge = bridge_module(monkeypatch)
    import serial

    class Serial:
        is_open = True
        @property
        def in_waiting(self):
            raise serial.SerialException('gone')
        def close(self):
            pass

    monkeypatch.setattr(bridge, 'serial_conn', Serial())
    monkeypatch.setitem(bridge.SERIAL_CONFIG, 'link', 'usb')
    monkeypatch.setattr(bridge, 'flashing', False)
    monkeypatch.setattr(bridge, '_tx_drops', SimpleNamespace(flush=lambda _: None))
    monkeypatch.setattr(bridge.time, 'sleep', lambda s: None)
    reopened = []
    monkeypatch.setattr(bridge, '_try_auto_reopen', lambda: reopened.append(1) or False)
    stop = _stop_after(5)
    bridge.serial_to_tcp(SimpleNamespace(sendall=lambda d: None), stop)
    assert stop.checks > 5      # loop ran to the stop, no early exit
    assert reopened


def test_second_bridge_cannot_bind(monkeypatch):
    bridge = bridge_module(monkeypatch)
    first = bridge.bind_tcp_server('127.0.0.1', 0)
    try:
        port = first.getsockname()[1]
        with pytest.raises(SystemExit):
            bridge.bind_tcp_server('127.0.0.1', port)
    finally:
        first.close()
