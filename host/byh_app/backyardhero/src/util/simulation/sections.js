// A section's 3D effects are more accurate than a typed duration and color,
// so they replace both. The values are written to the section when the item is
// saved. Shows, the library and MCP then read them like any other section.
import { getSegments, parseMetadata } from "../segments.js";
import { savedEffect, saveSectionCuts, sectionsSettled } from "./effects.js";
import { itemScene } from "./itemScene.js";

// Launch to last fade, as in renderShotProfile. The first lift is at zero.
function sectionEvents(item, segment) {
  const effect = savedEffect(item, segment);
  if (!effect?.timeline || (savedEffect(item)?.timeline && !sectionsSettled(item.metadata))) return [];
  return itemScene(item, undefined, segment).events;
}

const saturation = (hex) => {
  const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  return (Math.max(...rgb) - Math.min(...rgb)) / 255;
};

// The color most launches use. White and pale gold are in nearly every cake,
// so they only count when there is nothing else.
function mainColor(events) {
  const counts = new Map();
  for (const { color } of events) counts.set(color, (counts.get(color) || 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]).map(([color]) => color);
  return ranked.find(color => saturation(color) > 0.35) ?? ranked[0];
}

/** Section ID -> { duration, color } for each section with settled 3D effects. */
export function sectionsFrom3d(item) {
  const found = new Map();
  for (const segment of getSegments(item)) {
    const events = sectionEvents(item, segment);
    if (!events.length) continue;
    const end = Math.max(...events.map(e => e.time + e.life));
    found.set(segment.id, { duration: Math.round(end * 100) / 100, color: mainColor(events) });
  }
  return found;
}

/** Metadata to save: section cuts pinned, durations and colors from 3D. */
export function saveSections(item) {
  const metadata = saveSectionCuts(item);
  const from3d = sectionsFrom3d({ ...item, metadata });
  const meta = parseMetadata(metadata);
  if (!meta.segments?.some(s => from3d.has(s?.id) &&
      Object.entries(from3d.get(s.id)).some(([key, value]) => s[key] !== value))) return metadata;
  return { ...meta, segments: meta.segments.map(s => from3d.has(s?.id) ? { ...s, ...from3d.get(s.id) } : s) };
}

const TICK_MS = 200;

/**
 * A tick at each launch of a cue that fires one section, in the format of a
 * shot profile. Launch-to-fade windows overlap and would hide the bar, so a
 * tick stops at the next launch. Simultaneous launches share one.
 */
export function sectionShots(cue, item) {
  const segment = getSegments(item).find(s => s.id === cue.segmentId);
  if (!segment) return [];
  // The bar keeps its placed length until the show's timings are reloaded.
  const end = Number(cue.duration) * 1000 || Infinity;
  const launches = new Map();
  for (const { time, rise, color } of sectionEvents(item, segment)) {
    const at = Math.round(Math.max(0, time - rise) * 1000);
    if (at < end && !launches.has(at)) launches.set(at, color);
  }
  const starts = [...launches.keys()].sort((a, b) => a - b);
  return starts.map((at, i) => [at, Math.min(at + TICK_MS, starts[i + 1] ?? end, end), launches.get(at)]);
}
