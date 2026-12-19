// All positions here are local to the break, in units of its radius.
// Sample by index and age, so a camera move, seek or changing particle
// budget never changes a surviving star's path.
const tau = Math.PI * 2;
export function sample(n) {
  const r = Math.sin(n * 73.37 + 13.17) * 43141.813;
  return r - Math.floor(r);
}

const point = (x, y, z = 0) => ({ x, y, z });
function sphere(i, rotation, length = 1) {
  const y = 1 - 2 * ((i * 0.414214 + 0.05) % 1);
  const r = Math.sqrt(1 - y * y) * length;
  const a = rotation + i * 2.399963;
  return point(Math.cos(a) * r, y * length, Math.sin(a) * r);
}

// Each layer uses a coprime stride so even a thinned circle stays closed.
function ring(i, size = 64, radius = 1, phase = 0) {
  const a = phase + tau * ((i * 37) % size) / size;
  return point(radius * Math.cos(a), radius * Math.sin(a));
}
function halfRing(i) {
  const angle = Math.PI * (i * 17 % 40) / 39;
  return point(Math.cos(angle), Math.sin(angle));
}
function stack(i, layers, perLayer, spacing) {
  const layer = i % layers;
  const p = ring(Math.floor(i / layers), perLayer);
  const y = (layer - (layers - 1) / 2) * spacing;
  return point(p.x * 0.83, y + p.y * 0.32, p.y * 0.77 - y * 0.4);
}
function starVertex(n) {
  const a = Math.PI / 2 + n * tau / 10;
  const r = n % 2 ? 0.43 : 1;
  return point(Math.cos(a) * r, Math.sin(a) * r);
}

