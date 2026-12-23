import { permits } from "./permissions.js";
import { getRepo } from "@/data";
import { showTools } from "@/data/sqlite/mcpShows";
import { revision } from "@/util/mcp/inventory/read";
import { inventorySchemas, inventoryTool } from "@/util/mcp/inventory";
import { itemDetails, planningContext, searchInventory } from "@/util/agent/library";
import { checkDraft } from "@/util/agent/draft";
import { addDraft, listDrafts, MAX_PENDING } from "@/util/agent/draftStore";
import { parseArguments, schemas } from "@/util/agent/schema";

// Both transports validate the same tool arguments and queue the same drafts.
// Saving a proposal belongs to the app's separate review routes.
const tools = {
  planning_context: async (repo) => {
    const [inventory, profiles, receivers] = await Promise.all([
      repo.inventory.list(), repo.firingProfiles.list(), repo.receivers.list(),
    ]);
    return planningContext(inventory, profiles, receivers);
  },
  inventory_search: async (repo, args) =>
    searchInventory(await repo.inventory.list(), await repo.firingProfiles.list(), args),
  inventory_details: async (repo, args) => {
    const rows = await repo.inventory.list();
    const byId = new Map(rows.map(row => [row.id, row]));
    const result = itemDetails(rows, await repo.firingProfiles.list(), args.item_ids);
    for (const item of result.items) item.revision = revision(byId.get(item.item_id));
    return result;
  },
  draft_submit: async (repo, draft) => {
    const check = checkDraft(draft, { inventory: await repo.inventory.list(), receivers: await repo.receivers.list() });
    if (!check.ok) return { status: "rejected", errors: check.errors, summary: check.summary };
    if (listDrafts().length >= MAX_PENDING) {
      return {
        status: "rejected",
        errors: [{ code: "TOO_MANY_DRAFTS", message: `${MAX_PENDING} drafts are waiting. Ask the user to review or discard some in Backyard Hero.` }],
      };
    }
    const { id } = addDraft(draft);
    return { status: "ready_for_review", draft_id: id, review_path: `/show-review/${id}`, summary: check.summary };
  },
};

export async function dispatchTool(req, tool, args, client) {
  if (!permits(client.scopes, tool)) return { status: 403, body: { error: "Tool not allowed." } };
  if (typeof tool !== "string" || !Object.hasOwn(schemas, tool)) return { status: 404, body: { error: "Unknown tool." } };
  const inventoryAction = Object.hasOwn(inventorySchemas, tool);
  const { data, errors } = parseArguments(tool, args);
  if (errors) return { status: 400, body: { error: "Some arguments are not valid.", errors } };
  try {
    if (inventoryAction || Object.hasOwn(showTools, tool)) {
      const { getDb } = await import("@/util/sqldb");
      if (inventoryAction) return { status: 200, body: inventoryTool(getDb(), tool, data, client.id, client.scopes) };
      const body = showTools[tool](getDb(), data);
      return { status: body.error ? 400 : 200, body };
    }
    return { status: 200, body: await tools[tool](await getRepo(req), data) };
  } catch (error) {
    if (inventoryAction) {
      const message = error?.code || error instanceof SyntaxError ? "Check the local inventory record in BYH." : error.message;
      return { status: 400, body: { error: message } };
    }
    console.error(`Agent tool ${tool} failed:`, error);
    return { status: 500, body: { error: "Backyard Hero could not complete the request." } };
  }
}
