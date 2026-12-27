import { z } from "zod";
import { getSegments, segmentTiming } from "../../segments.js";
import { saveSections } from "../../simulation/sections.js";
import { COLOR_MAP, EFFECT_OPTIONS } from "../../shellLabels.js";
import {
  BREAK_DIAMETERS, FINISHES, FOUNTAIN_TYPES, MAX_FILE_SIZE, MAX_STAGES, MAX_TIMELINE_SECONDS,
  STYLES, TAIL_EFFECTS, TIMELINE_TAILS, generateEffect, generateSectionEffect, savedEffect,
  sectionChunks, sectionsSettled, validateEffect, withEffect, withSectionEffect, withSectionStarts,
} from "../../simulation/effects.js";
import { timelineEntries } from "../../simulation/scene.js";
import { YOUTUBE_FALLBACK } from "./video.js";

// Let BYH's own versioned validator check the effect. This keeps older visuals
// readable and lets the caller see which fields an editor round trip would drop.
export const visualEffectSchema = z.looseObject({})
  .describe("A BYH v1 effect or v2 timeline object. See visual_schema for the catalog and limits.");

export const visualInputSchema = z.strictObject({
  id: z.int().positive().describe("item_id from inventory_search."),
  expected_revision: z.string().min(1).optional(),
  shell_number: z.int().positive().optional().describe("Printed number on an existing shell in this pack."),
  segment_id: z.string().min(1).optional().describe("Stable ID of an existing section."),
  block_index: z.int().min(0).max(499).optional()
    .describe("Replace one block of the selected v2 timeline by zero-based index, retaining its time and ID."),
  effect: visualEffectSchema.optional(),
  description: z.string().trim().min(1).max(4096).optional()
    .describe("Text-only estimate for a rough preview. For a video match, supply effect instead. Omit both to use inventory data."),
  replace_existing: z.boolean().optional().describe("Explicitly propose replacing the selected custom visual."),
}).refine(v => !(v.shell_number && v.segment_id), "Choose a shell or a section, never both.")
  .refine(v => !(v.effect && v.description), "Choose an effect or a description, never both.");

export function visualSchema() {
  return {
    styles: STYLES, fountain_types: FOUNTAIN_TYPES, finishes: FINISHES,
    tails: TIMELINE_TAILS, tail_effects: TAIL_EFFECTS, break_diameters: BREAK_DIAMETERS,
    colors: "One to four #RRGGBB colors. Optional fadeTo is one #RRGGBB color.",
    shell_labels: {
      effects: EFFECT_OPTIONS, colors: COLOR_MAP,
      usage: "Use these Quick Add tags and color names for numbered inventory rows. Preserve every supported phase and omit unknowns. Choose 3D style names from styles separately.",
    },
    formats: {
      v1: "Single effect with version 1, style, colors, height (1–500), shots (1–500) and optional stages.",
      v2: "Timeline with version 2 and blocks ordered by at (seconds). Each block needs style and colors. " +
        "Non-breaks need height. Fountains need duration. Use unique IDs for section boundaries.",
    },
    video_workflow: [
      "Check the maker, product code, variant and pack or shot count. Watch the matching video, including the finale.",
      YOUTUBE_FALLBACK + " Pause and replay shots as needed to check timing, colors and effects. Ask for footage if you still cannot review a reliable match.",
      "Use a version 2 timeline. Set time zero to the start of the piece, excluding video titles. The at field gives the launch offset in seconds. For a break, add liftDelay to this offset to get the burst time.",
      "Match each shot's style, colors, fadeTo, tail, finish and movement to the footage. Use separate blocks for changes of pace or color. Give simultaneous effects the same at.",
      "Use multiFire only for regular repeats. Its count includes the first shot and firePeriod spans the first through last in seconds. A zero period is simultaneous.",
      "Check shot count, gaps, overlaps, last fade and per-shot colors against the demo. Disclose estimates and missing footage. Never map an unlabeled demo sequence to printed shell numbers.",
    ],
    shot_timing: "piece_propose derives each supported shot window from the 3D scene, in milliseconds from launch through fade with the event's main #RRGGBB color. Repeats cycle through the block palette. Use separate blocks to control individual colors. Single shots have no separate profile.",
    limits: { max_bytes: MAX_FILE_SIZE, max_stages: MAX_STAGES, max_blocks: 500,
      max_expanded_launches: 2000, max_start_seconds: MAX_TIMELINE_SECONDS },
    scope: "Omit shell_number and segment_id for the whole piece or unspecified shell. " +
      "Section times start at zero. Existing custom visuals require replace_existing. visual_propose changes only preview data.",
    example: { version: 2, timeline: [
      { id: "blue", at: 0, style: "chrysanthemum", colors: ["#6FBDFF", "#7E7AFF"] },
      { id: "gold", at: 2.6, style: "willow", colors: ["#FFBE47"], finish: "glitter" },
    ] },
  };
}

