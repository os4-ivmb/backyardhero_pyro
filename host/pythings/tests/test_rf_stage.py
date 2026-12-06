"""byh_omni v45 staged RF change (protocol_handler/rf_stage.py, T13)."""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "pc_daemon"))

from protocol_handler.rf_stage import RfStage, RfStageError  # noqa: E402


class FakeParent:
    def __init__(self):
        self.sent = []

    def send_serial_command(self, line):
        self.sent.append(line)


class FakeHandler:
    def __init__(self, receivers, offline=()):
        self.parent = FakeParent()
        self.receivers = receivers
        self.offline = set(offline)

    def receiver_is_connected(self, ident):
        return ident not in self.offline


def sx(rg=0, rpg=None, caps=0x80):
    return {'status': {'radio': 1, 'rxCaps': caps, 'rfGen': rg, 'rfPendingGen': rpg}}


def make():
    h = FakeHandler({
        'A': sx(rg=3),
        'B': sx(rg=4),
        'N': {'status': {'radio': 0, 'rxCaps': 0x80}},   # nRF24
        'O': sx(caps=0x40),                               # no config extension
        'X': sx(),                                        # offline
    }, offline={'X'})
    return h, RfStage(h)


def test_stage_targets_only_capable_connected_receivers():
    h, rs = make()
    st = rs.start(40, 3)
    assert st['gen'] == 5
    assert st['targets'] == ['A', 'B']
    assert h.parent.sent == ['rxcfg A sgen 5 sch 40 sprof 3', 'rxcfg B sgen 5 sch 40 sprof 3']


@pytest.mark.parametrize("ch,prof", [(101, 1), (-1, 1), (10, 4), ("x", 1)])
def test_stage_rejects_bad_values(ch, prof):
    _, rs = make()
    with pytest.raises(RfStageError):
        rs.start(ch, prof)


def test_commit_waits_for_every_receiver_unless_forced():
    h, rs = make()
    rs.start(40, 1)
    h.receivers['A']['status']['rfPendingGen'] = 5
    with pytest.raises(RfStageError, match='B'):
        rs.commit(2500)
    rs.commit(2500, force=True)
    assert h.parent.sent[-1] == 'rfswitch 5 40 1 2500'
    with pytest.raises(RfStageError):
        rs.commit(100, force=True)


def test_switch_done_and_receiver_states():
    h, rs = make()
    rs.start(40, 1)
    for r in 'AB':
        h.receivers[r]['status']['rfPendingGen'] = 5
    rs.commit()
    assert rs.on_switch_event({'type': 'rf_switch', 'phase': 'started', 'gen': 5}) is False
    assert rs.on_switch_event({'type': 'rf_switch', 'phase': 'done', 'gen': 5, 'ch': 40, 'sxp': 1}) is True
    h.receivers['A']['status'].update(rfGen=5, rfPendingGen=None)
    h.receivers['B']['status'].update(rfPendingGen=None)
    states = {r['ident']: r['state'] for r in rs.snapshot()['stage']['receivers']}
    assert states == {'A': 'switched', 'B': 'lost'}


def test_gen_wraps_past_zero_and_clear_marker():
    # 0 is the rf_gen of a receiver that never switched; 255 means "none".
    h = FakeHandler({'A': sx(rg=254)})
    assert RfStage(h).next_gen() == 1
    h = FakeHandler({'A': sx(rg=253)})
    assert RfStage(h).next_gen() == 254


def test_cancel_clears_staged_receivers():
    h, rs = make()
    rs.start(40, 1)
    h.parent.sent.clear()
    rs.cancel()
    assert h.parent.sent == ['rfswitch cancel', 'rxcfg A sgen 255', 'rxcfg B sgen 255']
    assert rs.snapshot()['stage'] is None


def test_cancel_after_switch_only_forgets():
    h, rs = make()
    rs.start(40, 1)
    rs.on_switch_event({'type': 'rf_switch', 'phase': 'done', 'gen': 5})
    h.parent.sent.clear()
    rs.cancel()
    assert h.parent.sent == []
    assert rs.stage is None
