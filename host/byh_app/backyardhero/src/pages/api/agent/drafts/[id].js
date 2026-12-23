import { getRepo } from "@/data";
import { ensureLocalDb } from "@/util/apiGuards";
import { checkDraft, draftToConversion } from "@/util/agent/draft";
import { getDraft, removeDraft } from "@/util/agent/draftStore";

// GET    -> the draft, checked against current inventory and receivers.
// DELETE -> discard it, or clear it once its show has been created.
export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  const { id } = req.query;
  if (req.method === "DELETE") {
    return removeDraft(id) ? res.status(204).end() : res.status(404).json({ error: "Draft not found." });
  }
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET", "DELETE"]);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }
  const saved = getDraft(id);
  if (!saved) return res.status(404).json({ error: "This draft is no longer available." });
  try {
    const repo = await getRepo(req);
    const inventory = await repo.inventory.list();
    const check = checkDraft(saved.draft, { inventory, receivers: await repo.receivers.list() });
    res.setHeader("Cache-Control", "private, no-store");
    const conversion = draftToConversion(saved.draft, Object.fromEntries(inventory.map((it) => [it.id, it])));
    return res.status(200).json({ ...saved, check, conversion });
  } catch (error) {
    console.error("Could not check an agent draft:", error);
    return res.status(500).json({ error: "Could not check the draft." });
  }
}
