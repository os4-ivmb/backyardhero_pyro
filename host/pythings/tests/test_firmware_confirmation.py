"""No hardware. Report arrival and the installed image are independent of transfer success."""
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'pc_daemon'))
from protocol_handler import firmware_confirmation as fc
from protocol_handler.OtaFlashDriver import OtaFlashDriver, OtaPhase
from protocol_handler.DongleFlashDriver import DongleFlashDriver

EXPECTED = dict(product='omni', version=49, radio=1, job_id='user-job')


@pytest.fixture
def clock(monkeypatch):
    ticks = iter(range(500))
    monkeypatch.setattr(fc, 'time', SimpleNamespace(monotonic=lambda: next(ticks), sleep=lambda _: None))


@pytest.mark.parametrize('sample,prior,ok', [
    ((100, 49, 1, 1), 47, True),
    ((100, 49, 1, 1), None, True),
    ((100, 49, 1, 1), 49, False),
    ((100, 48, 1, 1), 47, False),
    ((100, 48, 1, 1), None, False),
    ((100, 49, 0, 1), 47, False),
    ((100, 49, 1, 0), 47, False),
    ((-1, 49, 1, 1), 47, False),
    (None, 47, False),
])
def test_receiver_confirmation(clock, sample, prior, ok):
    ph = SimpleNamespace(firmware_reports={'R': sample, 'Other': (100, 49, 1, 1)},
                         fetch_receiver_config=Mock())
    drv = OtaFlashDriver(SimpleNamespace(protocol_handler=ph, mark_state_dirty=Mock()))
    drv.state.target_ident = 'R'
    drv.state.expected = EXPECTED
    drv.state.running_version = prior
    drv._finalize_done_with_verify()
    ph.fetch_receiver_config.assert_called_with('R')
    assert drv.state.verified is ok
    assert drv.state.phase == (OtaPhase.DONE if ok else OtaPhase.ERROR)
    assert bool(drv.state.error) != ok


@pytest.mark.parametrize('job,version,ok', [('bridge', 49, True), ('bridge', 48, False), ('other', 49, False)])
def test_usb_completion(clock, job, version, ok):
    parent = SimpleNamespace(mark_state_dirty=Mock(), base_firmware_report=(100, version, 1, 1))
    drv = DongleFlashDriver(parent)
    drv._active_job_id = 'bridge'
    drv._snapshot = {'phase': 'writing'}
    drv._running = 47
    drv._expected = EXPECTED
    drv._http_get = Mock(return_value={'phase': 'idle', 'last': {'phase': 'done', 'job_id': job}})
    drv._poll_loop()
    assert drv.snapshot()['phase'] == ('done' if ok else 'error')
    assert bool(drv.snapshot().get('verified')) == ok


def test_reject_changed_staging(tmp_path):
    image = tmp_path / 'app.bin'
    image.write_bytes(b'changed')
    drv = DongleFlashDriver(SimpleNamespace())
    ok, message = drv.start_job(mode='app', files={'0x10000': str(image)}, file_names={},
                                expected={'product': 'dongle', 'sha256': '0' * 64})
    assert not ok and 'digest' in message
