// Extra inventory actions registered beside the existing search and details
// tools. The host uses Zod directly. The stdio helper uses a generated copy
// of the descriptions so it needs no packages or access to the database.
import { z } from "zod";
import { inventoryStore } from "../../../data/sqlite/mcpInventory.js";
import { revision } from "./read.js";
import { dmxProposeSchema, dmxSearchSchema, searchDmx } from "./dmx.js";
import { shellPackSchema } from "./shellPack.js";
import { visualInputSchema, visualSchema } from "./visual.js";
import { enqueue, reviewSummary } from "./reviews.js";

export const inventorySchemas = {
  dmx_search: dmxSearchSchema,
  dmx_propose: dmxProposeSchema,
  shell_pack_propose: shellPackSchema,
  visual_schema: z.strictObject({}),
  visual_preview: visualInputSchema,
  visual_propose: z.strictObject({ changes: z.array(visualInputSchema).min(1).max(50) }),
  change_status: z.strictObject({ change_id: z.uuid() }),
};

const descriptions = {
  dmx_search: "Find local DMX types before transcribing a manual. Use an exact ID to read its full mode and channel maps.",
  dmx_propose: "Propose a DMX device type from a manual. Submit complete named modes and source pages. Omit unknown resting values. No fixture assignment or output.",
  shell_pack_propose: "Create or update a numbered pack for review. Keep printed numbers, omit unknowns and supply only changed rows. New packs start at zero stock.",
  visual_schema: "Read the installed BYH 3D styles, file formats, limits and a valid example.",
  visual_preview: "Inspect an existing effect or preview an alternative in BYH without saving it. Omit effect and description for the current preview.",
  visual_propose: "Propose 3D previews for pieces, numbered shells, sections or individual blocks. Edits to a single item are reviewed together. Never changes stock or shot profiles.",
  change_status: "Check an inventory review by change_id. Only the user can approve it in BYH.",
};

export function inventoryToolDefinitions() {
  return Object.entries(inventorySchemas).map(([name, schema]) => ({
    name, description: descriptions[name],
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    annotations: { readOnlyHint: ["dmx_search", "visual_schema", "change_status"].includes(name),
      destructiveHint: false, openWorldHint: false },
  }));
}

export function inventoryTool(db, name, args, client = "local") {
  if (!Object.hasOwn(inventorySchemas, name)) throw new Error("Unknown inventory tool.");
  const input = inventorySchemas[name].parse(args);
  if (name === "visual_schema") return visualSchema();
  const store = inventoryStore(db);
  if (name === "dmx_search") {
    const types = store.types();
    const result = searchDmx(types, input);
    const byId = new Map(types.map(type => [type.id, type]));
    for (const item of result.items) item.revision = revision(byId.get(item.id));
    return result;
  }
  const review = name === "change_status" ? store.read(input.change_id) :
    enqueue(store, client, name, name === "visual_propose" ? input.changes : [input]);
  if (!review || review.client !== client) throw new Error("Review not found or expired.");
  return { ...reviewSummary(store, review), review_path: "/inventory-review/" + review.id };
}
