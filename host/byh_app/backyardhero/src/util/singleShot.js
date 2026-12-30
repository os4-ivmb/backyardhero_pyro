// Individual products are counted by unit. They never use a numbered shell pack.
export const singleShotLabels = {
  SINGLE_SHOT: "Single Shot",
  SINGLE_SHOT_ARTILLERY: "Single Shot Artillery",
  COMET: "Comet",
  MINE: "Mine",
};
export const singleShotTypes = Object.keys(singleShotLabels);
export const isSingleShot = type => singleShotTypes.includes(type);
export const singleShotOptions = Object.entries(singleShotLabels).map(([value, label]) => ({ value, label }));

export function singleShotTiming(item) {
  if (!isSingleShot(item.type)) return {};
  const optional = (value, label, max, integer = false) => {
    if (value == null || (typeof value === "string" && !value.trim())) return null;
    const n = Number(value);
    if (!["string", "number"].includes(typeof value) || !Number.isFinite(n) || n < 0 ||
        n > max || (integer && !Number.isInteger(n))) {
      throw new Error(`${label} must be ${integer ? "whole " : ""}seconds between 0 and ${max}.`);
    }
    return n;
  };
  return {
    lift_delay: optional(item.lift_delay, "Lift delay", 3600),
    youtube_link_start_sec: item.youtube_link
      ? optional(item.youtube_link_start_sec, "Video start", 86400, true) : null,
  };
}

export function inventoryDelayParts(item, cue) {
  const skipFuse = item?.type === "AERIAL_SHELL" && cue?.noFuseDelay;
  const fuse = skipFuse ? 0 : Number(item?.fuse_delay ?? item?.fuseDelay) || 0;
  const lift = item?.type === "AERIAL_SHELL" || isSingleShot(item?.type) ? Number(item.lift_delay) || 0 : 0;
  return { fuse, lift };
}

export function inventoryDelay(item, cue) {
  const { fuse, lift } = inventoryDelayParts(item, cue);
  return fuse + lift;
}
