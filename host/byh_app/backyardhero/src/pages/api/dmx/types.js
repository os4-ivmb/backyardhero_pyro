import { getRepo } from "@/data";
import { deviceTypeId, validateDeviceType } from "@/util/dmx";
import { sourcesProblem } from "@/util/dmxSources";

/**
 * GET    /api/dmx/types        → every DMX device type
 * PUT    /api/dmx/types        → create or replace one. Without an `id` it is
 *                                new, and one is made from the maker and model.
 * DELETE /api/dmx/types?id=... → remove one
 */
export default async function handler(req, res) {
  let repo;
  try {
    repo = await getRepo(req);
  } catch (err) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Failed to resolve data context.' });
  }
  try {
    if (req.method === 'GET') return res.status(200).json(await repo.dmxTypes.list());

    if (req.method === 'PUT') {
      const problem = validateDeviceType(req.body)
        || req.body.modes.map((m) => sourcesProblem(m.sources)).find(Boolean);
      if (problem) return res.status(400).json({ error: problem });
      const type = {
        ...req.body, manufacturer: req.body.manufacturer.trim(), model: req.body.model.trim(),
      };
      if (!type.id) {
        type.id = deviceTypeId(type);
        if ((await repo.dmxTypes.list()).some((t) => t.id === type.id)) {
          return res.status(409).json({ error: `${type.manufacturer} ${type.model} is already in the list.` });
        }
      }
      await repo.dmxTypes.put(type);
      return res.status(200).json(type);
    }

    if (req.method === 'DELETE') {
      const { id } = req.query;
      if (!id || typeof id !== 'string') return res.status(400).json({ error: 'id is required.' });
      const { changes } = await repo.dmxTypes.remove(id);
      return changes ? res.status(200).json({ message: 'Deleted.' })
        : res.status(404).json({ error: 'Device type not found.' });
    }
  } catch (error) {
    console.error('DMX device types:', error);
    return res.status(500).json({ error: 'Failed to access DMX device types.' });
  }

  res.setHeader('Allow', ['GET', 'PUT', 'DELETE']);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
