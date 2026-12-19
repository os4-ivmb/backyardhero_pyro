import { ensureLocalDb } from "@/util/apiGuards";
import { DATA_DIR } from "@/util/paths";
import { localIndex } from "@/util/pyroCache";

export const config = { api: { responseLimit: "13mb" } };

export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).end();
  }
  res.setHeader("Cache-Control", "no-store");
  try {
    return res.status(200).json(await localIndex(DATA_DIR, req.query.refresh === "1"));
  } catch {
    return res.status(503).json({ error: "No saved Pyro Library index. Connect to the internet and refresh." });
  }
}
