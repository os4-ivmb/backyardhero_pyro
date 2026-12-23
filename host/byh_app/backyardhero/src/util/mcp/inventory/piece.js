import { z } from "zod";
import { inventoryTabs } from "../../../constants.js";
import { isSingleShot, singleShotTiming } from "../../singleShot.js";
import { itemScene, renderShotProfile } from "../../simulation/itemScene.js";
import { cakeTypesWithFiringProfiles } from "../../timelineShots.js";
import { normalizeVisualEffect, proposeVisual, visualEffectSchema } from "./visual.js";
import { newVideoFields, productVideo } from "./video.js";

const pieceTypes = [...inventoryTabs.multishot.types, ...inventoryTabs.singleShot.types];
export const pieceSchema = z.strictObject({
  operation: z.enum(["create", "update"]).describe("Create a zero-stock item or update only a whole item's simulation and supported shot profile."),
  id: z.int().positive().optional().describe("For update only. Use item_id from inventory_search, including min_on_hand 0."),
  expected_revision: z.string().min(1).optional().describe("For updates, pass revision from inventory_details."),
  name: z.string().trim().min(1).max(250).optional().describe("Exact product name. Required on create only."),
  type: z.enum(pieceTypes).optional().describe("Required on create only. Use the actual product type."),
  manufacturer: z.string().trim().min(1).max(250).optional().describe("Confirmed maker for a new piece."),
  duration_s: z.number().positive().max(86400).optional()
    .describe("Observed duration in seconds for a new multishot item. Defaults to the end of the rendered profile."),
  lift_delay: z.number().min(0).max(3600).optional()
    .describe("Measured seconds from launch to break for a new single shot when applicable. Match the visual. Omit if unknown."),
  video: productVideo.describe("Watch the exact product video first. Give its YouTube ID or a source label. Updates keep the saved link."),
  simulation3d: visualEffectSchema.describe("Required BYH version 2 timeline from visual_schema. Match the video shot by shot, including colors and pauses. BYH generates timed colors from this same simulation."),
  replace_existing: z.boolean().optional().describe("Explicitly propose replacing an existing custom visual."),
  replace_profile: z.boolean().optional().describe("Explicitly propose replacing all existing shot timings and colors, including manual edits. Use visual_propose to leave them unchanged."),
});

// Whole-item proposals use the same validator, section handling and profile
// renderer as the 3D editor. No second, potentially divergent list of shots.
export function proposePiece(before, input, profile) {
  const { operation, id, type, name, manufacturer, duration_s, lift_delay, video, simulation3d } = input;
  if (simulation3d.version !== 2) throw new Error("Supply a version 2 timeline from visual_schema.");
  let result;
  if (operation === "create") {
    if (before || id || input.expected_revision || input.replace_existing || input.replace_profile) {
      throw new Error("Use update with the existing item's ID to replace its visual or profile.");
    }
    if (!type || !name) throw new Error("Supply name and type for a new piece.");
    if (isSingleShot(type) ? duration_s != null : lift_delay != null) {
      throw new Error("Use duration_s for multishot pieces and lift_delay for single shots.");
    }
    const { effect, warnings } = normalizeVisualEffect(simulation3d);
    const metadata = { simulation3d: effect, ...(manufacturer && { manufacturer }) };
    const after = {
      type, name, metadata, available_ct: 0, source: "user_created", duration: duration_s ?? null,
      lift_delay: lift_delay ?? null, color: isSingleShot(type) ? effect.timeline[0].colors[0] : null,
      ...newVideoFields(video),
    };
    Object.assign(after, singleShotTiming(after));
    result = { before: null, after, warnings, blockers: [] };
  } else {
    if (!before || before.id !== id || !pieceTypes.includes(before.type)) {
      throw new Error("Select an existing multishot or single-shot item by ID.");
    }
    if (name || type || manufacturer || duration_s != null || lift_delay != null) {
      throw new Error("Updates only change the whole simulation and supported shot profile. Omit product fields.");
    }
    result = proposeVisual(before, { id, effect: simulation3d, replace_existing: input.replace_existing });
  }
  result.video = video;
  const { after, blockers, warnings } = result;
  if (profile && !input.replace_profile) {
    blockers.push("Existing shot profile retained. Set replace_profile to propose replacing its timings and colors.");
  }
  if (blockers.length) return result;
  if (cakeTypesWithFiringProfiles(after.type)) {
    const shots = renderShotProfile(after);
    if (!shots?.length) throw new Error("The simulation did not produce any shot timings.");
    const endMs = Math.max(...shots.map(shot => shot[1]));
    if (!before && after.duration == null) after.duration = endMs / 1000;
    if (after.duration != null && endMs > after.duration * 1000 + 1) {
      warnings.push("The final simulated effect extends beyond the inventory duration. Check the last fade against the video.");
    }
    result.shot_profile = { action: profile ? "replace" : "create", count: shots.length, end_ms: endMs, windows_ms: shots };
  } else {
    if (input.replace_profile) throw new Error("Single shots have no separate timing profile.");
    const timeline = after.metadata.simulation3d.timeline;
    if (timeline.length !== 1 || timeline[0].multiFire?.count > 1) {
      throw new Error("Use one launch for a single shot. Model secondary effects within its block.");
    }
    const [event] = itemScene(after).events;
    if (!event) throw new Error("The simulation did not produce a visible effect.");
    if (after.lift_delay != null && event.rise && Number(after.lift_delay) !== event.rise) {
      warnings.push("The simulated rise differs from the inventory lift delay. Check the video and the block's liftDelay.");
    }
  }
  return result;
}
