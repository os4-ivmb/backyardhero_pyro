// DMX lights in the 3D scene. Everything is worked out from the playhead, so
// scrubbing needs no history.
import { COLOR_PARTS, dmxEntries, lookItems, lookSeconds, sortedFixtures } from "../dmx.js";
import { compileLevels } from "../dmxLevels.js";
import { axisPlace, fixtureSources, placeOf } from "../dmxSources.js";

const FEET = 0.3048;
const radians = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Receivers that have lights, as placeholders for `layoutOrigins`. */
export const lightReceivers = (showReceivers) => dmxEntries(showReceivers)
  .filter((entry) => entry.fixtures?.length);

/** How far open a dimmer or shutter channel is, 0 to 1. */
export function openness(channel, level) {
  const range = channel?.ranges?.find((r) => level >= r.from && level <= r.to);
  const label = range?.label || "";
  if (/\b(closed?|off|black\s?out)\b/i.test(label)) return 0;
  if (/\b(open|on|full|strobe|pulse|random|flash)/i.test(label)) return 1;
  if (range && !range.step && range.to > range.from) return (level - range.from) / (range.to - range.from);
  return level / 255;
}

/** Unit vector in the receiver's frame: +X to the audience's right, +Y up and
 *  +Z toward them. Pan turns counterclockwise from above, and tilt leans from
 *  straight up toward wherever pan faces. */
export function aim(pan, tilt, hanging = false) {
  const p = pan * radians, t = tilt * radians;
  const x = Math.sin(t) * Math.sin(p), y = Math.cos(t), z = Math.sin(t) * Math.cos(p);
  return hanging ? { x: -x, y: -y, z } : { x, y, z };
}

export function buildLights({ items, showReceivers, dmxTypes, originOf }) {
  const lights = [];
  let duration = 0, height = 0, reach = 0, depthReach = 0;
  for (const entry of lightReceivers(showReceivers)) {
    const looks = lookItems(items).filter((i) => String(i.zone) === String(entry.id) && i.dmx);
    for (const item of looks) duration = Math.max(duration, (Number(item.startTime) || 0) + lookSeconds(item.dmx));
    const levels = compileLevels(entry.fixtures, looks.map((i) => ({ start: (Number(i.startTime) || 0) * 1000, look: i.dmx })));
    const pin = originOf({ zone: entry.id });
    sortedFixtures(entry.fixtures).forEach((fixture, index, all) => {
      const mode = fixture.type?.mode;
      if (!mode?.channels) return;
      const place = placeOf(fixture, index, all.length);
      const at = { x: place.rightFt * FEET, y: Math.max(0.3, place.heightFt * FEET), z: place.forwardFt * FEET };
      height = Math.max(height, at.y);
      reach = Math.max(reach, Math.abs(at.x));
      depthReach = Math.max(depthReach, Math.abs(at.z));
      const address = (n) => fixture.address + n - 1;
      const groups = new Map((mode.groups || []).map((g) => [g.id, g]));
      const sources = fixtureSources(fixture, dmxTypes).map((source) => {
        const color = groups.get(source.color);
        const level = groups.get(source.level);
        // Everything that has to be open before this part shows any light.
        const gates = [...new Set([
          ...(color?.opens || []).map((o) => o.channel), level?.channel,
        ])].filter((n) => ["dimmer", "shutter"].includes(mode.channels[n - 1]?.does) || (n && n === level?.channel));
        return {
          name: source.name, pattern: source.pattern, half: clamp(source.angle ?? 0, 0, 170) / 2 * radians,
          parts: color ? COLOR_PARTS.filter((p) => color.channels?.[p.key])
            .map((p) => ({ rgb: p.rgb, channel: address(color.channels[p.key]) })) : null,
          gates: gates.map((n) => ({ channel: mode.channels[n - 1], address: address(n) })),
          pan: axisPlace(fixture, source.pan, "pan"), tilt: axisPlace(fixture, source.tilt, "tilt"),
        };
      });
      lights.push({ pin, at, name: fixture.name, fixture: fixture.id, place, sources, levels, address });
    });
  }
  return { lights, duration, height, reach, depthReach };
}

function degrees(axis, { levels, address }, ms) {
  const level = axis.fine ? levels.wideAt(address(axis.channel), address(axis.fine), ms) / 65535
    : levels.levelAt(address(axis.channel), ms) / 255;
  const turned = axis.min + level * (axis.max - axis.min) - axis.zero;
  return axis.flip ? -turned : turned;
}

/** What one part of a light shows at a time in seconds: { rgb, level,
 *  direction }, or null while it is dark. */
export function sourceAt(light, source, time) {
  const ms = Math.max(0, Math.round(time * 1000));
  const { levels, place } = light;
  let level = 1;
  for (const gate of source.gates) level = Math.min(level, openness(gate.channel, levels.levelAt(gate.address, ms)));
  if (level <= 0) return null;
  let rgb = [255, 255, 255];
  if (source.parts) {
    rgb = [0, 0, 0];
    for (const part of source.parts) {
      const share = levels.levelAt(part.channel, ms) / 255;
      for (let i = 0; i < 3; i++) rgb[i] += part.rgb[i] * share;
    }
    // Keep the hue at full strength and carry the brightness separately.
    const peak = Math.max(...rgb);
    if (peak <= 0) return null;
    level *= Math.min(1, peak / 255);
    rgb = rgb.map((v) => v / peak * 255);
  }
  const pan = source.pan ? degrees(source.pan, light, ms) : place.turn;
  const tilt = source.tilt ? degrees(source.tilt, light, ms) : place.lean;
  return { rgb, level, direction: aim(pan, tilt, place.mount === "hanging") };
}
