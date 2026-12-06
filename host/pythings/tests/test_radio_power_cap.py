"""byh_omni v45 SX1280 regional power cap: `rxcfg IDENT pcap <dBm>`."""
import sys
from types import SimpleNamespace

import pytest


@pytest.fixture
def h(modules):
    return sys.modules['protocol_handler.BYHProtocolHandler']


def make_handler(h, caps, receivers):
    sent = []
    handler = object.__new__(h.BYHProtocolHandler)
    handler.parent = SimpleNamespace(dongle_caps=caps, send_serial_command=sent.append)
    handler.receivers = receivers
    return handler, sent


def test_cap_sent_to_sx_receiver(h):
    handler, sent = make_handler(h, 0x60, {'RX1': {'status': {'radio': 1}}})
    assert handler.fetch_receiver_config('RX1', power_cap_dbm=-8)
    assert sent == ['rxcfg RX1 pcap -8']


def test_cap_left_off_nrf_receiver(h):
    handler, sent = make_handler(h, 0x60, {'RX2': {'status': {'radio': 0}}})
    assert handler.fetch_receiver_config('RX2', power_cap_dbm=-8)
    assert sent == ['rxcfg RX2']


def test_cap_needs_dongle_support_and_range(h):
    handler, sent = make_handler(h, 0x20, {'RX1': {'status': {'radio': 1}}})
    assert not handler.fetch_receiver_config('RX1', power_cap_dbm=-8)
    handler, sent = make_handler(h, 0x60, {'RX1': {'status': {'radio': 1}}})
    assert not handler.fetch_receiver_config('RX1', power_cap_dbm=0)
    assert sent == []


def test_rxcfg_keys_mapped(h):
    m = h.BYHProtocolHandler._ABBR_KEY_MAP
    assert m['pcap'] == 'powerCapDbm' and m['sxp'] == 'sxProfile'
