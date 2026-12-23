// A show draft submitted by the local agent helper: the stock and slot check,
// and the conversion the import flow already knows how to review and save.
import { BaseShowConverter } from "../showImport/BaseShowConverter.js";
import { computeInventoryUsage } from "../showInventoryUsage.js";
import { shellEntries } from "../simulation/effects.js";
import { isSingleShot } from "../singleShot.js";
import { cueReceivers, onHand } from "./library.js";

export const AGENT_SOURCE = "agent";

// Most shells have no saved duration. The builder shows them at this length
// (DEFAULT_AERIAL_SHELL_DURATION_SEC in ShowBuilder.jsx).
const SHELL_SECONDS = 1;
const hasShellLength = (type) => type === "AERIAL_SHELL" || isSingleShot(type);

// Returns { ok, errors, summary, resolutions }, where resolutions maps each
// receiver named in the draft to a real one, or "" for the user to map. Every problem is reported at once, so the
// agent can fix them in a single pass.
export function checkDraft(draft, { inventory, receivers }) {
  const errors = [];
  const inventoryById = Object.fromEntries(inventory.map((it) => [it.id, it]));

  const known = new Map(cueReceivers(receivers).map((r) => [r.receiver, r]));
  const definitions = Object.fromEntries([...known.values()].map((r) => [r.receiver, { label: r.label }]));
  const planned = new Map((draft.receivers || []).map((r) => [r.receiver, r.cues]));
  const capacity = new Map(); // receiver as written in the draft -> { id, cues }
  const claimed = new Map(); // real receiver -> name in the draft
  for (const key of new Set([...planned.keys(), ...draft.cues.map((c) => c.receiver)])) {
    const id = BaseShowConverter.matchReceiverId(key, definitions);
    if (id && claimed.has(id)) {
      errors.push({
        code: "DUPLICATE_RECEIVER", receiver: key,
        message: `"${key}" and "${claimed.get(id)}" are both receiver ${id}. Use one name.`,
      });
    }
    if (id) claimed.set(id, key);
    const cues = id ? known.get(id).cues : planned.get(key);
    if (cues) capacity.set(key, { id, cues });
    else {
      errors.push({
        code: "UNKNOWN_RECEIVER", receiver: key,
        message: `"${key}" is not an available receiver. Use one from planning_context, or list it in receivers with its cue count.`,
      });
    }
  }

  const slots = new Map();
  draft.cues.forEach((cue, index) => {
    const item = inventoryById[cue.item_id];
    if (!item || item.type === "FUSE") {
      errors.push({
        code: "UNKNOWN_ITEM", cue_index: index, item_id: cue.item_id,
        message: item ? `${item.name} is fuse, which cannot be a cue.` : `There is no inventory item ${cue.item_id}.`,
      });
    } else if (cue.shell_number != null && !shellEntries(item).some((s) => Number(s.number) === cue.shell_number)) {
      errors.push({
        code: "UNKNOWN_SHELL", cue_index: index, item_id: cue.item_id,
        message: `${item.name} has no shell #${cue.shell_number}.`,
      });
    }
    const receiver = capacity.get(cue.receiver);
    if (receiver && cue.cue > receiver.cues) {
      errors.push({
        code: "CUE_OUT_OF_RANGE", cue_index: index, receiver: cue.receiver, cue: cue.cue,
        message: `${cue.receiver} has ${receiver.cues} cues.`,
      });
    }
    const slot = JSON.stringify([cue.receiver, cue.cue]);
    if (slots.has(slot)) {
      errors.push({
        code: "SLOT_CONFLICT", cue_index: index, receiver: cue.receiver, cue: cue.cue,
        message: `${cue.receiver}:${cue.cue} is already used by entry ${slots.get(slot)}.`,
      });
    } else slots.set(slot, index);
  });

  // The same count the app uses when it archives a show.
  const usage = computeInventoryUsage(
    draft.cues.map((c) => ({ type: inventoryById[c.item_id]?.type, itemId: c.item_id, multiple: c.multiple })),
    inventoryById,
  );
  const stock = [];
  for (const [id, used] of usage) {
    const item = inventoryById[id];
    const available = onHand(item);
    stock.push({ item_id: item.id, name: item.name, used, on_hand: available });
    if (used > available) {
      errors.push({
        code: "STOCK_SHORT", item_id: item.id, needed: used, on_hand: available, short_by: used - available,
        cue_indexes: draft.cues.flatMap((c, i) => (String(c.item_id) === id ? [i] : [])),
        message: `${item.name} needs ${used}, but ${available} ${available === 1 ? "is" : "are"} on hand.`,
      });
    }
  }

  let knownCost = 0;
  let unpricedCues = 0;
  for (const cue of draft.cues) {
    const cost = inventoryById[cue.item_id]?.unit_cost;
    if (cost == null || cost === "") unpricedCues += 1;
    else knownCost += Number(cost) * (cue.multiple || 1);
  }

  return {
    ok: errors.length === 0,
    errors,
    resolutions: Object.fromEntries([...capacity].map(([key, r]) => [key, r.id || ""])),
    summary: {
      cues: draft.cues.length,
      cue_slots_used: slots.size,
      cue_slots_available: [...capacity.values()].reduce((n, r) => n + r.cues, 0),
      receivers: capacity.size,
      receivers_to_map: [...capacity].filter(([, r]) => !r.id).map(([key]) => key),
      known_cost: Math.round(knownCost * 100) / 100,
      unpriced_cues: unpricedCues,
      stock,
    },
  };
}

// The import flow's canonical conversion (see BaseShowConverter). Cues carry
// their inventory id, so nothing has to be matched by name.
export function draftToConversion(draft, inventoryById) {
  const cues = draft.cues.map((c) => {
    const item = inventoryById?.[c.item_id];
    const name = item?.name || "Imported cue";
    return {
      startTime: c.start_s,
      duration: Number(item?.duration) || (hasShellLength(item?.type) ? SHELL_SECONDS : 0),
      target: c.cue,
      label: c.label || (c.shell_number != null ? `${name} #${c.shell_number}` : name),
      receiverKey: c.receiver,
      itemId: c.item_id,
      ...(c.multiple > 1 ? { multiple: c.multiple } : {}),
      ...(c.shell_number != null ? { shellNumber: c.shell_number } : {}),
    };
  });
  const receivers = new Map();
  for (const cue of cues) {
    if (!receivers.has(cue.receiverKey)) receivers.set(cue.receiverKey, []);
    receivers.get(cue.receiverKey).push({ target: cue.target, label: cue.label });
  }
  return {
    sourceId: AGENT_SOURCE,
    typeId: AGENT_SOURCE,
    suggestedName: draft.name,
    cues,
    receivers: [...receivers].map(([key, items]) => {
      const maxTarget = Math.max(...items.map((it) => it.target));
      return {
        key, maxTarget, neededCues: BaseShowConverter.ceilCues(maxTarget),
        items: items.sort((a, b) => a.target - b.target),
      };
    }).sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true })),
  };
}
