// Upload the whole inventory to the contributor hub, but only what is complete.
//
// Fireworks go to the Pyro Library and DMX device types to the DMX Library.
// Fuses are never uploaded. Library entries cannot be edited afterwards, so
// anything with a gap stays here and is listed with what it still needs.
import { typeName } from "./dmx.js";
import { publicDeviceType } from "./dmxLibrary.js";
import { shareDmxLight } from "./dmxLibraryClient.js";
import { getSegments, parseMetadata } from "./segments.js";
import { isLibraryCopy, publicProduct, shareLibraryItem } from "./showImport/catalog.js";
import { savedEffect, shellEntries } from "./simulation/effects.js";
import { saveSections } from "./simulation/sections.js";
import { isSingleShot } from "./singleShot.js";
import { extractYouTubeVideoId, normalizeYouTubeUrl } from "./youtube.js";

const positive = (value) => Number(value) > 0 && Number.isFinite(Number(value));
const fix = (error) => `a fix: ${error.message.replace(/\.$/, "")}`;
const filled = (value) => value != null && String(value).trim() !== "";

/** The item as it is shared: sections up to date with their 3D, one form of video link. */
const prepared = (item) => ({
  ...item,
  metadata: saveSections(item),
  youtube_link: normalizeYouTubeUrl(item.youtube_link) || item.youtube_link,
});

function hasTiming(item) {
  if (item.type === "AERIAL_SHELL") return positive(item.lift_delay); // A new shell starts at 0.
  // The single shot form has a lift delay and no duration. 0 is a real answer.
  if (isSingleShot(item.type) && filled(item.lift_delay)) return true;
  return positive(item.duration);
}

// Only a visual somebody saved counts, not the one guessed from the name.
function has3d(item) {
  if (savedEffect(item)) return true;
  const parts = item.type === "AERIAL_SHELL" ? shellEntries(item) : getSegments(item);
  return parts.length > 0 && parts.every((part) => savedEffect(item, part));
}

/** What a firework still needs before it can be uploaded. */
export function itemGaps(raw) {
  const item = { ...raw, metadata: parseMetadata(raw.metadata) };
  const gaps = [];
  if (!filled(item.name)) gaps.push("a name");
  if (!hasTiming(item)) gaps.push(item.type === "AERIAL_SHELL" ? "a lift delay" : "a duration");
  if (getSegments(prepared(item)).some((s) => !positive(s.duration))) gaps.push("a duration for every section");
  if (!has3d(item)) gaps.push(shellEntries(item).length ? "a 3D preview for every shell" : "a 3D preview");
  if (!/^[\w-]{11}$/.test(extractYouTubeVideoId(item.youtube_link) || "")) gaps.push("a YouTube video");
  if (!gaps.length) {
    try { publicProduct(prepared(item)); } catch (error) { gaps.push(fix(error)); }
  }
  return gaps;
}

/** What a light still needs. Device types have no photo or video. */
export function lightGaps(raw) {
  let type;
  // Checks names, modes, channels, resting values, groups and preview parts.
  try { type = publicDeviceType(raw); } catch (error) { return [fix(error)]; }
  const gaps = [];
  const where = (mode) => (type.modes.length > 1 ? ` in ${mode.name}` : "");
  for (const mode of type.modes) {
    if (mode.channels.some((c) => !c.name && c.does === "other")) gaps.push(`a name or function for every channel${where(mode)}`);
    if (!mode.groups.length) gaps.push(`channel groups${where(mode)}`);
  }
  return gaps;
}

/** Split the inventory into what can be uploaded and what cannot, with reasons. */
export function planHubUpload(inventory, lights) {
  const plan = { ready: [], incomplete: [] };
  const add = (entry, gaps) => (gaps.length ? plan.incomplete.push({ ...entry, gaps }) : plan.ready.push(entry));
  for (const item of inventory) {
    if (item.type === "FUSE") continue;
    add({ key: `item:${item.id}`, kind: "item", name: item.name || "Unnamed", item }, itemGaps(item));
  }
  for (const light of lights) add({ key: `light:${light.id}`, kind: "light", name: typeName(light), light }, lightGaps(light));
  return plan;
}

const server = {
  shareItem: shareLibraryItem,
  shareLight: shareDmxLight,
  isCopy: isLibraryCopy,
};

/**
 * Upload one entry at a time. `tested` holds the keys of the lights tried on
 * real hardware. One rejected entry does not stop the rest. A lost sign-in or
 * connection does, because everything after it would fail the same way.
 * Running it again is safe: an unchanged entry is reported as already there.
 */
export async function runHubUpload(entries, { tested = new Set(), onProgress, stopped = () => false, api = server, pause = 200 } = {}) {
  const result = { added: 0, existing: 0, failed: [], left: 0, error: null };
  for (const [i, entry] of entries.entries()) {
    if (stopped()) { result.left = entries.length - i; break; }
    onProgress?.(i, entry);
    // The hub allows 10 requests a second, and an import can take two.
    if (i && pause) await new Promise((resolve) => { setTimeout(resolve, pause); });
    try {
      const { created } = await send(entry, tested, api);
      if (created) result.added += 1;
      else result.existing += 1;
    } catch (error) {
      if (!error.status || error.status === 401 || error.status === 429 || error.status >= 500) {
        result.error = error.message;
        result.left = entries.length - i;
        break;
      }
      result.failed.push({ key: entry.key, name: entry.name, error: error.message });
    }
  }
  return result;
}

async function send(entry, tested, api) {
  // The last check before anything leaves, whatever list the caller passed.
  const gaps = entry.kind === "light" ? lightGaps(entry.light) : itemGaps(entry.item);
  if (gaps.length || entry.item?.type === "FUSE") {
    throw Object.assign(new Error(gaps.length ? `Still needs ${gaps.join(", ")}.` : "Fuses are not uploaded."), { status: 400 });
  }
  if (entry.kind === "light") return api.shareLight(entry.light, tested.has(entry.key));
  const item = prepared(entry.item);
  // Importing an entry and sending it back unchanged would list it twice.
  if (await api.isCopy(item)) return { created: false };
  return api.shareItem(item);
}
