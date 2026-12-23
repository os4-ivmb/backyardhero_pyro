import { CONFIG_DIR } from "@/util/paths";
import { managerKey } from "@/util/agent/manager";
import { ensureLocalDb } from "@/util/apiGuards";
import { localOrigin } from "@/util/agent/local";
import { connectInfo } from "@/util/agent/connect";

// GET -> how to connect an agent to this install, for Settings.
export default function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }
  res.setHeader("Cache-Control", "no-store");
  const origin = localOrigin(req);
  const info = connectInfo({ origin });
  const desktop = process.env.BYH_DESKTOP === "1";
  let managerFile;
  if (origin && !desktop && !process.env.BYH_MCP_ADMIN_TOKEN) {
    managerKey(CONFIG_DIR);
    managerFile = CONFIG_DIR + "/agent-manager.key";
  }
  return res.status(200).json({
    ...info, desktop, managerFile, canManage: Boolean(origin),
    relay: process.env.BYH_DEV_LOOPBACK === "1",
  });
}
