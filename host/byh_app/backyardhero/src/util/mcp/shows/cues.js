// Cue steps of a show edit. Timing and saved fields match what the show
// builder writes for the same change.
import { ITEM_TYPE_CONTROL, cueNumber } from "../../control.js";
import { isDmxItem } from "../../dmx.js";
import { getSegments, segmentCueName, segmentTiming } from "../../segments.js";
import { hasRecordedExtraDelay, rackTiming, shellLineTiming, fusedLineDuration } from "../../showInventoryTiming.js";
import { entryKind, isBilusocnEntry, isDmxEntry, dbReceiverCueCount, BILUSOCN_ZONE_CUES, RECEIVER_KIND_NATIVE,
  SHOW_RECEIVER_CUE_OPTIONS } from "../../showReceivers.js";
import { inventoryDelay, isSingleShot } from "../../singleShot.js";
import { fireable, findRack, rackCueFields, shellItem, shellNumberLabel } from "./racks.js";

const lower = value => String(value ?? "").trim().toLowerCase();
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const rounded = n => Math.round(n * 1e6) / 1e6;
export const isLook = isDmxItem;
const composites = ["FUSED_LINE", "FUSED_AERIAL_LINE", "FUSED_SHELL_LINE", "RACK_SHELLS"];
const canMultiply = type => isSingleShot(type) || type === "AERIAL_SHELL" || type === "COMPOUND_CAKE" || /^CAKE_/.test(type);

// ---- Choosing cues ---------------------------------------------------------

// Products a cue fires, including those inside racks and fused lines.
export function productsOf(cue) {
  if (cue.type === "RACK_SHELLS") {
    return [cue.fireableItem?.cellData].flat().filter(Boolean).map(c => ({ item_id: c.shellId, shell_number: c.shellNumber }));
  }
  if (cue.type === "FUSED_LINE") {
    return (cue.steps || []).flatMap(step => step.fusedShellLine ? productsOf({ ...step.fusedShellLine, type: "FUSED_AERIAL_LINE" })
      : [{ item_id: step.itemId, shell_number: step.shellNumber }]);
  }
  if (Array.isArray(cue.shells)) return cue.shells.filter(Boolean).map(s => ({ item_id: s.id, shell_number: s.shellNumber }));
  return [{ item_id: cue.itemId, shell_number: cue.shellNumber }];
}

export function matching(state, where) {
  const { all, ...filters } = where;
  if (!all && !Object.keys(filters).length) throw new Error("choose cues with where, or set all to true.");
  const { cue_ids, item_id, shell_number, segment_id, name, name_contains, types, receivers, from_s, to_s, unlinked } = filters;
  if ((from_s != null || to_s != null) && state.manual) throw new Error("a manual sequence has no cue times to filter by.");
  if (cue_ids) {
    const missing = cue_ids.filter(id => !state.cues.some(c => c.id === id));
    if (missing.length) throw new Error(`there is no cue ${missing.slice(0, 5).join(", ")}.`);
  }
  return state.cues.filter(cue => {
    if (cue_ids && !cue_ids.includes(cue.id)) return false;
    if (item_id != null && !productsOf(cue).some(p => String(p.item_id) === String(item_id) &&
      (shell_number == null || Number(p.shell_number) === shell_number))) return false;
    if (segment_id && cue.segmentId !== segment_id) return false;
    if (name && lower(cue.name) !== lower(name)) return false;
    if (name_contains && !lower(cue.name).includes(lower(name_contains))) return false;
    if (types && !types.includes(cue.type)) return false;
    if (receivers && !receivers.includes(String(cue.zone))) return false;
    if (from_s != null && !(cue.startTime >= from_s)) return false;
    if (to_s != null && !(cue.startTime <= to_s)) return false;
    if (unlinked && (cue.itemId != null || composites.includes(cue.type) || cue.type === ITEM_TYPE_CONTROL || isLook(cue))) return false;
    return true;
  });
}

function chosen(state, where) {
  const cues = matching(state, where);
  if (!cues.length) throw new Error("no cues match where.");
  return cues;
}

// Locks protect a cue from being moved in the builder. Honor them here too.
function unlocked(state, cues, op) {
  if (op.include_locked) return cues;
  const free = cues.filter(c => !c.locked);
  if (free.length < cues.length) state.warnings.push(`${plural(cues.length - free.length, "locked cue")} left where ${cues.length - free.length === 1 ? "it was" : "they were"}.`);
  if (!free.length) throw new Error("every matching cue is locked.");
  return free;
}

