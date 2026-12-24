import { permits } from "../../agent/permissions.js";
// Extra inventory actions registered beside the existing search and details
// tools. The host uses Zod directly. The stdio helper uses a generated copy
// of the descriptions so it needs no packages or access to the database.
import { z } from "zod";
import { inventoryStore } from "../../../data/sqlite/mcpInventory.js";
import { revision } from "./read.js";
import { dmxProposeSchema, dmxSearchSchema, searchDmx } from "./dmx.js";
import { shellPackSchema } from "./shellPack.js";
import { stockSchema } from "./stock.js";
import { pieceSchema } from "./piece.js";
import { YOUTUBE_FALLBACK } from "./video.js";
import { visualInputSchema, visualSchema } from "./visual.js";
import { enqueue, reviewSummary } from "./reviews.js";

export const inventorySchemas = {
  dmx_search: dmxSearchSchema,
  dmx_propose: dmxProposeSchema,
  shell_pack_propose: shellPackSchema,
  piece_propose: pieceSchema,
  stock_propose: stockSchema,
  visual_schema: z.strictObject({}),
  visual_preview: visualInputSchema,
  visual_propose: z.strictObject({ changes: z.array(visualInputSchema).min(1).max(50) }),
  change_status: z.strictObject({ change_id: z.uuid() }),
};

const descriptions = {
  dmx_search: "Find local DMX types by manufacturer and model before adding a device. Use an exact ID to read all modes, channels, groups and preview_parts, which say how the light looks in the 3D preview. preview_automatic means BYH worked them out and nobody has set them. A channel count alone cannot identify a device.",
  dmx_propose: "Search with dmx_search first. Use a supplied instruction manual or look up one matching the exact model, revision and mode. " +
    "Keep asking the user for identification, a label photo or the manual while ambiguous. Alternatively accept the user's complete channel map (source=user), including custom devices. " +
    "Submit complete modes in order. Ask about missing channels or unclear ranges, omit unknown resting values and cite real manual pages when applicable. " +
    "Set preview_parts so the light looks right in BYH's 3D preview. List each part that gives light, whether it is a wash, spot, beam or glow, its beam angle, the group that lights it and the groups that pan and tilt it. " +
    "To change only the preview of a saved light, send its id and the mode name with preview_parts, without channels. " +
    "Where a light stands, how it is mounted and which pan and tilt are zero belong to each light in a show. The user sets those in the show editor under Position in the 3D preview. " +
    "Review only. No fixture assignment or DMX output.",
  shell_pack_propose: "Create or update a numbered shell pack for review. Find and watch a matching product video to estimate lift_delay from the average of clear launch-to-burst intervals. " +
    YOUTUBE_FALLBACK + " " +
    "For new packs with no known fuse_delay, propose 5 seconds and disclose the assumption. Find numbered descriptions for Quick Add first, then search for box photos pairing each number with its effects. " +
    "Never use demo order as shell numbers. Include each verified description, colors, effects, source and matching simulation3d from visual_schema. Omit unknowns, send only changes and preserve existing timings on unrelated edits. New packs start at zero stock.",
  piece_propose: "Add a cake, fountain, compound, single shot, comet, mine or generic piece at zero stock, or update a whole piece's 3D simulation and supported shot profile for review. " +
    "Find and watch the exact product video first. " + YOUTUBE_FALLBACK + " Ask for footage if you still cannot review a matching video. " +
    "Use visual_schema to match the observed shot sequence, timing, colors, motion, effects and finishes. " +
    "BYH derives colored shot timings from the same timeline for multishot items. Single shots use the 3D timeline directly. Use shell_pack_propose for numbered packs. Excludes fuse and DMX.",
  stock_propose: "Update the count and unit cost of items already in inventory, for review. Use it when the user shares an invoice or order confirmation, or corrects a count or cost.\n" +
    "Orders: send one receive line per product using the ORDERED quantity. BYH adds the items and averages the cost: (on hand × saved cost + new items × new cost) / all items. Never calculate this yourself.\n" +
    "Match: search with inventory_search and min_on_hand 0, retrying with fewer words. Match the name, maker, size and variant. Ask if several fit. " +
    "If a product isn't in inventory, propose it with piece_propose or shell_pack_propose, then send its stock after the user saves it.\n" +
    "Packing: work out whether each line is cases, boxes or single pieces from its unit, packing and price columns. " +
    "1/4 is 1 case of 4 items. 4/24 is 1 case of 4 boxes with 24 items each, 96 in all, which is typical for shells. BYH counts every shell. " +
    "Some suppliers write 4/1 for a case of 4 ordinary cakes. " +
    "A compound cake marked 3/1 or 1/3 is ONE item built from 3 sections, so count 1.\n" +
    "If a line is a case but its packing is missing or unclear, search the web for the exact product or item number. " +
    "Ask the user if you still can't tell case from piece or find the number per case. Never guess.\n" +
    "Don't submit the same order twice. Give the user the review link and list your matches, breakdowns, warnings and any lines you left out.",
  visual_schema: "Read the installed 3D catalog, Quick Add shell colors and effect tags, video transcription guidance, timing rules and example timeline before creating a simulation.",
  visual_preview: "Inspect a saved visual or compare your video-based effect with an existing item before proposing changes. Omit effect and description for the current preview. Nothing is saved.",
  visual_propose: "Propose visual-only edits to existing pieces, numbered shells, sections or blocks. Watch the exact product video and follow visual_schema to match timings and colors. " +
    YOUTUBE_FALLBACK + " " +
    "Use piece_propose for a new piece or to sync shot timings to the whole 3D timeline. Visual-only edits preserve stock and shot profiles.",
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

export function inventoryTool(db, name, args, client = "local", scopes) {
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
    enqueue(store, client, name, name === "visual_propose" ? input.changes :
      name === "stock_propose" ? input.changes.map(change => ({ ...change, document: input.document })) : [input]);
  if (!review || review.client !== client || (scopes && !permits(scopes, review.kind))) throw new Error("Review not found or expired.");
  return { ...reviewSummary(store, review), review_path: "/inventory-review/" + review.id };
}
