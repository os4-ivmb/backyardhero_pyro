import json
import sys

import pytest


def _plan_fn(modules):
    return sys.modules['protocol_handler.beat_flash'].beat_flash_plan


def _cfg(**kw):
    return json.dumps({'showType': 'timeline', **kw})


def _audio(**track):
    return json.dumps({'tracks': [{'url': '/a.mp3', **track}, {'url': '/b.mp3', 'bpm': 90}],
                       'audioOffsetMs': 120})


def test_plan_from_first_track(modules):
    plan = _plan_fn(modules)(_cfg(beatSyncFlashes=8), _audio(bpm=120, firstBeatOffsetSec=0.25))
    assert plan == {'count': 8, 'first_ms': 250, 'interval_ms': 500, 'bpm': 120}


@pytest.mark.parametrize('cfg,audio', [
    (None, _audio(bpm=120)),                                     # legacy show, no config
    (_cfg(), _audio(bpm=120)),                                   # option not set
    (_cfg(beatSyncFlashes=0), _audio(bpm=120)),                  # off
    (_cfg(beatSyncFlashes=8), None),                             # no audio
    (_cfg(beatSyncFlashes=8), _audio()),                         # first track has no BPM
    (_cfg(beatSyncFlashes=8), _audio(bpm=0)),
    (json.dumps({'showType': 'manual_sequence', 'beatSyncFlashes': 8}), _audio(bpm=120)),
    ('{not json', _audio(bpm=120)),
    (_cfg(beatSyncFlashes='lots'), _audio(bpm=120)),
])
def test_plan_off(modules, cfg, audio):
    assert _plan_fn(modules)(cfg, audio) is None


def test_plan_clamps_count_and_skips_negative_offset(modules):
    plan = _plan_fn(modules)(_cfg(beatSyncFlashes=500), _audio(bpm=100, firstBeatOffsetSec=-0.7))
    assert plan['count'] == 64
    assert plan['interval_ms'] == 600
    # -0.7 + 2 * 0.6 = 0.5: the first beat at or after show time 0.
    assert plan['first_ms'] == 500


def test_plan_treats_tiny_negative_offset_as_first_beat(modules):
    # Seen in the field: 86.56 BPM, firstBeatOffsetSec -0.01. The song's first
    # beat must flash at 0, not be skipped for the one 693ms later.
    plan = _plan_fn(modules)(_cfg(beatSyncFlashes=14), _audio(bpm=86.56, firstBeatOffsetSec=-0.01))
    assert plan['first_ms'] == 0 and plan['interval_ms'] == 693


def test_plan_reads_legacy_single_track_blob(modules):
    plan = _plan_fn(modules)(_cfg(beatSyncFlashes=4), json.dumps({'url': '/a.mp3', 'bpm': 128}))
    assert plan['interval_ms'] == 469 and plan['first_ms'] == 0


def _handler(daemon, sent, caps):
    cls = sys.modules['protocol_handler.BYHProtocolHandler'].BYHProtocolHandler
    handler = object.__new__(cls)
    handler.parent = daemon
    handler.receivers = {'RX1': {'type': 'BKYD_TS_24_1'}, 'RX2': {'type': 'BKYD_TS_24_1'},
                         'BIL1': {'type': 'BILUSOCN_433_TX_ONLY'}}
    handler.async_load_targets = {'RX1': [], 'RX2': []}
    handler.show_id = 42
    handler.beat_flash = None
    handler.receiver_is_connected = lambda ident: True
    handler._send_batch = lambda cmds, **kw: sent.extend(cmds) or []
    daemon.dongle_caps = caps
    daemon.protocol_handler = handler
    return handler


def test_send_gated_on_dongle_cap(daemon):
    sent = []
    handler = _handler(daemon, sent, caps=0x0F)
    handler.set_beat_flash(_cfg(beatSyncFlashes=8), _audio(bpm=120, firstBeatOffsetSec=0.25))
    handler._send_beat_flash(handler.async_load_targets)
    # A dongle without the cap would reject the line, so nothing is sent.
    assert sent == []
    assert handler.beat_flash_state()['supported'] is False

    daemon.dongle_caps = 0x17
    handler._send_beat_flash(handler.async_load_targets)
    assert sent == ['beatflash RX1 42 250 500 8 2', 'beatflash RX2 42 250 500 8 2']
    assert handler.beat_flash_state() == {
        'count': 8, 'first_ms': 250, 'interval_ms': 500, 'bpm': 120, 'supported': True}


def test_no_plan_sends_nothing(daemon):
    sent = []
    handler = _handler(daemon, sent, caps=0x17)
    handler.set_beat_flash(None, _audio(bpm=120))
    handler._send_beat_flash(handler.async_load_targets)
    assert sent == [] and handler.beat_flash_state() is None
