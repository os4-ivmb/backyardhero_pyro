import { ensureLocalDb } from "@/util/apiGuards";
import { authenticateAgent } from "@/util/agent/registry";
import { dispatchTool } from "@/util/agent/dispatch";
import { CORE_TOOLS } from "@/util/agent/protocol.mjs";
import { serveMcp } from "@/util/agent/http";
import { inventoryToolDefinitions } from "@/util/mcp/inventory";

export const config = { api: { bodyParser: { sizeLimit: "2mb" } } };

const tools = [...CORE_TOOLS, ...inventoryToolDefinitions()];

export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  return serveMcp(req, res, {
    authenticate: authenticateAgent,
    tools,
    invoke: async (name, args, client) => (await dispatchTool(req, name, args, client)).body,
  });
}
