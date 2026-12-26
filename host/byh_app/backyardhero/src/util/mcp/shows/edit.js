// Edits to a saved show, proposed by an agent and approved in BYH.
//
// An agent sends short steps, never a rewritten show. They run in order on a
// parsed copy, so audio, lights, map positions and anything BYH doesn't touch
// stay as saved. The steps run again for review and inside the transaction
// that saves them, and must give the same result every time.
import { z } from "zod";
import { cueNumber, isControlItem } from "../../control.js";
import { isDmxEntry, deriveShowReceiversFromLegacy, SHOW_RECEIVER_CUE_OPTIONS } from "../../showReceivers.js";
import { computeInventoryUsage } from "../../showInventoryUsage.js";
import { rackFuseDistances } from "../../timelineShots.js";
import { withPlacementIds } from "../../showEdits.js";
import { readRack, rackFields } from "../../rackLayout.js";
import { parseShowConfig, SHOW_TYPE_MANUAL_SEQUENCE } from "../../showConfig.js";
import { parseMetadata } from "../../segments.js";
import { revision } from "../inventory/read.js";
import { capacity, cueSteps, freeCues, isLook, productsOf, refreshRackCues } from "./cues.js";
import { cellPattern, rackSteps, rackText } from "./racks.js";

const id = z.int().positive();
const text = max => z.string().trim().min(1).max(max);
const seconds = z.number().min(0).max(86400);
const zone = text(60);
const cell = z.string().regex(cellPattern);
const cells = z.array(cell).min(1).max(1000);
const span = z.tuple([z.int().min(0).max(99), z.int().min(0).max(99)]);
const rack = z.union([id, text(120)]).describe("rack_id, or the name of a rack, including one created earlier in this proposal.");

const where = z.strictObject({
  all: z.literal(true).optional().describe("Every cue in the show."),
  cue_ids: z.array(id).min(1).max(2000).optional(),
  item_id: id.optional().describe("Cues that fire this product, alone, in a rack or in a fused line."),
  shell_number: id.optional().describe("With item_id, only this shell of the pack."),
  segment_id: text(120).optional(),
  name: text(200).optional().describe("Exact cue name, ignoring case."),
  name_contains: text(200).optional(),
  types: z.array(text(40)).min(1).max(20).optional(),
  receivers: z.array(zone).min(1).max(100).optional(),
  from_s: seconds.optional(), to_s: seconds.optional(),
  unlinked: z.literal(true).optional().describe("Only cues with no inventory item."),
}).describe("Which cues. Conditions are combined.");
const include_locked = z.boolean().optional().describe("Also move cues the user locked. Ask first.");
const region = {
  rack,
  along: z.enum(["rows", "columns"]).optional().describe("Order to visit the area. Defaults to rows."),
  columns: span.optional().describe("First and last column, from 0."),
  rows: span.optional().describe("First and last row, from 0."),
  snake: z.boolean().optional().describe("Reverse every other row or column."),
};
const area = { ...region, cells: cells.optional().describe("Exact cells in order. Overrides along, columns and rows.") };
const grid = {
  columns: z.int().min(1).max(50), rows: z.int().min(1).max(50),
  x_spacing_in: z.number().min(0).max(120), y_spacing_in: z.number().min(0).max(120),
  sweep_x_deg: z.number().min(0).max(180), sweep_y_deg: z.number().min(0).max(180),
};
const optional = fields => Object.fromEntries(Object.entries(fields).map(([key, schema]) => [key, schema.optional()]));
const { columns, rows, ...spacing } = grid;
const leadIn = z.number().min(0).max(1200).describe("Inches of fuse before the first shell.");
const cueSlot = id.max(64).optional().describe("Cue number. Omit for the next free one.");
const step = (op, fields) => z.strictObject({ op: z.literal(op), ...fields });

