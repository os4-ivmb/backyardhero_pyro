import assert from 'node:assert/strict';
import { test } from 'node:test';
import trust from '../src/util/firmwareTrust.cjs';
import { prepareReceiverUsb } from '../src/util/receiverUsb.js';
import { flashActive, receiverUsbFiles } from '../src/util/firmwareVersion.js';

const target = { port: 'COM9', token: 'f'.repeat(64), mode: 'app', product: 'receiver', source: 'upload' };
const identity = { node: 17, ident: 'RX17', board: 10 };

function image(product, omniVersion = 49) {
  const b = Buffer.alloc(512);
  b[0] = 0xe9;
  b[23] = 1;
  b.writeUInt32LE(0xabcd5432, 32);
  b.write(product === 'omni' ? `byh-omni ${omniVersion} nrf24,sx1280` : 'byh-receiver 38', 48);
  b.write(product === 'omni' ? 'byh_omni' : 'os4_receiver', 80);
  b.write(trust.digest(b.subarray(0, -32)), b.length - 32, 'hex');
  return b.toString('base64');
}

test('USB updates use the selected product and reset OTA selection without provisioning', async () => {
  for (const product of ['receiver', 'omni']) {
    const { parts, expected } = await prepareReceiverUsb({ ...target, product, images: { app: image(product) } }, 'id');
    assert.deepEqual(Object.keys(parts).sort(), ['0x10000', '0xe000']);
    assert.deepEqual(parts['0xe000'].bytes, trust.bootApp0());
    assert.equal(expected.identity, undefined);
    assert.equal(expected.version, product === 'omni' ? 49 : 38);
    assert.equal(expected.port, 'COM9');
    assert.equal(expected.digests['0x10000'], trust.digest(parts['0x10000'].bytes));
  }
  assert.equal(flashActive({phase: 'provisioning'}), true);
  assert.equal(flashActive({phase: 'error'}), false);
});

test('USB jobs reject wrong products, invalid targets and incomplete or modified full installs', async () => {
  const request = { ...target, images: { app: image('receiver') } };
  for (const bad of [{product:'dongle'}, {product:'omni'}, {port:''}, {token:'bad'}, {identity}, {mode:'erase'}])
    await assert.rejects(prepareReceiverUsb({ ...request, ...bad }, 'id'));
  const full = { ...request, mode: 'full', identity };
  for (const bad of [{node:0}, {node:65536}, {ident:'\nSETID'}, {ident:'123456789'}, {board:256}, {board:0}])
    await assert.rejects(prepareReceiverUsb({ ...full, identity: { ...identity, ...bad } }, 'id'), /node number/);
  await assert.rejects(prepareReceiverUsb(full, 'id'), /Missing bootloader/);
  full.images.bootloader = image('receiver');
  await assert.rejects(prepareReceiverUsb(full, 'id'), /Invalid bootloader/);
});

test('full install checks the Omni pin map even when both images support SX1280', async () => {
  const full = { ...target, mode: 'full', product: 'omni', identity: { ...identity, board: 12 } };
  const prepare = (version) => prepareReceiverUsb({ ...full, images: { app: image('omni', version) } }, 'id');
  await assert.rejects(prepare(51), /board v12 requires firmware v52/);
  await assert.rejects(prepare(52), /Missing bootloader/);
});

test('full selection requires the four matching files regardless of picker order', () => {
  const files = ['.boot_app0', '.partitions', '', '.bootloader'].map(s => ({ name: 'byh_omni_v49' + s + '.bin', size: 100 }));
  assert.equal(receiverUsbFiles(files, 'full').app, files[2]);
  assert.throws(() => receiverUsbFiles(files.slice(1), 'full'));
  assert.throws(() => receiverUsbFiles([files[1]], 'app'));
  assert.throws(() => receiverUsbFiles([...files, files[1]], 'full'));
  files[0].name = 'byh_omni_v48.boot_app0.bin';
  assert.throws(() => receiverUsbFiles(files, 'full'));
});
