import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureHardware } from '@/util/apiGuards';
import { getRepo } from '@/data';
import { COMMAND_DIR, STAGING_DIR, STATE_FILE_PATH } from './paths';
import { writeCommandFile } from './commandFile';
import { sweepStaging } from './stagingSweep';
import { getLatest } from './firmwareLatest';
import { checkImage, downloadImage } from './firmwareImage';
import { prepareReceiverUsb } from './receiverUsb';
import trust from './firmwareTrust.cjs';
import { firmwareProduct, normalizeVersion, PRODUCT_BIN_PREFIX, RADIO_NAME } from './firmwareVersion';

async function target(req, device, ident) {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(STATE_FILE_PATH, 'utf8')); } catch { /* no live state */ }
  if (device === 'dongle') {
    if (!state.dongle_board_type_reported && req.body.confirmDedicated !== true)
      throw new Error('Base type unknown. Confirm dedicated hardware or use the Omni USB recovery tool.');
    return { board: state.dongle_board_type, running: state.dongle_fw_version, radio: state.dongle_radio };
  }
  const row = await (await getRepo(req)).receivers.getById(ident);
  if (!row) throw new Error('Unknown receiver.');
  const status = state.receivers?.[ident]?.status;
  return { board: status?.boardType ?? row.board_type, running: status?.fwVersion ?? row.fw_version,
    radio: status?.radio ?? row.radio };
}

function enqueue(cmd) {
  fs.mkdirSync(COMMAND_DIR, { recursive: true });
  writeCommandFile(path.join(COMMAND_DIR, Date.now() + '-' + cmd.cmd_id + '.json'), cmd);
}

export async function firmwareJob(req, res, role = null) {
  if (!ensureHardware(res)) return;
  const body = req.body || {};
  const device = role || body.device;
  const usb = device === 'dongle';
  const allowed = role ? (usb ? ['POST', 'PATCH', 'DELETE'] : ['POST', 'DELETE']) : ['POST'];
  if (!allowed.includes(req.method)) {
    res.setHeader('Allow', allowed);
    return res.status(405).end();
  }
  const job = randomUUID();
  try {
    if (role === 'receiver_usb') {
      if (req.method === 'DELETE') {
        if (typeof body.job_id !== 'string' || !body.job_id)
          return res.status(400).json({ error: 'Missing USB job ID.' });
        enqueue({ cmd_id: job, type: 'receiver_usb_abort', job_id: body.job_id });
        return res.status(202).json({ job });
      }
      const { mode, expected, parts } = await prepareReceiverUsb(body, job);
      const dir = path.join(STAGING_DIR, job);
      fs.mkdirSync(dir, { recursive: true });
      const files = {}, file_names = {};
      for (const [offset, { name, bytes }] of Object.entries(parts)) {
        files[offset] = path.join(dir, name);
        file_names[offset] = name;
        fs.writeFileSync(files[offset], bytes, { flag: 'wx' });
      }
      sweepStaging({ dir: STAGING_DIR, keep: dir });
      enqueue({ type: 'receiver_usb_start', cmd_id: job, mode, files, file_names, expected });
      return res.status(202).json({ job_id: job, version: expected.version });
    }
    if (req.method !== 'POST') {
      const cmd = { cmd_id: job, type: req.method === 'PATCH' ? 'dongle_flash_continue'
        : usb ? 'dongle_flash_abort' : 'ota_flash_abort' };
      if (req.method === 'PATCH' && typeof body.port === 'string' && body.port.trim())
        cmd.port = body.port.trim().slice(0, 256);
      enqueue(cmd);
      return res.status(202).json({ job });
    }
    const ident = usb ? null : body.ident;
    if (!usb && (device !== 'receiver' || typeof ident !== 'string' || !ident))
      return res.status(400).json({ error: 'Expected a base or named receiver.' });

    const { board, running, radio } = await target(req, device, ident);
    const product = [0, 1, '0', '1'].includes(board) && firmwareProduct(board, device);
    const rd = radio == null ? 0 : Number(radio);
    if (!product || !RADIO_NAME[rd]) throw new Error('Unknown board or radio. Refresh the device first.');
    let image, release;
    if (role) {
      if (typeof body.image_b64 !== 'string') return res.status(400).json({ error: 'Missing app image.' });
      image = Buffer.from(body.image_b64.replace(/^data:[^;]+;base64,/, ''), 'base64');
    } else {
      release = await getLatest(product, { force: true, radio: RADIO_NAME[rd] });
      if (!release.available || release.stale)
        throw new Error(release.error || 'No fresh, trusted release available.');
      if (body.version !== release.version || body.sha256 !== release.sha256)
        throw new Error('Release changed. Check for updates and confirm again.');
      if (normalizeVersion(running) > release.version)
        throw new Error('Running firmware is newer than the published version.');
      image = await downloadImage(release);
    }
    const expected = { ...checkImage(image, product, rd, release), job_id: job,
      ident, role: device, running: normalizeVersion(running), commit: release?.commit };
    const name = PRODUCT_BIN_PREFIX[product] + '_v' + expected.version + '.bin';
    const dir = path.join(STAGING_DIR, job);
    fs.mkdirSync(dir, { recursive: true });
    const app = path.join(dir, name);
    fs.writeFileSync(app, image, { flag: 'wx' });
    sweepStaging({ dir: STAGING_DIR, keep: dir });
    const rate = [0, 1, 2].includes(Number(body.rate)) ? Number(body.rate) : 2;
    const cmd = usb
      ? { type: 'dongle_flash_start', mode: 'app', files: { '0x10000': app }, file_names: { '0x10000': name } }
      : { type: 'ota_flash_start', ident, image_path: app, file_name: name, rate };
    if (usb && product === 'omni') {
      const helper = trust.bootApp0();
      cmd.files['0xe000'] = path.join(dir, 'boot_app0.bin');
      cmd.file_names['0xe000'] = 'boot_app0.bin';
      expected.boot_sha256 = trust.digest(helper);
      fs.writeFileSync(cmd.files['0xe000'], helper, { flag: 'wx' });
    }
    enqueue({ ...cmd, cmd_id: job, expected });
    return res.status(202).json({ device, ...expected, bytes: image.length, rate: usb ? undefined : rate });
  } catch (err) {
    if (err.code || err instanceof TypeError) {
      console.error('Firmware job failed', err);
      return res.status(500).json({ error: 'Could not prepare firmware update.' });
    }
    return res.status(409).json({ error: err.message });
  }
}
