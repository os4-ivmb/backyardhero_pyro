// Keep the explicit refresh endpoint for clients using POST.
import { ensureLocalDb } from "@/util/apiGuards";
import { DATA_DIR } from "@/util/paths";
import { localIndex } from "@/util/pyroCache";

export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", ["POST"]);
    return res.status(405).end();
  }
  try {
    const { rows, downloaded, stale } = await localIndex(DATA_DIR, true);
    if (!stale) return res.status(200).json({ status: "completed", total: rows.length, downloaded });
  } catch { /* No usable cache either. */ }
  return res.status(503).json({ status: "error", error: "Could not refresh the Pyro Library." });
}
