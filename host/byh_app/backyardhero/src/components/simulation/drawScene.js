import { densities, sample, starPath, starPosition } from "./starPaths.js";
import { visibleEvents } from "../../util/simulation/scene.js";
import { drawFixtures, drawLights } from "./drawLights.js";
import { yawToward } from "../../util/simulation/audience.js";

// World-space positions are evaluated analytically at the playhead. No
// simulation history, per-particle DOM nodes, or replay from zero on seek.
const tau = Math.PI * 2;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Stand at the audience's spot at eye height. The default aim splits the
// angle between the outermost receivers, keeps the ground at the bottom of
// the frame and fits the tallest effect above it.
// view.yaw and view.pitch turn the head away from that aim.
const eyeHeight = 1.6;
function audienceCamera(scene, w, h, view) {
  const { x: eyeX, z: eyeZ, yaw: middle } = scene.audience;
  const ground = Math.min(0, scene.floor || 0) - eyeHeight;
  const top = Math.max(1, scene.height - eyeHeight);
  let low = 0, high = 0, left = Infinity, right = -Infinity;
  for (const pin of scene.pins) {
    const turn = yawToward(pin, scene.audience) - middle;
    const bearing = Math.atan2(Math.sin(turn), Math.cos(turn));
    left = Math.min(left, bearing);
    right = Math.max(right, bearing);
    const away = Math.max(1, Math.hypot(pin.x - eyeX, pin.z - eyeZ));
    low = Math.min(low, Math.atan2(ground, away));
    high = Math.max(high, Math.atan2(top, away));
  }
  const yaw = scene.pins.length ? middle + (left + right) / 2 : middle;
  low -= 0.06;
  // Never narrower than about 40 degrees, so a distant show looks distant.
  const half = clamp((high - low) * 0.52, 0.35, 0.78);
  const aim = low + half;
  const orient = (heading, tilt) => {
    const cos = Math.cos(heading), sin = Math.sin(heading);
    const level = Math.cos(tilt), lift = Math.sin(tilt);
    return (x, y, z) => {
      const dx = x - eyeX, dz = z - eyeZ, rise = y - eyeHeight;
      const ahead = -(dx * sin + dz * cos);
      return {
        across: dx * cos - dz * sin,
        depth: ahead * level + rise * lift,
        up: rise * level - ahead * lift,
      };
    };
  };
  const straight = orient(yaw, aim);
  let widest = 0;
  for (const pin of scene.pins) {
    for (const y of [0, scene.height]) {
      const { across, depth } = straight(pin.x, y, pin.z);
      if (depth > 1) widest = Math.max(widest, (Math.abs(across) + (scene.reach || 0)) / depth);
    }
  }
  // Widen for the outer receivers, up to about 110 degrees across.
  const across = widest ? Math.max(w * 0.35, w * 0.46 / widest) : Infinity;
  const focal = Math.min(h / 2 / Math.tan(half), across) * view.zoom;
  const tilt = clamp(aim + view.pitch, -0.35, 1.45);
  const locate = orient(yaw + view.yaw, tilt);
  const project = (x, y, z) => {
    const { across, depth, up } = locate(x, y, z);
    const scale = focal / Math.max(0.5, depth);
    // Points behind the viewer keep an off-screen position for trails that
    // cross the edge, but have no size of their own.
    return { x: w / 2 + across * scale, y: h / 2 - up * scale, scale: depth > 0.5 ? scale : 0 };
  };
  project.horizon = Math.max(1, h / 2 + focal * Math.tan(tilt));
  return project;
}

// Projects points measured from a receiver, turned to face the audience.
function pinPoint(project, pin, audienceYaw) {
  const facing = pin.yaw ?? audienceYaw;
  const cos = Math.cos(facing), sin = Math.sin(facing);
  return (x, y, z) => project(pin.x + x * cos + z * sin, y, pin.z - x * sin + z * cos);
}

export function cameraFor(scene, w, h, view, audienceYaw = 0) {
  if (view.eye && scene.audience) return audienceCamera(scene, w, h, view);
  const { yaw, pitch, zoom } = view;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const up = Math.cos(pitch), tilt = Math.sin(pitch);
  const floor = scene.floor || 0;
  const extent = Math.max(scene.height, scene.referenceHeight || 0) - floor;
  let span = 0, depth = 0;
  for (const { x, z } of scene.pins) {
    span = Math.max(span, Math.abs(x * cos - z * sin));
    depth = Math.max(depth, Math.abs(x * sin + z * cos));
  }
  const reach = scene.reach || 0, depthReach = scene.depthReach || 0;
  const facing = Math.abs(Math.cos(yaw - audienceYaw)), side = Math.abs(Math.sin(yaw - audienceYaw));
  depth += reach * side + depthReach * facing;
  const focal = h * 1.48;
  const distance = depth + Math.max(
    (extent + 2 * depth * Math.abs(tilt)) * 1.23 * focal / h,
    (span + Math.max(extent * 0.43, reach * facing + depthReach * side)) * 2.3 * focal / w,
  );
  let centerX = w / 2, centerY = h * 0.48, scaleFactor = focal;
  const project = (x, y, z) => {
    const across = x * cos - z * sin;
    const toward = x * sin + z * cos;
    const rise = y - floor - extent * 0.47;
    const scale = scaleFactor / Math.max(distance * 0.12, distance - toward * up - rise * tilt);
    return { x: centerX + across * scale, y: centerY - (rise * up - toward * tilt) * scale, scale };
  };

  // Fit the projected pins, including perspective and estimated positions.
  // The map origin need not be in the middle of their on-screen bounds.
  if (view.fit && scene.pins.length) {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    const include = ({ x, y }) => {
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    };
    for (const pin of scene.pins) include(project(pin.x, 0, pin.z));
    const single = Math.max(right - left, bottom - top) < 1;
    // Lights stand around their receiver, not on it.
    if (!single) for (const { pin, at } of scene.lights || []) {
      include(pinPoint(project, pin, audienceYaw)(at.x, at.y, at.z));
    }
    // Leave room for the toolbar and receiver names on deep layouts.
    // A single or coincident pin keeps the full-height overview scale.
    const baseline = h - Math.min(h * 0.2, Math.max(24, h * 0.09));
    const available = baseline - Math.min(38, h * 0.3);
    const fit = single ? 1 :
      Math.min(w * 0.7 / (right - left), available / (bottom - top));
    const magnification = fit * zoom;
    centerX -= ((left + right) / 2 - centerX) * magnification;
    centerY = baseline - (bottom - centerY) * magnification;
    scaleFactor *= magnification;
  } else {
    scaleFactor *= zoom;
  }
  return project;
}

