import { BREAK_HEIGHTS, defaultHeight, isBreak, savedEffect } from "./effects.js";
import { buildScene, effectFor } from "./scene.js";
import { segmentTiming } from "../segments.js";
import { cakeTypesWithFiringProfiles } from "../timelineShots.js";

// The comparison video and any previous profile are deliberately absent.
// The editor and the saved profile use the same clock and event expansion.
export function itemScene(item, shell, segment) {
  const cue = { ...item, shellNumber: shell?.number, segmentId: segment?.id, zone: "Item" };
  const { style, rise, previewSeconds } = effectFor(cue, {});
  cue.duration = (segment ? segmentTiming(item, segment).seconds : Number(item.duration)) || previewSeconds || 0;
  const preview = buildScene({ items: [{ ...cue, startTime: rise }] });
  if (style) preview.referenceHeight = defaultHeight(style, item.type) * (isBreak(style) ? 1.48 : 1.15);
  else if (preview.events.some(e => isBreak(e.style))) preview.referenceHeight = BREAK_HEIGHTS[3] * 1.48;
  return preview;
}

export function renderShotProfile(item) {
  if (!cakeTypesWithFiringProfiles(item?.type) || !savedEffect(item)) return null;
  // The scene orders breaks by burst time. Profiles run from launch to
  // the last fade, so different lift delays can change the shot order.
  return itemScene(item).events.map(({ time, rise, life, color }) => [
    Math.round(Math.max(0, time - rise) * 1000), Math.round((time + life) * 1000), color,
  ]).sort((a, b) => a[0] - b[0]);
}