const operation = z.discriminatedUnion("op", [
  step("replace_item", {
    from: z.strictObject({ item_id: id.optional(), shell_number: id.optional(), name: text(200).optional().describe("For cues with no inventory item.") }),
    to: z.strictObject({ item_id: id, shell_number: id.optional(), segment_id: text(120).optional(), direct: z.boolean().optional() }),
    where: where.optional().describe("Limit to some cues. Leave out to change the whole show, including shells in racks."),
    whole_piece_for_sections: z.boolean().optional().describe("Let cues that fired one section fire the whole new item."),
    keep_names: z.boolean().optional(),
  }),
  step("shift_cues", { where, by_s: z.number().min(-86400).max(86400).describe("Negative is earlier."), include_locked }),
  step("stretch_cues", { where, factor: z.number().min(0.01).max(100), anchor_s: seconds.optional().describe("Time that stays put. Defaults to the first cue."), include_locked }),
  step("update_cues", {
    where, include_locked,
    set: z.strictObject({
      start_s: seconds.optional(), receiver: zone.optional(), cue: id.max(64).optional(), name: text(200).optional(),
      extra_delay_s: z.number().min(0).max(3600).optional().describe("Fire this much earlier, on top of the item's own delays."),
      multiple: z.int().min(1).max(100).optional(), duration_s: z.number().positive().max(86400).optional(),
      launch_angle: z.number().min(-90).max(90).optional(), locked: z.boolean().optional(),
    }),
  }),
  step("assign_cues", { where, receiver: zone, first_cue: id.max(64).optional(), include_locked }),
  step("add_cues", {
    cues: z.array(z.strictObject({
      item_id: id.optional().describe("Omit for a generic cue with a name and duration_s."), start_s: seconds, receiver: zone, cue: cueSlot,
      name: text(200).optional(), duration_s: z.number().positive().max(86400).optional(), shell_number: id.optional(),
      segment_id: text(120).optional(), direct: z.boolean().optional().describe("Shell lit in its lift charge, with no fuse delay."),
      multiple: z.int().min(1).max(100).optional(), extra_delay_s: z.number().min(0).max(3600).optional(),
    })).min(1).max(1000),
  }),
  step("remove_cues", { where, include_locked }),
  step("swap_receiver", {
    from: zone, to: zone,
    mode: z.enum(["replace", "move", "exchange"]).optional()
      .describe("replace takes over the cues, place and label, and removes the old receiver. move leaves it in the show, empty. exchange trades the cues of two receivers. Defaults to replace."),
  }),
  step("set_receiver", {
    receiver: zone, cues: z.int().refine(n => SHOW_RECEIVER_CUE_OPTIONS.includes(n), "Use a multiple of 8 up to 64.").optional(),
    label: text(120).optional(), remove: z.literal(true).optional(),
  }),
  step("create_rack", { name: text(120), ...grid, ...optional(spacing) }),
  step("update_rack", { rack, name: text(120).optional(), ...optional(grid) }),
  step("remove_rack", { rack }),
  step("place_shells", {
    ...area,
    shells: z.array(z.strictObject({
      item_id: id, shell_number: id.optional().describe("Printed number. Omit for any shell of the pack."),
      direct: z.boolean().optional(), count: z.int().min(1).max(500).optional(),
    })).min(1).max(500).describe("Shells in the order to load them."),
    repeat: z.boolean().optional().describe("Repeat the list until the area is full."),
    replace: z.boolean().optional().describe("Swap shells already in those cells."),
  }),
  step("clear_cells", area),
  step("add_fuse_lines", {
    ...region, fuse_item_id: id, lead_in_in: leadIn.optional(),
    lines: z.array(cells.min(2)).min(1).max(200).optional().describe("Cells in burn order for each line. Omit to join every row or column in the area."),
  }),
  step("change_fuse_lines", {
    rack, cells: cells.optional().describe("Any cell on each line to change. Omit for every line."),
    fuse_item_id: id.optional(), lead_in_in: leadIn.optional(), remove: z.literal(true).optional(),
  }),
  step("add_rack_cues", {
    rack,
    cues: z.array(z.strictObject({
      cell: cell.describe("Any cell of a fuse line fires the whole line."), start_s: seconds.describe("When the first shell breaks."),
      receiver: zone, cue: cueSlot, name: text(200).optional(), extra_delay_s: z.number().min(0).max(3600).optional(),
    })).min(1).max(500),
  }),
]);

export const showEditSchema = z.strictObject({
  show_id: id,
  expected_revision: z.string().min(1).optional().describe("revision from show_edit_context."),
  summary: text(300).optional().describe("What the user asked for, shown at the top of the review."),
  operations: z.array(operation).min(1).max(200).describe("Steps in order. Each sees the result of the ones before it."),
});

export const showContextSchema = z.strictObject({
  show_id: id,
  limit: z.int().min(1).max(200).default(100), offset: z.int().min(0).default(0),
  receivers: z.array(zone).min(1).max(100).optional().describe("Only list cues on these receivers."),
  query: text(200).optional().describe("Only list cues whose name contains this."),
});

