import fs from 'fs/promises';
import path from 'path';
import { ensureHardware } from '@/util/apiGuards';
import { LOG_DIR } from '@/util/paths';

// The daemon appends the dongle's RF trace lines (`TR ...`, os4_dongle v37 /
// byh_omni v47) and its own `TR h` lines here, each prefixed with the host's
// epoch ms (`1797044241673 TR s ...`). Rotated to
// rf_trace.log.1 at 8 MB (pc_daemon.py RF_TRACE_MAX_BYTES).
const TRACE_PATH = path.join(LOG_DIR, 'rf_trace.log');
// First read with no offset: the last INITIAL_BYTES of the file.
const INITIAL_BYTES = 64 * 1024;
// Most bytes returned per poll; a client that falls further behind catches
// up over several polls.
const MAX_CHUNK = 256 * 1024;

/**
 * GET /api/system/rf_trace?offset=<bytes>
 *   Returns { offset, size, text, reset }. `offset` is where the next poll
 *   should start. `reset` is true when the file shrank (rotated or cleared)
 *   since the caller's offset, in which case `text` starts at the new file's
 *   beginning. Omit `offset` to get the tail of the file.
 *   `text` always ends on a whole line.
 *
 * DELETE /api/system/rf_trace
 *   Empties the trace log.
 */
export default async function handler(req, res) {
  if (!ensureHardware(res)) return;

  if (req.method === 'DELETE') {
    try {
      await fs.truncate(TRACE_PATH, 0);
    } catch (err) {
      if (err.code !== 'ENOENT') return res.status(500).json({ error: err.message });
    }
    return res.status(200).json({ ok: true });
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET', 'DELETE']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }

  let fh;
  try {
    fh = await fs.open(TRACE_PATH, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return res.status(200).json({ offset: 0, size: 0, text: '', reset: false });
    return res.status(500).json({ error: err.message });
  }
  try {
    const { size } = await fh.stat();
    const raw = req.query.offset;
    let start = raw === undefined ? Math.max(0, size - INITIAL_BYTES) : Number(raw);
    let reset = false;
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (start > size) {
      start = 0;
      reset = true;
    }
    const len = Math.min(MAX_CHUNK, size - start);
    let text = '';
    let next = start;
    if (len > 0) {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      // Hand back whole lines only; a partial last line waits for the next poll.
      const lastNl = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
      let from = 0;
      if (raw === undefined && start > 0) {
        // Tail read: drop the partial first line.
        const firstNl = buf.indexOf(0x0a);
        from = firstNl >= 0 && firstNl < lastNl ? firstNl + 1 : 0;
      }
      if (lastNl >= 0) {
        text = buf.subarray(from, lastNl + 1).toString('utf8');
        next = start + lastNl + 1;
      }
    }
    return res.status(200).json({ offset: next, size, text, reset });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  } finally {
    await fh.close();
  }
}
