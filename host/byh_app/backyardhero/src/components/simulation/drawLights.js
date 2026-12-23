import { sourceAt } from "../../util/simulation/lights.js";

// Beams are flat shapes drawn along the outline of each 3D cone, added to the
// frame like the fireworks. Overlapping layers soften the edge of a wash.
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const throwLength = 70; // meters of beam that haze can show
const lens = 0.09;
const layers = {
  wash: Array.from({ length: 10 }, (_, i) => [1 - i * 0.09, 0.035 + i * 0.006]),
  spot: [[1, 0.34], [0.93, 0.16]],
  beam: [[1, 0.42], [0.45, 0.5]],
};

// Colors in steps, so that a fade reuses the cached glow sprites.
const hex = (rgb) => "#" + rgb.map((v) => Math.min(255, Math.round(v / 17) * 17).toString(16).padStart(2, "0")).join("");

/** How much of a line from `from` can be seen before it passes the viewer.
 *  Returns the visible share as [start, end], or null. */
export function visibleSpan(point, steps = 24) {
  const seen = (s) => point(s).scale > 0;
  let first = -1, last = -1;
  for (let i = 0; i <= steps; i++) {
    if (!seen(i / steps)) {
      if (first >= 0) break;
      continue;
    }
    if (first < 0) first = i;
    last = i;
  }
  if (first < 0) return null;
  const edge = (inside, outside) => {
    for (let i = 0; i < 12; i++) {
      const mid = (inside + outside) / 2;
      if (seen(mid)) inside = mid;
      else outside = mid;
    }
    return inside;
  };
  return [
    first ? edge(first / steps, (first - 1) / steps) : 0,
    last < steps ? edge(last / steps, (last + 1) / steps) : 1,
  ];
}

/** Where a cone meets the ground, as points around its edge, or null. */
export function groundPool({ at, direction: d, half }, maxLength = throwLength) {
  if (d.y > -0.02 || at.y <= 0) return null;
  // Two directions across the beam.
  const flat = Math.hypot(d.x, d.z);
  const u = flat > 0.001 ? { x: -d.z / flat, y: 0, z: d.x / flat } : { x: 1, y: 0, z: 0 };
  const v = { x: d.y * u.z - d.z * u.y, y: d.z * u.x - d.x * u.z, z: d.x * u.y - d.y * u.x };
  const spread = Math.tan(Math.min(half, 1.4));
  return Array.from({ length: 28 }, (_, i) => {
    const turn = i / 28 * Math.PI * 2;
    const a = Math.cos(turn) * spread, b = Math.sin(turn) * spread;
    const ray = { x: d.x + u.x * a + v.x * b, y: d.y + u.y * a + v.y * b, z: d.z + u.z * a + v.z * b };
    // An edge that never comes down stops where the beam does.
    const s = ray.y < -0.001 ? Math.min(maxLength, -at.y / ray.y) : maxLength;
    return { x: at.x + ray.x * s, z: at.z + ray.z * s };
  });
}

