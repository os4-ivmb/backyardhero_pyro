import test from 'node:test';
import assert from 'node:assert/strict';
import { linkRssiColor, LINK_RSSI_GOOD_DBM, LINK_RSSI_FAIR_DBM } from '../src/util/radioPower.js';

const hue = (rssi) => Number(linkRssiColor(rssi).match(/^hsl\((\d+) /)[1]);

test('link RSSI colour follows the good / fair bands', () => {
  assert.equal(hue(-20), 120);
  assert.equal(hue(-60), 120);
  assert.equal(hue(LINK_RSSI_GOOD_DBM), 90);
  const mid = hue((LINK_RSSI_GOOD_DBM + LINK_RSSI_FAIR_DBM) / 2);
  assert.ok(mid >= 35 && mid <= 55, `amber expected, got hue ${mid}`);
  assert.equal(hue(LINK_RSSI_FAIR_DBM), 0);
  assert.equal(hue(-110), 0);
});

test('link RSSI colour never improves as the signal weakens', () => {
  for (let v = -20; v > -110; v--) assert.ok(hue(v - 1) <= hue(v), `at ${v}`);
});

test('no reading has no colour', () => {
  assert.equal(linkRssiColor(null), undefined);
});
