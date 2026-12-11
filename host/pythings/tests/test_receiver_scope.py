import json
import sys
from pathlib import Path


def _handler(daemon, receivers, sent):
    """A BYHProtocolHandler wired to the test daemon without running its
    constructor (which talks to the DB and the dongle). `_send_batch`
    records the command lines instead of sending them."""
    cls = sys.modules['protocol_handler.BYHProtocolHandler'].BYHProtocolHandler
    handler = object.__new__(cls)
    handler.parent = daemon
    handler.receivers = receivers
    handler.async_load_targets = {}
    handler._send_batch = lambda cmds, **kw: sent.extend(cmds) or []
    daemon.protocol_handler = handler
    return handler


RECEIVERS = {
    'RX1': {'type': 'BKYD_TS_24_1'},
    'RX2': {'type': 'BKYD_TS_24_1'},
    'RX3': {'type': 'BKYD_TS_24_1', 'status': {'playing': True}},
    'RX4': {'type': 'BKYD_TS_24_1'},
    'BIL1': {'type': 'BILUSOCN_433_TX_ONLY'},
}


def test_no_scope_tracks_every_receiver(daemon):
    sent = []
    handler = _handler(daemon, dict(RECEIVERS), sent)
    handler._register_all_receivers_with_dongle()
    assert sent == ['sync RX1 0 1', 'sync RX2 0 1', 'sync RX3 0 1', 'sync RX4 0 1']
    assert handler._nrf_receiver_idents() == ['RX1', 'RX2', 'RX3', 'RX4']


def test_scope_limits_polling_and_reconciles_dongle(daemon):
    sent = []
    handler = _handler(daemon, dict(RECEIVERS), sent)
    daemon.set_receiver_scope(['RX1', 'RX2'], 7)
    assert sent == ['forget RX3', 'forget RX4']
    sent.clear()
    # A dongle reconnect re-registers only the scoped receivers.
    handler.sync_tx_clock = lambda: None
    handler.on_dongle_reconnected()
    assert sent == ['sync RX1 0 1', 'sync RX2 0 1']
    sent.clear()
    daemon.set_receiver_scope(None)
    assert sent == ['sync RX3 0 1', 'sync RX4 0 1']
    assert daemon.receiver_scope_show_id is None


def test_scope_change_is_idempotent(daemon):
    sent = []
    _handler(daemon, dict(RECEIVERS), sent)
    daemon.set_receiver_scope(['RX1'], 7)
    sent.clear()
    daemon.set_receiver_scope(['RX1', 'RX1'], 7)
    assert sent == []


def test_stop_skips_out_of_scope_receivers_unless_playing(daemon):
    sent = []
    handler = _handler(daemon, dict(RECEIVERS), sent)
    daemon.set_receiver_scope(['RX1'], 7)
    # RX3 reports it's playing, so it still gets the stop.
    assert handler._nrf_receiver_idents() == ['RX1', 'RX3']
    # Loaded-show targets are always included.
    assert handler._nrf_receiver_idents({'RX4': {}}) == ['RX4', 'RX1', 'RX3']


def test_loaded_show_targets_stay_registered(daemon):
    sent = []
    handler = _handler(daemon, dict(RECEIVERS), sent)
    handler.async_load_targets = {'RX4': {}}
    daemon.set_receiver_scope(['RX1'], 7)
    assert handler._scoped_receiver_idents() == ['RX1', 'RX4']


def test_scope_is_published_and_restored(daemon, modules):
    module, _ = modules
    daemon.set_receiver_scope(['RX1', 'RX2'], 7)
    daemon.update_state_file(force_file=True)
    settings = json.loads(Path(module.STATE_FILE_PATH).read_text())['settings']
    assert settings['receiver_scope'] == ['RX1', 'RX2']
    assert settings['receiver_scope_show_id'] == 7
    fresh = module.FireworkDaemon()
    try:
        fresh.setup_settings()
        assert fresh.receiver_scope == ['RX1', 'RX2']
        assert fresh.receiver_scope_show_id == 7
    finally:
        fresh.running = False
        if fresh._state_pub_sock:
            fresh._state_pub_sock.close()


def test_scope_command_and_show_receiver_idents(daemon, modules):
    module, _ = modules
    daemon.handle_command({'type': 'set_receiver_scope', 'idents': ['RX9'], 'show_id': 3})
    assert daemon.receiver_scope == ['RX9']
    daemon.handle_command({'type': 'set_receiver_scope', 'idents': None})
    assert daemon.receiver_scope is None
    idents = module.FireworkDaemon._show_receiver_idents([
        {'id': 'RX1', 'cues': 8},
        {'id': '12', 'kind': 'bilusocn', 'cues': 12},
        {'id': 'RX2', 'kind': 'native', 'cues': 16},
    ])
    assert idents == ['RX1', 'RX2']
    assert module.FireworkDaemon._show_receiver_idents(None) is None


