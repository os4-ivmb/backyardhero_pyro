import { createHash } from "node:crypto";
import { getSegments, parseMetadata, segmentTiming } from "../../segments.js";
import { savedEffect, shellEntries } from "../../simulation/effects.js";

// A revision covers the entire row, including fields this client may not see.
// An inventory edit made outside MCP must also invalidate a pending proposal.
export const revision = row => row ? createHash("sha256").update(JSON.stringify(row)).digest("hex") : null;

const text = value => typeof value === "string" ? value : "";
const strings = value => Array.isArray(value) ? value.filter(x => typeof x === "string") : [];
const selected = (item, part, visuals) => {
  const effect = savedEffect(item, part);
  return { has_visual: !!effect, ...(visuals && effect && { simulation3d: effect }) };
};

// Deliberate projection. The raw metadata may also hold library receipts,
// upload paths or account information. Never spread it into a tool response.
export function describeItem(row, visuals = false) {
  if (!row) return null;
  const metadata = parseMetadata(row.metadata);
  const item = { ...row, metadata };
  const shells = shellEntries(item).map(shell => ({
    number: shell.number, description: text(shell.description), colors: strings(shell.colors),
    effects: strings(shell.effects), available: null, ...selected(item, shell, visuals),
  }));
  const sections = getSegments(item).map(section => ({
    id: section.id, name: text(section.name), duration: section.duration, color: section.color,
    ...(segmentTiming(item, section).estimated && { estimated_duration: segmentTiming(item, section).seconds || null }),
    ...selected(item, section, visuals),
  }));
  return {
    id: row.id, name: row.name, type: row.type, revision: revision(row),
    manufacturer: text(metadata.manufacturer), available_ct: row.available_ct, unit_cost: row.unit_cost,
    duration: row.duration, fuse_delay: row.fuse_delay, lift_delay: row.lift_delay, color: row.color,
    ...selected(item, null, visuals), shells, sections,
  };
}