export function normalizeVisualEffect(raw) {
  if (new TextEncoder().encode(JSON.stringify(raw)).length > MAX_FILE_SIZE) {
    throw new Error("Use a BYH effect up to 512 KiB.");
  }
  const effect = validateEffect(raw);
  const warnings = [];
  function compare(source, output, path) {
    if (!source || typeof source !== "object" || warnings.length >= 10) return;
    for (const [key, value] of Object.entries(source)) {
      if (warnings.length >= 10) break;
      const field = (path + "." + key).slice(0, 120);
      if (!Object.hasOwn(output, key)) warnings.push("BYH omitted " + field + ".");
      else if (value && typeof value === "object" && typeof output[key] === "object") {
        compare(value, output[key], field);
      } else if (value !== output[key]) warnings.push("BYH normalized " + field + ".");
    }
  }
  // Match the stable order used by validateEffect before comparing block fields.
  compare(effect.timeline ? { ...raw, timeline: [...raw.timeline].sort((a, b) => a.at - b.at) } : raw, effect, "effect");
  return { effect, warnings };
}

function checkedMetadata(raw) {
  let metadata = raw ?? {};
  if (typeof metadata === "string") {
    try { metadata = JSON.parse(metadata); }
    catch { throw new Error("Repair invalid inventory metadata before changing the visual."); }
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Inventory metadata must be a JSON object.");
  }
  if (metadata.segments != null && (!Array.isArray(metadata.segments) ||
      metadata.segments.some(s => !s?.id) ||
      new Set(metadata.segments.map(s => s.id)).size !== metadata.segments.length)) {
    throw new Error("Check the item's section IDs before changing its visual.");
  }
  return metadata;
}

// Assign missing IDs before using the editor helper, so the same proposal is
// deterministic even for older timelines without IDs.
function withCuts(item, entries, chunks, guessed) {
  const used = new Set(entries.map(e => e.id));
  let n = 0;
  const blocks = entries.map(e => {
    if (e.id) return e;
    let id;
    do { id = "fx_mcp_" + (++n); } while (used.has(id));
    return { ...e, id };
  });
  return withSectionStarts(item, blocks, chunks, guessed);
}

// Section playback is zero-based but its blocks live on the parent clock.
// Replacing the slice must never push later sections forward or reorder them.
function editSection(item, segment, timeline, effect) {
  const chunks = sectionChunks(timeline, getSegments(item));
  const index = chunks.findIndex(c => c.segment.id === segment.id);
  const { start, end } = chunks[index];
  const blocks = timelineEntries({ ...item, duration: segmentTiming(item, segment).seconds }, effect, true);
  if (blocks[0]?.at !== 0) throw new Error("Start the selected section at zero seconds.");
  const offset = timeline[start]?.at ?? timeline.at(-1).at;
  const inserted = blocks.map((e, i) => ({
    ...e, at: Number((offset + e.at).toFixed(9)),
    id: (start + i <= end && timeline[start + i].id) || e.id,
  }));
  const next = timeline[end + 1];
  if (next && inserted.at(-1).at > next.at) throw new Error("The replacement extends into the next section.");
  const entries = [...timeline.slice(0, start), ...inserted, ...timeline.slice(end + 1)];
  const delta = entries.length - timeline.length;
  const adjusted = chunks.map((c, i) => i <= index ? c : { ...c, start: c.start + delta });
  const metadata = withCuts(item, entries, adjusted, !sectionsSettled(item.metadata, timeline));
  // Older saves may contain an explicit end before the next section starts.
  // Do not silently absorb unassigned blocks when rewriting the cuts.
  const updated = sectionChunks(metadata.simulation3d.timeline, metadata.segments);
  for (const [i, chunk] of updated.entries()) {
    const expectedEnd = chunks[i].end + (i >= index ? delta : 0);
    if (chunk.segment.id !== adjusted[i].segment.id || chunk.start !== adjusted[i].start || chunk.end !== expectedEnd) {
      throw new Error("This edit would change another section. Review the section ranges in Inventory.");
    }
  }
  return metadata;
}

