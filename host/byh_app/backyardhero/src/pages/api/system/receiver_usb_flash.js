import { ensureHardware } from '@/util/apiGuards';
import { firmwareJob } from '@/util/firmwareJob';

export const config = { api: { bodyParser: { sizeLimit: '3mb' } } };

export default async function handler(req, res) {
  if (req.method !== 'GET') return firmwareJob(req, res, 'receiver_usb');
  if (!ensureHardware(res)) return;
  res.setHeader('Cache-Control', 'no-store');
  const host = process.env.BYH_FLASH_HOST || 'host.docker.internal';
  const port = process.env.BYH_FLASH_PORT || '9001';
  try {
    const r = await fetch(`http://${host}:${port}/flash_receiver/ports`, {
      signal: AbortSignal.timeout(4000), cache: 'no-store', redirect: 'error',
    });
    if (r.status === 404) return res.status(502).json({ error: 'Update and restart the host serial bridge for USB receiver flashing.' });
    if (!r.ok) throw new Error();
    return res.json(await r.json());
  } catch {
    return res.status(502).json({ error: 'Cannot list USB ports. Check the host serial bridge.' });
  }
}
