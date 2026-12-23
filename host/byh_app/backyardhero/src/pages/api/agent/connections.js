import { CONFIG_DIR } from "@/util/paths";
import { managerKey } from "@/util/agent/manager";
import { ensureLocalDb } from "@/util/apiGuards";
import { localOrigin, isJson } from "@/util/agent/local";
import { isManager } from "@/util/agent/connections";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!ensureLocalDb(res)) return;
  if (req.method !== "POST") return res.status(405).end();
  if (!localOrigin(req) || !isJson(req) ||
      !isManager(req.headers.authorization, managerKey(CONFIG_DIR))) {
    return res.status(403).json({ error: "Open Settings in the desktop app or use the host management key." });
  }
  const { registry } = await import("@/util/agent/registry");
  const result = registry().manage(req.body);
  return res.status(result.error ? 400 : 200).json(result);
}