export function proposeVisual(existing, input) {
  const result = { before: existing, after: existing, warnings: [], blockers: [], effect: null };
  try {
    const request = visualInputSchema.parse(input);
    if (existing?.id !== request.id) throw new Error("Select an existing inventory item.");
    if (existing.type === "FUSE") throw new Error("Select a piece with a visual preview.");
    const item = { ...existing, metadata: checkedMetadata(existing.metadata) };
    result.after = item;
    const { shell_number, segment_id, block_index, replace_existing, description } = request;
    const sections = getSegments(item);
    const segment = sections.find(s => s.id === segment_id);
    if (segment_id && !segment) throw new Error("Select an existing section by ID.");
    let shell;
    if (shell_number) {
      const shells = item.metadata.pack_shell_data?.shells;
      const hits = item.type === "AERIAL_SHELL" && Array.isArray(shells)
        ? shells.filter(s => String(s?.number) === String(shell_number)) : [];
      if (hits.length !== 1) throw new Error("Select a unique existing shell number in this pack.");
      [shell] = hits;
    }

    const selected = segment || shell;
    const current = savedEffect(item, selected);
    const custom = current || (selected ?? item.metadata).simulation3d ||
      (!selected && sections.some(s => s.simulation3d));
    if (custom && !replace_existing) {
      result.effect = current;
      throw new Error("Custom visual retained. Set replace_existing to propose a replacement.");
    }
    let effect;
    if (request.effect) {
      const normalized = normalizeVisualEffect(request.effect);
      effect = normalized.effect;
      result.warnings.push(...normalized.warnings);
    } else {
      const source = segment ? { ...item, duration: segmentTiming(item, segment).seconds } : item;
      effect = validateEffect(description ? generateEffect(source, description) :
        segment ? generateSectionEffect(item, segment) : generateEffect(item, undefined, shell));
      if (block_index != null) effect = { ...effect, shots: 1 };
      result.warnings.push("Estimated from text and inventory defaults. Review the appearance and timing.");
    }
    if (block_index != null) {
      const block = current?.timeline?.[block_index];
      if (!block) throw new Error("Select an existing block in a version 2 timeline.");
      const updates = timelineEntries(item, effect, true);
      if (updates.length !== 1 || updates[0].at !== 0) throw new Error("Supply one replacement block starting at zero.");
      const timeline = [...current.timeline];
      timeline[block_index] = { ...updates[0], id: block.id, at: block.at };
      effect = validateEffect({ version: 2, timeline });
    }

    let metadata;
    if (segment) {
      const parent = item.metadata.simulation3d;
      const timeline = parent && validateEffect(parent).timeline;
      metadata = timeline ? editSection(item, segment, timeline, effect)
        : withSectionEffect(item.metadata, segment.id, effect);
    } else if (!shell && sections.length && block_index == null) {
      const entries = timelineEntries(item, effect, true);
      if (entries.length < sections.length) throw new Error("Provide at least one visual block per section.");
      const guessed = !sectionsSettled(item.metadata, entries);
      metadata = withCuts(item, entries, sectionChunks(entries, sections), guessed);
      result.warnings.push(guessed
        ? "Section boundaries are a guess. Ask the user to check Section ranges in Inventory. Section durations and colors follow the 3D effects after that."
        : "Review the section boundaries on the whole-item preview.");
    } else {
      metadata = withEffect(item.metadata, effect, shell?.number);
    }
    // Sections take their duration and color from the new effects.
    const after = { ...item, metadata: shell ? metadata : saveSections({ ...item, metadata }) };
    const part = segment ? getSegments(after).find(s => s.id === segment_id) :
      shell && metadata.pack_shell_data.shells.find(s => s.number === shell.number);
    result.effect = savedEffect(after, part);
    if (!result.effect) throw new Error("The selected visual could not be previewed.");
    result.after = after;
  } catch (error) {
    result.blockers.push(error instanceof z.ZodError ? error.issues[0].message : error.message);
  }
  return result;
}
