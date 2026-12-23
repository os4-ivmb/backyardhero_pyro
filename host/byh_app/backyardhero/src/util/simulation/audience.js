// The audience's spot on the show's map, stored in receiver_locations next
// to the receiver pins as { lat, lng }. Each receiver faces this point.
export const AUDIENCE_KEY = "_audience";

export const validPoint = (p) => Number.isFinite(p?.lat) && Math.abs(p.lat) <= 90 &&
  Number.isFinite(p?.lng) && Math.abs(p.lng) <= 180;

export const metersPerDegree = 6371000 * Math.PI / 180;

// Flat-earth offset in meters. +X is east and +Z points south, matching the
// 3D scene. Accurate to well under a foot across a show site.
export function offsetFrom(origin, point) {
  const delta = ((point.lng - origin.lng + 540) % 360) - 180;
  return {
    x: delta * metersPerDegree * Math.cos(origin.lat * Math.PI / 180),
    z: (origin.lat - point.lat) * metersPerDegree,
  };
}

export function pointAt(origin, { x, z }) {
  return {
    lat: origin.lat - z / metersPerDegree,
    lng: origin.lng + x / (metersPerDegree * Math.cos(origin.lat * Math.PI / 180)),
  };
}

// The camera yaw that views `from` from `to`. Zero looks north from the south.
export const yawToward = (from, to) => Math.atan2(to.x - from.x, to.z - from.z);
