// Arguments the agent helper may send. The tool descriptions the agent reads
// are in protocol.mjs. tests/agent.test.mjs checks them against these schemas.
import { z } from "zod";
import { inventorySchemas } from "../mcp/inventory/index.js";
import { COLOR_NAMES } from "./library.js";
import { SHOW_RECEIVER_MAX_CUES } from "../showReceivers.js";

const itemId = z.number().int().positive();
const text = (max) => z.string().trim().min(1).max(max);

export const schemas = {
  planning_context: z.strictObject({}),
  inventory_search: z.strictObject({
    query: z.string().max(200).optional(),
    types: z.array(text(40)).min(1).max(20).optional(),
    duration_s: z.tuple([z.number().min(0), z.number().min(0)])
      .refine(([min, max]) => min <= max, "Put the shorter duration first.").optional(),
    min_on_hand: z.number().int().min(0).default(1),
    colors: z.array(z.enum(COLOR_NAMES)).min(1).optional(),
    max_unit_cost: z.number().min(0).optional(),
    has_timing: z.boolean().optional(),
    missing_visual: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  }),
  inventory_details: z.strictObject({
    item_ids: z.array(itemId).min(1).max(25),
  }),
  show_search: z.strictObject({
    query: z.string().trim().max(200).optional(),
    archived: z.boolean().optional(),
    limit: z.number().int().min(1).max(25).default(10),
    offset: z.number().int().min(0).default(0),
  }),
  show_details: z.strictObject({
    show_id: z.number().int().positive(),
    limit: z.number().int().min(1).max(100).default(30),
    offset: z.number().int().min(0).default(0),
  }),
  draft_submit: z.strictObject({
    name: text(120),
    track: z.strictObject({ name: text(300), duration_s: z.number().positive().max(86400).optional() }).optional(),
    notes: z.string().trim().max(4000).optional(),
    receivers: z.array(z.strictObject({
      receiver: text(60), cues: z.number().int().min(1).max(SHOW_RECEIVER_MAX_CUES),
    })).max(100).optional(),
    cues: z.array(z.strictObject({
      item_id: itemId,
      start_s: z.number().min(0).max(86400),
      receiver: text(60),
      cue: z.number().int().min(1).max(SHOW_RECEIVER_MAX_CUES),
      label: text(120).optional(),
      multiple: z.number().int().min(1).max(100).optional(),
      shell_number: z.number().int().min(1).optional(),
    })).min(1).max(2000),
  }),
  ...inventorySchemas,
};

export function parseArguments(tool, args) {
  const result = schemas[tool].safeParse(args ?? {});
  if (result.success) return { data: result.data };
  return {
    errors: result.error.issues.slice(0, 50).map((issue) => ({
      code: "INVALID_ARGUMENT", path: issue.path.join("."), message: issue.message,
    })),
  };
}
