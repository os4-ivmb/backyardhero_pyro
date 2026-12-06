import assert from 'node:assert/strict';
import test from 'node:test';
import { recommendSxProfile, weakestRssi, sxProfileLabel } from '../src/util/radioPower.js';

test('weakest RSSI takes both directions and skips gaps', () => {
  assert.equal(weakestRssi([{ rssiDown: -60, rssiUp: -72 }, { rssiDown: -65 }, {}]), -72);
  assert.equal(weakestRssi([]), null);
});

test('recommends the fastest profile with margin', () => {
  assert.deepEqual(recommendSxProfile([{ rssiDown: -70 }]), { id: 0, marginDb: 28 });
  assert.equal(recommendSxProfile([{ rssiDown: -85 }]).id, 1);
  assert.equal(recommendSxProfile([{ rssiDown: -92 }]).id, 3);
  // Below every margin: still the most robust one, with the margin left.
  assert.deepEqual(recommendSxProfile([{ rssiUp: -105 }]), { id: 3, marginDb: 7 });
  assert.equal(recommendSxProfile([]), null);
});

test('profile labels', () => {
  assert.equal(sxProfileLabel(3), 'LoRa SF7');
  assert.equal(sxProfileLabel(null), '—');
});
