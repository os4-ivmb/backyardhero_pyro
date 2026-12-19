import { getRepo } from "@/data";
import { rackFields, readRack } from "@/util/rackLayout";

export default async function handler(req, res) {
  let repo;
  try {
    repo = await getRepo(req);
  } catch (err) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Failed to resolve data context.' });
  }

  if (req.method === 'POST') {
    const { show_id, name, x_rows, x_spacing, y_rows, y_spacing } = req.body;

    if (!show_id || !name || x_rows === undefined || x_spacing === undefined || y_rows === undefined || y_spacing === undefined) {
      return res.status(400).json({ error: 'All fields are required.' });
    }

    try {
      const result = await repo.racks.create({ show_id, ...rackFields(req.body) });
      return res.status(201).json({ id: result.id });
    } catch (error) {
      if (error instanceof RangeError || error instanceof SyntaxError) return res.status(400).json({ error: error.message });
      console.error(error);
      return res.status(500).json({ error: 'Failed to create rack.' });
    }
  } else if (req.method === 'GET') {
    const { show_id } = req.query;

    if (!show_id) {
      return res.status(400).json({ error: 'show_id is required.' });
    }

    try {
      const racks = await repo.racks.listByShow(show_id);
      return res.status(200).json(racks.map(readRack));
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: 'Failed to retrieve racks.' });
    }
  }

  res.setHeader('Allow', ['POST', 'GET']);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