// Hold the initial color, then ease into the target while the stars are
// still bright. Reuse shades across frames and overlapping launches.
function fadeMix(progress) {
  const t = clamp((progress - 0.2) / 0.5, 0, 1);
  return Math.round(t * t * (3 - 2 * t) * 64) / 64;
}

function fadeColor(from, to, mix) {
  if (!to || !mix || from === to) return from;
  if (mix === 1) return to;
  const start = parseInt(from.slice(1), 16), end = parseInt(to.slice(1), 16);
  let rgb = 0;
  for (let shift = 0; shift <= 16; shift += 8) {
    const a = (start >> shift) & 255, b = (end >> shift) & 255;
    rgb |= Math.round(a + (b - a) * mix) << shift;
  }
  return "#" + rgb.toString(16).padStart(6, "0");
}

// Keep the event itself stable for cached paths and out-of-order seeks.
function paletteAt(event, progress) {
  if (!event.fadeTo) return event;
  const mix = fadeMix(progress);
  if (!mix) return event;
  const colors = event.colors.map(color => fadeColor(color, event.fadeTo, mix));
  return {
    colors,
    color: colors[event.colors.indexOf(event.color)],
    accent: colors[event.colors.indexOf(event.accent)],
  };
}

// Cache the gradient sprites. Color is always a validated #RRGGBB triplet.
const sprites = new Map();
function sprite(color) {
  if (sprites.has(color)) return sprites.get(color);
  const tile = document.createElement("canvas");
  tile.width = tile.height = 64;
  const ctx = tile.getContext("2d");
  const light = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  light.addColorStop(0, "#ffffff");
  light.addColorStop(0.09, color);
  light.addColorStop(0.24, color + "88");
  light.addColorStop(0.54, color + "24");
  light.addColorStop(1, color + "00");
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, 64, 64);
  if (sprites.size >= 96) sprites.delete(sprites.keys().next().value);
  sprites.set(color, tile);
  return tile;
}

function sky(ctx, w, h, project, scene, labels, compact) {
  const base = project(0, 0, 0);
  const horizon = project.horizon ?? clamp(base.y - h * 0.09, h * 0.24, h);
  const sky = ctx.createLinearGradient(0, 0, 0, horizon);
  sky.addColorStop(0, "#020513");
  sky.addColorStop(0.68, "#0c1630");
  sky.addColorStop(1, "#28365a");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 220; i++) {
    ctx.fillStyle = i % 4 === 0 ? "#ffefd58c" : "#b0c9ff55";
    ctx.fillRect(sample(i) * w, sample(i + 309) * horizon, i % 5 ? 1 : 1.6, 1);
  }
  for (let layer = 0; layer < 2; layer++) {
    ctx.fillStyle = layer ? "#08101f" : "#141f39";
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let x = 0; x <= w + 4; x += 4) {
      const contour = 0.025 * Math.sin(x / 87 + layer) + 0.014 * Math.cos(x / 29) + 0.012 * sample(x);
      ctx.lineTo(x, horizon + h * (contour + layer * 0.046 - 0.03));
    }
    ctx.lineTo(w, h);
    ctx.fill();
  }
  if (compact) return;
  const unit = base.scale ? Math.max(1, 22 / base.scale) : 5;
  ctx.beginPath();
  for (let i = -Math.ceil(w / 24); i <= Math.ceil(w / 24); i++) {
    for (let j = -4; j <= 5; j++) {
      const p = project(i * unit, 0, j * unit);
      if (p.y > horizon && p.y < h && p.x > 0 && p.x < w) ctx.rect(p.x, p.y, 1.4, 1.4);
    }
  }
  ctx.fillStyle = "#7695c352";
  ctx.fill();
  ctx.font = "11px ui-monospace, monospace";
  ctx.textAlign = "center";
  if (!labels) {
    // Keep a visible height reference even when the preview auto-fits.
    const height = scene.events.reduce((peak, event) =>
      Math.max(peak, (event.elevation || 0) + event.height * (event.vertical ?? 1)), 0);
    const top = project(0, height, 0);
    ctx.strokeStyle = "#a4c5eb66";
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(20, top.y);
    ctx.lineTo(w / 2, top.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#bfd6ee";
    ctx.textAlign = "left";
    ctx.fillText(Number(height.toFixed(1)) + " m", 20, top.y - 5);
  }
  const occupied = [];
  for (const pin of scene.pins) {
    const p = project(pin.x, 0, pin.z);
    if (!p.scale) continue;
    ctx.fillStyle = pin.mapped ? "#6edafc" : "#ffd28b";
    ctx.beginPath();
    ctx.ellipse(p.x, p.y, 4, 2, 0, 0, tau);
    ctx.fill();
    if (labels && !occupied.some((q) => Math.abs(p.x - q.x) < 56 && Math.abs(p.y - q.y) < 14)) {
      ctx.fillText(pin.id, p.x, p.y + 15, 105);
      occupied.push(p);
    }
  }
}

function crackle(glow, p, pulse, angle, scale, opacity = 1) {
  if (pulse <= 0 || pulse >= 1) return;
  for (let k = 0; k < 5; k++) {
    const off = angle + k * tau / 5;
    const d = pulse * scale * 11;
    glow({ x: p.x + Math.cos(off) * d, y: p.y + Math.sin(off) * d }, "#ffe6a6", 5, (1 - pulse) * opacity);
  }
}