// ---- Reading ---------------------------------------------------------------

const list = value => Array.isArray(value) ? value : [];
const json = value => { try { return JSON.parse(value || "null"); } catch { return null; } };
const label = value => typeof value === "string" ? value.trim().slice(0, 160) : null;

function open(store, show_id) {
  const before = store.show(show_id);
  if (!before) throw new Error("Saved show not found. Try show_search again.");
  const saved = json(before.show.display_payload);
  if (!Array.isArray(saved)) throw new Error("This show has unreadable cue data. Open it in BYH first.");
  const cues = withPlacementIds(saved);
  const system = store.receivers();
  const labels = json(before.show.receiver_labels) || {};
  let receivers = list(json(before.show.show_receivers));
  if (!receivers.length) receivers = deriveShowReceiversFromLegacy({ items: cues, receiverLabels: labels, dbReceivers: system });
  const inventory = {};
  for (const row of store.list()) inventory[row.id] = row;
  return {
    before,
    state: {
      cues, receivers, labels, system, inventory, locations: json(before.show.receiver_locations) || {},
      racks: new Map(before.racks.map(row => [row.id, readRack(row)])),
      manual: parseShowConfig(before.show.show_config).showType === SHOW_TYPE_MANUAL_SEQUENCE,
      nextId: Math.max(0, ...cues.map(c => c.id)) + 1, warnings: [], lengths: new Map(),
    },
  };
}

const cueView = cue => ({
  cue_id: cue.id, name: label(cue.name), type: label(cue.type), start_s: Number(cue.startTime) || 0,
  fires_s: Math.round(((Number(cue.startTime) || 0) - (Number(cue.delay) || 0)) * 1000) / 1000,
  duration_s: Math.round((Number(cue.duration) || 0) * 1000) / 1000, receiver: label(String(cue.zone ?? "")), cue: cueNumber(cue),
  ...(cue.itemId != null && { item_id: cue.itemId }), ...(cue.shellNumber != null && { shell_number: cue.shellNumber }),
  ...(cue.segmentId != null && { segment_id: cue.segmentId }), ...(cue.multiple > 1 && { multiple: cue.multiple }),
  ...(cue.locked && { locked: true }),
  ...(cue.type === "RACK_SHELLS" && { rack_id: cue.rackId, cells: list(cue.rackCells) }),
  ...(!["RACK_SHELLS"].includes(cue.type) && cue.itemId == null && productsOf(cue).some(p => p.item_id != null) && { parts: productsOf(cue).slice(0, 24) }),
});

export function rackView(state, rack) {
  return {
    rack_id: rack.id, name: label(rack.name), columns: rack.x_rows, rows: rack.y_rows,
    x_spacing_in: rack.x_spacing, y_spacing_in: rack.y_spacing,
    cells: Object.entries(rack.cells).filter(([, c]) => c?.shellId != null).map(([key, c]) => ({
      cell: key, item_id: c.shellId, ...(c.shellNumber != null && { shell_number: c.shellNumber }), ...(c.direct && { direct: true }),
    })),
    fuse_lines: Object.values(rack.fuses).filter(f => Array.isArray(f?.cells)).map(f => {
      const wire = state.inventory[f.type];
      const inches = rackFuseDistances(f.cells, { x: rack.x_spacing, y: rack.y_spacing }).at(-1);
      return { fuse_item_id: Number(f.type) || null, fuse: label(wire?.name), lead_in_in: Number(f.leadIn) || 0, cells: f.cells,
        burn_s: Math.round(inches / 12 * (Number(wire?.burn_rate) || 0) * 100) / 100 };
    }),
  };
}

