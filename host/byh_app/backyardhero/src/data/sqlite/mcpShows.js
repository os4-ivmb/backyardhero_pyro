// The local MCP reads the saved design, never a staged show or pending draft.
// Project fields explicitly at both boundaries. Display items, receiver entries
// and show_config can themselves contain private or operational data.
import { cueItems } from "../../util/dmx.js";
import { parseMetadata } from "../../util/segments.js";
import { parseShowConfig, SHOW_TYPE_MANUAL_SEQUENCE } from "../../util/showConfig.js";
import { layoutOrigins } from "../../util/simulation/scene.js";

const columns = `id, name, duration, date(created_at) AS created, archived_at IS NOT NULL AS archived,
  audio_file IS NOT NULL AS has_audio, show_config, display_payload`;
const list = value => Array.isArray(value) ? value : [];
const label = value => typeof value === "string" ? value.trim().slice(0, 160) : null;
function number(value) {
  if (typeof value === "string" && value.trim()) value = Number(value);
  return Number.isFinite(value) ? value : null;
}
function positiveId(value) {
  const id = number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
const zone = value => label(value) || (Number.isSafeInteger(value) ? String(value) : null);
const nextOffset = (offset, limit, total) => offset + limit < total ? offset + limit : null;

function readShow(row) {
  const config = parseShowConfig(row.show_config);
  const manual = config.showType === SHOW_TYPE_MANUAL_SEQUENCE;
  const payload = parseMetadata(row.display_payload);
  const cues = cueItems(payload).filter(c => typeof c?.type === "string");
  const counts = new Map();
  for (const cue of cues) {
    const id = zone(cue.zone);
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const summary = {
    show_id: row.id, name: label(row.name), created: row.created, archived: Boolean(row.archived),
    has_audio: Boolean(row.has_audio), show_type: config.showType, duration_s: manual ? null : number(row.duration),
    cue_count: Array.isArray(payload) ? cues.length : null,
    receiver_count: Array.isArray(payload) ? counts.size : null,
  };
  return { summary, cues, counts, manual, config };
}

function searchShows(db, { query = "", archived, limit, offset }) {
  const filter = `WHERE instr(lower(name), lower(@query)) > 0
    AND (@archived IS NULL OR (archived_at IS NOT NULL) = @archived)`;
  const args = { query, archived: archived === undefined ? null : Number(archived) };
  const total = db.prepare(`SELECT count(*) FROM Show ${filter}`).pluck().get(args);
  // Only decode the selected page. SQLite can sort the small header rows
  // before reading any of the (potentially large) display payloads.
  const rows = db.prepare(`SELECT ${columns} FROM Show WHERE id IN (
    SELECT id FROM Show ${filter} ORDER BY created_at DESC, id DESC LIMIT @limit OFFSET @offset
  ) ORDER BY created_at DESC, id DESC`).iterate({ ...args, limit, offset });
  const shows = Array.from(rows, row => readShow(row).summary);
  return { total, shows, next_offset: nextOffset(offset, limit, total) };
}

// Use the preview's frame of reference, dropping synthetic pins. Only the
// relative horizontal position leaves the server, never distances or bearings.
function receiverSummary(row, counts) {
  const labels = parseMetadata(row.receiver_labels);
  const entries = list(parseMetadata(row.show_receivers));
  const names = new Map(entries.map(entry => [zone(entry?.id), label(entry?.label)]));
  const assigned = [...counts.keys()].map(zone => ({ zone }));
  const { pins, audience } = layoutOrigins(assigned, {}, parseMetadata(row.receiver_locations));
  const across = new Map();
  if (audience && Math.hypot(audience.x, audience.z) > 0) {
    for (const { id, x, z, mapped } of pins) {
      if (mapped) across.set(id, x * Math.cos(audience.yaw) - z * Math.sin(audience.yaw));
    }
  }
  const low = across.size ? Math.min(...across.values()) : 0;
  const span = across.size ? Math.max(...across.values()) - low : 0;
  return [...counts].map(([receiver, cue_count]) => ({
    receiver, label: names.get(receiver) || label(labels[receiver]), cue_count,
    audience_x: across.has(receiver) && span > 0.001
      ? Math.round((2 * (across.get(receiver) - low) / span - 1) * 100) / 100 : null,
  })).sort((a, b) => (a.audience_x ?? Infinity) - (b.audience_x ?? Infinity));
}

function itemRef(item, id = item?.itemId) {
  const item_id = positiveId(id);
  const shell_number = positiveId(item?.shellNumber);
  const multiple = positiveId(item?.multiple);
  return {
    ...(item_id && { item_id }),
    ...(shell_number && { shell_number }),
    ...(multiple > 1 && { multiple }),
    ...(label(item?.segmentId) && { segment_id: label(item.segmentId) }),
  };
}

// A composite is one event on the timeline. Resolve only the products it
// references, without returning rack cells, fuse settings or wiring.
function partsOf(cue, racks) {
  if (cue.type === "RACK_SHELLS") {
    const saved = cue.fireableItem?.cellData;
    const cells = Array.isArray(saved) ? saved : saved ? [saved] : [];
    const keys = list(cue.fireableItem?.cells ?? cue.rackCells);
    const rack = racks.get(positiveId(cue.rackId));
    return Array.from({ length: Math.max(cells.length, keys.length) }, (_, i) => {
      const cell = cells[i]?.shellId != null ? cells[i] : rack?.[keys[i]];
      return itemRef(cell, cell?.shellId);
    }).filter(part => part.item_id);
  }
  const steps = cue.type === "FUSED_LINE" ? list(cue.steps) : [cue];
  return steps.flatMap(step => {
    const shells = step?.fusedShellLine?.shells ?? step?.shells;
    if (Array.isArray(shells)) return shells.map(s => itemRef(s, s?.shellId ?? s?.itemId ?? s?.id));
    return step === cue ? [] : [itemRef(step)];
  }).filter(part => part.item_id);
}

function showDetails(db, { show_id, offset, limit }) {
  const row = db.prepare(`SELECT ${columns}, receiver_labels, show_receivers, receiver_locations
    FROM Show WHERE id = ?`).get(show_id);
  if (!row) return { error: "Saved show not found. Try show_search again." };
  const { summary, counts, cues, manual, config } = readShow(row);
  if (summary.cue_count === null) return { error: "The saved show has unreadable cue data." };
  const steps = new Map(config.steps.map((step, index) => [step.id, index + 1]));
  const racks = new Map();
  if (cues.some(cue => cue.type === "RACK_SHELLS")) {
    for (const rack of db.prepare("SELECT id, cells FROM racks WHERE show_id = ?").iterate(show_id)) {
      racks.set(rack.id, parseMetadata(rack.cells));
    }
  }
  const starts = summary.duration_s > 0 ? Array(10).fill(0) : null;
  const usage = new Map();
  const events = cues.map(cue => {
    const start = manual ? null : number(cue.startTime);
    if (starts && start != null) {
      const bin = Math.floor(10 * start / summary.duration_s);
      starts[Math.max(0, Math.min(9, bin))]++;
    }
    const product = itemRef(cue);
    const parts = partsOf(cue, racks);
    // Count a product once per cue, even when several copies appear in it.
    for (const id of new Set([product.item_id, ...parts.map(p => p.item_id)])) {
      if (id) usage.set(id, (usage.get(id) || 0) + 1);
    }
    return {
      ...(manual ? { step: steps.get(String(cue.stepId)) ?? null } : { start_s: start }),
      duration_s: number(cue.duration), receiver: zone(cue.zone), type: label(cue.type),
      name: label(cue.name), ...product,
      ...(parts.length && { parts: parts.slice(0, 12), part_count: parts.length }),
    };
  });
  const key = manual ? "step" : "start_s";
  events.sort((a, b) => (a[key] ?? Infinity) - (b[key] ?? Infinity));
  const readItem = db.prepare("SELECT name, type FROM inventory WHERE id = ?");
  const frequent_items = [...usage].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 12)
    .map(([item_id, cue_count]) => {
      const item = readItem.get(item_id);
      return { item_id, cue_count, name: label(item?.name), type: label(item?.type) };
    });
  return {
    ...summary, receivers: receiverSummary(row, counts), frequent_items,
    cue_starts_by_tenth: starts, cues: events.slice(offset, offset + limit),
    next_offset: nextOffset(offset, limit, events.length),
  };
}

export const showTools = { show_search: searchShows, show_details: showDetails };
