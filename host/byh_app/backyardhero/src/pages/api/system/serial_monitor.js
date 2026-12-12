import { ensureHardware } from '@/util/apiGuards';

// Proxy to the bridge's USB serial monitor (tcp_serial_bridge/serial_monitor.py,
// served by the flash server on :9001). The bridge runs natively, so it can
// open the host's USB ports; this server (like the daemon) may be in a
// container. Same host resolution as the daemon's DongleFlashDriver.
const BRIDGE = `http://${process.env.BYH_FLASH_HOST || 'host.docker.internal'}:${process.env.BYH_FLASH_PORT || '9001'}`;

const POST_OPS = new Set(['start', 'send', 'stop']);

async function bridge(pathname, init) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const r = await fetch(`${BRIDGE}${pathname}`, { ...init, signal: ctrl.signal });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET  /api/system/serial_monitor?op=ports              serial ports on this host
 * GET  /api/system/serial_monitor?op=list               ports being monitored
 * GET  /api/system/serial_monitor?op=tail&port=<p>&since=<seq>
 * POST /api/system/serial_monitor  { op: "start", port, baud? }
 *                                   { op: "send", port, line }
 *                                   { op: "stop", port }
 */
export default async function handler(req, res) {
  if (!ensureHardware(res)) return;
  try {
    if (req.method === 'GET') {
      const op = req.query.op || 'tail';
      if (op === 'ports' || op === 'list') {
        const { status, body } = await bridge(`/serial_monitor/${op}`);
        return res.status(status).json(body);
      }
      if (op === 'tail') {
        const since = Number.parseInt(req.query.since, 10);
        const port = encodeURIComponent(String(req.query.port || ''));
        const { status, body } = await bridge(
          `/serial_monitor/tail?port=${port}&since=${Number.isFinite(since) ? since : 0}`
        );
        return res.status(status).json(body);
      }
      return res.status(400).json({ error: 'op must be ports, list or tail' });
    }
    if (req.method === 'POST') {
      const { op, port, baud, line } = req.body || {};
      if (!POST_OPS.has(op)) return res.status(400).json({ error: 'op must be start, send or stop' });
      if (typeof port !== 'string' || !port) return res.status(400).json({ error: `${op} requires "port"` });
      let payload = { port };
      if (op === 'start') {
        payload = { port, baud: Number(baud) || 115200 };
      } else if (op === 'send') {
        if (typeof line !== 'string') return res.status(400).json({ error: 'send requires "line"' });
        payload = { port, line: line.slice(0, 256) };
      }
      const { status, body } = await bridge(`/serial_monitor/${op}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return res.status(status).json(body);
    }
    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  } catch (err) {
    return res.status(502).json({ error: `Bridge unreachable (${BRIDGE}): ${err.message}` });
  }
}
