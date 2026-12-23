// The screen, paper checklist and phone export share this projection of the
// staged show. It contains only display data. No progress is written to cues.
import { cueItems, dmxEntries, fixtureSpanText, kindLabel, sortedFixtures, typeName } from "./dmx.js";
import { controlItems, cueNumber, isControlItem } from "./control.js";
import { getTypeLabel } from "../constants.js";
import { cueSegmentNotation, isSectionCue, parseMetadata, slicedPieceCounts, sliceNote, toInventoryById } from "./segments.js";
import { groupItemsIntoSteps, isManualSequenceShow, showConfigOf } from "./showConfig.js";
import { buildShowReceiverCueMap } from "./showReceivers.js";

const palette = ["#73baff", "#f5b85f", "#c4a2ff", "#4cd6c2", "#fb91ad", "#b2d873"];
const list = value => Array.isArray(value) ? value.filter(Boolean) : [];
const qty = item => Number.isFinite(+item.multiple) ? Math.max(1, Math.floor(+item.multiple)) : 1;
const sorted = rows => [...rows].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
const join = parts => parts.filter(Boolean).join(" · ");
const validColor = color => /^#[a-f\d]{6}$/i.test(color) ? color : null;
export const totalUnits = rows => rows.reduce((sum, row) => sum + row.qty, 0);
export const shellLabel = n => n == null ? "Any" : "#" + n;
export const address = link => link.zone ? link.zone + ":" + link.target : "Unassigned";

export function position(key) {
  const [x, y] = key.split("_").map(Number);
  let column = "";
  for (let i = x + 1; i > 0; i = Math.floor((i - 1) / 26)) {
    column = String.fromCharCode(65 + (i - 1) % 26) + column;
  }
  return column + (y + 1);
}

export function loadoutItems(show) {
  const items = list(show.items);
  return isManualSequenceShow(show)
    ? groupItemsIntoSteps(showConfigOf(show).steps, items).flatMap(step => step.items)
    : items;
}

function binding(item) {
  if (item.zone == null || !String(item.zone).trim() || item.zone === "null" || cueNumber(item) === null) return {};
  return { zone: String(item.zone), target: cueNumber(item) };
}

// Retain the existing rack report's length convention (lead-in, grid spacing
// along the run, and the existing one-inch allowance).
function fuseLength(rack, fuse, path) {
  let length = Number(fuse.leadIn || 0) + 1;
  for (let i = 1; i < path.length; i++) {
    const [a, b] = path[i - 1].split("_").map(Number);
    const [x, y] = path[i].split("_").map(Number);
    length += Math.abs(x - a) * rack.x_spacing + Math.abs(y - b) * rack.y_spacing;
  }
  return Number.isFinite(length) ? length.toFixed(2) + " in" : "";
}