# --- Ignored receivers -------------------------------------------------

def test_ignore_forgets_and_unignore_resyncs(daemon):
    sent = []
    receivers = {k: dict(v) for k, v in RECEIVERS.items()}
    receivers['RX2']['status'] = {'lmt': 1}
    handler = _handler(daemon, receivers, sent)
    assert daemon.set_receiver_ignored('RX2', True)
    assert sent == ['forget RX2']
    assert daemon.receiver_ignored == ['RX2']
    # Live status is dropped so the card doesn't look connected.
    assert 'status' not in handler.receivers['RX2']
    sent.clear()
    # Nothing re-registers it: reconnect, reload-style sync, retry, stop.
    handler.sync_tx_clock = lambda: None
    handler.on_dongle_reconnected()
    assert sent == ['sync RX1 0 1', 'sync RX3 0 1', 'sync RX4 0 1']
    assert handler.retry_receiver('RX2') is False
    assert 'RX2' not in handler._nrf_receiver_idents(['RX2'])
    assert handler.receiver_is_connected('RX2') is False
    sent.clear()
    # Un-ignoring refreshes its connection.
    assert daemon.set_receiver_ignored('RX2', False)
    assert sent == ['sync RX2 0 1']
    assert daemon.receiver_ignored == []


def test_ignored_status_is_dropped_and_sends_are_filtered(daemon, modules):
    sent = []
    cls = sys.modules['protocol_handler.BYHProtocolHandler'].BYHProtocolHandler
    handler = _handler(daemon, {k: dict(v) for k, v in RECEIVERS.items()}, sent)
    daemon.receiver_ignored = ['RX1']
    assert handler._merge_receiver({'i': 'RX1', 't': 5}, 0) is True
    assert 'status' not in handler.receivers['RX1']
    # The real _send_batch drops commands to ignored receivers (forget ok).
    lines = []
    daemon.command_window = None
    daemon.send_serial_command = lambda line: lines.append(line)
    cls._send_batch(handler, ['sync RX1 0 1', 'forget RX1', 'stop RX1 0 5', 'sync RX2 0 1'],
                    legacy_spacing_s=0)
    assert lines == ['forget RX1', 'sync RX2 0 1']
    assert handler._cmd_targets_ignored('#12 fire RX1 3')
    assert not handler._cmd_targets_ignored('msync 0 123')


def test_send_serial_command_backstop(daemon):
    sent = []
    _handler(daemon, dict(RECEIVERS), sent)
    daemon.receiver_ignored = ['RX1']
    written = []

    class Sock:
        def sendall(self, data):
            written.append(data)
    daemon.tcp_socket = Sock()
    daemon.send_serial_command('showloadn RX1 1 0 0 2')
    daemon.send_serial_command('rxcfg RX1')
    daemon.send_serial_command('forget RX1')
    daemon.send_serial_command('rxcfg RX2')
    assert written == [b'forget RX1\n', b'rxcfg RX2\n']


def test_ignore_locked_while_staged(daemon):
    sent = []
    _handler(daemon, dict(RECEIVERS), sent)
    daemon.set_receiver_scope(['RX1', 'RX2'], 7)
    sent.clear()
    assert daemon.set_receiver_ignored('RX1', True) is False
    assert daemon.receiver_ignored == []
    assert sent == []
    daemon.set_receiver_scope(None)
    daemon.loaded_show_id = 3
    assert daemon.set_receiver_ignored('RX1', True) is False


def test_ignored_stays_out_of_staged_scope(daemon):
    sent = []
    handler = _handler(daemon, dict(RECEIVERS), sent)
    daemon.handle_command({'type': 'set_receiver_ignored', 'ident': 'RX1', 'ignored': True})
    sent.clear()
    # Staging a show that names RX1 still doesn't contact it.
    daemon.set_receiver_scope(['RX1', 'RX2'], 7)
    assert handler._scoped_receiver_idents() == ['RX2']
    assert 'sync RX1 0 1' not in sent
    sent.clear()
    daemon.set_receiver_scope(None)
    assert sent == ['sync RX3 0 1', 'sync RX4 0 1']


def test_ignore_is_published_and_restored(daemon, modules):
    module, _ = modules
    daemon.set_receiver_ignored('RX4', True)
    daemon.update_state_file(force_file=True)
    settings = json.loads(Path(module.STATE_FILE_PATH).read_text())['settings']
    assert settings['receiver_ignored'] == ['RX4']
    fresh = module.FireworkDaemon()
    try:
        fresh.setup_settings()
        assert fresh.receiver_ignored == ['RX4']
    finally:
        fresh.running = False
        if fresh._state_pub_sock:
            fresh._state_pub_sock.close()
