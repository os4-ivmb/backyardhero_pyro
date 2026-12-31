import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isLockPassword, rememberedLockPassword, rememberLockPassword, syncRememberedPassword, virtualSwitchView,
} from '../src/util/virtualSwitches.js';
import { virtualLockCommand } from '../src/util/virtualSwitchLock.js';

const fw = {
  daemon_active: true, device_running: true, device_found: true, dongle_board_type: 1,
  dongle_board_sense: { switchless_base: true, hint: 'grounded' },
  gpio: { effective: { switch: false, arm: true, manfire: false }, overrides: {} },
  virtual_switches: { session: 's1', locked: false, lock_id: null, results: [] },
};
const input = (view, key) => view.inputs.find((i) => i.key === key);

test('the group needs a confirmed role, not a loaded show', () => {
  assert.deepEqual(virtualSwitchView(fw, true).inputs.map((i) => [i.label, i.valueLabel, i.reason]), [
    ['Show start', 'Off', null], ['Arm', 'On', null], ['Manual fire', 'Off', null],
  ]);
  assert.equal(virtualSwitchView(fw, false), null);
  assert.equal(virtualSwitchView({ ...fw, dongle_board_sense: null }, true), null);
  assert.equal(virtualSwitchView(undefined, true), null);
});

test('missing values and lock state are unknown and not editable', () => {
  const missing = virtualSwitchView({ ...fw, gpio: {}, virtual_switches: null }, true);
  assert.equal(missing.locked, null);
  for (const i of missing.inputs) {
    assert.equal(i.valueLabel, 'Unknown');
    assert.ok(i.reason);
  }
});

test('lock and override each block editing without hiding a value', () => {
  const gpio = { ...fw.gpio, overrides: { arm: { active: true, on: true } } };
  const open = virtualSwitchView({ ...fw, gpio }, true);
  assert.equal(input(open, 'arm').overridden, true);
  assert.match(input(open, 'arm').reason, /Settings override/);
  assert.equal(input(open, 'switch').reason, null);
  const locked = virtualSwitchView(
    { ...fw, gpio, virtual_switches: { ...fw.virtual_switches, locked: true, lock_id: 'x' } }, true);
  assert.ok(locked.inputs.every((i) => i.reason));
  assert.deepEqual(locked.inputs.map((i) => i.valueLabel), ['Off', 'On', 'Off']);
});

test('the default Wi-Fi password blocks turning on, not off', () => {
  const view = virtualSwitchView(
    { ...fw, virtual_switches: { ...fw.virtual_switches, can_enable: false } }, true);
  assert.match(input(view, 'switch').reason, /Wi-Fi password/);
  assert.equal(input(view, 'arm').reason, null);
});

test('a changed ground hint warns and keeps the group', () => {
  const view = virtualSwitchView(
    { ...fw, dongle_board_sense: { switchless_base: true, hint: 'open_or_promoter' } }, true);
  assert.equal(view.groundConfirmed, false);
  assert.equal(view.session, 's1');
});

test('remembered password lasts one session, across a dropped link', () => {
  rememberLockPassword('s1', 'pw');
  syncRememberedPassword({ ...fw, dongle_board_sense: null, virtual_switches: null });
  assert.equal(rememberedLockPassword('s1'), 'pw');
  assert.equal(rememberedLockPassword('s2'), '');
  syncRememberedPassword({ ...fw, virtual_switches: { session: 's2' } });
  assert.equal(rememberedLockPassword('s1'), '');
  rememberLockPassword('s1', 'pw');
  syncRememberedPassword({ dongle_board_sense: { switchless_base: false } });
  assert.equal(rememberedLockPassword('s1'), '');
  rememberLockPassword('s1', 'pw');
  rememberLockPassword('s1', null);
  assert.equal(rememberedLockPassword('s1'), '');
});

test('blank passwords are rejected', () => {
  for (const bad of ['', '   ', '\t', null, 'x'.repeat(257)]) assert.equal(isLockPassword(bad), false);
  assert.equal(isLockPassword(' a '), true);
});

test('lock commands never carry the password', async () => {
  const lock = await virtualLockCommand({ type: 'lock_virtual_switches', session: 's1', password: 'hunter2' });
  assert.deepEqual(Object.keys(lock).sort(), ['digest', 'lock_id', 'session', 'type']);
  assert.ok(!JSON.stringify(lock).includes('hunter2'));
  const unlock = (password) => virtualLockCommand(
    { type: 'unlock_virtual_switches', session: 's1', lock_id: lock.lock_id, password });
  assert.equal((await unlock('hunter2')).digest, lock.digest);
  assert.notEqual((await unlock('hunter3')).digest, lock.digest);
});