// Smoke uses translucent, non-additive puffs. The same seeded puff
// positions can be sampled directly in a continuous plume or one shell.
function cloud(ctx, project, glow, event, palette, elapsed, budget, ground, flame) {
  const { height, seed, spread, vertical = 1, depthSpread = 0 } = event;
  const count = Math.min(48, budget);
  if (!flame) ctx.globalCompositeOperation = "source-over";
  for (let i = 0; i < count; i++) {
    const key = seed * 97 + i, angle = tau * sample(key);
    const cycle = elapsed * Math.max(1, event.life / 2);
    const t = ground && !flame ? (cycle + i / count) % 1 : elapsed;
    if (ground && !flame && t > cycle) continue;
    const width = ground ? 0.19 : flame ? 0.2 : 0.33;
    const d = width * Math.sqrt(sample(key + 49)) * Math.sqrt(t);
    const x = Math.sin(angle) * d + (ground ? t * 0.29 : spread);
    const y = (ground ? t * 0.89 : vertical + 0.09 * t) + Math.cos(angle) * d;
    const z = (ground ? 0 : depthSpread) + d * (sample(key + 88) - 0.5);
    const p = project(x * height, y * height, z * height);
    const size = p.scale * height * (ground ? 0.4 : 0.28) * (0.35 + t);
    const color = palette.colors[i % palette.colors.length];
    if (flame) {
      glow(p, t < 0.28 ? color : "#ff6123", size * 0.76, (1 - t) ** 2 * 0.34);
    } else {
      const puff = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, size);
      puff.addColorStop(0, color + "af");
      puff.addColorStop(1, color + "00");
      ctx.globalAlpha = (1 - t) * Math.min(1, (1 - elapsed) * 5);
      ctx.fillStyle = puff;
      ctx.fillRect(p.x - size, p.y - size, size * 2, size * 2);
    }
  }
  ctx.globalCompositeOperation = "lighter";
}

// Each slot emits a stream of sparks. Derive a spark's birth time and
// trajectory directly from the cursor so a seek needs no warm-up.
function drawFountain(ctx, project, glow, event, palette, age, budget) {
  const { fountainType: type, height, life, seed, spread, finish } = event;
  const { color, colors } = palette;
  const waterfall = type === "waterfall";
  const jet = type === "gerb";
  const count = Math.min(budget, waterfall ? 215 : 165);
  const cycle = Math.min(life, waterfall ? 1.55 : 1.3);
  const fade = Math.min(1, (life - age) / (cycle * 0.35));
  const source = project(0, 0, 0);
  const scale = clamp(height * source.scale / 135, 0.55, 1.6);
  if (type === "smoke plume" || type === "fireball") {
    // A small colored source remains visible below the smoke.
    glow(source, color, 8 * scale, fade);
    return cloud(ctx, project, glow, event, palette, age / life, budget, true, type === "fireball");
  }
  if (type === "flare" || type === "ground strobe" || type === "ground flash") {
    const pulse = type === "ground flash" ? Math.max(0, 1 - age / 0.32) ** 2 : type === "flare" ? 0.92 + 0.08 * Math.cos(age * 37) : 0.035 + 0.965 * Math.cos(age * 7) ** 12;
    const tip = project(0, height * (type === "flare" ? 0.18 : 0.025), 0);
    glow(tip, color, (type === "ground flash" ? 125 : 75) * scale, fade * pulse);
    glow(tip, color, 23 * scale, fade * pulse);
    return;
  }
  const wheel = type === "wheel", bloom = type === "ground bloom";
  if (!waterfall && !wheel) {
    const flicker = 0.9 + 0.1 * Math.sin(age * 44 + seed);
    glow(source, color, 42 * scale, 0.8 * fade * flicker);
    glow(source, "#fff3ce", 13 * scale, fade);
  }
  for (let i = 0; i < count; i++) {
    const slot = seed * 349 + i;
    const period = cycle * (0.77 + 0.23 * sample(slot));
    const phase = age / period + (i * 0.618034) % 1;
    const generation = Math.floor(phase);
    const u = phase - generation;
    const born = age - u * period;
    if (born < 0) continue;
    const key = slot + generation * 977;
    const r = sample(key + 171);
    const angle = sample(key + 461) * tau;
    const width = jet ? 0.16 : type === "fan" || type === "spinner" ? 0.14 : 0.78;
    const scatter = width * Math.sqrt(sample(key + 802));
    let dx = Math.cos(angle) * scatter + (event.angle == null ? spread : 0);
    let dz = Math.sin(angle) * scatter;
    let peak = jet ? 0.57 + 0.43 * r : 0.36 + 0.64 * r;
    if (type === "fan") {
      const lane = i % 3 - 1;
      dx += lane * 0.95;
      peak *= lane ? 0.8 : 1;
    } else if (type === "spinner") {
      // Opposed streams rotate in depth. Sparks keep their initial heading.
      const turn = born * 5.4 + seed + (i % 2) * Math.PI;
      dx += Math.cos(turn) * 0.95;
      dz += Math.sin(turn) * 0.95;
    } else if (type === "pulsing") {
      peak *= 0.25 + 0.75 * (0.5 + 0.5 * Math.cos(born * 4.8)) ** 2;
    }
    const spinAngle = born * (wheel ? 8 : 13) + seed + (wheel && i % 2 ? Math.PI : 0);
    const fish = finish === "fish";
    const position = (t) => {
      if (wheel || bloom) {
        const cos = Math.cos(spinAngle), sin = Math.sin(spinAngle);
        const reach = 0.58 * t + scatter * t * 0.2;
        const x = wheel ? cos * 0.17 - sin * reach : cos * reach;
        const y = wheel ? 0.53 + sin * 0.17 + cos * reach - 0.3 * t * t : 0.38 * peak * t * (1 - t);
        const z = wheel ? dz * t * 0.12 : sin * reach;
        const bend = fish ? 0.045 * Math.sin(24 * t + angle) : 0;
        return project(height * (x + bend), height * y, height * z);
      }
      const drift = event.angle == null ? 0 : (waterfall ? 1 : peak * 4 * t * (1 - 0.6 * t)) / 1.56;
      const x = (waterfall ? (r - 0.5) * 1.15 + dx * t * 0.12 : dx * t) + spread * drift;
      const y = waterfall ? (event.vertical ?? 1) - t * t : peak * 4 * t * (1 - t) * (event.vertical ?? 1);
      const z = dz * t * (waterfall ? 0.13 : 1) + (event.depthSpread || 0) * drift;
      if (!fish) return project(height * x, height * y, height * z);
      // Each swimming spark turns independently, following the same
      // continuous path for its head and its fading trail.
      const turn = angle + (14 + r * 12) * t;
      const bend = 0.105 * Math.sin(t * Math.PI);
      return project(height * (x + bend * Math.sin(turn)), height * y, height * (z + bend * Math.cos(turn)));
    };
    const head = position(u);
    const shade = bloom ? colors[Math.min(colors.length - 1, Math.floor(age / life * colors.length))] :
      colors[Math.floor(sample(key + 910) * colors.length)];
    const twinkle = finish === "strobe" ? 0.1 + 0.9 * Math.cos(angle + u * 22) ** 6 :
      0.82 + 0.18 * Math.cos(angle + u * 31);
    const alpha = fade * twinkle * Math.min(1, (1 - u) * (waterfall ? 5 : 2.2));
    ctx.strokeStyle = shade;
    ctx.globalAlpha = alpha * 0.62;
    ctx.lineWidth = 0.95 * scale;
    ctx.beginPath();
    ctx.moveTo(head.x, head.y);
    const steps = fish ? 5 : 1;
    for (let j = 1; j <= steps; j++) {
      const trail = position(Math.max(0, u - j * (fish ? 0.025 : jet || waterfall ? 0.085 : 0.043)));
      ctx.lineTo(trail.x, trail.y);
    }
    ctx.stroke();
    glow(head, shade, (3.2 + r * 2) * scale, alpha);
    if (finish === "glitter") glow(head, "#fff5ca", 8 * scale, fade * glint(u, r));
    if (finish === "crackle") crackle(glow, head, (u - 0.35 - 0.37 * r) * 10, angle, scale, fade);
  }
}

