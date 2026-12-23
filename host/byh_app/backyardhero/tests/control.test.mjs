import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  HOLD_SECONDS, MAX_HZ, MIN_HZ, MIN_PHASE_MS, cleanSettings, controlConflicts, controlCueStates, controlText,
  cueNumber, dutyRange, receiverControls, settingsProblem, switching,
} from '../src/util/control.js';
import { cueItems } from '../src/util/dmx.js';
import { buildAppShow } from '../src/util/exportAppShow.js';
import { buildLoadout } from '../src/util/loadout.js';
import { loadoutPdf } from '../src/util/loadoutPdf.js';
import { highestUsedCueForReceiver } from '../src/util/showReceivers.js';
import { computeShowStats } from '../src/util/showStats.js';
import { computeShowWarnings } from '../src/util/showWarnings.js';

const control = (over = {}) => ({
  id: 'a', type: 'CONTROL', name: 'Fog relay', zone: 'RX1', startTime: 2, duration: 3, delay: 0,
  control: { cue: 4, mode: 'sustained' }, ...over,
});
const cue = (over = {}) => ({ id: 'c', type: 'CAKE_200G', name: 'Cake', zone: 'RX1', target: 6, startTime: 1, duration: 5, ...over });
const wave = (hz, duty) => ({ mode: 'intermittent', hz, duty });
const showReceivers = [{ id: 'RX1', cues: 16, kind: 'native' }];

test('the limits are the ones the daemon uses', () => {
  const py = readFileSync(new URL('../../../pythings/pc_daemon/control_compile.py', import.meta.url), 'utf8');
  const value = (name) => Number(new RegExp(`^${name}\\s*=\\s*([\\d.]+)`, 'm').exec(py)?.[1]);
  assert.deepEqual(/^MIN_HZ, MAX_HZ = ([\d.]+), ([\d.]+)/m.exec(py)?.slice(1).map(Number), [MIN_HZ, MAX_HZ]);
  assert.equal(value('MIN_PHASE_MS'), MIN_PHASE_MS);
  assert.equal(value('MAX_HOLD_MS'), HOLD_SECONDS * 1000);
});

test('every allowed frequency and duty cycle leaves 10 ms on and off', () => {
  for (let hz = MIN_HZ; hz <= MAX_HZ; hz = Math.round((hz + 0.1) * 10) / 10) {
    for (const duty of dutyRange(hz)) {
      assert.equal(settingsProblem(wave(hz, duty)), null, `${hz} Hz ${duty}%`);
      const [on, off] = switching(wave(hz, duty));
      assert.ok(on >= MIN_PHASE_MS && off >= MIN_PHASE_MS, `${hz} Hz ${duty}%`);
    }
  }
  assert.deepEqual([10, 20, 30].map(dutyRange), [[10, 90], [20, 80], [30, 70]]);
  assert.match(settingsProblem(wave(31, 50)), /0\.1 to 30/);
  assert.match(settingsProblem(wave(30, 20)), /30 to 70/);
  assert.match(settingsProblem(wave('', 50)), /frequency/);
  assert.deepEqual(switching({ mode: 'sustained' }), [1000, 0]);
});

test('settings are stored as numbers, without leftovers', () => {
  assert.deepEqual(cleanSettings({ mode: 'intermittent', hz: '5', duty: '40', cue: 2 }), wave(5, 40));
  assert.deepEqual(cleanSettings({ mode: 'sustained', hz: 5, duty: 40 }), { mode: 'sustained' });
  assert.equal(controlText(wave(5, 40)), '5 Hz, 40%');
});

test('a control action is not a cue to fire, but its cue is taken', () => {
  assert.deepEqual(cueItems([control(), cue()]).map((i) => i.id), ['c']);
  assert.equal(cueNumber(control()), 4);
  assert.equal(cueNumber({ type: 'DMX', zone: 'RX1' }), null);
  assert.equal(highestUsedCueForReceiver([control({ control: { cue: 12, mode: 'sustained' } }), cue()], 'RX1'), 12);
  const stats = computeShowStats({ display_payload: JSON.stringify([control(), cue()]) });
  assert.deepEqual([stats.cues, stats.controls], [1, 1]);
});

test('conflicts: a cue that also fires, and actions at the same time', () => {
  const b = control({ id: 'b', startTime: 4 });
  assert.deepEqual(controlConflicts([control(), b]).map((c) => c.kind), ['overlap']);
  assert.deepEqual(controlConflicts([control(), control({ id: 'b', startTime: 5 })]), []);
  assert.deepEqual(controlConflicts([control(), cue({ target: 4 })]).map((c) => c.kind), ['fires']);
  const step = (id, stepId) => control({ id, stepId });
  assert.deepEqual(controlConflicts([step('a', 1), step('b', 2)], { steps: true }), []);
  assert.deepEqual(controlConflicts([step('a', 1), step('b', 1)], { steps: true }).map((c) => c.kind), ['overlap']);
});

test('show warnings name what the base would refuse', () => {
  const kinds = (items, opts) => computeShowWarnings(items, {}, { showReceivers, ...opts })
    .map((w) => w.kind).filter((k) => k.startsWith('control'));
  assert.deepEqual(kinds([control(), cue()]), []);
  assert.deepEqual(kinds([control(), cue({ target: 4 })]), ['control-fires']);
  assert.deepEqual(kinds([control({ control: { cue: 40, mode: 'sustained' } })]), ['control-invalid']);
  assert.deepEqual(kinds([control({ control: { cue: 4, ...wave(30, 10) } })]), ['control-invalid']);
  assert.deepEqual(kinds([control()], { bilusocnZones: new Set(['RX1']) }), ['control-invalid']);
});

test('the loadout wires a control cue once and packs nothing for it', () => {
  const plan = buildLoadout({ showReceivers, items: [control(), control({ id: 'b', startTime: 8 }), cue()] }, [], []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.inventory.map((i) => i.name), ['Cake']);
  const row = plan.receivers[0].cues.find((c) => c.target === 4);
  assert.deepEqual(row.items.map((i) => [i.name, i.qty]), [['Fog relay', 1]]);
  assert.match(row.items[0].detail, /not an igniter/);
  assert.match(loadoutPdf('Practice', plan).internal.pages.flat().join('\n'), /Fog relay/);
});

test('the phone export leaves control actions out', () => {
  assert.deepEqual(buildAppShow({ showReceivers, items: [control(), cue()] }).cues.map((c) => c.target), [6]);
});

test('cue states follow the running show and what is on by hand', () => {
  const items = [control(), control({ id: 'b', startTime: 9 })];
  const at = (cursor, running = true) => controlCueStates('RX1', { items, running, cursor });
  assert.deepEqual([at(1), at(2), at(4.9), at(5), at(3, false)].map((s) => s[4]),
    ['assigned', 'on', 'on', 'assigned', 'assigned']);
  assert.deepEqual(controlCueStates('RX1', { manual: [{ zone: 'RX1', cue: 2 }, { zone: 'RX2', cue: 3 }] }), { 2: 'on' });
});

test('receiver support is unknown until it reports', () => {
  assert.equal(receiverControls(undefined), null);
  assert.equal(receiverControls({ status: { fwVersion: 55 } }), false);
  assert.equal(receiverControls({ status: { fwVersion: 60, rxCaps2: 3 } }), true);
});
