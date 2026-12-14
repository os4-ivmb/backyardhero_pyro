import { getRepo } from "@/data";

// POST   { updateInventory?: boolean } -> archive the show, optionally
//        deducting its non-shell inventory usage from available_ct.
// DELETE -> un-archive. Inventory is left as-is.
export default async function handler(req, res) {
  const { id } = req.query;

  let repo;
  try {
    repo = await getRepo(req);
  } catch (err) {
    return res.status(err?.status || 500).json({ error: err?.message || 'Failed to resolve data context.' });
  }

  if (req.method === 'POST') {
    const updateInventory = !!req.body?.updateInventory;
    try {
      const result = await repo.shows.archive(id, updateInventory);
      if (!result) return res.status(404).json({ error: "Show not found." });
      return res.status(200).json(result);
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Failed to archive show." });
    }
  }

  if (req.method === 'DELETE') {
    try {
      const result = await repo.shows.setArchivedAt(id, null);
      if (result.changes === 0) return res.status(404).json({ error: "Show not found." });
      return res.status(200).json({ archived_at: null });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Failed to un-archive show." });
    }
  }

  res.setHeader("Allow", ["POST", "DELETE"]);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