// Fish open like a brocade. Each star then steers independently in 3D.
// Cache only stars actually drawn and release their paths with the scene.
const fishPaths = new WeakMap();
function fishTurns(event, star) {
  let paths = fishPaths.get(event);
  if (!paths) fishPaths.set(event, paths = []);
  if (paths[star]) return paths[star];

  const turns = [];
  const seed = event.seed * 7919 + star * 101;
  let heading = sample(seed) * tau;
  let x = 0, y = 0, z = 0;
  let start = 0.12 + sample(seed + 1) * 0.1;
  for (let n = 0; start < 0.93; n++) {
    const key = seed + n * 9;
    heading += (sample(key + 2) < 0.5 ? -1 : 1) * (1.25 + sample(key + 3) * 1.65);
    const speed = 1.45 + sample(key + 4) * 0.95;
    const vertical = (sample(key + 5) - 0.5) * 1.6;
    const horizontal = speed * Math.sqrt(1 - vertical * vertical);
    const vx = Math.cos(heading) * horizontal, vy = vertical * speed, vz = Math.sin(heading) * horizontal;
    turns.push({ start, blend: 0.025 + sample(key + 6) * 0.04, dx: vx - x, dy: vy - y, dz: vz - z });
    x = vx;
    y = vy;
    z = vz;
    start += 0.11 + sample(key + 7) * 0.095;
  }
  paths[star] = turns;
  return turns;
}

// Integrate each short change in velocity analytically. The curve stays
// continuous through a turn and can be sampled at any earlier trail point.
export function fishOffset(event, star, t) {
  let x = 0, y = 0, z = 0;
  for (const turn of fishTurns(event, star)) {
    const dt = t - turn.start;
    if (dt <= 0) break;
    const d = dt < turn.blend ? dt * dt / (2 * turn.blend) : dt - turn.blend / 2;
    x += turn.dx * d;
    y += turn.dy * d;
    z += turn.dz * d;
  }
  return { x, y, z };
}

// Each comet follows a smooth seeded curve in the plane perpendicular to
// its heading. Sample the same curve for every point on the trailing sparks.
const scramblers = new WeakMap();
export function scramblerPath(event) {
  if (scramblers.has(event)) return scramblers.get(event);
  const wave = key => {
    const turns = tau * (1.5 + 1.2 * sample(key));
    const phase = tau * sample(key + 1);
    const ripple = tau * (3.3 + 1.8 * sample(key + 2));
    const offset = tau * sample(key + 3);
    return t => 0.05 * Math.sin(turns * t + phase) + 0.022 * Math.sin(ripple * t + offset);
  };
  const across = wave(event.seed * 101), depth = wave(event.seed * 101 + 4);
  const pitch = (90 - (event.depthAngle ?? 90)) * Math.PI / 180;
  const cos = Math.cos(pitch), sin = Math.sin(pitch);
  const up = Math.cos((90 - (event.angle ?? 90)) * Math.PI / 180);
  const path = t => {
    // Both endpoints stay fixed, including for tilted multi-fire shots.
    const envelope = 4 * t * (1 - t);
    const side = across(t) * envelope;
    const back = depth(t) * envelope;
    const drop = event.spread / 1.56 * side;
    return {
      x: event.spread * t + up * side,
      y: (event.vertical ?? 1) * t * (1.56 - 0.56 * t) - drop * cos - back * sin,
      z: (event.depthSpread || 0) * t - drop * sin + back * cos,
    };
  };
  scramblers.set(event, path);
  return path;
}