const update = (state, cue, fields) => {
  const next = { ...cue, ...fields };
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  state.cues = state.cues.map(c => c.id === cue.id ? next : c);
  return next;
};

// ---- Receivers -------------------------------------------------------------

export const capacity = entry => isBilusocnEntry(entry) ? BILUSOCN_ZONE_CUES : Math.max(0, parseInt(entry.cues, 10) || 0);

function showReceiver(state, id) {
  const entry = state.receivers.find(e => e?.id === id);
  if (!entry) throw new Error(`receiver ${id} is not in this show.`);
  return entry;
}

function systemReceiver(state, id) {
  const row = state.system[id];
  if (!row || row.enabled === false) throw new Error(`there is no available receiver ${id}.`);
  if (Array.isArray(row.fixtures)) throw new Error(`${id} controls lights, so it can't fire cues.`);
  return row;
}

function newEntry(state, id, { cues, label } = {}) {
  const row = systemReceiver(state, id);
  const count = dbReceiverCueCount(row);
  const size = cues ?? SHOW_RECEIVER_CUE_OPTIONS.find(n => n >= count) ?? SHOW_RECEIVER_CUE_OPTIONS.at(-1);
  if (count && size > count) state.warnings.push(`${id} has ${count} cues, but the show would use ${size}.`);
  return { id, kind: RECEIVER_KIND_NATIVE, cues: size, ...(label && { label }) };
}

export function freeCues(state, id) {
  const used = new Set(state.cues.filter(c => String(c.zone) === String(id)).map(cueNumber));
  return Array.from({ length: capacity(showReceiver(state, id)) }, (_, i) => i + 1).filter(n => !used.has(n));
}

const firing = (state, id) => {
  const entry = showReceiver(state, id);
  if (isDmxEntry(entry)) throw new Error(`${id} controls lights, so it can't fire cues.`);
  return entry;
};

// ---- Building one cue ------------------------------------------------------

function section(item, segment_id) {
  if (!segment_id) return null;
  const index = getSegments(item).findIndex(s => s.id === segment_id);
  if (index < 0) throw new Error(`${item.name} has no section ${segment_id}.`);
  return { ...getSegments(item)[index], index };
}

// Everything on a cue that comes from its product.
function product(state, { item_id, shell_number, segment_id, direct }) {
  const item = state.inventory[item_id];
  if (!item) throw new Error(`there is no inventory item ${item_id}.`);
  if (item.type === "FUSE") throw new Error(`${item.name} is fuse, which can't be a cue.`);
  if (item.type === "AERIAL_SHELL") shellItem(state, { item_id, shell_number });
  else if (shell_number != null || direct) throw new Error(`${item.name} is not an aerial shell.`);
  const part = section(item, segment_id);
  const seconds = part ? segmentTiming(item, part).seconds : Number(item.duration);
  return {
    itemId: item.id, type: item.type,
    name: part ? segmentCueName(item.name, part.index) : shellNumberLabel(item, shell_number),
    duration: seconds > 0 ? seconds : item.type === "AERIAL_SHELL" || isSingleShot(item.type) ? 1 : 0,
    segmentId: part?.id, shellNumber: shell_number ?? undefined, noFuseDelay: direct || undefined,
  };
}

const baseDelay = (state, cue) => cue.type === "RACK_SHELLS" ? rackTiming(cue, state.inventory)?.delay
  : state.inventory[cue.itemId] && inventoryDelay(state.inventory[cue.itemId], cue);

// Keep the extra delay the user set. Older cues saved only the total, so carry
// over the difference between the two products instead of guessing the extra.
function delayWith(state, cue, delay) {
  if (hasRecordedExtraDelay(cue)) return { delay: rounded(Number(cue.metaDelaySec) + delay) };
  const before = baseDelay(state, cue);
  if (before == null) return { delay, metaDelaySec: 0 };
  return { delay: rounded(Math.max(0, (Number(cue.delay) || 0) - before + delay)) };
}

function slot(state, taken, receiver, cue) {
  firing(state, receiver);
  if (cue != null) return cue;
  const next = freeCues(state, receiver).find(n => !taken.has(n));
  if (next == null) throw new Error(`${receiver} has no free cue left.`);
  return next;
}

