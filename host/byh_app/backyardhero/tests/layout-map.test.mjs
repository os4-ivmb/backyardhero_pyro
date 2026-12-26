import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutCounts, layoutView, moveLayout, seedPositions } from '../src/util/layoutMap.js';
import { offsetFrom } from '../src/util/simulation/audience.js';

const cues = (zone, n = 8) => ({ cues: { [zone]: Array.from({ length: n }, (_, i) => i + 1) } });
const home = { lat: 42.36, lng: -71.06, zoom: 17 };

test('every receiver in the show is on the map, used or not', () => {
  const list = [{ id: 'RX1', cues: 8 }, { id: 'RX2', cues: 8 }, { id: 'RX3', kind: 'dmx', fixtures: [] }];
  const counts = layoutCounts({ RX1: cues('RX1'), RX2: cues('RX2') }, list, [{ zone: 'RX1', target: 2 }]);
  assert.deepEqual([...counts], [['RX1', 1], ['RX2', 0], ['RX3', 0]]);
});

test('an old show without a receiver list has only the hardware it uses', () => {
  const hardware = { RX1: cues('RX1'), RX2: cues('RX2') };
  assert.deepEqual([...layoutCounts(hardware, [], [{ zone: 'RX2', target: 1 }])], [['RX2', 1]]);
  assert.equal(layoutCounts(hardware, undefined, []).size, 0);
});

test('a show with no location opens on the blank grid', () => {
  assert.equal(layoutView({}, null).blank, true);
  // Positions from the old pixel layout are no place either.
  assert.equal(layoutView({ RX1: { x: 100, y: 100 } }, null).blank, true);
  assert.deepEqual(layoutView({}, home), { ...home, blank: false });
  assert.equal(layoutView({ RX1: { lat: 42, lng: -71 } }, null).blank, false);
  // A default location set later doesn't pull the grid's pins off screen.
  const saved = { _meta: { lat: 0, lng: 0, zoom: 19, unmapped: true }, RX1: { lat: 0, lng: 0 } };
  assert.equal(layoutView(saved, home).blank, true);
});

test('receivers added one at a time never land on each other', () => {
  const placed = {};
  for (let i = 0; i < 12; i++) {
    Object.assign(placed, seedPositions(home, [`RX${i}`], Object.values(placed)));
  }
  const points = Object.values(placed);
  assert.equal(points.length, 12);
  points.forEach((a, i) => points.slice(i + 1).forEach((b) => {
    const { x, z } = offsetFrom(a, b);
    assert.ok(Math.hypot(x, z) > 29);
  }));
});

test('a layout keeps its distances when it moves to an address', () => {
  const pins = seedPositions({ lat: 0, lng: 0 }, ['RX1', 'RX2', 'RX3']);
  const moved = moveLayout({ _meta: { lat: 0, lng: 0 }, ...pins }, home);
  for (const id of ['RX2', 'RX3']) {
    const before = offsetFrom(pins.RX1, pins[id]), after = offsetFrom(moved.RX1, moved[id]);
    assert.ok(Math.abs(before.x - after.x) < 0.01 && Math.abs(before.z - after.z) < 0.01);
  }
  assert.ok(Math.abs(moved.RX1.lat - home.lat) < 0.001);
  assert.deepEqual(moveLayout({}, home), {});
});
