import { ensureLocalDb } from "@/util/apiGuards";
import { readMergedSystemConfig } from "@/util/systemcfg";
import { agentAccess } from "@/util/agent/access";
import { dispatchTool } from "@/util/agent/dispatch";
import { CORE_TOOLS } from "@/util/agent/protocol.mjs";
import { serveMcp } from "@/util/agent/http";
import { inventoryToolDefinitions } from "@/util/mcp/inventory";

export const config = { api: { bodyParser: { sizeLimit: "2mb" } } };

const tools = [...CORE_TOOLS, ...inventoryToolDefinitions()];

export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  return serveMcp(req, res, {
    enabled: async () => agentAccess(await readMergedSystemConfig()),
    tools,
    invoke: async (name, args) => (await dispatchTool(req, name, args)).body,
  });
}