export function showContext(store, { show_id, limit, offset, receivers, query }) {
  const { before, state } = open(store, show_id);
  const found = state.cues.filter(c => (!receivers || receivers.includes(String(c.zone))) &&
    (!query || String(c.name ?? "").toLowerCase().includes(query.toLowerCase())))
    .sort((a, b) => (a.startTime - b.startTime) || a.id - b.id);
  return {
    show_id, name: label(before.show.name), revision: revision(before), archived: Boolean(before.show.archived_at),
    show_type: state.manual ? "manual_sequence" : "timeline", cue_count: state.cues.length,
    receivers: state.receivers.filter(Boolean).map(entry => isDmxEntry(entry) ? { receiver: entry.id, label: entry.label, lights_only: true } :
      { receiver: entry.id, label: entry.label, cues: capacity(entry), free_cues: freeCues(state, entry.id) }),
    racks: [...state.racks.values()].map(r => rackView(state, r)),
    fuses: Object.values(state.inventory).filter(i => i.type === "FUSE")
      .map(i => ({ fuse_item_id: i.id, name: label(i.name), burn_s_per_ft: Number(i.burn_rate) || null })),
    cues: found.slice(offset, offset + limit).map(cueView), matching_cues: found.length,
    next_offset: offset + limit < found.length ? offset + limit : null,
  };
}

// ---- Checking --------------------------------------------------------------

const outputs = cue => isControlItem(cue) || isLook(cue) ? null : `${cue.zone}:${cueNumber(cue)}`;

// Only problems this edit causes. A show may already hold some of its own.
function problems(state, original) {
  const errors = [];
  const old = new Map(original.map(c => [c.id, c]));
  const moved = cue => !old.has(cue.id) || outputs(old.get(cue.id)) !== outputs(cue);
  const entries = new Map(state.receivers.filter(Boolean).map(e => [String(e.id), e]));
  const slots = new Map(), shells = new Map();
  for (const cue of state.cues) {
    const key = outputs(cue);
    if (key) {
      const other = slots.get(key);
      if (other && (moved(cue) || moved(other))) errors.push(`Cues ${other.id} (${other.name}) and ${cue.id} (${cue.name}) both use ${cue.zone} cue ${cueNumber(cue)}.`);
      slots.set(key, cue);
    }
    if (moved(cue) || state.resized) {
      const entry = entries.get(String(cue.zone));
      if (key && !entry) errors.push(`Cue ${cue.id} (${cue.name}) uses ${cue.zone}, which is not in the show.`);
      else if (key && cueNumber(cue) > capacity(entry)) errors.push(`Cue ${cue.id} (${cue.name}) needs ${cue.zone} cue ${cueNumber(cue)}, but it has ${capacity(entry)}.`);
    }
    if (cue.type === "RACK_SHELLS") for (const c of list(cue.rackCells)) {
      const place = `${cue.rackId}:${c}`;
      const other = shells.get(place);
      if (other && (!old.has(cue.id) || !old.has(other.id))) errors.push(`Cues ${other.id} and ${cue.id} both fire cell ${c} of ${cue.rackName}.`);
      shells.set(place, cue);
    }
  }
  return [...new Set(errors)];
}

function usage(state, cues, racks) {
  const used = computeInventoryUsage(cues, state.inventory);
  const add = id => { if (state.inventory[id]?.type === "AERIAL_SHELL") used.set(String(id), (used.get(String(id)) || 0) + 1); };
  for (const cue of cues) {
    if (cue.type === "RACK_SHELLS") continue; // Counted on the rack.
    for (const p of productsOf(cue)) for (let i = 0; i < (cue.multiple || 1); i++) add(p.item_id);
  }
  for (const r of racks) for (const c of Object.values(r.cells)) add(c?.shellId);
  return used;
}

function notes(state, original, before) {
  const { warnings } = state;
  const was = usage(state, original, before);
  for (const [key, n] of usage(state, state.cues, state.racks.values())) {
    const item = state.inventory[key];
    const have = Math.max(0, Math.trunc(Number(item.available_ct) || 0));
    if (n > have && n > (was.get(key) || 0)) warnings.push(`This show would use ${n} of ${item.name}, but you have ${have} on hand.`);
  }
  const lengths = [...state.lengths].filter(([id]) => state.cues.some(c => c.id === id));
  if (lengths.length) {
    const longer = lengths.filter(([, d]) => d > 0).length;
    const parts = [[longer, "longer"], [lengths.length - longer, "shorter"]].filter(([n]) => n)
      .map(([n, word]) => `${word} on ${n} ${n === 1 ? "cue" : "cues"}`);
    warnings.push(`The new item runs ${parts.join(" and ")}.`);
  }
  const old = new Map(original.map(c => [c.id, c]));
  if (!state.manual) {
    const early = state.cues.filter(c => c.startTime - (Number(c.delay) || 0) < 0 && !(old.get(c.id)?.startTime - (Number(old.get(c.id)?.delay) || 0) < 0));
    if (early.length) warnings.push(`${early.length} ${early.length === 1 ? "cue has" : "cues have"} to fire before the show starts: ${early.slice(0, 5).map(c => c.name).join(", ")}.`);
  }
}

