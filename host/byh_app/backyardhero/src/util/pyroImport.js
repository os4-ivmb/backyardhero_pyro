import { savedEffect } from "./simulation/effects.js";
import { isSingleShot, singleShotTiming } from "./singleShot.js";

// All import surfaces copy the catalog visual into the new inventory item.
// Subsequent admin edits do not overwrite a user’s own customizations.
export function catalogRecordToInventoryPayload(rec) {
  const type = !rec?.type || rec.type === "UNKNOWN" ? "GENERIC" : rec.type;
  const simulation3d = rec?.simulation3d ? savedEffect({ metadata: rec }) : null;
  const metadata = {};
  if (rec?.brand) metadata.manufacturer = rec.brand;
  if (rec?.id) metadata.pyroLibraryId = rec.id;
  // Reopening an imported copy can retry a missed acknowledgement safely.
  if (rec?.id && rec.receipt) metadata.pyroPullReceipt = rec.receipt;
  if (simulation3d) metadata.simulation3d = simulation3d;
  // The reviewed zero aligns the visual preview only. Keep timing profiles independent.
  if (simulation3d && Number.isInteger(rec.videoZeroMs) && rec.videoZeroMs >= 0 && rec.videoZeroMs <= 86400000) {
    const id = /^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/.exec(rec.yt_url)?.[1];
    if (id) metadata.simulationVideo = { videoId: id, offset: rec.videoZeroMs / 1000 - (rec.youtube_link_start_sec ?? 0) };
  }
  if (rec?.segments?.length) metadata.segments = rec.segments;
  if (rec?.shells?.length) metadata.pack_shell_data = { shells: rec.shells };
  let fuse_delay = null;
  let lift_delay = null;
  let burn_rate = null;
  let color = null;
  if (type === "FUSE") {
    burn_rate = 1.0;
    color = "#FFFFFF";
  } else if (isSingleShot(type)) {
    lift_delay = singleShotTiming(rec).lift_delay;
  } else if (type === "AERIAL_SHELL") {
    fuse_delay = 0.0;
    lift_delay = 0.0;
  }
  return {
    name: rec?.fw_name || "Unnamed",
    type,
    duration: rec?.duration && rec.duration > 0 ? rec.duration : null,
    fuse_delay,
    lift_delay,
    burn_rate,
    color,
    available_ct: 0,
    youtube_link: rec?.yt_url || null,
    youtube_link_start_sec: rec?.youtube_link_start_sec ?? null,
    image: null,
    metadata: Object.keys(metadata).length ? metadata : null,
    source: "imported",
  };
}
