import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cellKey, describeReceiverChange, indexCueItems, removeShowReceiver, withPlacementIds,
} from '../src/util/showEdits.js';

const left = { id: 'RX174', label: 'Left', kind: 'native', cues: 8 };
const right = { id: 'RX175', label: 'Right', kind: 'native', cues: 8 };
const effect = { id: 2, itemId: 72, zone: left.id, target: 1, name: 'Rain', startTime: 3 };
const copy = { ...effect, id: 7, zone: right.id };
const control = { id: 10, type: 'CONTROL', zone: left.id, control: { cue: 4 }, startTime: 48, stepId: 'a' };
const earlier = { ...control, id: 15, startTime: 15, stepId: 'b' };
const look = { id: 17, type: 'DMX', zone: 'RX180', dmx: { fixture: 1 } };

test('identical simultaneous effects resolve to different placements even after a save and reload', () => {
  const items = withPlacementIds(JSON.parse(JSON.stringify([effect, copy])));
  const cells = indexCueItems(items);
  assert.deepEqual(cells.get(cellKey(left.id, 1)), [effect]);
  assert.deepEqual(cells.get(cellKey(right.id, 1)), [copy]);
  assert.deepEqual(withPlacementIds(items.slice(1)), [copy]);
});

test('legacy missing and repeated ids are repaired before a placement can be selected', () => {
  const legacy = [effect, { ...copy, id: effect.id }, { ...control, id: undefined }];
  const fixed = withPlacementIds(legacy);
  assert.equal(new Set(fixed.map(it => it.id)).size, 3);
  assert.ok(fixed.every(it => Number.isSafeInteger(it.id)));
  assert.equal(legacy[2].id, undefined);
});

test('shared cue lists all actions in time or step order without changing the show order', () => {
  const items = [control, earlier, look];
  const key = cellKey(left.id, 4);
  const timed = indexCueItems(items);
  assert.equal(timed.size, 1);
  assert.deepEqual(timed.get(key), [earlier, control]);
  const stepped = indexCueItems(items, new Map([['a', 1], ['b', 2]]));
  assert.deepEqual(stepped.get(key), [control, earlier]);
  assert.deepEqual(items, [control, earlier, look]);
});

test('receiver removal retains other copies and removes all assigned items, including hidden cues', () => {
  const offGrid = { ...effect, id: 20, target: 15 };
  const items = [effect, copy, earlier, control, offGrid];
  const receivers = [left, right];
  const removed = removeShowReceiver(items, receivers, left.id);
  assert.deepEqual(removed, { items: [copy], showReceivers: [right] });
  assert.match(describeReceiverChange(receivers, removed.showReceivers), /Removed RX174/);
  // The history snapshot still owns the original order and receiver metadata.
  assert.deepEqual(items, [effect, copy, earlier, control, offGrid]);
  assert.deepEqual(receivers, [left, right]);
});

test('empty rows, 433 MHz zones and the last DMX receiver are distinct undoable changes', () => {
  const zone = { id: '1', kind: 'bilusocn', cues: 12 };
  const dmx = { id: look.zone, kind: 'dmx', fixtures: [{ id: 1 }] };
  const receivers = [left, zone, dmx];
  const items = [{ ...effect, zone: zone.id }, look];
  const emptyRemoved = removeShowReceiver(items, receivers, left.id);
  assert.deepEqual(emptyRemoved.items, items);
  assert.ok(describeReceiverChange(receivers, emptyRemoved.showReceivers));
  const zoneRemoved = removeShowReceiver(items, emptyRemoved.showReceivers, zone.id);
  assert.deepEqual(zoneRemoved, { items: [look], showReceivers: [dmx] });
  assert.deepEqual(removeShowReceiver(zoneRemoved.items, [dmx], dmx.id), { items: [], showReceivers: [] });
  assert.equal(describeReceiverChange(receivers, structuredClone(receivers)), null);
  assert.ok(describeReceiverChange([dmx], [{ ...dmx, fixtures: [] }]));
});
