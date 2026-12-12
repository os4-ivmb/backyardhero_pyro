import os
import sys
import time


def _handler(daemon, receivers):
    """BYHProtocolHandler without its constructor (DB / dongle), as in
    test_receiver_scope.py, plus the fields the rxupd path touches."""
    cls = sys.modules['protocol_handler.BYHProtocolHandler'].BYHProtocolHandler
    handler = object.__new__(cls)
    handler.parent = daemon
    handler.receivers = receivers
    handler.async_load_targets = {}
    handler.latency_samples = {}
    handler._last_dongle_t = {}
    handler._htrace_online = {}
    handler.load_waiting = False
    handler.show_id = None
    handler.show_loaded = False
    handler.updateRelevantStates = handler.updateRelevantStates
    daemon.protocol_handler = handler
    return handler


def _trace_lines(modules):
    path = modules[0].RF_TRACE_PATH
    if not os.path.exists(path):
        return []
    with open(path, encoding='utf-8') as f:
        return [l.rstrip('\n').split(' ', 1)[1] for l in f if l.strip()]


def test_host_trace_off_writes_nothing(modules, daemon):
    h = _handler(daemon, {'RX216': {'type': 'BKYD_TS_24_1'}})
    h.process_rxupd_msg({'i': 'RX216', 'x': 5, 't': 1000})
    assert _trace_lines(modules) == []


def test_host_trace_contact_and_online_edges(modules, daemon):
    daemon.host_trace_level = 1
    h = _handler(daemon, {'RX216': {'type': 'BKYD_TS_24_1'}})

    # First sighting: no previous t, so not counted as contact yet.
    h.process_rxupd_msg({'i': 'RX216', 'x': 5, 't': 1000})
    # t moved with x: real contact; the receiver comes online.
    h.process_rxupd_msg({'i': 'RX216', 'x': 5, 't': 3000})
    # Empty ACK: x present, t unchanged -> not contact.
    h.process_rxupd_msg({'i': 'RX216', 'x': 1, 't': 3000})

    lines = _trace_lines(modules)
    up = [l for l in lines if l.startswith('TR h up ')]
    assert up[0].startswith('TR h up RX216 x=1 t=1000 prev=None contact=0')
    assert up[1].startswith('TR h up RX216 x=1 t=3000 prev=1000 contact=1')
    assert up[2].startswith('TR h up RX216 x=1 t=3000 prev=3000 contact=0')
    online = [l for l in lines if l.startswith('TR h online ')]
    assert online[0].startswith('TR h online RX216 daemon=0 ui=0')
    assert online[1].startswith('TR h online RX216 daemon=1 ui=1')
    assert len(online) == 2

    # Ages past the daemon's 8 s threshold: only the daemon view drops.
    h.receivers['RX216']['status']['lmt'] = int(time.time() * 1000) - 9000
    h.updateRelevantStates()
    last = _trace_lines(modules)[-1]
    assert last.startswith('TR h online RX216 daemon=0 ui=1 age=')


def test_trace_lines_skip_protocol_parser(modules, daemon):
    daemon._append_rf_trace(['TR s 1 N216 RX216 tx=1'])
    assert _trace_lines(modules) == ['TR s 1 N216 RX216 tx=1']
