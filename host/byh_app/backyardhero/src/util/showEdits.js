import { cueNumber } from "./control.js";

// A placement id identifies one item in the show. Inventory ids, names and
// even receiver/cue pairs can be shared. Keep gaps left by earlier deletes
// so a reload doesn't change which placement an undo snapshot refers to.
export function withPlacementIds(items) {
  const ids = new Set(items.map((item) => item.id));
  if (ids.size === items.length && items.every((item) => Number.isSafeInteger(item.id) && item.id > 0)) {
    return items;
  }
  return items.map((item, i) => ({ ...item, id: i + 1 }));
}

export const cellKey = (zone, cue) => `${zone}:${cue}`;

// Control actions can reuse an output at different times or in different
// steps. Include every placement, including overlaps in imported shows.
export function indexCueItems(items, stepNumbers) {
  const cells = new Map();
  const position = (item) => stepNumbers
    ? stepNumbers.get(String(item.stepId)) ?? Infinity
    : Number(item.startTime) || 0;
  for (const item of items) {
    const cue = cueNumber(item);
    if (cue == null) continue;
    const key = cellKey(item.zone, cue);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(item);
  }
  for (const list of cells.values()) {
    if (list.length > 1) list.sort((a, b) => position(a) - position(b));
  }
  return cells;
}

export function removeShowReceiver(items, showReceivers, id) {
  return {
    items: items.filter((item) => item.zone !== id),
    showReceivers: showReceivers.filter((entry) => entry?.id !== id),
  };
}

// Receiver edits and their item changes are one history step, even when a
// receiver is empty. Most timeline edits don't change the array reference.
export function describeReceiverChange(before, after) {
  if (before === after || JSON.stringify(before) === JSON.stringify(after)) return null;
  const removed = before.find((e) => e && !after.some((n) => n?.id === e.id));
  const added = after.find((e) => e && !before.some((p) => p?.id === e.id));
  if (removed && added) return `Replaced ${removed.id} with ${added.id}`;
  if (removed) return `Removed ${removed.id} from show`;
  if (added) return `Added ${added.id} to show`;
  return "Edited show receivers";
}
