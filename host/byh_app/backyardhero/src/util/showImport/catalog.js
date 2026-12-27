import { catalogRecordToInventoryPayload } from "../pyroImport.js";
import { singleShotTiming } from "../singleShot.js";
import { validateEffect, shellEntries } from "../simulation/effects.js";
import { checkCloudAuth } from "../../store/useCloudSyncStore.js";
import { catalogUrl, libraryItemUrl, PROFILE } from "../clientEnv.js";
import { libraryId, readLibraryIndex, libraryFeedback } from "../pyroLibrary.js";
import { parseMetadata, getSegments } from "../segments.js";
import { extractYouTubeVideoId } from "../youtube.js";
import { normalizeItemName } from "./itemMatch.js";

export { catalogRecordToInventoryPayload };

async function request(path, options) {
  const response = await fetch(path, { cache: "no-store", ...options });
  const data = await response.json().catch(() => null);
  if (response.status === 401) {
    checkCloudAuth(response);
    throw Object.assign(new Error(PROFILE === "local" ? "Sign in under Settings → Cloud to import or share items." : "Sign in to the cloud again."), { status: 401 });
  }
  if (!response.ok || !data) {
    throw Object.assign(new Error(data?.error || "The Pyro Library is unavailable."), { status: response.ok ? 502 : response.status });
  }
  return data;
}

export async function fetchLibrary(refresh = false) {
  const data = await request(catalogUrl(refresh));
  return { records: readLibraryIndex(data), stale: data.stale, downloaded: data.downloaded };
}

export async function fetchCatalogRecords() {
  return (await fetchLibrary()).records;
}

export async function resolveLibraryItem(record) {
  if (!libraryId.test(record?.id)) throw new Error("Refresh the Pyro Library first.");
  const item = await request(libraryItemUrl() + "?id=" + record.id);
  if (item.id !== record.id || !item.fw_name || !item.type || item.type !== record.type ||
      item.fw_name !== record.fw_name || item.brand !== record.brand) {
    throw new Error("This listing changed. Refresh the Pyro Library first.");
  }
  return catalogRecordToInventoryPayload(item);
}

export const sendFeedback = (body, signal) => libraryFeedback(libraryItemUrl(), body, signal).catch(error => {
  checkCloudAuth(error);
  throw error;
});

// Both inventory import and cue matching save before acknowledging a pull.
// A failed acknowledgement must never trigger a second inventory insert.
export async function importLibraryItem(record, create) {
  const payload = await resolveLibraryItem(record);
  const created = await create(payload);
  if (created?.id == null) throw new Error("Could not add this item to inventory.");
  const receipt = payload.metadata.pyroPullReceipt;
  const stats = receipt ? await sendFeedback({ action: "pull", id: record.id, receipt }).catch(() => null) : null;
  return { created, stats };
}

// Construct a public snapshot before leaving the app. Never spread an
// inventory item, metadata blob, section or pack description into this body.
export function publicProduct(item) {
  const meta = parseMetadata(item.metadata);
  const visual = part => part?.simulation3d ? validateEffect(part.simulation3d) : undefined;
  const sections = getSegments(item);
  const shells = shellEntries(item);
  const { lift_delay } = singleShotTiming(item);
  return {
    fw_name: item.name, type: item.type, brand: meta.manufacturer || "",
    duration: Number(item.duration || 0), yt_url: item.youtube_link || null,
    ...(lift_delay != null && { lift_delay }),
    // The library and YouTube links take whole seconds. A cake can have 12.5.
    youtube_link_start_sec: item.youtube_link && item.youtube_link_start_sec != null && item.youtube_link_start_sec !== ""
      ? Math.floor(Number(item.youtube_link_start_sec)) : undefined,
    simulation3d: visual(meta),
    segments: sections.length ? sections.map(s => ({
      id: s.id, name: s.name || "", duration: Number(s.duration || 0), color: s.color || undefined,
      // Guessed cuts can be guessed again from the durations.
      simulationRange: s.simulationRange && !meta.segmentsGuessed ? { startId: s.simulationRange.startId, afterId: s.simulationRange.afterId } : undefined,
      simulation3d: visual(s),
    })) : undefined,
    shells: shells.some(s => s.simulation3d) ? shells.map(s => ({
      number: s.number, simulation3d: visual(s),
    })) : undefined,
  };
}

export function shareLibraryItem(item) {
  return request(libraryItemUrl(), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(publicProduct(item)),
  });
}

/** Whether an item imported from the library still matches its entry. */
export async function isLibraryCopy(item) {
  const { pyroLibraryId: id } = parseMetadata(item.metadata);
  if (typeof id !== "string" || !libraryId.test(id)) return false;
  let entry;
  try { entry = await request(libraryItemUrl() + "?id=" + id); }
  catch (error) {
    // Sending a copy back would undo an admin's removal.
    if (error.status === 404) error.message = "The library entry this was imported from is gone. Share it from the item itself if it belongs there.";
    throw error;
  }
  // The saved link can be a different form of the same video.
  const facts = (part) => JSON.stringify({ ...publicProduct(part), yt_url: extractYouTubeVideoId(part.youtube_link) });
  return facts(catalogRecordToInventoryPayload(entry)) === facts(item);
}

// normalizedName -> [catalog records], for suggesting an import per cue label.
export function buildCatalogIndex(records) {
  const index = new Map();
  for (const rec of records || []) {
    const key = normalizeItemName(rec?.fw_name);
    if (!key) continue;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(rec);
  }
  return index;
}

// Best catalog suggestion for a label (first normalized-name match), or null.
export function suggestCatalogRecord(label, index) {
  const key = normalizeItemName(label);
  const hits = key ? index.get(key) || [] : [];
  return hits[0] || null;
}
