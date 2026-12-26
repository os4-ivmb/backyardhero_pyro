import { z } from "zod";
import { ensureLocalDb } from "@/util/apiGuards";
import { inventoryStore } from "@/data/sqlite/mcpInventory";
import { decideReview, reviewSummary } from "@/util/mcp/inventory/reviews";
import { localInventoryRequest } from "@/util/mcp/inventory/local";
import { showIsLoaded } from "@/util/loadedShow";

// Browser-only inventory review. This route has no entry in the MCP registry.
export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  res.setHeader("Cache-Control", "private, no-store");
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", ["GET", "POST"]);
    return res.status(405).end();
  }
  if (!localInventoryRequest(req, true)) return res.status(403).json({ error: "Open this link in local BYH." });
  const { id } = req.query;
  if (!z.uuid().safeParse(id).success) return res.status(404).json({ error: "Invalid review link." });
  try {
    const { getDb } = await import("@/util/sqldb");
    const db = getDb();
    if (req.method === "POST") return res.status(200).json(decideReview(db, id, req.body, { showLoaded: showIsLoaded }));
    const store = inventoryStore(db);
    const review = store.read(id);
    if (!review) return res.status(404).json({ error: "This review has expired or no longer exists." });
    return res.status(200).json(reviewSummary(store, review, true));
  } catch (error) {
    if (error?.code || error instanceof SyntaxError) {
      return res.status(500).json({ error: "Could not access the inventory review." });
    }
    return res.status(409).json({ error: error.message });
  }
}
