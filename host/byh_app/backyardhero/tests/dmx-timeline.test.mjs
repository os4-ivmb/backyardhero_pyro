import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureIndex, lookSeconds } from '../src/util/dmx.js';
import { lookAccentColors, measurePresetsAt } from '../src/util/dmxTimeline.js';

test('measure shortcuts follow the track at the look start, including changes of meter', () => {
  const tracks = [
    { bpm: 120, durationSec: 60, firstBeatOffsetSec: 0.25 },
    { bpm: 120, beatsPerMeasure: 3, durationSec: 45 },
    { bpm: 123.25, beatsPerMeasure: 4, durationSec: 60 },
  ];
  assert.deepEqual(measurePresetsAt(tracks, 59.99), [
    { fraction: '1', ms: 2000 }, { fraction: '½', ms: 1000 }, { fraction: '¼', ms: 500 },
  ]);
  assert.deepEqual(measurePresetsAt(tracks, 60).map(h => h.ms), [1500, 750, 380]);
  // Half of the rounded measure would give 980 ms instead of 970 ms.
  assert.deepEqual(measurePresetsAt(tracks, 110).map(h => h.ms), [1950, 970, 490]);
});

test('a position can move for half a measure, hold for a quarter and return at the same speed', () => {
  const [, half, quarter] = measurePresetsAt([{ bpm: 120, durationSec: 60 }], 5);
  const move = { group: 'tilt', value: { tilt: 90 }, fadeMs: half.ms, holdMs: quarter.ms };
  assert.equal(lookSeconds({ groups: [{ ...move, then: 'stay' }] }), 1.5);
  assert.equal(lookSeconds({ groups: [{ ...move, then: 'home' }] }), 2.5);
});

test('no measure shortcuts without a beat grid at the specified time', () => {
  const tracks = [{ bpm: 120, durationSec: 10 }, { bpm: null, durationSec: 10 }];
  for (const start of [null, -1, 10, 21]) assert.deepEqual(measurePresetsAt(tracks, start), []);
  assert.deepEqual(measurePresetsAt([], 0), []);
  for (const bpm of [0, -5, Infinity, NaN]) assert.deepEqual(measurePresetsAt([{ bpm, durationSec: 30 }], 5), []);
});

const groups = [{ id: 'center', type: 'color' }, { id: 'arms', type: 'color' }, { id: 'tilt', type: 'position' }];
const lights = fixtureIndex([{ kind: 'dmx', id: 'RX1', fixtures: [
  { id: 'a', type: { mode: { groups } } },
  { id: 'b', type: { mode: { groups: [{ id: 'ring', type: 'color' }] } } },
] }]);
const look = (fixture, entries) => ({
  type: 'DMX', zone: 'RX1', dmx: { fixture, groups: Object.entries(entries).map(([group, value]) => ({ group, value })) },
});

test('bar accents use each distinct mixed color across groups and grouped fixtures', () => {
  const items = [
    look('a', { center: { r: 255 }, tilt: { tilt: 90 }, arms: { b: 255, w: 40 } }),
    look('b', { ring: { r: 255 } }),
    look('b', { ring: { a: 255 } }),
  ];
  assert.deepEqual(lookAccentColors(items, lights), ['rgb(255, 0, 0)', 'rgb(40, 40, 255)', 'rgb(255, 170, 0)']);
});

test('movement, missing groups and missing fixtures add no color accent', () => {
  assert.deepEqual(lookAccentColors([
    look('a', { tilt: { tilt: 45 }, lost: { r: 255 } }), look('missing', { center: { g: 255 } }),
  ], lights), []);
});
