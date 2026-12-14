import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RADIO_NRF24,
  RADIO_SX1280,
  imageRadios,
  latestForBoard,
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

test('v45 SX1280-only omni image is refused for an nRF24 board', () => {
  const img = fakeImage('byh-omni 45 sx1280');
  assert.deepEqual(imageRadios(img), ['sx1280']);
  assert.ok(radioMismatchError(img, RADIO_NRF24, 'receiver'));
  assert.equal(radioMismatchError(img, RADIO_SX1280, 'receiver'), null);
});

test('latestForBoard picks the image line for the board radio', () => {
  const latest = {
    omni: {
      available: true, version: 45, link: 'v45',
      byRadio: { sx1280: { version: 45, link: 'v45' }, nrf24: { version: 44, link: 'v44' } },
    },
  };
  assert.equal(latestForBoard(latest, 1, 'receiver', RADIO_NRF24).version, 44);
  assert.equal(latestForBoard(latest, 1, 'dongle', RADIO_SX1280).version, 45);
  // Unknown radio (omni before v37): the nRF24 line, which runs anywhere.
  assert.equal(latestForBoard(latest, 1, 'receiver', null).version, 44);
  // A catalog without per-radio pointers (older publish) still works.
  assert.equal(latestForBoard({ omni: { available: true, version: 44, link: 'x' } }, 1, 'receiver', RADIO_NRF24).version, 44);
});

test('a partial catalog cannot advertise the SX-only default for NRF', () => {
  const entry = {available: true, version: 48, radios: ['sx1280'], byRadio: {}};
  assert.equal(latestForBoard({omni: entry}, 1, 'receiver', RADIO_NRF24), null);
  entry.byRadio.nrf24 = {version: 48, link: 'dual'};
  assert.equal(latestForBoard({omni: entry}, 1, 'receiver', RADIO_NRF24).link, 'dual');
});