// Normalized 3D paths. The branches share the exact end of the stem, and
// keep some of its forward motion. Different comets split at different times.
const crossettes = new WeakMap();
export function crossettePaths(event) {
  if (crossettes.has(event)) return crossettes.get(event);
  const { seed, spread } = event;
  // Keep the stems of a moving row in step. Independent random rise times
  // can otherwise make a later light split before the first one.
  const split = event.liftDelay != null ? event.liftDelay / event.life :
    event.sweeping ? 0.32 : 0.45 + sample(seed * 23) * 0.13;
  const depth = event.angle == null ? (sample(seed * 97) - 0.5) * 0.17 : event.depthSpread || 0;
  const top = event.vertical ?? (0.92 + sample(seed * 127) * 0.08);
  const curve = event.angle == null ? 0.65 : 0.56;
  const stem = (t) => ({ x: spread * t, y: top * t * (1 + curve * (1 - t)), z: depth * t });
  const rotation = sample(seed + 97) * tau;
  const tilt = (sample(seed + 381) - 0.5) * 1.75;
  const branches = Array.from({ length: 4 }, (_, i) => {
    const angle = rotation + i * tau / 4;
    const speed = 0.28 + 0.09 * sample(seed * 91 + i);
    const side = Math.cos(angle) * speed;
    const dx = side * Math.cos(tilt) + spread * 0.23;
    const dy = Math.sin(angle) * speed + 0.12;
    const dz = side * Math.sin(tilt) + depth * 0.23;
    return (t) => {
      const d = t * (1.55 - 0.55 * t);
      return { x: spread + d * dx, y: top + d * dy - 0.38 * t * t, z: depth + d * dz };
    };
  });
  const paths = { stem, branches, split };
  crossettes.set(event, paths);
  return paths;
}

// All strands of a horsetail share one heading, with a little variation in
// speed and direction. Drag slows their outward drift as gravity bends them.
export function horsetailPath(event, strand) {
  const key = event.seed * 283;
  const side = Math.sign(event.spread) || (sample(key) < 0.5 ? -1 : 1);
  const heading = (sample(key + 1) - 0.5) * 1.7;
  const r = sample(key + strand * 7 + 2);
  const fan = sample(key + strand * 7 + 3) - 0.5;
  const speed = 0.15 + 0.12 * r;
  const dx = side * Math.cos(heading + fan * 0.52) * speed;
  const dz = Math.sin(heading + fan * 0.52) * speed;
  const dy = 0.05 + sample(key + 4) * 0.12 + fan * 0.14;
  const drop = 0.5 + 0.12 * sample(key + strand * 7 + 5);
  return (t) => {
    const drift = 1 - Math.exp(-3.4 * t);
    return { x: event.spread + drift * dx, y: (event.vertical ?? 1) + drift * dy - drop * t * t,
      z: (event.depthSpread || 0) + drift * dz };
  };
}

// Trace the split branches or horsetail strands along their own paths.
function drawTrails(ctx, project, glow, event, palette, height, u, budget) {
  const { seed, finish } = event;
  const { color, colors } = palette;
  const point = (p) => project(p.x * height, p.y * height, p.z * height);
  const scale = clamp(point({ x: 0, y: 1, z: 0 }).scale * height / 180, 0.6, 1.65);
  function trace(path, t, history, shade, width, opacity, samples, key) {
    const head = point(path(Math.min(t, 1)));
    let last = head;
    ctx.strokeStyle = shade;
    for (let k = 1; k <= samples; k++) {
      const past = t - history * k / samples;
      const p = point(path(Math.max(0, past)));
      const texture = event.tailEffect;
      const sparkle = texture === "strobe" ? 0.1 + 0.9 * Math.cos(39 * past) ** 6 :
        texture === "glitter" || texture === "crackle" ? Math.sin(key + k * 23 + past * 28) ** 4 : 1;
      const brightness = opacity * (1 - k / (samples + 1)) * sparkle;
      ctx.globalAlpha = brightness;
      ctx.lineWidth = width * scale * (1 - 0.62 * k / samples);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      const spark = sample(key + k * 13 + Math.floor(t * 29));
      glow(p, shade, 3.8 * width * scale, brightness * 0.46);
      if (texture === "crackle" && sparkle > 0.7) crackle(glow, p, k / samples, key, scale, brightness);
      if (spark > 0.56) glow({ x: p.x + (spark - 0.78) * 11, y: p.y + spark * 2 },
        event.style === "crossette" ? shade : "#ffcd7e", 2.4 * scale, brightness * spark);
      last = p;
      if (past <= 0) break;
    }
    glow(head, shade, 7 * width * scale, opacity);
    return head;
  }

  if (event.style === "crossette") {
    const { stem, branches, split } = crossettePaths(event);
    const samples = clamp(Math.floor(budget / 5), 5, 28);
    const age = (u - split) / (1 - split);
    if (age < 0.12) glow(point(stem(1)), color, 14 * scale, 1 - age / 0.12);
    const opacity = Math.min(1, (1 - age) * 2.5);
    for (let i = 0; i < branches.length; i++) {
      trace(branches[i], age, 0.37, color, 1.23, opacity, samples, seed * 17 + i);
    }
    return;
  }

  const count = Math.min(25, Math.max(5, Math.floor(budget / 3)));
  const steps = budget > 100 ? 14 : budget > 45 ? 8 : 4;
  for (let i = 0; i < count; i++) {
    const key = seed * 139 + i;
    const t = u / (0.74 + sample(key) * 0.26);
    if (t >= 1) continue;
    const shade = colors[i % colors.length];
    const flicker = finish === "strobe" ? 0.1 + 0.9 * Math.cos(49 * t + key) ** 6 :
      0.58 + 0.42 * Math.sin(27 * t + key) ** 2;
    const alpha = Math.min(0.54, t * 2.8, (1 - t) * 1.35) * flicker;
    const tip = trace(horsetailPath(event, i), t, 0.34, shade, 0.59, alpha, steps, key);
    if (finish === "glitter") glow(tip, "#fff4bc", 8 * scale, glint(t, sample(key)));
    if (finish === "crackle") crackle(glow, tip, (t - 0.53 - 0.22 * sample(key + 39)) * 6, key, scale, alpha);
  }
}

// A glitter particle brightens once. A strobe star keeps relighting.
function glint(t, r) {
  return Math.max(0, 1 - Math.abs(t - (0.21 + 0.62 * r)) * 23);
}

