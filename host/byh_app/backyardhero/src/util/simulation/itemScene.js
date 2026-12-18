import { BREAK_HEIGHTS, defaultHeight, isBreak, savedEffect } from "./effects.js";
import { buildScene, effectFor } from "./scene.js";
import { cakeTypesWithFiringProfiles } from "../timelineShots.js";

// The comparison video and any previous profile are deliberately absent.
// The editor and the saved profile use the same clock and event expansion.
export function itemScene(item, shell, segment) {
  const cue = { ...item, shellNumber: shell?.number, segmentId: segment?.id, zone: "Item" };
  const { style, rise, previewSeconds } = effectFor(cue, {});
  cue.duration = Number(segment?.duration ?? item.duration) || previewSeconds || 0;
  const preview = buildScene({ items: [{ ...cue, startTime: rise }] });
  if (style) preview.referenceHeight = defaultHeight(style, item.type) * (isBreak(style) ? 1.48 : 1.15);
  else if (preview.events.some(e => isBreak(e.style))) preview.referenceHeight = BREAK_HEIGHTS[3] * 1.48;
  return preview;
}

export function renderShotProfile(item) {
  if (!cakeTypesWithFiringProfiles(item?.type) || !savedEffect(item)) return null;
  // Profiles mark visible effects. A break starts after its lift, a lift
  // mine starts at launch, and a comet or crossette includes its full
  // ascent and any end break or split in the same profile entry.
  // Keep coincident events and round only the final endpoints to ms.
  return itemScene(item).events.map(({ time, life, color }) => [
    Math.round(time * 1000), Math.round((time + life) * 1000), color,
  ]);
}