function rackPlans(items, racks, inv, addShell, addProduct, details, warnings) {
  const byRack = new Map(racks.map(r => [String(r.id), { ...r, cues: [] }]));
  for (const item of items) {
    if (item.type !== "RACK_SHELLS") continue;
    const id = String(item.rackId);
    if (!byRack.has(id)) {
      const name = item.rackName || "Rack " + id;
      warnings.add(name + " is missing. Only the saved cue positions are available.");
      byRack.set(id, { id, name, cues: [], x_spacing: item.rackSpacing?.x, y_spacing: item.rackSpacing?.y });
    }
    byRack.get(id).cues.push(item);
  }
  return [...byRack.values()].map(rack => {
    const id = String(rack.id);
    const name = rack.name || "Rack " + id;
    const cells = new Map(), links = new Map();
    let cols = Number(rack.x_rows) || 1, rows = Number(rack.y_rows) || 1;
    for (const cue of rack.cues) {
      const saved = cue.fireableItem || {};
      const path = list(cue.rackCells?.length ? cue.rackCells : saved.cells);
      const snapshots = Array.isArray(saved.cellData) ? saved.cellData : [saved.cellData];
      const positions = [];
      if (!path.length) {
        warnings.add(name + " has a cue without rack coordinates. Check the rack in the editor.");
        for (const cell of snapshots) if (cell?.shellId != null) addShell(cell.shellId, cell.shellNumber);
      }
      path.forEach((pos, index) => {
        if (!/^\d+_\d+$/.test(pos)) {
          warnings.add(name + " contains an invalid rack coordinate.");
          return;
        }
        const [x, y] = pos.split("_").map(Number);
        if (x >= 256 || y >= 256 || x >= rack.x_rows || y >= rack.y_rows) {
          warnings.add(name + " has a cue outside the grid. Check the rack in the editor.");
          return;
        }
        cols = Math.max(cols, x + 1);
        rows = Math.max(rows, y + 1);
        const cell = rack.cells?.[pos] || snapshots[index];
        if (!cell?.shellId) {
          warnings.add(name + " " + position(pos) + " has no shell information.");
          return;
        }
        if (rack.cells && !rack.cells[pos]) warnings.add(name + " " + position(pos) + " uses saved cue data. Check the rack in the editor.");
        positions.push(pos);
        if (cells.has(pos)) return;
        const { kit, number } = addShell(cell.shellId, cell.shellNumber);
        cells.set(pos, { pos, kit, number, direct: !!cell.direct });
      });
      if (!positions.length) continue;
      const fuseId = saved.fuseId ?? rack.cells?.[positions[0]]?.fuseId;
      const current = rack.fuses?.[fuseId] ?? Object.values(rack.fuses || {}).find(f => f.cells?.includes(positions[0]));
      const fuse = current || saved.fuse;
      if (fuse?.cells && fuse.cells.join() !== positions.join()) {
        warnings.add(name + " has a changed fuse path. Check it against the saved cues.");
      }
      const dest = binding(cue);
      if (current?.cells?.length === positions.length && current.cells.every(k => positions.includes(k))) {
        positions.splice(0, positions.length, ...current.cells);
      }
      const key = JSON.stringify([positions, dest.zone, dest.target]);
      if (!links.has(key)) {
        const material = inv[fuse?.type];
        const title = fuse ? material?.name || "Fuse " + (fuse.type ?? "") : cells.get(positions[0]).direct ? "Direct" : "Single shell";
        if (fuse) addProduct("fuse:" + fuse.type, title, "Rack fuse runs", 1, fuse.type);
        const length = fuse ? fuseLength(rack, fuse, positions) : "";
        const color = fuse ? validColor(material?.color) || palette[links.size % palette.length] : null;
        links.set(key, { title, length, color, positions, ...dest });
      }
      const link = links.get(key);
      details.set(cue, join([cue.name !== name && name, link.title, positions.length > 1
        ? positions.length + " shells" : position(positions[0])]));
      if (!dest.zone) warnings.add(name + " has unassigned positions. Check the cue assignments.");
    }
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 256 || rows > 256) {
      warnings.add(name + " has invalid dimensions. Check the grid in the editor.");
      cols = Math.max(1, ...[...cells.keys()].map(pos => +pos.split("_")[0] + 1));
      rows = Math.max(1, ...[...cells.keys()].map(pos => +pos.split("_")[1] + 1));
    }
    return { id, name, cols, rows, cells: [...cells.values()], links: [...links.values()] };
  });
}

