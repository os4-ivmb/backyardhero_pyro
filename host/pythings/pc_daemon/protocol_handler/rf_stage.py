"""byh_omni v45 staged RF change (docs/SX_RF2_PLAN.md task T13).

Moving a running system to a new channel or link profile in one step would
strand every receiver that missed the command. Instead:

1. stage   - each connected SX1280 receiver is told the new settings under a
             generation number (`rxcfg IDENT sgen G sch C sprof P`) and
             reports it back as rfPendingGen (rxcfg `rpg`).
2. switch  - the base broadcasts RF_SWITCH for G with a countdown
             (`rfswitch G C P DELAY`); every receiver holding G moves at the
             same moment, and so does the base.
3. confirm - a receiver keeps the new settings once it hears the base on
             them (its rfGen becomes G); one that doesn't goes back to the
             old settings after 8 s. The host then reads every receiver's
             config again to see who made it.

`cancel` stops a pending countdown and drops the staged settings.
"""
from __future__ import annotations

import time

# omni_proto_ext.h / omni_sx.h
RF_STAGE_CLEAR = 255
RF_SWITCH_MIN_DELAY_MS = 600
RF_SWITCH_MAX_DELAY_MS = 10000
SX_PROFILE_COUNT = 4          # FLRC 1300 / 650 / 325, LoRa SF7
SX_CH_MAX = 100               # omni_sx.h SX_CH_MAX (2500 MHz)
DONGLE_CAP_RF_STAGE = 0x80
RX_CAP_CONFIG_EXT = 0x80
DEFAULT_DELAY_MS = 2500


class RfStageError(ValueError):
    pass


class RfStage:
    """Host side of a staged RF change. `handler` is the BYH protocol
    handler (receivers dict, receiver_is_connected, parent.send_serial_command)."""

    def __init__(self, handler):
        self.handler = handler
        self.stage = None        # {gen, channel, profile, targets, started}
        self.last_switch = None  # last rf_switch event from the base

    # --- helpers -------------------------------------------------------

    def _send(self, line):
        self.handler.parent.send_serial_command(line)

    def _status(self, ident):
        return (self.handler.receivers.get(ident) or {}).get('status') or {}

    def eligible(self):
        """Connected receivers that can take a staged change: SX1280 radio
        and the v45 config extension."""
        out = []
        for ident in list(self.handler.receivers.keys()):
            st = self._status(ident)
            if not self.handler.receiver_is_connected(ident):
                continue
            if st.get('radio') != 1:
                continue
            if not (int(st.get('rxCaps') or 0) & RX_CAP_CONFIG_EXT):
                continue
            out.append(ident)
        return out

    def next_gen(self):
        seen = [0]
        for ident in self.handler.receivers:
            st = self._status(ident)
            for k in ('rfGen', 'rfPendingGen'):
                v = st.get(k)
                if isinstance(v, int) and v != RF_STAGE_CLEAR:
                    seen.append(v)
        if self.stage:
            seen.append(self.stage['gen'])
        # 1..254: 0 is every receiver's rf_gen before its first switch and
        # RF_STAGE_CLEAR (255) means "nothing staged".
        return max(seen) % (RF_STAGE_CLEAR - 1) + 1

    # --- operations ----------------------------------------------------

    def start(self, channel, profile):
        try:
            channel = int(channel)
            profile = int(profile)
        except (TypeError, ValueError):
            raise RfStageError("channel and profile must be integers")
        if not (0 <= channel <= SX_CH_MAX):
            raise RfStageError(f"channel must be 0..{SX_CH_MAX}")
        if not (0 <= profile < SX_PROFILE_COUNT):
            raise RfStageError(f"profile must be 0..{SX_PROFILE_COUNT - 1}")
        targets = self.eligible()
        if not targets:
            raise RfStageError("no connected receiver can take a staged RF change (needs byh_omni v45 SX1280)")
        gen = self.next_gen()
        for ident in targets:
            self._send(f"rxcfg {ident} sgen {gen} sch {channel} sprof {profile}")
        self.stage = {
            'gen': gen, 'channel': channel, 'profile': profile,
            'targets': targets, 'started': time.time(), 'switched': None,
        }
        self.last_switch = None
        return self.stage

    def commit(self, delay_ms=DEFAULT_DELAY_MS, force=False):
        if not self.stage:
            raise RfStageError("nothing is staged")
        try:
            delay_ms = int(delay_ms)
        except (TypeError, ValueError):
            raise RfStageError("delay_ms must be an integer")
        if not (RF_SWITCH_MIN_DELAY_MS <= delay_ms <= RF_SWITCH_MAX_DELAY_MS):
            raise RfStageError(f"delay_ms must be {RF_SWITCH_MIN_DELAY_MS}..{RF_SWITCH_MAX_DELAY_MS}")
        missing = [r['ident'] for r in self.receiver_states() if r['state'] != 'staged']
        if missing and not force:
            raise RfStageError(f"not staged yet on {', '.join(missing)}; wait, re-stage, or force")
        s = self.stage
        self._send(f"rfswitch {s['gen']} {s['channel']} {s['profile']} {delay_ms}")
        return s

    def cancel(self):
        if self.stage and self.stage.get('switched'):
            # After the switch there's nothing to undo on the radios (a
            # receiver in probation keeps its staged generation); just forget.
            self.stage = None
            return
        self._send("rfswitch cancel")
        targets = self.stage['targets'] if self.stage else self.eligible()
        for ident in targets:
            self._send(f"rxcfg {ident} sgen {RF_STAGE_CLEAR}")
        self.stage = None

    def on_switch_event(self, msg):
        """The base's {"type":"rf_switch","phase":...} line. Returns True
        when the base has moved and receivers should be read back."""
        self.last_switch = {
            'phase': msg.get('phase'), 'gen': msg.get('gen'),
            'channel': msg.get('ch'), 'profile': msg.get('sxp'),
            'at': time.time(),
        }
        if msg.get('phase') == 'done' and self.stage and msg.get('gen') == self.stage['gen']:
            self.stage['switched'] = time.time()
            return True
        if msg.get('phase') == 'cancelled' and self.stage:
            self.stage['switched'] = None
        return False

    # --- reporting -----------------------------------------------------

    def receiver_states(self):
        if not self.stage:
            return []
        gen = self.stage['gen']
        out = []
        for ident in self.stage['targets']:
            st = self._status(ident)
            if st.get('rfGen') == gen:
                state = 'switched'
            elif st.get('rfPendingGen') == gen:
                state = 'staged'
            elif self.stage.get('switched'):
                state = 'lost'   # may still be confirming; reverts after 8 s
            else:
                state = 'pending'
            out.append({'ident': ident, 'state': state})
        return out

    def snapshot(self):
        s = self.stage
        return {
            'stage': None if not s else {
                'gen': s['gen'], 'channel': s['channel'], 'profile': s['profile'],
                'started': s['started'], 'switched': s['switched'],
                'receivers': self.receiver_states(),
            },
            'last_switch': self.last_switch,
        }
