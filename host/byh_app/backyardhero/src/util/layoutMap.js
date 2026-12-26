// Receiver positions for the Show Layout map, stored per show in
// receiver_locations. A show without a location is laid out on a blank grid
// around 0,0 and its `_meta` has `unmapped: true`. The coordinates mean nothing
// there, but distances and directions are as real as on the satellite map.
import { cueNumber } from "./control.js";
import { dmxEntries } from "./dmx.js";
import { offsetFrom, pointAt, validPoint } from "./simulation/audience.js";

export const META_KEY = "_meta";
export const BLANK_VIEW = { lat: 0, lng: 0, zoom: 18 };

/** Items each receiver on the map has, or lights for one that runs lights.
 *  Every receiver in the show counts, used or not. An old show without its own
 *  receiver list gets all the hardware, so only the ones it uses count. */
export function layoutCounts(receivers, showReceivers, items) {
  const counts = new Map();
  const ownList = Array.isArray(showReceivers) && showReceivers.length > 0;
  const lights = new Map(dmxEntries(showReceivers).map((e) => [String(e.id), e.fixtures?.length || 0]));
  for (const [id, receiver] of Object.entries(receivers || {})) {
    if (lights.has(id)) continue;
    const zones = Object.entries(receiver?.cues || {});
    const count = (items || []).filter((item) => zones.some(
      ([zone, targets]) => item.zone === zone && targets.includes(cueNumber(item)))).length;
    if (count || ownList) counts.set(id, count);
  }
  return new Map([...counts, ...lights]);
}

/** Where the map opens, and whether that's the blank grid. */
export function layoutView(locations, defaultLocation) {
  const meta = locations?.[META_KEY];
  if (validPoint(meta)) {
    return { lat: meta.lat, lng: meta.lng, zoom: meta.zoom ?? defaultLocation?.zoom ?? 18, blank: !!meta.unmapped };
  }
  // Pins saved without a view were placed on a real map.
  const place = validPoint(defaultLocation) ? defaultLocation : pinsOf(locations)[0]?.[1];
  if (place) return { lat: place.lat, lng: place.lng, zoom: place.zoom ?? 18, blank: false };
  return { ...BLANK_VIEW, blank: true };
}

const pinsOf = (locations) => Object.entries(locations || {})
  .filter(([key, p]) => key !== META_KEY && validPoint(p));

/** Positions for new receivers on a grid around `center`, about 110 ft apart,
 *  keeping clear of the `taken` points. */
export function seedPositions(center, ids, taken = []) {
  const step = 33;
  const offsets = taken.map((p) => offsetFrom(center, p));
  const cols = Math.ceil(Math.sqrt(ids.length + taken.length));
  const middle = (cols - 1) / 2;
  const out = {};
  // Adds rows until every receiver has a free spot.
  for (let i = 0, next = 0; next < ids.length; i++) {
    const x = ((i % cols) - middle) * step;
    const z = (middle - Math.floor(i / cols)) * step;
    if (offsets.some((o) => Math.hypot(o.x - x, o.z - z) < step * 0.9)) continue;
    out[ids[next++]] = pointAt(center, { x, z });
  }
  return out;
}

/** Move a layout off the blank grid to a real place, keeping every distance. */
export function moveLayout(locations, place) {
  const pins = pinsOf(locations);
  if (!pins.length) return { ...locations };
  const mean = (key) => pins.reduce((sum, [, p]) => sum + p[key], 0) / pins.length;
  const middle = { lat: mean("lat"), lng: mean("lng") };
  return {
    ...locations,
    ...Object.fromEntries(pins.map(([key, p]) => [key, pointAt(place, offsetFrom(middle, p))])),
  };
}