function insert(state, cue) {
  const id = state.nextId++;
  state.cues = [...state.cues, { id, ...Object.fromEntries(Object.entries(cue).filter(([, v]) => v !== undefined)) }];
}

// ---- Replacing a product everywhere ----------------------------------------

function replaceShells(state, line, from, to) {
  if (!line.shells?.some(s => s && from(s.id, s.shellNumber))) return null;
  const item = shellItem(state, to);
  const shells = line.shells.map(s => s && from(s.id, s.shellNumber)
    ? { ...item, shellNumber: to.shell_number ?? null } : s);
  return { shells, timing: shellLineTiming({ ...line, shells }) };
}

function replaceInSteps(state, cue, from, to) {
  let hits = 0;
  const steps = cue.steps.map(step => {
    if (step.fusedShellLine) {
      const line = replaceShells(state, step.fusedShellLine, from, to);
      if (!line) return step;
      hits++;
      const fusedShellLine = { ...step.fusedShellLine, shells: line.shells, duration: line.timing.duration };
      return { ...step, fusedShellLine, duration: fusedShellLine.duration };
    }
    if (!from(step.itemId, step.shellNumber) || step.segmentId != null) return step;
    hits++;
    const { itemId, type, name, duration, segmentId, shellNumber } = product(state, to);
    return { ...step, itemId, type, name, duration, segmentId, shellNumber };
  });
  return hits ? { steps, duration: fusedLineDuration(steps) } : null;
}

