import { ensureLocalDb } from "@/util/apiGuards";
import { readMergedSystemConfig } from "@/util/systemcfg";
import { agentAccess } from "@/util/agent/access";
import { authorizeAgent } from "@/util/agent/http";
import { dispatchTool } from "@/util/agent/dispatch";

export const config = { api: { bodyParser: { sizeLimit: "2mb" } } };

// Compatibility endpoint for the bundled stdio helper.
export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (!await authorizeAgent(req, res, async () => agentAccess(await readMergedSystemConfig()))) return;
  const { tool, arguments: args } = req.body ?? {};
  const { status, body } = await dispatchTool(req, tool, args);
  return res.status(status).json(body);
}
