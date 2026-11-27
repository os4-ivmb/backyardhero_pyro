import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RADIO_NRF24,
  RADIO_SX1280,
  imageRadios,
  parseAppDesc,
  radioMismatchError,
} from '../src/util/firmwareVersion.js';

function fakeImage(version, project = 'byh_omni') {
  const b = new Uint8Array(512);
  b[0] = 0xe9;
  const base = 0x20;
  [0x32, 0x54, 0xcd, 0xab].forEach((v, i) => { b[base + i] = v; });   // 0xABCD5432 LE
  [...version].forEach((c, i) => { b[base + 16 + i] = c.charCodeAt(0); });
  [...project].forEach((c, i) => { b[base + 48 + i] = c.charCodeAt(0); });
  return b;
}

test('parses the app descriptor', () => {
  assert.deepEqual(parseAppDesc(fakeImage('byh-omni 37 nrf24,sx1280')),
    { version: 'byh-omni 37 nrf24,sx1280', project: 'byh_omni' });
  assert.equal(parseAppDesc(new Uint8Array(512)), null);
});

test('older images drive the nRF24 only', () => {
  assert.deepEqual(imageRadios(fakeImage('byh-omni')), ['nrf24']);
  assert.deepEqual(imageRadios(fakeImage('byh-omni 37 nrf24,sx1280')), ['nrf24', 'sx1280']);
});

test('an nRF24-only image is refused for an SX1280 board', () => {
  assert.match(radioMismatchError(fakeImage('byh-omni'), RADIO_SX1280, 'receiver'), /SX1280/);
  assert.equal(radioMismatchError(fakeImage('byh-omni 37 nrf24,sx1280'), RADIO_SX1280, 'receiver'), null);
  assert.equal(radioMismatchError(fakeImage('byh-omni'), RADIO_NRF24, 'base'), null);
  assert.equal(radioMismatchError(fakeImage('byh-omni'), null, 'base'), null);
});