function drawCone(ctx, project, { at, direction, half, pattern }, color, strength) {
  // Stop at the ground.
  const length = direction.y < -0.001 ? Math.min(throwLength, at.y / -direction.y) : throwLength;
  const point = (s) => project(at.x + direction.x * length * s, at.y + direction.y * length * s, at.z + direction.z * length * s);
  const span = visibleSpan(point);
  if (!span) return;
  const [start, end] = span;
  const spread = Math.tan(Math.min(half, 1.4));
  const radius = (s) => lens + spread * length * s;
  const a = point(start), b = point(end);
  const dx = b.x - a.x, dy = b.y - a.y, across = Math.hypot(dx, dy);
  const ra = radius(start) * a.scale, rb = Math.min(radius(end) * b.scale, 6000);
  // Looking into the beam there is no side to it, only a bright disc.
  if (across < Math.abs(rb - ra) * 0.35 || across < 1) {
    const size = clamp(Math.max(ra, rb), 4, 900);
    const light = ctx.createRadialGradient(a.x, a.y, 0, a.x, a.y, size);
    light.addColorStop(0, color + "88");
    light.addColorStop(0.4, color + "22");
    light.addColorStop(1, color + "00");
    ctx.globalAlpha = strength;
    ctx.fillStyle = light;
    ctx.fillRect(a.x - size, a.y - size, size * 2, size * 2);
    return;
  }
  // Light thins out as the cone widens. A tight beam carries much further.
  const fade = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
  const reach = pattern === "beam" ? 0.55 : pattern === "spot" ? 0.3 : 0.2;
  for (let i = 0; i <= 8; i++) {
    const s = start + (end - start) * (i / 8) ** 2;
    const p = point(s);
    const offset = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / (across * across), 0, 1);
    const left = Math.exp(-s / reach) * (1 - s) ** 0.6;
    fade.addColorStop(offset, color + Math.round(255 * clamp(left, 0, 1)).toString(16).padStart(2, "0"));
  }
  ctx.fillStyle = fade;
  const nx = -dy / across, ny = dx / across;
  for (const [share, alpha] of layers[pattern] || layers.wash) {
    // Never thinner than a hairline, however far away.
    const wa = Math.max(0.6, ra * share), wb = Math.max(0.6, rb * share);
    ctx.globalAlpha = clamp(alpha * strength, 0, 1);
    ctx.beginPath();
    ctx.moveTo(a.x + nx * wa, a.y + ny * wa);
    ctx.lineTo(b.x + nx * wb, b.y + ny * wb);
    ctx.lineTo(b.x - nx * wb, b.y - ny * wb);
    ctx.lineTo(a.x - nx * wa, a.y - ny * wa);
    ctx.fill();
  }
}

function drawPool(ctx, project, beam, color, level) {
  const edge = groundPool(beam);
  if (!edge) return;
  const points = edge.map(({ x, z }) => project(x, 0, z));
  if (points.some((p) => !p.scale)) return;
  const x = points.reduce((sum, p) => sum + p.x, 0) / points.length;
  const y = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  ctx.fillStyle = color;
  // The same light over a bigger patch of ground is dimmer.
  const area = clamp(1.4 / (1 + beam.at.y * Math.tan(Math.min(beam.half, 1.4)) * 0.35), 0.25, 1);
  // A wash has a soft edge and a spot a crisp one.
  const shares = beam.pattern === "wash" ? Array.from({ length: 10 }, (_, i) => 1 - i * 0.08) : [1, 0.94];
  for (const share of shares) {
    ctx.globalAlpha = (beam.pattern === "wash" ? 0.05 : 0.17) * level * area;
    ctx.beginPath();
    for (const p of points) ctx.lineTo(x + (p.x - x) * share, y + (p.y - y) * share);
    ctx.fill();
  }
}

/** Every light at one moment. `haze` is 0 for clear air to 1 for thick. */
export function drawLights(ctx, projectAt, lights, time, haze, sprite) {
  for (const light of lights) {
    const project = projectAt.get(light.pin);
    if (!project) continue;
    const { at } = light;
    const p = project(at.x, at.y, at.z);
    for (const source of light.sources) {
      const now = sourceAt(light, source, time);
      if (!now) continue;
      const color = hex(now.rgb);
      if (source.pattern !== "glow") {
        const beam = { at, direction: now.direction, half: source.half, pattern: source.pattern };
        if (haze > 0) drawCone(ctx, project, beam, color, haze * 1.7 * now.level);
        drawPool(ctx, project, beam, color, now.level);
      }
      if (!p.scale) continue;
      const size = clamp(p.scale * (source.pattern === "glow" ? 0.9 : 0.6), 5, 90);
      ctx.globalAlpha = Math.min(1, 0.25 + 0.75 * now.level);
      ctx.drawImage(sprite(color), p.x - size, p.y - size, size * 2, size * 2);
    }
  }
}

/** The lights themselves, so that a dark one can still be found. */
export function drawFixtures(ctx, projectAt, lights) {
  ctx.fillStyle = "#93a6c6";
  for (const { pin, at } of lights) {
    const project = projectAt.get(pin);
    const p = project?.(at.x, at.y, at.z);
    if (!p?.scale) continue;
    const size = clamp(p.scale * 0.16, 1.5, 9);
    ctx.fillRect(p.x - size, p.y - size, size * 2, size * 2);
  }
}
