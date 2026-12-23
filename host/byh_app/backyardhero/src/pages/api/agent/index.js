import { ensureLocalDb } from "@/util/apiGuards";
import { authenticateAgent } from "@/util/agent/registry";
import { authorizeAgent } from "@/util/agent/http";
import { dispatchTool } from "@/util/agent/dispatch";

export const config = { api: { bodyParser: { sizeLimit: "2mb" } } };

// Compatibility endpoint for the bundled stdio helper.
export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  const access = await authorizeAgent(req, res, authenticateAgent);
  if (!access) return;
  const { tool, arguments: args } = req.body ?? {};
  const { status, body } = await dispatchTool(req, tool, args, access.client);
  return res.status(status).json(body);
}