export const cueSteps = {
  replace_item(state, op) {
    const { from, to } = op;
    if ((from.item_id == null) === (from.name == null)) throw new Error("give either item_id or name in from.");
    const is = (id, number) => from.item_id != null && id != null && String(id) === String(from.item_id) &&
      (from.shell_number == null || Number(number) === from.shell_number);
    const scope = op.where ? new Set(matching(state, op.where).map(c => c.id)) : null;
    let changed = 0, sections = 0, linked = 0;
    for (const cue of state.cues) {
      if (scope && !scope.has(cue.id)) continue;
      if (from.name != null) {
        if (composites.includes(cue.type) || cue.type === ITEM_TYPE_CONTROL || isLook(cue) || lower(cue.name) !== lower(from.name)) continue;
        if (cue.itemId != null) { linked++; continue; }
      } else if (cue.type === "FUSED_LINE") {
        const fields = replaceInSteps(state, cue, is, to);
        if (fields) { update(state, cue, fields); changed++; }
        continue;
      } else if (Array.isArray(cue.shells)) {
        const line = replaceShells(state, cue, is, to);
        if (!line) continue;
        const { delay: before } = shellLineTiming(cue);
        update(state, cue, { shells: line.shells, duration: line.timing.duration,
          delay: rounded(Math.max(0, (Number(cue.delay) || 0) - before + line.timing.delay)) });
        changed++;
        continue;
      } else if (cue.type === "RACK_SHELLS" || !is(cue.itemId, cue.shellNumber)) continue;
      if (cue.segmentId != null && !to.segment_id && !op.whole_piece_for_sections) { sections++; continue; }
      const fields = product(state, to);
      // A shell lit in its lift charge stays that way in the same position.
      if (to.direct == null && fields.type === "AERIAL_SHELL" && cue.noFuseDelay) fields.noFuseDelay = true;
      if (op.keep_names) fields.name = cue.name;
      const delay = inventoryDelay(state.inventory[to.item_id], fields);
      if (cue.multiple > 1 && !canMultiply(fields.type)) fields.multiple = undefined;
      const longer = fields.duration - (Number(cue.duration) || 0);
      if (Math.abs(longer) >= 1) state.lengths.set(cue.id, longer);
      update(state, cue, { ...fields, ...delayWith(state, cue, delay) });
      changed++;
    }
    let cells = 0;
    // Racks belong to the whole show, so a filter on cues leaves them alone.
    if (from.item_id != null && !op.where) {
      for (const rack of state.racks.values()) {
        for (const [key, cell] of Object.entries(rack.cells)) {
          if (!is(cell.shellId, cell.shellNumber)) continue;
          shellItem(state, to);
          rack.cells[key] = { ...cell, shellId: to.item_id, shellNumber: to.shell_number ?? null };
          cells++;
        }
      }
    }
    if (sections) state.warnings.push(`${plural(sections, "cue")} of a single section kept the old item. Name a section of the new one, or use the whole piece.`);
    if (linked) state.warnings.push(`${plural(linked, "cue")} with that name already linked to an item stayed the same.`);
    if (!changed && !cells) throw new Error(sections ? "only single-section cues match. Give to.segment_id or set whole_piece_for_sections." : "nothing in this show uses that item.");
    const old = from.name ?? shellNumberLabel(state.inventory[from.item_id] ?? { name: `item ${from.item_id}` }, from.shell_number);
    return `Replace ${old} with ${product(state, to).name} on ${plural(changed, "cue")}` + (cells ? ` and in ${plural(cells, "rack cell")}` : "");
  },

  shift_cues(state, op) {
    if (state.manual) throw new Error("a manual sequence has no cue times to shift.");
    const cues = unlocked(state, chosen(state, op.where), op);
    const early = cues.filter(c => c.startTime + op.by_s < 0);
    if (early.length) throw new Error(`${plural(early.length, "cue")} would start before 0. The earliest is at ${rounded(Math.min(...cues.map(c => c.startTime)))} s.`);
    for (const cue of cues) update(state, cue, { startTime: rounded(cue.startTime + op.by_s) });
    return `Move ${plural(cues.length, "cue")} ${Math.abs(op.by_s)} s ${op.by_s < 0 ? "earlier" : "later"}`;
  },

  stretch_cues(state, op) {
    if (state.manual) throw new Error("a manual sequence has no cue times to stretch.");
    const cues = unlocked(state, chosen(state, op.where), op);
    const anchor = op.anchor_s ?? Math.min(...cues.map(c => c.startTime));
    for (const cue of cues) {
      const startTime = rounded(anchor + (cue.startTime - anchor) * op.factor);
      if (startTime < 0) throw new Error("a cue would start before 0.");
      update(state, cue, { startTime });
    }
    return `Scale the spacing of ${plural(cues.length, "cue")} by ${op.factor}`;
  },

  update_cues(state, op) {
    const { start_s, cue: number, receiver, name, extra_delay_s, multiple, duration_s, launch_angle, locked } = op.set;
    let cues = chosen(state, op.where);
    if (!Object.keys(op.set).length) throw new Error("set has nothing to change.");
    if ((start_s != null || number != null) && cues.length > 1) throw new Error("start_s and cue only work on one cue at a time. Use shift_cues or assign_cues for several.");
    if (start_s != null && state.manual) throw new Error("a manual sequence has no cue times.");
    if (start_s != null || number != null || receiver != null) cues = unlocked(state, cues, op);
    const taken = new Set();
    for (const cue of cues) {
      const fields = {};
      if (name != null) fields.name = name;
      if (locked != null) fields.locked = locked || undefined;
      if (start_s != null) fields.startTime = start_s;
      if (launch_angle != null) fields.launchAngle = launch_angle || undefined;
      if (receiver != null || number != null) {
        if (cue.type === ITEM_TYPE_CONTROL || isLook(cue)) throw new Error(`cue ${cue.id} is a light or control action. Change its output in the show builder.`);
        const zone = receiver ?? String(cue.zone);
        const target = number ?? (zone === String(cue.zone) ? cue.target : slot(state, taken, zone));
        firing(state, zone);
        taken.add(target);
        Object.assign(fields, { zone, target });
      }
      if (multiple != null) {
        if (!canMultiply(cue.type)) throw new Error(`cue ${cue.id} can't fire several items together.`);
        fields.multiple = multiple > 1 ? multiple : undefined;
      }
      if (duration_s != null) {
        if (cue.type !== "GENERIC" || cue.itemId != null) throw new Error("only generic cues have a length of their own.");
        fields.duration = duration_s;
      }
      if (extra_delay_s != null) {
        const base = baseDelay(state, cue);
        if (base == null && cue.type !== "GENERIC") throw new Error(`cue ${cue.id} is a fused line. Set its delay in the show builder.`);
        Object.assign(fields, { delay: rounded((base ?? 0) + extra_delay_s), ...(base != null && { metaDelaySec: extra_delay_s }) });
      }
      update(state, cue, fields);
    }
    return `Change ${plural(cues.length, "cue")}`;
  },

  assign_cues(state, op) {
    const cues = unlocked(state, chosen(state, op.where), op).filter(c => c.type !== ITEM_TYPE_CONTROL && !isLook(c));
    if (!cues.length) throw new Error("no firing cues match where.");
    firing(state, op.receiver);
    const moving = new Set(cues.map(c => c.id));
    const others = new Set(state.cues.filter(c => String(c.zone) === op.receiver && !moving.has(c.id)).map(cueNumber));
    const free = Array.from({ length: capacity(showReceiver(state, op.receiver)) }, (_, i) => i + 1)
      .filter(n => n >= (op.first_cue ?? 1) && !others.has(n));
    if (free.length < cues.length) throw new Error(`${op.receiver} has ${free.length} free cues from ${op.first_cue ?? 1}, but ${cues.length} are needed.`);
    if (!state.manual) cues.sort((a, b) => a.startTime - b.startTime || a.id - b.id);
    cues.forEach((cue, i) => update(state, cue, { zone: op.receiver, target: free[i] }));
    return `Wire ${plural(cues.length, "cue")} to ${op.receiver}`;
  },

  add_cues(state, op) {
    if (state.manual) throw new Error("add cues to a manual sequence in the show builder, where you can pick their step.");
    for (const { item_id, name, duration_s, start_s, receiver, cue, multiple, extra_delay_s = 0, shell_number, segment_id, direct } of op.cues) {
      if (item_id == null && !name) throw new Error("a cue without item_id needs a name.");
      const fields = item_id == null ? { type: "GENERIC", name, duration: duration_s ?? 5 } : product(state, { item_id, shell_number, segment_id, direct });
      if (item_id != null && duration_s != null) throw new Error("the item sets its own length. Leave out duration_s.");
      if (multiple > 1 && !canMultiply(fields.type)) throw new Error(`${fields.name} can't fire several together.`);
      insert(state, {
        startTime: start_s, zone: receiver, target: slot(state, new Set(), receiver, cue), ...fields, ...(name && { name }),
        delay: rounded(extra_delay_s + (item_id == null ? 0 : inventoryDelay(state.inventory[item_id], fields))),
        ...(item_id != null && { metaDelaySec: extra_delay_s }), multiple: multiple > 1 ? multiple : undefined,
      });
    }
    return `Add ${plural(op.cues.length, "cue")}`;
  },

  add_rack_cues(state, op) {
    if (state.manual) throw new Error("add cues to a manual sequence in the show builder, where you can pick their step.");
    const rack = findRack(state, op.rack);
    for (const { cell, start_s, receiver, cue, name, extra_delay_s = 0 } of op.cues) {
      const { fields, timing } = rackCueFields(state, rack, fireable(rack, cell));
      insert(state, {
        startTime: start_s, zone: receiver, target: slot(state, new Set(), receiver, cue), type: "RACK_SHELLS", name: name || rack.name,
        duration: timing.duration, delay: rounded(timing.delay + extra_delay_s), metaDelaySec: extra_delay_s,
        ...fields, fireableItemId: `rack_${rack.id}_${fields.fireableItem.type}_a${state.nextId}`,
      });
    }
    return `Fire ${plural(op.cues.length, "shot")} from ${rack.name}`;
  },

  remove_cues(state, op) {
    const ids = new Set(unlocked(state, chosen(state, op.where), op).map(c => c.id));
    state.cues = state.cues.filter(c => !ids.has(c.id));
    return `Remove ${plural(ids.size, "cue")}`;
  },

  swap_receiver(state, op) {
    const { from, to, mode = "replace" } = op;
    if (from === to) throw new Error("choose two different receivers.");
    const source = showReceiver(state, from);
    if (entryKind(source) !== RECEIVER_KIND_NATIVE) throw new Error(`change ${from} in the show builder. Only cue receivers can be swapped here.`);
    const dest = state.receivers.find(e => e?.id === to);
    if (dest) firing(state, to);
    const count = state.cues.filter(c => String(c.zone) === from).length;
    if (mode === "exchange") {
      if (!dest) throw new Error(`${to} is not in this show, so there is nothing to exchange. Use replace.`);
      state.cues = state.cues.map(c => String(c.zone) === from ? { ...c, zone: to } : String(c.zone) === to ? { ...c, zone: from } : c);
      return `Exchange all cues between ${from} and ${to}`;
    }
    if (!dest) {
      const highest = Math.max(0, ...state.cues.filter(c => String(c.zone) === from).map(cueNumber));
      const row = systemReceiver(state, to);
      const has = dbReceiverCueCount(row);
      if (has && has < highest) throw new Error(`${to} has ${has} cues, but ${from} uses cue ${highest}.`);
      const entry = newEntry(state, to, { cues: has && has < capacity(source) ? undefined : source.cues,
        label: mode === "replace" ? source.label : undefined });
      const at = state.receivers.indexOf(source);
      state.receivers = state.receivers.toSpliced(mode === "replace" ? at : at + 1, mode === "replace" ? 1 : 0, entry);
      if (mode === "replace") {
        // The new receiver stands where the old one stood.
        if (state.locations[from]) state.locations[to] = state.locations[from];
        if (state.labels[from]) state.labels[to] = state.labels[from];
      }
    } else if (mode === "replace") state.receivers = state.receivers.filter(e => e !== source);
    if (mode === "replace") {
      delete state.locations[from];
      delete state.labels[from];
    }
    state.cues = state.cues.map(c => String(c.zone) === from ? { ...c, zone: to } : c);
    return mode === "replace" ? `Swap receiver ${from} for ${to} on ${plural(count, "cue")}` : `Move ${plural(count, "cue")} from ${from} to ${to}`;
  },

  set_receiver(state, { receiver, cues, label, remove }) {
    const entry = state.receivers.find(e => e?.id === receiver);
    if (remove) {
      if (!entry) showReceiver(state, receiver);
      const used = state.cues.filter(c => String(c.zone) === receiver).length;
      if (used) throw new Error(`${receiver} still has ${plural(used, "cue")}. Move or remove them first.`);
      if (isDmxEntry(entry)) throw new Error(`remove the lights on ${receiver} in the show builder.`);
      state.receivers = state.receivers.filter(e => e !== entry);
      delete state.labels[receiver];
      return `Remove receiver ${receiver}`;
    }
    if (!entry) {
      state.receivers = [...state.receivers, newEntry(state, receiver, { cues, label })];
      return `Add receiver ${receiver}`;
    }
    if (cues != null && entryKind(entry) !== RECEIVER_KIND_NATIVE) throw new Error(`${receiver} has a fixed number of cues.`);
    const has = dbReceiverCueCount(state.system[receiver]);
    if (cues != null && has && cues > has) state.warnings.push(`${receiver} has ${has} cues, but the show would use ${cues}.`);
    state.receivers = state.receivers.map(e => e === entry ? { ...e, ...(cues != null && { cues }), ...(label && { label }) } : e);
    if (label && state.labels[receiver]) state.labels[receiver] = label;
    return `Change receiver ${receiver}`;
  },
};

