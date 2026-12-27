import { ensureLocalDb } from "@/util/apiGuards";
import { inventoryStore } from "@/data/sqlite/mcpInventory";
import { decideReviews, reviewInbox } from "@/util/mcp/inventory/reviews";
import { localInventoryRequest } from "@/util/mcp/inventory/local";
import { showIsLoaded } from "@/util/loadedShow";

// GET            -> one row per review with something pending, for the badge.
// GET ?details=1 -> every pending proposal, for the list.
// POST           -> save or decline a selection from that list.
// Browser-only, like the single review. No entry in the MCP registry.
export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", ["GET", "POST"]);
    return res.status(405).end();
  }
  if (!localInventoryRequest(req, true)) return res.status(403).end();
  res.setHeader("Cache-Control", "private, no-store");
  const { getDb } = await import("@/util/sqldb");
  const db = getDb();
  if (req.method === "POST") {
    let result;
    try {
      result = decideReviews(db, req.body, { showLoaded: showIsLoaded });
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    return res.status(200).json({ ...result, reviews: reviewInbox(inventoryStore(db)) });
  }
  const store = inventoryStore(db);
  return res.status(200).json(req.query.details ? reviewInbox(store) : store.pending());
}
