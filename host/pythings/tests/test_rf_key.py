"""byh_omni v45 RF2 network key store and fingerprints (T9)."""
import os
import stat
import sys

import pytest


@pytest.fixture
def rk(modules):
    import importlib
    return importlib.import_module('protocol_handler.rf_key')


def test_fingerprint_matches_firmware(rk):
    # Same vector as devices/byh_omni/tests/rf2_test.cpp.
    assert rk.fingerprint('000102030405060708090a0b0c0d0e0f') == '1e7f'


def test_created_once_private(rk, tmp_path):
    path = str(tmp_path / 'k' / 'rf_network_key')
    first = rk.load_or_create(path)
    assert len(first) == 32 and int(first, 16) >= 0
    assert rk.load_or_create(path) == first
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600


def test_malformed_file_is_not_a_key(rk, tmp_path):
    path = tmp_path / 'rf_network_key'
    path.write_text('nope\n')
    assert rk.load(str(path)) is None


def test_status(rk):
    assert rk.status('1e7f', '1e7f') == 'match'
    assert rk.status('1e7f', 'abcd') == 'mismatch'
    assert rk.status('1e7f', 'none') == 'unprovisioned'
    assert rk.status('1e7f', None) == 'unknown'


def test_daemon_creates_key_in_config_dir(modules):
    pc = sys.modules['pc_daemon']
    rk = sys.modules['protocol_handler.rf_key']
    assert os.path.dirname(rk.key_path()) == os.environ['BYH_CONFIG_DIR']
    assert hasattr(pc, 'rf_key')


def test_malformed_file_is_replaced_and_kept_aside(rk, tmp_path):
    path = tmp_path / 'rf_network_key'
    path.write_text('')            # e.g. a crash during the first write
    key = rk.load_or_create(str(path))
    assert rk.load(str(path)) == key
    assert (tmp_path / 'rf_network_key.bad').exists()
    assert not [p for p in tmp_path.iterdir() if p.name.endswith('.tmp')]
