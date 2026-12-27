// Inventory and planning facts for the local agent helper (host/mcp).
// Read-only projections: the agent makes the musical and design choices.
import { parseMetadata, getSegments, segmentLabel, segmentTiming } from "../segments.js";
import { savedEffect, shellEntries, isColor } from "../simulation/effects.js";
import { videoReference } from "../simulation/video.js";
import { dbReceiverCueCount, SHOW_RECEIVER_MAX_CUES, BILUSOCN_RECEIVER_TYPE } from "../showReceivers.js";
import { SHOW_DESIGN } from "./showDesign.mjs";

export const COLOR_NAMES = [
  "red", "orange", "gold", "yellow", "green", "cyan", "blue", "purple", "pink", "white", "silver",
];

// Coarse names, so "gold" finds every shade a user or importer has saved.
export function colorName(hex) {
  if (!isColor(hex)) return null;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  if (max < 0.12) return null;
  if (delta / max < 0.18) return max > 0.85 ? "white" : "silver";
  const hue = 60 * (max === r ? ((g - b) / delta + 6) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4);
  if (hue < 14 || hue >= 345) return delta / max < 0.6 && max > 0.8 ? "pink" : "red";
  // Pure orange (#FFA500) sits beside the paler golds used for willows.
  if (hue < 36 || (hue < 41 && delta / max > 0.9)) return "orange";
  if (hue < 53) return "gold";
  if (hue < 70) return "yellow";
  if (hue < 165) return "green";
  if (hue < 195) return "cyan";
  if (hue < 255) return "blue";
  if (hue < 315) return "purple";
  return "pink";
}

const numberOrNull = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const unique = (list) => [...new Set(list.filter(Boolean))];

export const onHand = (item) => Math.max(0, Math.trunc(Number(item?.available_ct) || 0));

export function shotWindows(profile) {
  try {
    const shots = JSON.parse(profile?.shot_timestamps || "[]");
    return Array.isArray(shots)
      ? shots.filter((s) => Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1]))
      : [];
  } catch {
    return [];
  }
}

const blocks = effect => effect?.timeline ?? (effect ? [effect, ...(effect.stages || [])] : []);
const effectColors = effect => blocks(effect).flatMap(e => e.colors || []).map(colorName);
const styles = effect => blocks(effect).map(e => e.style);

// Match each numbered shell independently. A blue #4 and a red ring #9
// must not turn into a blue ring on either number.
function shellFacts(item, shell) {
  const effect = savedEffect(item, shell);
  return {
    number: shell.number, description: shell.description, has_visual: !!effect,
    colors: unique([...(Array.isArray(shell.colors) ? shell.colors.map(colorName) : []), ...effectColors(effect)]),
    styles: unique([...(Array.isArray(shell.effects) ? shell.effects.map(e => String(e).toLowerCase()) : []), ...styles(effect)]),
  };
}

function visual(item) {
  const effect = savedEffect(item);
  const shells = shellEntries(item).map(shell => shellFacts(item, shell));
  const sections = getSegments(item);
  const colors = unique([...effectColors(effect), ...shells.flatMap(s => s.colors), ...sections.map(s => colorName(s.color))]);
  return {
    colors, styles: unique([...styles(effect), ...shells.flatMap(s => s.styles)]),
    source: shells.length ? "shell_pack" : effect ? "saved_effect" : colors.length ? "sections" : null,
  };
}

export function itemSummary(item, profile) {
  const shots = shotWindows(profile);
  return {
    item_id: item.id,
    name: item.name,
    type: item.type,
    manufacturer: parseMetadata(item.metadata).manufacturer || null,
    duration_s: numberOrNull(item.duration),
    on_hand: onHand(item),
    unit_cost: numberOrNull(item.unit_cost),
    visual: visual(item),
    shot_count: shots.length || null,
  };
}

export const profilesById = (profiles) => new Map((profiles || []).map((p) => [String(p.inventory_id), p]));

