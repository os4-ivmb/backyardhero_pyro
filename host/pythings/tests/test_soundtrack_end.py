"""A show stays running until its music ends."""
import json
import sqlite3
import sys
import time

import pytest

from test_sync_test import rig, until  # noqa: F401  (rig is a fixture)


def audio(*lengths, **extra):
    return json.dumps({'tracks': [{'url': f'/{i}.wav', 'durationSec': s} for i, s in enumerate(lengths)], **extra})


@pytest.mark.parametrize('raw, end', [
    (audio(74.38, audioOffsetMs=0), 75.38),
    (audio(60, 30), 91),
    (audio(60, audioOffsetMs=250), 60.75),       # starts before cue 0
    (audio(60, audioOffsetMs=-2000), 63),        # starts after it
    (audio(60, None), 61),                       # unknown length
    (audio(None), 0), (audio(), 0), (None, 0), ('', 0), ('not json', 0), ('5', 0),
    (json.dumps([{'url': '/a.mp3', 'durationSec': 10}]), 11),
    (json.dumps({'url': '/a.mp3', 'durationSec': 10, 'playbackOffsetMs': 1000}), 10),
    (json.dumps({'tracks': [{'durationSec': 10}]}), 0),   # nothing to play
])
def test_end_of_the_music(modules, rig, raw, end):  # noqa: F811
    soundtrack = sys.modules['protocol_handler.soundtrack']
    assert soundtrack.soundtrack_end_s(raw) == pytest.approx(end)
    rig[1].set_soundtrack(raw)
    assert rig[1].soundtrack_end_s == pytest.approx(end)


def run(rig, monkeypatch, music, grace, stop_at=None):  # noqa: F811
    """Run a real show with one short cue; returns (seconds it ran, status)."""
    import threading
    _, handler = rig
    module = sys.modules['protocol_handler.BYHProtocolHandler']
    monkeypatch.setattr(module, 'SHOW_START_TIME_SECONDS', 2)
    monkeypatch.setattr(module, 'ABORT_PRE_START_SECONDS', 0.2)
    monkeypatch.setattr(handler, 'run_precheck', lambda: [])
    assert handler.load_show([{'startTime': 0.1, 'duration': 0.2, 'zone': 'RX1', 'target': 8, 'id': 'a'}], 7) is not None
    until(lambda: handler.show_loaded)
    handler.config = {'show_end_grace_seconds': grace}
    handler.soundtrack_end_s = music
    thread = threading.Thread(target=handler.run_show, daemon=True)
    thread.start()
    until(lambda: handler.status.name == 'STARTED')
    began = time.monotonic()
    if stop_at:
        time.sleep(stop_at)
        handler.schedule_stop_event.set()
    thread.join(timeout=10)
    assert not thread.is_alive()
    return time.monotonic() - began, handler.status.name


@pytest.mark.parametrize('music, grace, seconds', [
    (1.5, 0, 1.5),      # music outlasts the cue
    (0.5, 1.0, 1.3),    # the grace period outlasts the music
    (0, 0, 0.3),        # no music: as before
])
def test_show_runs_until_the_later_end(rig, monkeypatch, music, grace, seconds):  # noqa: F811
    ran, status = run(rig, monkeypatch, music, grace)
    assert status == 'STOPPED'
    assert ran == pytest.approx(seconds, abs=0.25)


def test_the_operator_can_still_stop_during_the_music(rig, monkeypatch):  # noqa: F811
    ran, status = run(rig, monkeypatch, 60, 0, stop_at=0.6)
    assert status == 'ABORTED' and ran < 3


def test_unloading_forgets_the_music(rig):  # noqa: F811
    rig[1].set_soundtrack(audio(60))
    rig[1].unload_show()
    assert rig[1].soundtrack_end_s == 0


def test_loading_a_show_from_the_database_sets_its_end(modules, rig):  # noqa: F811
    daemon, handler = rig
    cue = {'startTime': 1, 'delay': 0, 'duration': 0.2, 'zone': 'RX1', 'target': 8, 'id': 'a', 'type': 'GENERIC'}
    with sqlite3.connect(modules[0].DB_PATH) as db:
        db.execute('CREATE TABLE Show (id INTEGER, name TEXT, display_payload TEXT, protocol TEXT, '
                   'show_receivers TEXT, show_config TEXT, audio_file TEXT, runtime_payload TEXT)')
        for ident, sound in ((1, audio(74.380975, audioOffsetMs=0)), (2, None)):
            db.execute('INSERT INTO Show VALUES (?, ?, ?, ?, NULL, NULL, ?, NULL)',
                       (ident, f'show {ident}', json.dumps([cue]), handler.protocol, sound))
    daemon.start_sw_active = False
    daemon.load_show(1)
    until(lambda: handler.show_loaded)
    assert daemon.errors == [] and handler.show_id == 1
    assert handler.soundtrack_end_s == pytest.approx(75.381, abs=0.001)
    # The next show has no music, and must not keep the last one's end.
    daemon.load_show(2)
    until(lambda: handler.show_loaded)
    assert handler.show_id == 2 and handler.soundtrack_end_s == 0
