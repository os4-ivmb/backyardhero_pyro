// Rack steps of a show edit. Same grid, fuse and direct-fire rules as
// RackGrid and RackResizeModal, without a screen. Racks here are parsed copies.
import { rackTiming } from "../../showInventoryTiming.js";
import { shellEntries } from "../../simulation/effects.js";

export const cellPattern = /^(0|[1-9]\d?)_(0|[1-9]\d?)$/;
const position = key => key.split("_").map(Number);
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

export function findRack(state, ref) {
  const racks = [...state.racks.values()];
  const found = typeof ref === "number" ? racks.filter(r => r.id === ref) : racks.filter(r => same(r.name, ref));
  if (!found.length) throw new Error(`there is no rack ${typeof ref === "number" ? "#" + ref : `"${ref}"`} in this show.`);
  if (found.length > 1) throw new Error(`${found.length} racks are named "${ref}". Use the rack_id.`);
  return found[0];
}

function inBounds(rack, key) {
  const [x, y] = position(key);
  return x < rack.x_rows && y < rack.y_rows;
}

function checkCells(rack, cells) {
  const outside = cells.filter(key => !inBounds(rack, key));
  if (outside.length) throw new Error(`${rack.name} is ${rack.x_rows} × ${rack.y_rows}, so it has no cell ${outside.slice(0, 5).join(", ")}.`);
  if (new Set(cells).size !== cells.length) throw new Error("a cell is listed twice.");
  return cells;
}