// Racks may have changed since a cue copied them. Bring every cue on a
// changed rack up to date and keep the delay the user added.
export function refreshRackCues(state, changed) {
  for (const cue of state.cues) {
    if (cue.type !== "RACK_SHELLS") continue;
    const rack = [...state.racks.values()].find(r => String(r.id) === String(cue.rackId));
    if (!rack || !changed.has(rack.id)) continue;
    const old = cue.fireableItem;
    const key = old?.cells?.[0] ?? cue.rackCells?.[0];
    let item;
    try {
      item = old?.fuseId && rack.fuses[old.fuseId] ? fireable(rack, rack.fuses[old.fuseId].cells[0]) : fireable(rack, key);
    } catch (error) {
      throw new Error(`cue ${cue.id} (${cue.name}) can no longer fire: ${error.message}`);
    }
    if (old?.type !== item.type || (old.fuseId ?? null) !== (item.fuseId ?? null)) {
      throw new Error(`cue ${cue.id} (${cue.name}) fires ${old?.type === "fused" ? "a fuse line" : "one shell"} that no longer exists in ${rack.name}. Remove that cue in the same proposal, then add a new one.`);
    }
    const { fields, timing } = rackCueFields(state, rack, item);
    const name = cue.name === cue.rackName ? rack.name : cue.name;
    if (JSON.stringify([old, cue.rackSpacing, cue.rackName]) === JSON.stringify([item, fields.rackSpacing, rack.name])) continue;
    update(state, cue, { ...fields, name, duration: timing.duration, ...delayWith(state, cue, timing.delay) });
  }
}