function drawRising(project, glow, event, color, t, budget) {
  const { height, vertical = 1, spread, depthSpread = 0, seed } = event;
  const wheel = event.style === "girandola";
  const opacity = Math.min(1, (1 - t) * 5);
  const count = wheel ? Math.min(144, budget) : 1;
  for (let i = 0; i < count; i++) {
    const past = i / count;
    const u = t - past * 0.32;
    if (u < 0) break;
    const angle = seed + 25 * u + (i % 2) * Math.PI;
    const radius = wheel ? 0.065 + past * 0.23 : 0;
    const p = project(height * (spread * u + radius * Math.cos(angle)),
      height * (vertical * u * (1.56 - 0.56 * u) - past * past * 0.14),
      height * (depthSpread * u + radius * Math.sin(angle)));
    glow(p, color, i < 2 ? 11 : 4, opacity * (1 - past));
  }
}

const paths = new WeakMap();
function pathsFor(event) {
  if (!paths.has(event)) paths.set(event, []);
  return paths.get(event);
}

function drawEvent(ctx, project, event, time, budget) {
  const { seed, style, spread } = event;
  const life = event.cometLife ?? event.life;
  if (event.elevation) {
    const origin = project;
    project = (x, y, z) => origin(x, event.elevation + y, z);
  }
  // Offset the whole plume, including the rising tail, so the bundle starts
  // at the same point where the rise ends.
  const height = style === "horsetail" && event.angle == null
    ? event.height * (1 - Math.min(1, Math.abs(spread) * 6) * sample(seed * 283 + 6) * 0.24)
    : event.height;
  const age = time - event.time;
  const elapsed = age / life;
  const mine = style === "mine";
  const crossette = style === "crossette" ? crossettePaths(event) : null;
  // Keep the crossette's comet in the starting color until it splits.
  const colorProgress = crossette ? (elapsed - crossette.split) / (1 - crossette.split) :
    event.liftDuration ? age / event.liftDuration : elapsed;
  const palette = paletteAt(event, colorProgress);
  const { colors, color, accent } = palette;
  const comet = style === "comet" || !!crossette;
  const nishiki = style === "nishiki willow";
  const willow = style === "willow";
  const brocade = style === "brocade";
  const ghost = style === "ghost ring" || style === "ghost";
  const palm = style === "palm" || style === "coconut";
  const fish = style === "fish";
  const glow = (p, shade, size, alpha) => {
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.drawImage(sprite(shade), p.x - size, p.y - size, size * 2, size * 2);
  };
  if (style === "pearl" || style === "girandola") return drawRising(project, glow, event, color, elapsed, budget);
  if (style === "fountain") return drawFountain(ctx, project, glow, event, palette, age, budget);
  if (crossette?.split === 0 || (style === "horsetail" && age >= 0)) {
    return drawTrails(ctx, project, glow, event, palette, height, elapsed, budget);
  }
  const centerX = height * spread;
  const centerY = height * (event.vertical ?? 1);
  const centerZ = event.angle == null ? (sample(seed) - 0.5) * height * 0.15 : height * (event.depthSpread || 0);
  const apex = project(centerX, centerY, centerZ);
  const radius = height * 0.39;

  // A comet starts at the pin on the cue. A shell reaches its break on the
  // cue, so seek into its rising tail using the inventory lift duration.
  if (age < 0 || comet) {
    const tail = comet ? "color" : event.tail;
    // A crossette is one colored comet until its head splits in four.
    // Let its trail burn away behind the split without extending the head.
    const progress = crossette ? elapsed / crossette.split :
      Math.min(1, comet ? age / (event.liftDuration ?? life * 0.72) : 1 + age / event.rise);
    const path = event.scrambler ? scramblerPath(event) : crossette?.stem;
    const texture = event.tailEffect ?? tail;
    const history = texture === "tiger" && !crossette ? 0.85 : crossette ? Math.min(0.64, 1 / (life * crossette.split)) : comet ? 0.64 : 0.35;
    let shade = tail === "silver" ? "#e4f1ff" : "#ffc670";
    if (tail === "color") {
      shade = color;
      if (!crossette && event.tailColor) {
        shade = comet ? fadeColor(event.tailColor, event.fadeTo, fadeMix(elapsed)) :
          fadeColor(event.tailColor, event.tailFadeTo, fadeMix(progress));
      }
    }
    const fade = event.liftDuration ? Math.min(1, (life - age) / (life - event.liftDuration)) :
      crossette ? 1 : Math.min(1, (1 - elapsed) * 3.5);
    const sparks = texture === "glitter" || texture === "crackle" || texture === "tiger";
    const count = tail === "none" ? 0 : Math.min(comet || sparks ? 62 : 32, budget);
    for (let i = count; i >= 0; i--) {
      const fraction = i / (count || 1);
      const t = progress - fraction * history;
      if (t > 1) break;
      if (t < 0 || (t === 0 && !crossette)) continue;
      const r = sample(i + seed);
      const jitter = (r - 0.5) * height * (sparks ? 0.11 : 0.018) * fraction;
      const stem = path?.(t);
      const turn = t * tau * 7;
      const width = texture === "spinning" ? height * 0.09 * fraction : 0;
      const dx = width ? Math.cos(turn) * width + jitter : jitter, dz = width ? Math.sin(turn) * width : 0;
      const p = stem ? project(stem.x * height + dx, stem.y * height, stem.z * height + dz) :
        project(centerX * t + dx, centerY * t * (1.56 - 0.56 * t), centerZ * t + dz);
      const sparkle = texture === "strobe" ? 0.12 + 0.88 * Math.cos(t * 32 + age * 15) ** 6 :
        sparks && i ? Math.sin(r * 85 + age * 25) ** 4 : 1;
      const alpha = tail === "none" ? 0.42 : (1 - fraction) * sparkle;
      glow(p, texture === "tiger" && i ? "#ff883d" : shade, tail === "none" ? 3 : i ? (palm ? 6 : 4) : 10, alpha * fade);
      if (texture === "crackle" && tail !== "none" && i && sparkle > 0.55) {
        const d = 8 * fraction;
        glow({ x: p.x + d * Math.cos(i), y: p.y + d * Math.sin(i) }, "#fff7da", 6, alpha);
        glow({ x: p.x - d * Math.cos(i), y: p.y - d * Math.sin(i) }, "#ff993a", 4, alpha);
      }
    }
    if (crossette && elapsed >= crossette.split) drawTrails(ctx, project, glow, event, palette, height, elapsed, budget);
    return;
  }

  const flash = 1 - elapsed;
  const flashAge = age * (event.decay ?? 1);
  if (style === "smoke" || style === "lampare") {
    glow(apex, color, 32, Math.max(0, 1 - elapsed * 4));
    return cloud(ctx, project, glow, event, palette, elapsed, budget, false, style === "lampare");
  }
  if (style === "salute" || style === "titanium salute") {
    // A single white-hot pulse with a tinted halo. Project the shell's
    // radius at the break so both the diameter and camera affect its size.
    const size = radius * apex.scale * (1.45 + 0.65 * elapsed);
    const intensity = Math.max(0, 1 - flashAge / 0.32) ** 2;
    glow(apex, color, size * 1.55, intensity);
    glow(apex, "#ffffff", size, intensity);
    glow(apex, "#ffffff", size * 0.52, Math.min(1, intensity * 2));
    if (style === "salute") return;
  }
  glow(mine ? project(0, 0, 0) : apex, color,
    Math.max(5, radius * apex.scale * 1.55), (mine ? 0.42 : 0.24) * flash * flash);
  if (!mine) glow(apex, "#fff3d8", 30, Math.max(0, 1 - flashAge * 5));
  const density = mine ? 95 : densities[style] ?? 135;
  const count = Math.min(budget, density);
  const stars = pathsFor(event);
  const peony = style === "peony";
  const wave = style === "wave" || style === "cycas";
  const spin = style === "farfalle" || style === "whirls";
  const rain = style === "time rain";
  const glitter = style === "glitter" || event.finish === "glitter";
  const thick = palm || style === "cycas" || rain;
  // Trail lengths are fractions of the individual star's burn. A long
  // history needs intermediate samples to preserve the bend under gravity.
  const history = peony ? 0.23 : fish ? 0.18 : willow ? 0.38 : brocade ? 0.29 :
    style === "crown" ? 0.2 : style === "palm" ? 0.52 : style === "coconut" ? 0.15 :
    style === "spider" ? 0.62 : rain ? 0.34 : style === "sunflower" ? 0.42 :
    style === "chrysanthemum" || style === "aniseed" || style === "diadem" || wave || glitter ? 0.16 :
    style === "serpents" || style === "crossette shell" ? 0.13 : mine ? 0.065 : 0;
  for (let i = 0; i < count; i++) {
    const r = sample(seed * 159 + i);
    const a = seed * 1.94 + i * 2.399963;
    const path = stars[i] ??= starPath(style, i, seed);
    const { direction } = path;
    const u = (elapsed - (path.delay || 0)) / path.duration;
    if (u < 0 || u >= 1) continue;
    const position = (t) => {
      if (mine) {
        const phase = t * 0.83;
        const rise = 4 * phase * (1 - phase) * (0.42 + 0.58 * r);
        const drift = event.angle == null ? t : 4 * phase * (1 - 0.6 * phase) * (0.42 + 0.58 * r) / 1.56;
        return project((spread * drift + direction.x * t * 0.68) * height, centerY * rise,
          ((event.depthSpread || 0) * drift + direction.z * t * 0.4) * height);
      }
      const { x, y, z } = starPosition(path, t);
      const offset = fish ? fishOffset(event, i, t) : null;
      return project(centerX + (x + (offset?.x || 0)) * radius, centerY + (y + (offset?.y || 0)) * radius,
        centerZ + (z + (offset?.z || 0)) * radius);
    };
    const p = position(u);
    const scale = clamp(p.scale * radius / 65, 0.65, 1.65);
    const contrast = color === accent && !event.fadeTo ? (color === "#ebf5ff" ? "#ff5968" : "#ebf5ff") : accent;
    let shade = path.secondary == null ? colors[(path.colorIndex ?? i) % colors.length] : path.secondary ? contrast : color;
    let twinkle = 0.9 + 0.1 * Math.sin(i * 11 + u * 38);
    if (style === "stained glass" && colors.length === 1 && path.colorIndex % 2) shade = contrast;
    if (ghost || style === "color change") {
      const sweep = style === "ghost ring" ? Math.atan2(direction.y, direction.x) / Math.PI : direction.x;
      const change = 0.44 + (ghost ? sweep * 0.22 : 0);
      if (ghost) twinkle *= clamp((Math.abs(u - change) - 0.034) * 36, 0, 1);
      shade = u < change ? color : contrast;
    }
    if (style === "strobe" || (event.finish === "strobe" && u > 0.38)) {
      twinkle *= 0.04 + 0.96 * Math.max(0, Math.cos(42 * u + 11 * i)) ** 4;
    }
    if (style === "multi salute" || style === "popcorn crackle" || style === "lace") {
      const pulse = style === "multi salute" && i === 0 ? Math.max(0, 1 - Math.abs(elapsed - 0.36) * 16) : glint(u, r);
      if (pulse > 0) {
        glow(p, style === "multi salute" ? "#ffffff" : shade, (style === "multi salute" ? 32 : 10) * scale, pulse);
        if (style !== "multi salute") crackle(glow, p, 1 - pulse, a, scale * (style === "lace" ? 0.5 : 1.5));
      }
      continue;
    }
    if (style === "scattering" && u < 0.36) continue;
    if (style === "crossette shell" && u < 0.36 && i % 4) continue;
    if (style === "titanium salute") shade = "#e9f4ff";
    if (wave && u < 0.38) shade = "#ffd083";
    if (nishiki) {
      // Sample fixed emission times so the glitter hangs where it was shed.
      // Thin the same strand when other bursts compete for the frame budget.
      const steps = 16;
      const stride = budget >= density ? 1 : budget >= 55 ? 2 : 4;
      const fade = twinkle * Math.min(1, (1 - u) * 4.5);
      ctx.strokeStyle = shade;
      ctx.lineWidth = 0.72 * scale;
      let last = p;
      for (let k = Math.floor(u * steps); k >= 0; k--) {
        if ((k + i) % stride) continue;
        const phase = sample(i * 43 + k + seed * 197);
        const birth = (k + 0.15 + 0.7 * phase) / steps;
        const sparkAge = u - birth;
        if (sparkAge < 0) continue;
        // Lose the radial spokes first and hold the vertical part longer.
        const burn = Math.min(0.65, 0.2 + birth * 1.5);
        if (sparkAge >= burn) break;
        const spark = position(birth);
        const alpha = fade * (1 - sparkAge / burn);
        ctx.globalAlpha = 0.17 * alpha;
        ctx.beginPath();
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(spark.x, spark.y);
        ctx.stroke();
        const sparkle = 0.15 + 0.85 * Math.sin(u * (24 + 14 * r) + phase * tau) ** 4;
        glow(spark, shade, 3.5 * scale, alpha * sparkle * Math.min(1, sparkAge * 45));
        const pulse = glitter && glint(u, phase);
        if (pulse) glow(spark, shade, 8 * scale, alpha * pulse);
        last = spark;
      }
      if (u < 0.4) glow(p, shade, 4.5 * scale, fade * (1 - u / 0.4));
      if (event.finish === "crackle") crackle(glow, p, (u - 0.32 - r * 0.47) * 7, a, scale);
      continue;
    }
    const alpha = Math.min(1, (1 - u) * 2.5) * twinkle;
    // Peony streaks pull away from the center as soon as the shell opens.
    const tail = peony ? Math.min(history, u * 0.7) :
      wave && u >= 0.38 ? 0 : style === "jellyfish" && path.secondary ? 0.42 : history;
    const steps = !tail ? 0 : fish ? (budget >= 55 ? 10 : 4) : budget < 55 ? 2 : thick || willow ? 9 : 5;
    ctx.strokeStyle = style === "aniseed" ? "#ffc45a" : shade;
    ctx.lineWidth = (thick ? 2.1 : 0.95) * scale;
    if (!steps && !peony) {
      // Solid point with no radial streak.
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 0.65 * scale, 0, tau);
      ctx.stroke();
    }
    let last = p;
    for (let k = 1; k <= steps; k++) {
      const t = Math.max(0, u - tail * k / steps);
      const before = position(t);
      const taper = 1 - (k - 1) / steps;
      if (peony) ctx.lineWidth = 1.45 * scale * taper;
      ctx.globalAlpha = alpha * taper * (peony ? 0.95 : glitter ? 0.16 : 0.65);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(before.x, before.y);
      ctx.stroke();
      if (fish || brocade || glitter || rain || palm) {
        const sparkle = glitter ? glint(u, sample(i * 43 + k)) : Math.sin(52 * u + i * 13 + k * 2) ** 2;
        glow(before, shade, (glitter ? 9 : rain ? 4.5 : 4) * scale, alpha * taper * sparkle);
        if (rain && sparkle > 0.965) crackle(glow, before, (k + r) / (steps + 1), a, scale * 0.65, alpha);
      }
      if (t === 0) break;
      last = before;
    }
    const size = peony ? 3 : style === "dahlia" || style === "cycas" ? 11 : thick || fish || style === "parachute" ? 8 : 5.5;
    glow(p, shade, size * scale, alpha);
    if (spin) {
      const pos = starPosition(path, u);
      for (let j = 0; j < 12; j++) {
        const d = (j % 2 ? 1 : -1) * (0.03 + j * 0.012);
        const turn = a + 48 * u - j * 0.14;
        glow(project(centerX + radius * (pos.x + d * Math.cos(turn)),
          centerY + radius * (pos.y + d * Math.sin(turn)), centerZ + radius * (pos.z + d * 0.25)),
          shade, 4 * scale, alpha * (1 - j / 13));
      }
    }
    if (style === "crackle" || event.finish === "crackle") {
      crackle(glow, p, (u - 0.32 - r * 0.47) * 7, a, scale);
    }
  }
}