function receiverPlans(show, items, hardware, details, inv, warnings) {
  const labels = show.receiverLabels || parseMetadata(show.receiver_labels);
  const map = buildShowReceiverCueMap(hardware, show.showReceivers);
  const receivers = new Map();
  const zones = new Map();
  for (const [id, receiver] of Object.entries(map)) {
    for (const [zone, targets] of Object.entries(receiver.cues || {})) {
      zones.set(zone, { id, slots: targets.length, label: receiver.label });
    }
  }
  for (const item of items) {
    const { zone, target } = binding(item);
    if (!zone) {
      warnings.add("Some items have no receiver or cue. Review assignments in the editor.");
      continue;
    }
    const { id = zone, label, slots } = zones.get(zone) || {};
    const entry = list(show.showReceivers).find(r => String(r.id) === zone);
    if (show.showReceivers?.length && (!entry || target > slots)) {
      warnings.add(zone + ":" + target + " is outside the planned receiver slots.");
    }
    if (!receivers.has(id)) receivers.set(id, { id, label: entry?.label || labels[id] || label || "", slots, cues: [] });
    const receiver = receivers.get(id);
    let row = receiver.cues.find(c => c.zone === zone && c.target === target);
    if (!row) {
      row = { zone, target, items: [] };
      receiver.cues.push(row);
    }
    const name = item.name || inv[item.itemId]?.name || getTypeLabel(item.type) || "Unnamed item";
    if (isControlItem(item)) {
      // Wired once, however often the show switches it.
      if (!row.items.some(i => i.name === name)) {
        row.items.push({ name, qty: 1, detail: "Control action. Connect the relay or load, not an igniter." });
      }
      continue;
    }
    row.items.push({
      name, qty: qty(item), itemId: item.itemId, segment: cueSegmentNotation(item, inv[item.itemId])?.text,
      detail: join([getTypeLabel(item.type), details.get(item), Number(item.duration) > 0 ? Number(Number(item.duration).toFixed(2)) + " s" : ""]),
    });
  }
  for (const receiver of receivers.values()) {
    receiver.cues.sort((a, b) => a.zone.localeCompare(b.zone) || a.target - b.target);
  }
  return [...receivers.values()];
}

// Lights are set up rather than wired to a cue: each needs its address and
// mode set in its own menu. The show carries its own copy of every light.
function lightPlans(show, addProduct) {
  return dmxEntries(show.showReceivers).map(entry => ({
    id: String(entry.id), label: entry.label || "", cues: [],
    lights: sortedFixtures(entry.fixtures).map(fixture => {
      const { type } = fixture;
      const name = typeName(type);
      addProduct("light:" + (type?.id ?? name), name, join(["Light", kindLabel(type?.kind)]), 1);
      return { name: fixture.name || name, address: fixture.address,
        detail: join([name, type?.mode?.name && "Mode " + type.mode.name, "Channels " + fixtureSpanText(fixture)]) };
    }),
  })).filter(receiver => receiver.lights.length);
}

