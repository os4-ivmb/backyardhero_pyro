import { ensureLocalDb } from "@/util/apiGuards";
import { inventoryStore } from "@/data/sqlite/mcpInventory";
import { localInventoryRequest } from "@/util/mcp/inventory/local";

export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).end();
  }
  if (!localInventoryRequest(req, true)) return res.status(403).end();
  res.setHeader("Cache-Control", "private, no-store");
  const { getDb } = await import("@/util/sqldb");
  return res.status(200).json(inventoryStore(getDb()).pending());
}
