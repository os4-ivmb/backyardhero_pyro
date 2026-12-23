import assert from 'node:assert/strict';
import test from 'node:test';
import useStateAppStore from '../src/store/useStateAppStore.js';

test('heartbeats preserve operator state and receiver identity', () => {
  const store = useStateAppStore;
  const now = Date.now();
  store.getState().handleSocketMessage({ fw_last_update: now, fw_state: { daemon_active: true, receivers: { a: { status: { lmt: now } } } }, fw_system: { temp: 45 } });
  const before = store.getState().stateData;
  store.getState().handleSocketMessage({ _hb: true, fw_last_update: now + 1, daemon_active: true, daemon_lup: now + 1, fw_system: { temp: 45 } });
  assert.equal(store.getState().stateData, before);
  store.getState().handleSocketMessage({ _hb: true, fw_last_update: now + 2, daemon_active: true, fw_system: { temp: 46 } });
  assert.equal(store.getState().stateData.fw_state.receivers, before.fw_state.receivers);
  store.getState().handleSocketMessage({ _hb: true, daemon_active: false });
  assert.equal(store.getState().stateData.fw_state.daemon_active, false);
  assert.equal(store.getState().stateData.fw_state.receivers, before.fw_state.receivers);
});

test('full snapshots retain unchanged receivers while live changes propagate', () => {
  const store = useStateAppStore;
  const frame = { fw_state: { receivers: { a: { status: { lmt: 1 } }, b: { status: { lmt: 2 } } } } };
  store.getState().setStateData(frame);
  const before = store.getState().stateData;
  store.getState().setStateData(JSON.parse(JSON.stringify(frame)));
  assert.equal(store.getState().stateData, before);
  store.getState().setStateData({ fw_state: { receivers: { a: { status: { lmt: 3 } }, b: { status: { lmt: 2 } } } } });
  const after = store.getState().stateData;
  assert.notEqual(after.fw_state.receivers.a, before.fw_state.receivers.a);
  assert.equal(after.fw_state.receivers.b, before.fw_state.receivers.b);
});

test('configuration and status change together and local edits do not renew network time', () => {
  const store = useStateAppStore;
  const send = store.getState().handleSocketMessage;
  send({ _rcfg: { a: { label: 'Old' } }, rev: 'A' });
  send({ fw_state: { receivers_rev: 'A', receivers: { a: { drift: 1 } } } });
  const original = store.getState().stateData;
  send({ _rcfg: { b: { label: 'New' } }, rev: 'B' });
  assert.equal(store.getState().stateData, original);
  send({ fw_state: { receivers_rev: 'B', receivers: { b: { drift: 2 } } } });
  assert.deepEqual(store.getState().stateData.fw_state.receivers, { b: { label: 'New', drift: 2 } });
  store.setState({clientRxAt: 0});
  store.getState().setStateData({fw_state: {}});
  assert.equal(store.getState().clientRxAt, 0);
});

test('DMX status is live and joins the static receiver config', () => {
  const send = useStateAppStore.getState().handleSocketMessage;
  const fixtures = [{ id: 'f1' }];
  send({ _rcfg: { a: { label: 'Lights', fixtures } }, rev: 'D' });
  send({ fw_state: { receivers_rev: 'D', receivers: { a: { dmx: { state: 2, at: 5 } } } } });
  assert.deepEqual(useStateAppStore.getState().stateData.fw_state.receivers.a,
    { label: 'Lights', fixtures, dmx: { state: 2, at: 5 } });
});