export function searchInventory(inventory, profiles, q) {
  const byId = profilesById(profiles);
  const words = (q.query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const matches = [];
  for (const item of inventory) {
    // Fuse is not a cue of its own.
    if (item.type === "FUSE") continue;
    if (q.types && !q.types.includes(item.type)) continue;
    const row = itemSummary(item, byId.get(String(item.id)));
    if (row.on_hand < q.min_on_hand) continue;
    // Unknown values never satisfy a filter on that value.
    if (q.duration_s && (row.duration_s == null || row.duration_s < q.duration_s[0] || row.duration_s > q.duration_s[1])) continue;
    if (q.max_unit_cost != null && (row.unit_cost == null || row.unit_cost > q.max_unit_cost)) continue;
    if (q.has_timing && !row.shot_count) continue;
    const match = part => {
      if (q.missing_visual != null && q.missing_visual === part.has_visual) return false;
      if (q.colors && !q.colors.some(c => part.colors.includes(c))) return false;
      const text = [row.name, row.manufacturer, ...part.styles, ...part.colors, part.description]
        .filter(Boolean).join(" ").toLowerCase();
      return words.every(w => text.includes(w));
    };
    const shells = shellEntries(item);
    if (shells.length) {
      const numbers = shells.map(s => shellFacts(item, s)).filter(match).map(s => s.number);
      if (!numbers.length) continue;
      row.matching_shell_numbers = numbers;
      row.shell_availability = "unknown";
    } else if (!match({ ...row.visual, has_visual: !!savedEffect(item) })) continue;
    matches.push(row);
  }
  matches.sort((a, b) => String(a.name).localeCompare(String(b.name)) || String(a.item_id).localeCompare(String(b.item_id)));
  const end = q.offset + q.limit;
  return {
    total: matches.length,
    items: matches.slice(q.offset, end),
    next_offset: end < matches.length ? end : null,
  };
}

const MAX_WINDOWS = 500;

export function itemDetails(inventory, profiles, ids) {
  const byId = profilesById(profiles);
  const items = new Map(inventory.map((it) => [String(it.id), it]));
  const found = [];
  const missing = [];
  for (const id of new Set(ids.map(String))) {
    const item = items.get(id);
    if (!item) { missing.push(id); continue; }
    const shots = shotWindows(byId.get(id));
    const effect = savedEffect(item);
    const shells = shellEntries(item);
    const sections = getSegments(item);
    const video = videoReference(item);
    found.push({
      ...itemSummary(item, byId.get(id)),
      ...(video && { video: { youtube_id: video.videoId, start_s: video.start, offset_s: video.offset } }),
      fuse_delay_s: numberOrNull(item.fuse_delay),
      lift_delay_s: numberOrNull(item.lift_delay),
      ...(shots.length ? {
        timing: {
          source: "shot_profile",
          windows_ms: shots.slice(0, MAX_WINDOWS).map(([start, end, color]) => (color ? [start, end, color] : [start, end])),
          truncated: shots.length > MAX_WINDOWS,
        },
      } : {}),
      ...(effect ? {
        effects: {
          source: "saved_effect",
          blocks: (effect.timeline || [effect]).slice(0, MAX_WINDOWS).map((e) => ({
            at_s: e.at ?? 0, style: e.style, colors: e.colors,
            ...(e.finish && e.finish !== "none" ? { finish: e.finish } : {}),
            ...(e.multiFire ? { shots: e.multiFire.count, period_s: e.multiFire.firePeriod } : {}),
          })),
        },
      } : {}),
      ...(shells.length ? {
        shells: shells.map((s) => ({
          number: s.number, description: s.description || null, has_visual: !!savedEffect(item, s), available: null,
          colors: Array.isArray(s.colors) ? s.colors : [], effects: Array.isArray(s.effects) ? s.effects : [],
        })),
      } : {}),
      ...(sections.length ? {
        sections: sections.map((s, i) => ({ segment_id: s.id, has_visual: !!savedEffect(item, s), name: segmentLabel(s, i), duration_s: segmentTiming(item, s).seconds || null, ...(segmentTiming(item, s).estimated && { duration_estimated: true }), color: s.color || null })),
      } : {}),
    });
  }
  return { items: found, missing_item_ids: missing };
}

// The import flow creates native cue receivers, so lights and 433 MHz
// modules are left out.
export function cueReceivers(receivers) {
  return (receivers || [])
    .filter((r) => r.enabled !== false && !r.fixtures && r.type !== BILUSOCN_RECEIVER_TYPE)
    .map((r) => ({
      receiver: r.id,
      label: r.label || r.id,
      cues: Math.min(SHOW_RECEIVER_MAX_CUES, dbReceiverCueCount({ cues: r.cues_data })),
    }))
    .filter((r) => r.cues > 0)
    .sort((a, b) => a.receiver.localeCompare(b.receiver, undefined, { numeric: true }));
}

export function planningContext(inventory, profiles, receivers) {
  const timed = profilesById(profiles);
  const types = {};
  for (const item of inventory) {
    if (item.type === "FUSE") continue;
    const t = (types[item.type] ??= { items: 0, items_in_stock: 0, on_hand: 0, with_timing: 0, unpriced: 0 });
    const n = onHand(item);
    t.items += 1;
    t.on_hand += n;
    if (n > 0) t.items_in_stock += 1;
    if (shotWindows(timed.get(String(item.id))).length) t.with_timing += 1;
    if (numberOrNull(item.unit_cost) == null) t.unpriced += 1;
  }
  const usable = cueReceivers(receivers);
  return {
    inventory: types,
    receivers: usable,
    // Presence is enough to offer the option. Fixtures never add cue slots.
    has_dmx_fixtures: (receivers || []).some(r =>
      r.enabled !== false && Array.isArray(r.fixtures) && r.fixtures.some(f => f?.id)),
    total_cue_slots: usable.reduce((n, r) => n + r.cues, 0),
    max_cues_per_receiver: SHOW_RECEIVER_MAX_CUES,
    color_names: COLOR_NAMES,
    show_design: SHOW_DESIGN,
  };
}
