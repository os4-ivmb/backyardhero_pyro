"""byh_omni v45 RF scan scoring: nRF24 hit counts and SX1280 RSSI."""
import sys

import pytest


@pytest.fixture
def h(modules):
    return sys.modules['protocol_handler.BYHProtocolHandler']


def test_hits_prefers_quiet_region(h):
    rows = [{'ch': c, 'hits': 5} for c in range(0, 20)]
    for c in (7, 8, 9):
        rows[c]['hits'] = 0
    assert h.score_scan_hits(rows)[0][2] in (7, 8, 9)


def test_rssi_picks_across_the_whole_radio_range(h):
    # Every channel is noisy except the top of the range (2484..2500 MHz).
    rows = [{'ch': c, 'hits': 0, 'avg': -60, 'pk': -55} for c in range(0, 101)]
    for c in range(84, 101):
        rows[c]['avg'] = -110
        rows[c]['pk'] = -105
    scored = h.score_scan_rssi(rows)
    picks = {s[2] for s in scored}
    assert min(picks) >= h.SX_SCAN_PICK_MIN and max(picks) <= h.SX_SCAN_PICK_MAX
    assert scored[0][2] >= 84                   # inside the quiet region


def test_rssi_prefers_low_power_and_penalises_neighbours_and_peaks(h):
    rows = [{'ch': c, 'hits': 0, 'avg': -100, 'pk': -95} for c in range(0, 101)]
    rows[40]['avg'] = -70          # busy channel
    rows[60]['pk'] = -50           # bursty channel: quiet on average only
    scored = h.score_scan_rssi(rows)
    rank = {s[2]: i for i, s in enumerate(scored)}
    assert rank[40] > rank[20]
    assert rank[41] > rank[20]     # adjacent to the busy one
    assert rank[60] > rank[20]


def test_backup_is_spaced_from_primary(h):
    rows = [{'ch': c, 'hits': 0, 'avg': -100, 'pk': -95} for c in range(0, 101)]
    rows[30]['avg'] = rows[30]['pk'] = -120
    rows[31]['avg'] = rows[31]['pk'] = -119
    rows[70]['avg'] = rows[70]['pk'] = -115
    scored = h.score_scan_rssi(rows)
    assert scored[0][2] == 30
    assert h.pick_backup_channel(scored, 30) == 70
    assert h.pick_backup_channel(scored, None) is None