// The background changes only on camera/scene/size changes. Make one
// backing canvas per view and blit it before each additive particle pass.
export function makeRenderer(canvas, scene, view, labels, audienceYaw = 0, compact = false, haze = 0.5) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return () => {};
  const ratio = Math.min(2, window.devicePixelRatio || 1, 2000 / w);
  const bg = document.createElement("canvas");
  bg.width = canvas.width = Math.round(w * ratio);
  bg.height = canvas.height = Math.round(h * ratio);
  const ctx = canvas.getContext("2d", { alpha: false });
  const back = bg.getContext("2d", { alpha: false });
  const project = cameraFor(scene, w, h, view, audienceYaw);
  // Every path is local to its receiver. Its +X runs to the audience's
  // right, perpendicular to its own sightline to a placed audience or else
  // to the saved angle, even as the camera orbits.
  const projectAt = new Map();
  for (const pin of scene.pins) projectAt.set(pin, pinPoint(project, pin, audienceYaw));
  back.scale(ratio, ratio);
  sky(back, w, h, project, scene, labels, compact);
  const lights = scene.lights || [];
  drawFixtures(back, projectAt, lights);
  ctx.scale(ratio, ratio);
  return (time) => {
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(bg, 0, 0, w, h);
    ctx.globalCompositeOperation = "lighter";
    drawLights(ctx, projectAt, lights, time, haze, sprite);
    const events = visibleEvents(scene, time);
    const budget = Math.floor(1650 / Math.max(1, events.length));
    for (const event of events) {
      const local = projectAt.get(event.pin);
      if (!event.cometLife || time < event.time + event.cometLife) drawEvent(ctx, local, event, time, budget);
      const burst = event.endBreak;
      if (burst && time >= burst.time && time < burst.time + burst.life) {
        const x = event.height * event.spread, y = event.elevation + event.height * event.vertical;
        const z = event.height * event.depthSpread;
        drawEvent(ctx, (dx, dy, dz) => local(x + dx, y + dy, z + dz), burst, time, budget);
      }
    }
  };
}