export function buildLoadout(show, racks = [], inventory = [], hardware = {}) {
  const inv = toInventoryById(inventory);
  const items = cueItems(loadoutItems(show));
  const warnings = new Set(), products = new Map(), packs = new Map(), details = new Map();
  function addProduct(id, name, detail, count, itemId) {
    if (!products.has(id)) products.set(id, { name, detail, qty: 0, itemId });
    const row = products.get(id);
    row.qty += count;
    return row;
  }
  function addShell(id, n, count = 1, fallback) {
    const kit = String(id);
    const number = n == null || n === "" ? null : Number(n);
    if (!packs.has(kit)) {
      const name = inv[id]?.name || fallback || "Shell kit " + kit;
      packs.set(kit, { id: kit, name, shells: [], metadata: parseMetadata(inv[id]?.metadata).pack_shell_data });
    }
    const pack = packs.get(kit);
    let row = pack.shells.find(s => s.number === number);
    if (!row) {
      const shells = list(pack.metadata?.shells);
      const meta = shells.find(s => +s.number === number) ?? (number && shells[number - 1]?.number == null ? shells[number - 1] : null);
      row = { number, description: meta?.description || "", qty: 0 };
      pack.shells.push(row);
    }
    row.qty += count;
    return { kit, number };
  }

  const pieces = [];
  function collect(item) {
    const product = inv[item.itemId];
    const name = product?.name || item.name || getTypeLabel(item.type) || "Unnamed item";
    if (item.type === "RACK_SHELLS") return;
    if (item.type === "FUSED_LINE") {
      const steps = list(item.steps).map((step, i) => {
        collect(step.fusedShellLine || step);
        return (i + 1) + ". " + (step.name || inv[step.itemId]?.name || getTypeLabel(step.type)) +
          (qty(step) > 1 ? " ×" + qty(step) : "") + " (" + (i ? "+" : "") + (+step.fuseDelay || 0) + " s)";
      });
      details.set(item, steps.join(" / "));
    } else if (Array.isArray(item.shells)) {
      details.set(item, list(item.shells).map(shell => {
        addShell(shell.itemId ?? shell.id, shell.shellNumber, 1, shell.name);
        return shell.name || inv[shell.id]?.name;
      }).join(" > "));
    } else if (item.type === "AERIAL_SHELL") {
      addShell(item.itemId ?? name, item.shellNumber, qty(item), name);
      details.set(item, join([name, shellLabel(item.shellNumber)]));
    } else if (isSectionCue(item, product)) {
      pieces.push(item);
      const section = cueSegmentNotation(item, product);
      details.set(item, join([section.text + " of " + section.count, section.label]));
    } else {
      addProduct("item:" + (item.itemId ?? [item.type, name]), name, getTypeLabel(item.type), qty(item), item.itemId);
      if (name !== item.name) details.set(item, name);
    }
  }
  items.forEach(collect);
  for (const piece of slicedPieceCounts(pieces, inv)) {
    const row = addProduct("item:" + piece.itemId, piece.inv.name, getTypeLabel(piece.inv.type), piece.pieces, piece.itemId);
    row.detail = join([row.detail, sliceNote({ count: row.qty, slicePieces: piece.pieces, sliceInto: piece.segmentCount })]);
  }
  const rackList = rackPlans(items, racks, inv, addShell, addProduct, details, warnings);
  const kits = sorted(packs.values()).map(({ id, name, shells }, i) => {
    shells.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity));
    addProduct("kit:" + id, name, "Shells", totalUnits(shells), id);
    return { id, name, shells, color: validColor(inv[id]?.color) || palette[i % palette.length] };
  });
  const receivers = [...receiverPlans(show, [...items, ...controlItems(loadoutItems(show))], hardware, details, inv, warnings), ...lightPlans(show, addProduct)];
  return { inventory: sorted(products.values()), kits, racks: rackList, receivers, warnings: [...warnings], details };
}

// Each task has one leaf key. Parent checks are always derived from leaves,
// so an undo also reopens every affected parent.
export function checklist(plan) {
  const inventory = plan.inventory.map((_, i) => "i" + i);
  const kits = plan.kits.map((kit, i) => kit.shells.map((_, j) => "k" + i + "/" + j));
  const racks = plan.racks.map((rack, i) => [
    ...rack.cells.map(c => "r" + i + "/" + c.pos),
    ...rack.links.map((_, j) => "r" + i + "/l" + j),
  ]);
  const receivers = plan.receivers.map((receiver, i) => [
    ...receiver.cues.map((_, j) => "c" + i + "/" + j),
    ...list(receiver.lights).map((_, j) => "d" + i + "/" + j),
  ]);
  return { inventory, kits, racks, receivers, stages: [inventory, [...kits.flat(), ...racks.flat()], receivers.flat()] };
}

// A label spans consecutive positions on one row, including right-to-left
// runs. Turns and print column boundaries get a new span for the same task.
export function rowConnections(rack, row, start = 0, end = rack.cols) {
  const spans = [];
  const occupied = new Set(rack.cells.map(cell => cell.pos));
  function clearBetween(a, b) {
    for (let x = Math.min(a, b) + 1; x < Math.max(a, b); x++) {
      if (occupied.has(x + "_" + row)) return false;
    }
    return true;
  }
  rack.links.forEach((link, index) => {
    let span;
    link.positions.forEach((pos, n) => {
      const [x, y] = pos.split("_").map(Number);
      if (y !== row || x < start || x >= end) {
        span = null;
      } else if (span && clearBetween(span.previous, x)) {
        span.first = Math.min(span.first, x);
        span.last = Math.max(span.last, x);
        span.previous = x;
      } else {
        span = { link, index, first: x, last: x, previous: x, origin: n === 0 };
        spans.push(span);
      }
    });
  });
  return spans.sort((a, b) => a.first - b.first);
}

export function connectionLabel(link) {
  return [address(link), link.title, link.length].filter(Boolean).join(" · ");
}
