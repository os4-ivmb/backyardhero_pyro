import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeReceivers } from '../src/util/receivers.js';
import { showReceiverLabels, showReceiverScopeIdents } from '../src/util/showReceivers.js';

const native = { type: 'BKYD_TS_24_1' };
const live = {
  RX1: { ...native, status: { lmt: 1 } },
  RX2: { ...native, status: { lmt: 1 } },
  RX3: { ...native },
};
const config = { RX4: native, BIL: { type: 'BILUSOCN_433_TX_ONLY' } };
const isOnline = (_id, r) => !!r?.status?.lmt;

test('without a scope every pollable receiver counts', () => {
  assert.deepEqual(
    summarizeReceivers({ liveReceivers: live, configReceivers: config, isOnline }),
    { total: 4, online: 2 },
  );
});

test('with a scope only the staged show\'s receivers count', () => {
  assert.deepEqual(
    summarizeReceivers({ liveReceivers: live, configReceivers: config, scope: ['RX1', 'RX3'], isOnline }),
    { total: 2, online: 1 },
  );
});

test('ignored receivers drop out of the counts', () => {
  assert.deepEqual(
    summarizeReceivers({ liveReceivers: live, configReceivers: config, ignored: ['RX2', 'RX4'], isOnline }),
    { total: 2, online: 1 },
  );
});

test('scope idents come from the show receiver list, skipping Bilusocn zones', () => {
  const show = {
    showReceivers: [
      { id: 'RX1', cues: 8 },
      { id: '12', kind: 'bilusocn', cues: 12 },
      { id: 'RX2', kind: 'native', cues: 16 },
    ],
    items: [{ zone: 'RX9' }],
  };
  assert.deepEqual(showReceiverScopeIdents(show), ['RX1', 'RX2']);
});

test('legacy shows fall back to item zones; empty shows have no scope', () => {
  assert.deepEqual(
    showReceiverScopeIdents({ items: [{ zone: 'RX5' }, { zone: 'RX6' }, { zone: 'RX5' }] }),
    ['RX5', 'RX6'],
  );
  assert.equal(showReceiverScopeIdents({ showReceivers: [], items: [] }), null);
  assert.equal(showReceiverScopeIdents({}), null);
});

test('receiver names prefer the show entry, fall back to saved labels and skip blanks', () => {
  const show = {
    showReceivers: [
      { id: 'RX318', label: '  Left wing  ' },
      { id: 'RX332', label: ' ' },
      { id: 'RX344' },
    ],
    receiverLabels: { RX318: 'Old name', RX332: 'Center', RX344: ' ', RX999: 'Removed' },
  };
  assert.deepEqual([...showReceiverLabels(show)], [['RX318', 'Left wing'], ['RX332', 'Center']]);
});

test('manual receiver names are scoped to the current transport', () => {
  const show = {
    showReceivers: [
      { id: '1', kind: 'native', label: 'South' },
      { id: 1, kind: 'bilusocn', label: 'West' },
      { id: 'RX2', kind: 'dmx', label: 'Lights' },
    ],
  };
  assert.deepEqual([...showReceiverLabels(show)], [['1', 'South']]);
  assert.deepEqual([...showReceiverLabels(show, 'bilusocn')], [['1', 'West']]);
  assert.deepEqual([...showReceiverLabels(show, 'dmx')], [['RX2', 'Lights']]);
});

test('legacy show labels belong to native receivers and clear when the show is removed', () => {
  const legacy = { receiverLabels: { RX318: 'West', RX332: null } };
  assert.deepEqual([...showReceiverLabels(legacy)], [['RX318', 'West']]);
  assert.equal(showReceiverLabels(legacy, 'bilusocn').size, 0);
  assert.equal(showReceiverLabels(null).size, 0);
});