export function proposeShowEdit(store, { show_id, operations, summary }) {
  const { before, state } = open(store, show_id);
  const original = state.cues;
  const racksBefore = [...state.racks.values()].map(r => structuredClone(r));
  const texts = new Map(racksBefore.map(r => [r.id, rackText(r)]));
  const steps = operations.map(({ op, ...args }, i) => {
    try {
      if (op === "set_receiver") state.resized = true;
      return (cueSteps[op] ?? rackSteps[op])(state, args);
    } catch (error) {
      throw new Error(`Step ${i + 1} (${op}): ${error.message}`);
    }
  });
  const changedRacks = new Set([...state.racks.values()].filter(r => texts.get(r.id) !== rackText(r)).map(r => r.id));
  refreshRackCues(state, changedRacks);
  const errors = problems(state, original);
  if (errors.length) throw new Error(errors.slice(0, 20).join(" ") + (errors.length > 20 ? ` And ${errors.length - 20} more.` : ""));
  notes(state, original, racksBefore);
  if (before.show.archived_at) state.warnings.push("This show is archived.");

  const old = new Map(original.map(c => [c.id, c]));
  const now = new Map(state.cues.map(c => [c.id, c]));
  const cueChanges = [
    ...original.filter(c => !now.has(c.id)).map(c => ({ before: cueView(c), after: null })),
    ...state.cues.filter(c => JSON.stringify(c) !== JSON.stringify(old.get(c.id)))
      .map(c => ({ before: old.has(c.id) ? cueView(old.get(c.id)) : null, after: cueView(c) })),
  ].sort((a, b) => (a.after ?? a.before).start_s - (b.after ?? b.before).start_s);
  const rackChanges = [
    ...racksBefore.filter(r => !state.racks.has(r.id)).map(r => ({ before: rackView(state, r), after: null })),
    ...[...state.racks.values()].filter(r => changedRacks.has(r.id)).map(r => {
      const prior = racksBefore.find(b => b.id === r.id);
      return { before: prior ? rackView(state, prior) : null, after: rackView(state, r) };
    }),
  ];
  const receivers = JSON.stringify(state.receivers);
  const receiverChanged = receivers !== JSON.stringify(list(json(before.show.show_receivers)));
  if (!cueChanges.length && !rackChanges.length && !receiverChanged) throw new Error("These steps change nothing in the show.");
  // A rack review names and colors the shells it shows.
  const shells = {};
  for (const { before: a, after: b } of rackChanges) for (const c of [...(a?.cells ?? []), ...(b?.cells ?? [])]) {
    const item = state.inventory[c.item_id];
    const number = c.shell_number ?? null;
    const row = list(parseMetadata(item?.metadata).pack_shell_data?.shells).find(s => s?.number === number);
    shells[`${c.item_id}:${number}`] ??= { name: label(item?.name) ?? `Item ${c.item_id}`, number,
      description: label(row?.description), colors: list(row?.colors).filter(x => /^#[0-9a-f]{6}$/i.test(x)).slice(0, 6) };
  }

  const after = {
    name: before.show.name, cues: state.cues, receivers: state.receivers, locations: state.locations, labels: state.labels,
    racks: [...state.racks.values()].filter(r => changedRacks.has(r.id)).map(r => ({ id: r.id, ...rackFields(r) })),
    removed_racks: racksBefore.filter(r => !state.racks.has(r.id)).map(r => r.id),
  };
  return {
    before, after, warnings: state.warnings, blockers: [], profile_base: revision(after),
    show_edit: { show_id, summary, steps, cues_before: original.length, cues_after: state.cues.length,
      cue_changes: cueChanges, rack_changes: rackChanges, shells },
  };
}

// The agent gets enough to describe the change. The review page has it all.
export function editSummary({ cue_changes, rack_changes, shells, ...rest }) {
  const count = (rows, test) => rows.filter(test).length;
  const tally = rows => ({ added: count(rows, r => !r.before), removed: count(rows, r => !r.after), changed: count(rows, r => r.before && r.after) });
  return { ...rest, cues: tally(cue_changes), racks: tally(rack_changes), sample_changes: cue_changes.slice(0, 20) };
}
