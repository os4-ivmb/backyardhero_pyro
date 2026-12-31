import assert from 'node:assert/strict';
import test from 'node:test';
import useStateAppStore from '../src/store/useStateAppStore.js';
import { switchlessBaseStatus } from '../src/util/dongleLink.js';

const fw = {
  daemon_active: true, device_running: true, device_found: true,
  dongle_board_type: 1,
  dongle_board_sense: { switchless_base: true, hint: 'grounded' },
  gpio: { overrides: { arm: { active: true, on: false } } },
};

test('switchless status requires a live, explicit Omni role', () => {
  assert.equal(switchlessBaseStatus(fw, true), fw.dongle_board_sense);
  assert.equal(switchlessBaseStatus({ ...fw, settings: { rf: { link: 'wireless' } } }, true), fw.dongle_board_sense);
  assert.equal(switchlessBaseStatus(fw, false), null);
  for (const diff of [
    { daemon_active: false }, { device_running: false }, { device_found: false },
    { dongle_board_type: 0 },
    { dongle_board_sense: null }, { dongle_board_sense: { hint: 'grounded' } },
    { dongle_board_sense: { switchless_base: false, hint: 'grounded' } },
    { dongle_board_sense: { switchless_base: 'true' } },
  ]) assert.equal(switchlessBaseStatus({ ...fw, ...diff }, true), null);
});

test('socket close clears the last role without changing overrides or liveness', () => {
  const get = useStateAppStore.getState;
  get().handleSocketMessage({ fw_state: fw });
  const before = get();
  get().clearBaseSense();
  assert.equal(get().stateData.fw_state.dongle_board_sense, null);
  assert.equal(get().stateData.fw_state.gpio, before.stateData.fw_state.gpio);
  assert.equal(get().clientRxAt, before.clientRxAt);
});