// Complete, equally timed formations. Planar patterns are audience-facing
// in world space, so they correctly foreshorten when viewed from the side.
const patterns = {
  ring: [64, i => ring(i)],
  "ghost ring": [64, i => ring(i)],
  sunflower: [48, i => ring(i, 48)],
  "half ring": [40, halfRing],
  "double half ring": [64, i => {
    const a = Math.PI * (Math.floor(i / 2) * 13 % 32) / 31;
    return point((i % 2 ? 0.5 : -0.5) + 0.47 * Math.cos(a), 0.7 * Math.sin(a) - 0.3);
  }],
  "double ring": [96, i => stack(i, 2, 48, 0.85)],
  "triple ring": [120, i => stack(i, 3, 40, 0.55)],
  barrel: [160, i => stack(i, 5, 32, 0.31)],
  "concentric rings": [96, i => i % 3 ? ring(Math.floor(i * 2 / 3), 64) : ring(i / 3, 32, 0.52)],
  "maltese ring": [192, i => {
    const tube = ring(i % 6, 6, 0.19);
    const p = ring(Math.floor(i / 6), 32, 0.8 + tube.x);
    return point(p.x, p.y * 0.88 - tube.y * 0.48, tube.y * 0.88 + p.y * 0.48);
  }],
  atomic: [144, i => {
    const p = ring(Math.floor(i / 3), 48);
    const x = i % 3 === 1 ? 0 : p.x, y = i % 3 === 2 ? 0 : p.y;
    const z = i % 3 === 1 ? p.x : i % 3 === 2 ? p.y : 0;
    const depth = z * 0.8 - x * 0.6;
    return point(x * 0.8 + z * 0.6, y * 0.89 + depth * 0.46, depth * 0.89 - y * 0.46);
  }],
  saturn: [144, i => {
    if (i % 2) return sphere(i, 0, 0.48);
    const p = ring(i / 2, 72);
    return point(p.x, p.x * 0.27 + p.y * 0.25, p.y * 0.96);
  }],
  spiral: [96, i => {
    const t = ((i * 37) % 96) / 96;
    return point(t * Math.cos(2.35 * tau * t), t * Math.sin(2.35 * tau * t));
  }],
  heart: [84, i => {
    const a = tau * (i * 37 % 84) / 84;
    return point(Math.sin(a) ** 3, (13 * Math.cos(a) - 5 * Math.cos(2 * a) -
      2 * Math.cos(3 * a) - Math.cos(4 * a) + 2) / 16);
  }],
  "smiley face": [96, i => {
    const n = Math.floor(i / 3);
    if (i % 3) return ring(Math.floor(i * 2 / 3));
    if (n % 2) return point(n % 4 === 1 ? -0.34 : 0.34, 0.12 + Math.floor(n / 4) * 0.05);
    const x = n / 30 - 0.5;
    return point(x, 1.25 * x * x - 0.56);
  }],
  star: [80, i => {
    const n = i % 10, a = starVertex(n), b = starVertex(n + 1);
    const f = (Math.floor(i / 10) * 5 % 8) / 8;
    return point(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
  }],
  cube: [120, i => {
    const axes = [i % 2 ? 1 : -1, i % 4 < 2 ? 1 : -1];
    axes.splice(Math.floor(i / 4) % 3, 0, (Math.floor(i / 12) * 7 % 10) / 5 - 0.9);
    const [x, y, z] = axes;
    return point(0.59 * x + 0.28 * z, 0.6 * y + 0.18 * z - 0.09 * x, 0.54 * z - 0.28 * x - 0.2 * y);
  }],
  "bowtie rings": [80, i => {
    const p = ring(Math.floor(i / 2), 40, 0.59);
    return point((i % 2 ? 0.72 : -0.72) + 0.25 * p.x, p.y, p.x);
  }],
};
export const densities = {
  peony: 135, dahlia: 38, cycas: 22, spider: 35, palm: 10, coconut: 19, fish: 50,
  bees: 43, "go getters": 29, serpents: 17, "time rain": 32, "nishiki willow": 175,
  "falling leaves": 68, parachute: 12, mobiles: 28, farfalle: 15, whirls: 17,
  "crossette shell": 64, scattering: 56, "multi salute": 18, "popcorn crackle": 44,
  "shell of shells": 216, "double break": 160, "triple break": 210,
  ...Object.fromEntries(Object.entries(patterns).map(([style, [count]]) => [style, count])),
};

// Local origin, direction, timing and optional color partition of one star.
export function starPath(style, i, seed) {
  const key = seed * 159 + i;
  const r = sample(key), rotation = seed * 1.94, a = rotation + i * 2.399963;
  const pattern = patterns[style];
  if (pattern) {
    const direction = pattern[1](i);
    const secondary = style === "saturn" ? i % 2 : style === "concentric rings" || style === "smiley face" ? i % 3 === 0 :
      style === "double ring" || style === "bowtie rings" ? i % 2 : null;
    return { direction, secondary, duration: 1, fall: 0.44 };
  }

  let direction = sphere(i, rotation, 0.9 + r * 0.13);
  let duration = 0.76 + r * 0.24, fall = 0.62, secondary, motion;
  switch (style) {
    case "dahlia": direction = sphere(i, rotation, 1.06 + 0.08 * r); break;
    case "irregular": direction = sphere(i, rotation, 0.32 + r * 0.87); break;
    case "pistil":
    case "diadem":
      secondary = i % 3 === 0;
      if (secondary) direction = sphere(i, rotation, style === "diadem" ? 0.18 * r : 0.43);
      break;
    case "half and half": secondary = direction.y > 0; break;
    case "color change":
    case "ghost": duration = 1; break;
    case "spider": direction = sphere(i, rotation, 1.1); fall = 0.16; break;
    case "palm":
    case "coconut":
      direction = point(Math.cos(a) * (1 - r * 0.35), 0.22 + r * 0.66, Math.sin(a) * (1 - r * 0.35));
      fall = style === "palm" ? 1.32 : 0.72;
      break;
    case "nishiki willow": {
      // Open the canopy quickly, then unfurl each strand straight down.
      // Ease to rest instead of accelerating under the usual star gravity.
      direction.y = 0.7 * direction.y + 0.27;
      const length = 0.8 + 0.42 * sample(key + 231);
      motion = t => point(0, -length * t * t * (3 - 2 * t));
      return { direction, motion, duration: 0.88 + r * 0.12, fall: 0, expansion: 11 };
    }
    case "willow":
    case "crown":
      fall = style === "willow" ? 1.7 : 1.2;
      direction.y = 0.7 * direction.y + 0.27;
      break;
    case "brocade": fall = 0.93; break;
    case "time rain": fall = 1.45; break;
    case "jellyfish":
      secondary = i % 4 === 0;
      if (secondary) {
        direction = point(0.6 * Math.cos(a), -0.4 - r * 0.35, 0.6 * Math.sin(a));
        fall = 1.3;
      } else {
        direction.y = Math.abs(direction.y) * 0.75;
        fall = 0.6;
      }
      break;
    case "aniseed":
    case "octopus":
    case "stained glass": {
      const n = i % (style === "octopus" ? 8 : style === "aniseed" ? 6 : 12);
      const axis = sphere(n, rotation);
      direction = point(axis.x + 0.16 * direction.x, axis.y + 0.16 * direction.y, axis.z + 0.16 * direction.z);
      if (style === "stained glass") return { direction, colorIndex: n, duration: 1, fall };
      break;
    }
    case "bowtie":
    case "butterfly":
    case "ear": {
      const side = i % 2 ? -1 : 1;
      const distance = Math.sqrt(r);
      direction = point(distance * side * 0.92, Math.sin(a) * distance * 0.69, Math.cos(a) * distance * 0.52);
      if (style === "ear") direction = point(direction.y, Math.abs(direction.x), direction.z);
      if (style === "butterfly" && i < 2) direction = point(side * 0.28, 0.83);
      break;
    }
    case "falling leaves":
    case "mobiles":
    case "parachute": {
      const leaf = style === "falling leaves";
      const base = style === "mobiles" ? sphere(Math.floor(i / 2), rotation) : direction;
      direction = point(base.x * 0.78, 0.15 + base.y * 0.4, base.z * 0.78);
      const sign = i % 2 ? -1 : 1;
      const phase = style === "mobiles" ? Math.floor(i / 2) : a;
      if (style === "mobiles") duration = 1;
      fall = 0;
      motion = t => {
        const turn = phase + t * (leaf ? 28 : 13);
        const bend = Math.min(1, t * 5) * (style === "mobiles" ? sign * 0.095 : 0.072);
        return point(bend * Math.sin(turn), -1.85 * t * t / (t + 0.26) + bend * Math.cos(turn) * 0.4, bend * Math.cos(turn));
      };
      break;
    }
    case "bees":
    case "serpents":
    case "go getters": {
      const dart = style === "go getters";
      direction = sphere(i, rotation, dart ? 0.35 : 0.66);
      fall = style === "serpents" ? 1.48 : 0.5;
      const heading = sphere(i + 79, rotation);
      motion = t => {
        const u = Math.max(0, t - 0.14);
        if (dart) return point(heading.x * u * u * 1.6, heading.y * u * u * 1.6, heading.z * u * u * 1.6);
        const turn = a + u * (29 + 14 * r), bend = Math.min(1, u * 8) * 0.1;
        return point(Math.cos(turn) * bend, style === "bees" ? Math.sin(turn) * bend : 0, Math.sin(turn) * bend);
      };
      break;
    }
    case "farfalle":
    case "whirls":
      direction = ring(i, densities[style], 0.86, rotation);
      if (style === "whirls") motion = t => point(0.19 * t * Math.sin(21 * t + a), 0.14 * t * Math.cos(a + 14 * t), r * t - t / 2);
      break;
    case "double break":
    case "triple break":
    case "shell of shells": {
      const cluster = style === "shell of shells";
      const count = cluster ? 9 : style === "double break" ? 2 : 3;
      const group = i % count;
      const delay = cluster ? 0.27 + sample(seed + group) * 0.045 : group * 0.22;
      const origin = cluster ? sphere(group, rotation, 0.72) :
        point((group % 2 - 0.5) * 0.45, (group / (count - 1) - 0.5) * 0.72, group * 0.1);
      direction = sphere(Math.floor(i / count), rotation + group, cluster ? 0.29 : 0.69);
      return { origin, direction, colorIndex: group, delay, duration: cluster ? 0.68 : 1 - (count - 1) * 0.22, fall: 0.46 };
    }
    case "crossette shell":
    case "scattering": {
      const split = style === "scattering" ? 2 : 4;
      const parent = Math.floor(i / split);
      direction = sphere(parent, rotation, 0.69);
      const angle = parent * 1.37 + i % split * tau / split;
      const tilt = sample(seed + parent) * 1.6 - 0.8;
      motion = t => {
        const d = Math.max(0, t - 0.36) * 0.75;
        return point(d * Math.cos(angle) * Math.cos(tilt), d * Math.sin(angle), d * Math.cos(angle) * Math.sin(tilt));
      };
      return { direction, motion, duration: 1, fall, colorIndex: parent };
    }
  }
  return { direction, motion, duration, fall, secondary };
}

export function starPosition(path, t) {
  const { direction, origin, motion, fall } = path;
  const d = 1 - Math.exp(-(path.expansion ?? 4.1) * t);
  const offset = motion?.(t);
  return point((origin?.x || 0) + direction.x * d + (offset?.x || 0),
    (origin?.y || 0) + direction.y * d - fall * t * t + (offset?.y || 0),
    (origin?.z || 0) + direction.z * d + (offset?.z || 0));
}
