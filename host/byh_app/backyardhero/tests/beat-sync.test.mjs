import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_BEAT_SYNC_FLASHES,
  beatSyncPlan,
  normalizeShowConfig,
  showConfigNeedsSave,
} from '../src/util/showConfig.js';

test('beatSyncFlashes defaults to 0 and is clamped', () => {
  assert.equal(normalizeShowConfig(null).beatSyncFlashes, 0);
  assert.equal(normalizeShowConfig({ beatSyncFlashes: 8 }).beatSyncFlashes, 8);
  assert.equal(normalizeShowConfig({ beatSyncFlashes: 7.6 }).beatSyncFlashes, 8);
  assert.equal(normalizeShowConfig({ beatSyncFlashes: -3 }).beatSyncFlashes, 0);
  assert.equal(normalizeShowConfig({ beatSyncFlashes: 'x' }).beatSyncFlashes, 0);
  assert.equal(normalizeShowConfig({ beatSyncFlashes: 1e6 }).beatSyncFlashes, MAX_BEAT_SYNC_FLASHES);
});

test('a timeline show with beat flashes needs its config saved', () => {
  assert.equal(showConfigNeedsSave(null), false);
  assert.equal(showConfigNeedsSave({ showType: 'timeline' }), false);
  assert.equal(showConfigNeedsSave({ showType: 'timeline', beatSyncFlashes: 4 }), true);
  assert.equal(showConfigNeedsSave({ showType: 'manual_sequence' }), true);
});

test('beat plan comes from the first track (matches the daemon)', () => {
  assert.equal(beatSyncPlan([]), null);
  assert.equal(beatSyncPlan([{ bpm: null }, { bpm: 120 }]), null);
  assert.deepEqual(beatSyncPlan([{ bpm: 120, firstBeatOffsetSec: 0.25 }]),
    { bpm: 120, intervalMs: 500, firstBeatMs: 250 });
  // Negative offsets skip to the first beat at or after show time 0.
  assert.deepEqual(beatSyncPlan([{ bpm: 100, firstBeatOffsetSec: -0.7 }]),
    { bpm: 100, intervalMs: 600, firstBeatMs: 500 });
  // A beat a few ms before 0 is the first beat, flashed at 0.
  assert.equal(beatSyncPlan([{ bpm: 86.56, firstBeatOffsetSec: -0.01 }]).firstBeatMs, 0);
});
