import { visibleEvents } from "../../util/simulation/scene.js";

// World-space positions are evaluated analytically at the playhead. No
// simulation history, per-particle DOM nodes, or replay from zero on seek.
const tau = Math.PI * 2;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sample = (n) => {
  const r = Math.sin(n * 73.37 + 13.17) * 43141.813;
  return r - Math.floor(r);
};

function cameraFor(scene, w, h, view) {
  const { yaw, pitch, zoom } = view;
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  const up = Math.cos(pitch), tilt = Math.sin(pitch);
  const extent = Math.max(scene.height, scene.referenceHeight || 0);
  let span = 0, depth = 0;
  for (const { x, z } of scene.pins) {
    span = Math.max(span, Math.abs(x * cos - z * sin));
    depth = Math.max(depth, Math.abs(x * sin + z * cos));
  }
  const focal = h * 1.48;
  const distance = depth + Math.max(
    (extent + 2 * depth * Math.abs(tilt)) * 1.23 * focal / h,
    (span * 2 + extent * 0.86) * 1.15 * focal / w,
  );
  return (x, y, z) => {
    const across = x * cos - z * sin;
    const toward = x * sin + z * cos;
    const rise = y - extent * 0.47;
    const scale = focal * zoom / Math.max(distance * 0.12, distance - toward * up - rise * tilt);
    return { x: w / 2 + across * scale, y: h * 0.48 - (rise * up - toward * tilt) * scale, scale };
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

function sky(ctx, w, h, project, scene, labels) {
  const base = project(0, 0, 0);
  const horizon = clamp(base.y - h * 0.09, h * 0.24, h);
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
  const unit = Math.max(1, 22 / base.scale);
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
    const height = scene.events.reduce((peak, event) => Math.max(peak, event.height), 0);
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

// Each slot emits a stream of sparks. Derive a spark's birth time and
// trajectory directly from the cursor so a seek needs no warm-up.
function drawFountain(ctx, project, glow, event, age, budget) {
  const { fountainType: type, pin, height, life, seed, spread, colors, finish } = event;
  const waterfall = type === "waterfall";
  const jet = type === "gerb";
  const count = Math.min(budget, waterfall ? 215 : 165);
  const cycle = Math.min(life, waterfall ? 1.55 : 1.3);
  const fade = Math.min(1, (life - age) / (cycle * 0.35));
  const source = project(pin.x, 0, pin.z);
  const scale = clamp(height * source.scale / 135, 0.55, 1.6);
  if (!waterfall) {
    const flicker = 0.9 + 0.1 * Math.sin(age * 44 + seed);
    glow(source, event.color, 42 * scale, 0.8 * fade * flicker);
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
    let dx = Math.cos(angle) * scatter + spread;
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
    const position = waterfall
      ? (t) => project(pin.x + height * ((r - 0.5) * 1.15 + dx * t * 0.12),
          height * (1 - t * t), pin.z + height * dz * t * 0.13)
      : (t) => project(pin.x + height * dx * t, height * peak * 4 * t * (1 - t),
          pin.z + height * dz * t);
    const head = position(u);
    const trail = position(Math.max(0, u - (jet || waterfall ? 0.085 : 0.043)));
    const shade = colors[(i + generation) % colors.length];
    const twinkle = finish === "strobe" ? 0.1 + 0.9 * Math.cos(angle + u * 22) ** 6 :
      0.82 + 0.18 * Math.cos(angle + u * 31);
    const alpha = fade * twinkle * Math.min(1, (1 - u) * (waterfall ? 5 : 2.2));
    ctx.strokeStyle = shade;
    ctx.globalAlpha = alpha * 0.62;
    ctx.lineWidth = 0.95 * scale;
    ctx.beginPath();
    ctx.moveTo(trail.x, trail.y);
    ctx.lineTo(head.x, head.y);
    ctx.stroke();
    glow(head, shade, (3.2 + r * 2) * scale, alpha);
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

// Normalized 3D paths. The branches share the exact end of the stem, and
// keep some of its forward motion. Different comets split at different times.
const crossettes = new WeakMap();
export function crossettePaths(event) {
  if (crossettes.has(event)) return crossettes.get(event);
  const { seed, spread } = event;
  // Keep the stems of a moving row in step. Independent random rise times
  // can otherwise make a later light split before the first one.
  const split = event.sweeping ? 0.32 : 0.45 + sample(seed * 23) * 0.13;
  const depth = (sample(seed * 97) - 0.5) * 0.17;
  const top = 0.92 + sample(seed * 127) * 0.08;
  const stem = (t) => ({ x: spread * t, y: top * t * (1 + 0.65 * (1 - t)), z: depth * t });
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
    return { x: event.spread + drift * dx, y: 1 + drift * dy - drop * t * t, z: drift * dz };
  };
}

// Trace recent positions on the same path as the head. After a split, the
// stem burns away from the bottom while the smaller comets move independently.
function drawTrails(ctx, project, glow, event, height, u, budget) {
  const { pin, color, seed, finish } = event;
  const point = (p) => project(pin.x + p.x * height, p.y * height, pin.z + p.z * height);
  const scale = clamp(point({ x: 0, y: 1, z: 0 }).scale * height / 180, 0.6, 1.65);
  function trace(path, t, history, shade, width, opacity, samples, key) {
    const head = point(path(Math.min(t, 1)));
    let last = head;
    ctx.strokeStyle = shade;
    for (let k = 1; k <= samples; k++) {
      const past = t - history * k / samples;
      if (past > 1) continue;
      const p = point(path(Math.max(0, past)));
      const brightness = opacity * (1 - k / (samples + 1));
      ctx.globalAlpha = brightness;
      ctx.lineWidth = width * scale * (1 - 0.62 * k / samples);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      const spark = sample(key + k * 13 + Math.floor(t * 29));
      glow(p, shade, 3.8 * width * scale, brightness * 0.46);
      if (spark > 0.56) glow({ x: p.x + (spark - 0.78) * 11, y: p.y + spark * 2 },
        "#ffcd7e", 2.4 * scale, brightness * spark);
      last = p;
      if (past <= 0) break;
    }
    if (t <= 1) {
      glow(head, shade, 7 * width * scale, opacity);
      if (width > 1) glow(head, "#fff9ed", 3.5 * scale, opacity);
    }
    return head;
  }

  if (event.style === "crossette") {
    const { stem, branches, split } = crossettePaths(event);
    const t = u / split;
    const samples = clamp(Math.floor(budget / 5), 5, 28);
    if (t < 1.46) trace(stem, t, 0.46, color, 1.85, Math.min(1, (1.46 - t) * 2.2), samples, seed);
    if (u < split) return;
    const age = (u - split) / (1 - split);
    if (age < 0.12) glow(point(stem(1)), "#fff8d9", 14 * scale, 1 - age / 0.12);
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
    const shade = event.colors[i % event.colors.length];
    const flicker = finish === "strobe" ? 0.1 + 0.9 * Math.cos(49 * t + key) ** 6 :
      0.58 + 0.42 * Math.sin(27 * t + key) ** 2;
    const alpha = Math.min(0.54, t * 2.8, (1 - t) * 1.35) * flicker;
    const tip = trace(horsetailPath(event, i), t, 0.34, shade, 0.59, alpha, steps, key);
    if (finish === "crackle") crackle(glow, tip, (t - 0.53 - 0.22 * sample(key + 39)) * 6, key, scale, alpha);
  }
}

function drawEvent(ctx, project, event, time, budget) {
  const { seed, color, accent, style, spread, pin, life } = event;
  // Offset the whole plume, including the rising tail, so the bundle starts
  // at the same point where the rise ends.
  const height = style === "horsetail"
    ? event.height * (1 - Math.min(1, Math.abs(spread) * 6) * sample(seed * 283 + 6) * 0.24)
    : event.height;
  const age = time - event.time;
  const mine = style === "mine";
  const comet = style === "comet";
  const nishiki = style === "nishiki willow";
  const willow = style === "willow" || nishiki;
  const brocade = style === "brocade";
  const ghost = style === "ghost ring";
  const ring = style === "ring" || ghost;
  const palm = style === "palm";
  const fish = style === "fish";
  const glow = (p, shade, size, alpha) => {
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.drawImage(sprite(shade), p.x - size, p.y - size, size * 2, size * 2);
  };
  if (style === "fountain") return drawFountain(ctx, project, glow, event, age, budget);
  if (style === "crossette" || (style === "horsetail" && age >= 0)) {
    return drawTrails(ctx, project, glow, event, height, age / life, budget);
  }
  const centerX = pin.x + height * spread;
  const centerZ = pin.z + (sample(seed) - 0.5) * height * 0.15;
  const apex = project(centerX, height, centerZ);
  const radius = height * 0.39;
  const elapsed = age / life;

  // A comet starts at the pin on the cue. A shell reaches its break on the
  // cue, so seek into its rising tail using the inventory lift duration.
  if (age < 0 || comet) {
    const tail = comet ? "color" : event.tail;
    const progress = comet ? elapsed / 0.72 : 1 + age / event.rise;
    const shade = tail === "color" ? (event.tailColor || color) : tail === "silver" ? "#e4f1ff" : "#ffc670";
    const sparks = tail === "glitter" || tail === "crackle";
    const count = tail === "none" ? 0 : Math.min(comet || sparks ? 62 : 32, budget);
    for (let i = count; i >= 0; i--) {
      const fraction = i / (count || 1);
      const t = Math.min(1, progress) - fraction * (comet ? 0.64 : 0.35);
      if (t <= 0) continue;
      const r = sample(i + seed);
      const jitter = (r - 0.5) * height * (sparks ? 0.11 : 0.018) * fraction;
      const p = project(pin.x + height * spread * t + jitter, height * t * (1.56 - 0.56 * t), pin.z + (centerZ - pin.z) * t);
      const sparkle = sparks && i ? Math.sin(r * 85 + age * 25) ** 4 : 1;
      const alpha = tail === "none" ? 0.42 : (1 - fraction) * sparkle;
      glow(p, shade, tail === "none" ? 3 : i ? 4 : 10, alpha * Math.min(1, (1 - elapsed) * 3.5));
      if (tail === "crackle" && i && sparkle > 0.55) {
        const d = 8 * fraction;
        glow({ x: p.x + d * Math.cos(i), y: p.y + d * Math.sin(i) }, "#fff7da", 6, alpha);
        glow({ x: p.x - d * Math.cos(i), y: p.y - d * Math.sin(i) }, "#ff993a", 4, alpha);
      }
    }
    return;
  }

  const flash = 1 - elapsed;
  glow(mine ? project(pin.x, 0, pin.z) : apex, color,
    Math.max(5, radius * apex.scale * 1.55), (mine ? 0.42 : 0.24) * flash * flash);
  if (!mine) glow(apex, "#fff3d8", 30, Math.max(0, 1 - age * 5));
  const longTrails = willow || brocade || palm || style === "chrysanthemum";
  const density = mine ? 95 : palm ? 16 : ring ? 65 : fish ? 54 : nishiki ? 175 : 135;
  const count = Math.min(budget, density);
  const rotation = seed * 1.94;
  for (let i = 0; i < count; i++) {
    // Low-discrepancy sequence independent of particle budget. When more
    // effects appear, thinning the set leaves surviving trails in place.
    const r = sample(seed * 159 + i);
    const a = rotation + i * 2.399963;
    const v = ring ? Math.sin(a) : palm ? r * 0.85 : 1 - 2 * ((i * 0.414214 + 0.05) % 1);
    const radial = Math.sqrt(1 - v * v);
    const dx = ring ? Math.cos(a) * 0.97 : Math.cos(a) * radial;
    const dz = ring ? Math.cos(a) * 0.24 : Math.sin(a) * radial;
    const size = radius * (ring ? 1 : 0.72 + r * 0.42);
    const u = elapsed / (ring ? 1 : 0.66 + r * 0.34);
    if (u < 0 || u >= 1) continue;
    const position = (t) => {
      if (mine) {
        const phase = t * 0.83;
        const rise = 4 * phase * (1 - phase) * (0.42 + 0.58 * r);
        return project(pin.x + (spread + dx * 0.68) * height * t,
          height * rise, pin.z + dz * height * t * 0.4);
      }
      const d = size * (1 - Math.exp(-4.1 * t));
      const fall = radius * t * t * (nishiki ? 2 : willow ? 1.5 : brocade || fish ? 1.1 : 0.62);
      const x = centerX + dx * d, y = height + v * d - fall, z = centerZ + dz * d;
      if (!fish) return project(x, y, z);
      const offset = fishOffset(event, i, t);
      return project(x + offset.x * radius, y + offset.y * radius, z + offset.z * radius);
    };
    const p = position(u);
    let shade = event.colors[i % event.colors.length];
    let twinkle = 0.84 + 0.16 * Math.sin(i * 11 + u * 38);
    if (ghost) {
      // A dark interval separates the two colored rings.
      twinkle = clamp(Math.abs(u - 0.43) * 16 - 1.5, 0, 1);
      shade = u < 0.43 ? color : color === accent ? "#ebf5ff" : accent;
    }
    if (style === "strobe" || (event.finish === "strobe" && u > 0.38)) {
      twinkle = 0.05 + 0.95 * Math.max(0, Math.cos(42 * u + 11 * i)) ** 4;
    }
    const alpha = Math.min(1, (1 - u) * 2) * twinkle;
    const tail = fish ? 0.24 : nishiki ? 0.23 : longTrails ? 0.15 : mine ? 0.065 : 0.022;
    const scale = clamp(p.scale * radius / 65, 0.65, 1.65);
    ctx.strokeStyle = shade;
    ctx.lineWidth = palm ? 2 : 0.9;
    // Trace the actual bends instead of drawing a chord across a turn.
    const steps = fish ? (budget >= 55 ? 10 : 4) : 1;
    let last = p;
    for (let k = 1; k <= steps; k++) {
      const t = Math.max(0, u - tail * k / steps);
      const before = position(t);
      const taper = 1 - (k - 1) / steps;
      ctx.globalAlpha = alpha * taper * (longTrails || fish ? 0.65 : 0.42);
      ctx.beginPath();
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(before.x, before.y);
      ctx.stroke();
      if (fish) {
        const glitter = Math.sin(52 * u + i * 13 + k * 2) ** 2;
        glow(before, shade, 4 * scale, alpha * taper * glitter);
      }
      if (t === 0) break;
      last = before;
    }
    glow(p, shade, (palm || fish ? 8 : 5.5) * scale, alpha);
    if (longTrails && budget >= 55) {
      for (let k = 1; k <= 4; k++) {
        const spark = position(Math.max(0, u - tail * (k + r) * 0.33));
        const glitter = brocade || nishiki ? Math.sin(52 * u + i * k) ** 2 : 0.75;
        glow(spark, shade, (brocade ? 4 : 2.9) * scale, alpha * (1 - k / 6) * glitter);
      }
    }
    if (style === "crackle" || event.finish === "crackle") {
      crackle(glow, p, (u - 0.32 - r * 0.47) * 7, a, scale);
    }
  }
}

// The background changes only on camera/scene/size changes. Make one
// backing canvas per view and blit it before each additive particle pass.
export function makeRenderer(canvas, scene, view, labels) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return () => {};
  const ratio = Math.min(2, window.devicePixelRatio || 1, 2000 / w);
  const bg = document.createElement("canvas");
  bg.width = canvas.width = Math.round(w * ratio);
  bg.height = canvas.height = Math.round(h * ratio);
  const ctx = canvas.getContext("2d", { alpha: false });
  const back = bg.getContext("2d", { alpha: false });
  const project = cameraFor(scene, w, h, view);
  back.scale(ratio, ratio);
  sky(back, w, h, project, scene, labels);
  ctx.scale(ratio, ratio);
  return (time) => {
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(bg, 0, 0, w, h);
    ctx.globalCompositeOperation = "lighter";
    const events = visibleEvents(scene, time);
    const budget = Math.floor(1650 / Math.max(1, events.length));
    for (const event of events) drawEvent(ctx, project, event, time, budget);
  };
}