const range = ([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// Rows or columns of the chosen region, each as an ordered run of cells.
export function runs(rack, { along = "rows", columns, rows, snake = false } = {}) {
  const xs = range(columns ?? [0, rack.x_rows - 1]);
  const ys = range(rows ?? [0, rack.y_rows - 1]);
  if (!xs.length || !ys.length) throw new Error("put the lower number first in a column or row range.");
  const lines = along === "rows" ? ys.map(y => xs.map(x => `${x}_${y}`)) : xs.map(x => ys.map(y => `${x}_${y}`));
  if (snake) lines.forEach((line, i) => { if (i % 2) line.reverse(); });
  checkCells(rack, lines.flat());
  return lines;
}

const selectCells = (rack, op) => op.cells ? checkCells(rack, op.cells) : runs(rack, op).flat();

export const shellNumberLabel = (item, number) => number != null ? `${item.name} #${number}` : item.name;

export function shellItem(state, { item_id, shell_number }) {
  const item = state.inventory[item_id];
  if (item?.type !== "AERIAL_SHELL") throw new Error(item ? `${item.name} is not an aerial shell.` : `there is no inventory item ${item_id}.`);
  if (shell_number != null && !shellEntries(item).some(s => Number(s.number) === shell_number)) {
    throw new Error(`${item.name} has no shell #${shell_number}.`);
  }
  return item;
}

export function fuseItem(state, id) {
  const item = state.inventory[id];
  if (item?.type !== "FUSE") throw new Error(item ? `${item.name} is not a fuse.` : `there is no inventory item ${id}.`);
  return item;
}

function dropLine(rack, id) {
  for (const key of rack.fuses[id].cells) if (rack.cells[key]?.fuseId === id) rack.cells[key].fuseId = null;
  delete rack.fuses[id];
}

// Lines are named from what the rack already holds, so rebuilding a queued
// proposal for review gives the same ids.
function nextLine(rack) {
  let n = 1;
  while (rack.fuses[`fuse_a${n}`]) n++;
  return `fuse_a${n}`;
}

const uniqueName = (state, name, except) => {
  if ([...state.racks.values()].some(r => r !== except && same(r.name, name))) throw new Error(`a rack named "${name}" is already in this show.`);
};

export const rackSteps = {
  create_rack(state, { name, columns, rows, x_spacing_in = 2.75, y_spacing_in = 2.75, sweep_x_deg = 0, sweep_y_deg = 0 }) {
    uniqueName(state, name);
    // Negative until it is saved and SQLite assigns the real id.
    const id = -1 - [...state.racks.keys()].filter(k => k < 0).length;
    state.racks.set(id, { id, name, x_rows: columns, y_rows: rows, x_spacing: x_spacing_in, y_spacing: y_spacing_in,
      cells: {}, fuses: {}, sweep: { x: sweep_x_deg, y: sweep_y_deg } });
    return `Create rack ${name}, ${columns} × ${rows}, ${x_spacing_in} × ${y_spacing_in} in apart`;
  },

  update_rack(state, op) {
    const rack = findRack(state, op.rack);
    const label = rack.name;
    if (op.name) { uniqueName(state, op.name, rack); rack.name = op.name; }
    rack.x_rows = op.columns ?? rack.x_rows;
    rack.y_rows = op.rows ?? rack.y_rows;
    rack.x_spacing = op.x_spacing_in ?? rack.x_spacing;
    rack.y_spacing = op.y_spacing_in ?? rack.y_spacing;
    rack.sweep = { x: op.sweep_x_deg ?? rack.sweep.x, y: op.sweep_y_deg ?? rack.sweep.y };
    const lost = Object.keys(rack.cells).filter(key => !inBounds(rack, key));
    if (lost.some(key => rack.cells[key].shellId != null || rack.cells[key].fuseId)) {
      throw new Error(`cells ${lost.slice(0, 5).join(", ")} would be cut off. Clear them first.`);
    }
    for (const key of lost) delete rack.cells[key];
    return `Change rack ${label}`;
  },

  remove_rack(state, op) {
    const rack = findRack(state, op.rack);
    const cues = state.cues.filter(c => c.type === "RACK_SHELLS" && String(c.rackId) === String(rack.id));
    if (cues.length) throw new Error(`${cues.length} ${cues.length === 1 ? "cue fires" : "cues fire"} from ${rack.name}. Remove those cues first.`);
    state.racks.delete(rack.id);
    return `Remove rack ${rack.name}`;
  },

  place_shells(state, op) {
    const rack = findRack(state, op.rack);
    const cells = selectCells(rack, op);
    const shells = op.shells.flatMap(({ count = 1, ...shell }) => {
      shellItem(state, shell);
      return Array(count).fill(shell);
    });
    if (shells.length > cells.length) throw new Error(`${shells.length} shells do not fit in ${cells.length} cells.`);
    const used = op.repeat ? cells : cells.slice(0, shells.length);
    const taken = used.filter(key => rack.cells[key]?.shellId != null);
    if (taken.length && !op.replace) throw new Error(`cells ${taken.slice(0, 5).join(", ")} already hold shells. Set replace to swap them.`);
    used.forEach((key, i) => {
      const { item_id, shell_number, direct } = shells[i % shells.length];
      const fuseId = rack.cells[key]?.fuseId ?? null;
      if (direct && fuseId) throw new Error(`cell ${key} is on a fuse line, so it can't be direct.`);
      rack.cells[key] = { shellId: item_id, shellNumber: shell_number ?? null, fuseId, ...(direct && { direct: true }) };
    });
    return `Load ${used.length} ${used.length === 1 ? "shell" : "shells"} in ${rack.name}`;
  },

  clear_cells(state, op) {
    const rack = findRack(state, op.rack);
    const cells = selectCells(rack, op).filter(key => rack.cells[key]);
    const lines = new Set(cells.map(key => rack.cells[key].fuseId).filter(id => rack.fuses[id]));
    for (const id of lines) dropLine(rack, id);
    for (const key of cells) delete rack.cells[key];
    return `Empty ${cells.length} cells in ${rack.name}` + (lines.size ? ` and remove ${lines.size} fuse ${lines.size === 1 ? "line" : "lines"}` : "");
  },

  add_fuse_lines(state, op) {
    const rack = findRack(state, op.rack);
    const fuse = fuseItem(state, op.fuse_item_id);
    const lines = op.lines ?? runs(rack, op).map(line => line.filter(key => rack.cells[key]?.shellId != null)).filter(line => line.length > 1);
    if (!lines.length) throw new Error("no row or column in that area has two shells to join.");
    for (const line of lines) {
      checkCells(rack, line);
      for (const key of line) {
        const cell = rack.cells[key];
        if (cell?.shellId == null) throw new Error(`cell ${key} is empty. Load its shell first.`);
        if (cell.direct) throw new Error(`cell ${key} is direct-fired and can't be fused.`);
        if (cell.fuseId) throw new Error(`cell ${key} is already on a fuse line.`);
      }
      const id = nextLine(rack);
      rack.fuses[id] = { type: String(fuse.id), leadIn: op.lead_in_in ?? 1, cells: [...line] };
      for (const key of line) rack.cells[key].fuseId = id;
    }
    return `Add ${lines.length} ${fuse.name} ${lines.length === 1 ? "line" : "lines"} in ${rack.name}`;
  },

  change_fuse_lines(state, op) {
    const rack = findRack(state, op.rack);
    const ids = lineIds(rack, op.cells);
    if (op.remove) {
      for (const id of ids) dropLine(rack, id);
      return `Remove ${ids.length} fuse ${ids.length === 1 ? "line" : "lines"} in ${rack.name}`;
    }
    if (op.fuse_item_id == null && op.lead_in_in == null) throw new Error("give fuse_item_id, lead_in_in or remove.");
    const fuse = op.fuse_item_id == null ? null : fuseItem(state, op.fuse_item_id);
    for (const id of ids) {
      rack.fuses[id] = { ...rack.fuses[id], ...(fuse && { type: String(fuse.id) }), ...(op.lead_in_in != null && { leadIn: op.lead_in_in }) };
    }
    return `Change ${ids.length} fuse ${ids.length === 1 ? "line" : "lines"} in ${rack.name}`;
  },
};

function lineIds(rack, cells) {
  if (!cells) {
    const all = Object.keys(rack.fuses);
    if (!all.length) throw new Error(`${rack.name} has no fuse lines.`);
    return all;
  }
  checkCells(rack, cells);
  return [...new Set(cells.map(key => {
    const id = rack.cells[key]?.fuseId;
    if (!rack.fuses[id]) throw new Error(`cell ${key} is not on a fuse line.`);
    return id;
  }))];
}

// The cue's copy of what it fires, as RackShellsSelector stores it.
export function fireable(rack, key) {
  const cell = rack.cells[key];
  if (cell?.shellId == null) throw new Error(`cell ${key} in ${rack.name} has no shell.`);
  if (!cell.fuseId) return { type: "single", cells: [key], cellData: { ...cell } };
  const fuse = rack.fuses[cell.fuseId];
  if (!fuse) throw new Error(`cell ${key} in ${rack.name} names a missing fuse line.`);
  const empty = fuse.cells.filter(k => rack.cells[k]?.shellId == null);
  if (empty.length) throw new Error(`the fuse line through ${key} has no shell in ${empty.join(", ")}.`);
  return { type: "fused", fuseId: cell.fuseId, fuse: { ...fuse, cells: [...fuse.cells] }, cells: [...fuse.cells],
    cellData: fuse.cells.map(k => ({ ...rack.cells[k] })) };
}

export function rackCueFields(state, rack, item) {
  const fields = { rackId: rack.id, rackName: rack.name, rackCells: item.cells,
    rackSpacing: { x: rack.x_spacing, y: rack.y_spacing }, fireableItem: item };
  const timing = rackTiming(fields, state.inventory);
  if (!timing) throw new Error(`BYH can't time cell ${item.cells[0]} in ${rack.name}. Check its fuse and shell.`);
  return { fields, timing };
}

export const rackText = rack => JSON.stringify([rack.name, rack.x_rows, rack.y_rows, rack.x_spacing, rack.y_spacing,
  rack.sweep, Object.entries(rack.cells).sort(), Object.entries(rack.fuses).sort()]);
