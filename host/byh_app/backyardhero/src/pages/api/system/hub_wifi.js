import { ensureHardware } from '@/util/apiGuards';
import { isJson } from '@/util/agent/local';
import { isHubHost } from '@/util/dongleLink';
import { validHubPassword, validNetworkName } from '@/util/hubWifi';

export const config = { api: { bodyParser: { sizeLimit: '2kb' } } };

// Only address the configured host bridge. The requested host is a check
// against its open WebSocket, never a destination supplied by the browser.
export default async function handler(req, res) {
  if (!ensureHardware(res)) return;
  res.setHeader('Cache-Control', 'no-store');
  const save = req.method === 'POST';
  if (!save && req.method !== 'GET') {
    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).end();
  }
  const { origin, host } = req.headers;
  if (origin && origin !== 'http://' + host && origin !== 'https://' + host) {
    return res.status(403).json({ error: 'Use the Base settings page.' });
  }
  const hub = save ? req.body?.host : req.query.host;
  if (typeof hub !== 'string' || !isHubHost(hub)) {
    return res.status(400).json({ error: 'Missing or invalid hub address.' });
  }
  const request = { host: hub };
  if (save) {
    const { session, changes } = req.body;
    if (!isJson(req) || typeof session !== 'string' || !/^[0-9a-f]{32}$/.test(session) ||
        !changes || typeof changes !== 'object' || !Object.keys(changes).length ||
        Object.keys(changes).some(key => key !== 'ssid' && key !== 'pass') ||
        ('ssid' in changes && !validNetworkName(changes.ssid)) ||
        ('pass' in changes && !validHubPassword(changes.pass))) {
      return res.status(400).json({ error: 'Invalid Wi-Fi settings.' });
    }
    Object.assign(request, { session, changes });
  }

  const bridge = process.env.BYH_FLASH_HOST || 'host.docker.internal';
  const port = process.env.BYH_FLASH_PORT || '9001';
  try {
    const reply = await fetch('http://' + bridge + ':' + port + '/hub_wifi', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request), signal: AbortSignal.timeout(5000),
      cache: 'no-store', redirect: 'error',
    });
    if (reply.status === 404) {
      return res.status(502).json({ error: 'Update and restart the host serial bridge to edit Wi-Fi.' });
    }
    if (reply.status === 409) {
      return res.status(409).json({ error: 'The wireless connection changed. Reload network settings.' });
    }
    if (!reply.ok) throw new Error();
    const { session, ssid, active_ssid, ap_channel, pass_default, reboot_required } = await reply.json();
    if (!session || typeof ssid !== 'string' || (save && session !== request.session)) throw new Error();
    return res.json({ session, ssid, active_ssid, ap_channel, pass_default, reboot_required });
  } catch {
    // Never include request details or raw bridge errors in the response.
    return res.status(502).json({ error: save
      ? 'The base did not confirm the change. Reload settings before trying again.'
      : 'Could not read Wi-Fi settings. Check the base connection and try again.' });
  }
}
