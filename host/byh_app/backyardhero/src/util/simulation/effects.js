import { getSegments, parseMetadata } from "../segments.js";
import { BaseShowConverter } from "../showImport/BaseShowConverter.js";

export const STYLES = [
  "peony", "chrysanthemum", "willow", "nishiki willow", "brocade", "palm", "horsetail",
  "ring", "ghost ring", "crackle", "fish", "strobe", "mine", "comet", "crossette", "fountain",
];
export const MAX_STAGES = 16;
export const FAN_DIRECTIONS = {
  ltr: "Left to right",
  rtl: "Right to left",
  "alternate-ltr": "Alternate, starting on left",
  "alternate-rtl": "Alternate, starting on right",
  inward: "Edges to center",
  outward: "Center to edges",
};
export const MAX_SWEEP_SECONDS = 30;
export const FOUNTAIN_TYPES = ["cone", "gerb", "fan", "spinner", "pulsing", "waterfall"];
export const TAILS = ["none", "gold", "silver", "color", "glitter", "crackle"];
export const isBreak = (style) => !["mine", "comet", "crossette", "fountain"].includes(style);
export const MAX_FILE_SIZE = 512 * 1024;
export const isColor = (s) => typeof s === "string" && /^#[\da-f]{6}$/i.test(s);

const palette = {
  copper: "#ff8b45", red: "#ff354b", gold: "#ffc454", golden: "#ffc454", silver: "#e3eeff",
  orange: "#ff8236", green: "#3cffa1", blue: "#4294ff", turquoise: "#27e9fd",
  purple: "#b977ff", violet: "#9b73ff", pink: "#ff65b4", white: "#fff6de",
  magenta: "#ff47be", cyan: "#44efff", emerald: "#39e879", crimson: "#ff2149",
  yellow: "#ffed60", lemon: "#ffed60", aqua: "#27e9fd", lime: "#b5ff4c",
};
// Order matters: e.g. "nishiki willow" and "ghost ring" are distinct
// shapes. Underscores come from the shell pack editor's stored effect tags.
const shapes = [
  [/\bmines?\b/, "mine"],
  [/\bswimming\s*snakes?\b/, "fish"],
  [/\bcros{1,2}ettes?\b|\bsplit(?:ting)? comets?\b/, "crossette"],
  [/\bhorsetails?\b/, "horsetail"],
  [/comet/, "comet"],
  [/\bfish/, "fish"],
  [/ghost.*ring|ring.*ghost/, "ghost ring"],
  [/nishiki|kamuro/, "nishiki willow"],
  [/brocade|crown/, "brocade"],
  [/willow|waterfall/, "willow"],
  [/\bring|halo/, "ring"],
  [/palm|coconut/, "palm"],
  [/chrysanthemum|\bmums?\b/, "chrysanthemum"],
  [/peon(?:y|ies)|dahlia/, "peony"],
  [/crackl|dragon egg/, "crackle"],
  [/strob|glitter|blink/, "strobe"],
];

const tailPattern = new RegExp(
  "\\b(?:(?:rising|trailing|with|no|crackling|crackle|glittering|glitter|comet|sparkling|" +
    Object.keys(palette).join("|") + ")\\s+)*tails?\\b",
);

const isFountainItem = (item) => item.type === "CAKE_FOUNTAIN" || item.type === "FOUNTAIN";

function fountainTypeFor(body) {
  if (/\b(waterfall|curtain|cascade)s?\b/.test(body)) return "waterfall";
  if (/\b(spin|spinner|spinning|rotary|rotating|whirl\w*|twirl\w*)\b/.test(body)) return "spinner";
  if (/\b(fan|fanned|fanning|trident|three way|3 way|v shape\w*)\b/.test(body)) return "fan";
  if (/\b(puls\w*|surging|wave)\b/.test(body)) return "pulsing";
  if (/\b(gerb|jet|plume)s?\b/.test(body)) return "gerb";
  if (/\b(cone|volcano)s?\b/.test(body)) return "cone";
}

function describe(text, fountainItem = false) {
  const normalized = String(text || "").slice(0, 1024).toLowerCase()
    .replace(/[_-]/g, " ").replace(/\bhorse\s+tails?\b/g, "horsetail");
  const tailText = normalized.match(tailPattern)?.[0] || "";
  const body = normalized.replace(tailText, "");
  // A fountain's spark texture (e.g. "crackling") isn't an aerial break.
  const fountain = fountainItem || /\b(fountain|gerb|volcano|spark jet)s?\b/.test(body);
  const style = fountain ? "fountain" : shapes.find(([pattern]) => pattern.test(body))?.[1];
  const fountainType = fountain ? fountainTypeFor(body) : undefined;
  const colors = new Set();
  for (const word of body.match(/#[a-f0-9]{6}|[a-z]+/g) || []) {
    if (isColor(word)) colors.add(word);
    if (Object.hasOwn(palette, word)) colors.add(palette[word]);
  }
  const tailColor = tailText.split(/\s+/).map((word) => palette[word]).find(Boolean);
  const tail = !tailText || /\bno\b/.test(tailText) ? "none" :
    /crackl/.test(tailText) ? "crackle" : /glitt|sparkl/.test(tailText) ? "glitter" :
    /silver|white/.test(tailText) ? "silver" :
    /gold/.test(tailText) ? "gold" : tailColor || /comet/.test(tailText) ? "color" : "gold";
  const finish = /crackl|dragon egg/.test(body) ? "crackle" : /strob|glitter|blink/.test(body) ? "strobe" : "none";
  const shots = Number(/\b(\d+)\s*[- ]?\s*shots?\b/i.exec(body)?.[1]);
  const match = body.match(/\b(\d+(?:\.\d+)?)\s*(m|meters?|ft|feet)\b/);
  const height = match && Number(match[1]) * (match[2].startsWith("f") ? 0.3048 : 1);
  return { style, fountainType, colors: [...colors].slice(0, 4), tail, tailColor, finish, shots, height };
}

// The file and metadata contract is strictly visual. Never accept cue, device
// or timing edits from an effect file. Copy only known, bounded properties.
function validateStyle(raw) {
  if (raw?.version !== 1 || !STYLES.includes(raw.style)) {
    throw new Error("Expected a version 1 effect with a supported style.");
  }
  if (!Array.isArray(raw.colors) || !raw.colors.length || raw.colors.length > 4 || !raw.colors.every(isColor)) {
    throw new Error("Choose one to four colors in #RRGGBB format.");
  }
  if (!Number.isFinite(raw.height) || raw.height < 1 || raw.height > 500) {
    throw new Error("Visual height must be between 1 and 500 meters.");
  }
  if (!Number.isInteger(raw.shots) || raw.shots < 1 || raw.shots > 500) {
    throw new Error("Shot count must be a whole number between 1 and 500.");
  }
  if (raw.fanSize != null && (!Number.isInteger(raw.fanSize) || raw.fanSize < 1 || raw.fanSize > 12)) {
    throw new Error("Choose one to twelve visuals per fan.");
  }
  if (raw.fanSweep != null && (!Number.isFinite(raw.fanSweep) || raw.fanSweep < 0 || raw.fanSweep > MAX_SWEEP_SECONDS)) {
    throw new Error(`Visual sweep length must be between 0 and ${MAX_SWEEP_SECONDS} seconds.`);
  }
  if (raw.fanDirection != null && (typeof raw.fanDirection !== "string" || !Object.hasOwn(FAN_DIRECTIONS, raw.fanDirection))) {
    throw new Error("Unsupported visual fan direction.");
  }
  const tail = raw.tail ?? "none";
  const finish = raw.finish ?? "none";
  if (!TAILS.includes(tail) || !["none", "crackle", "strobe"].includes(finish)) {
    throw new Error("Unsupported tail or finish.");
  }
  if (raw.tailColor != null && !isColor(raw.tailColor)) throw new Error("Invalid tail color.");
  const effect = { version: 1, style: raw.style, colors: [...raw.colors], height: raw.height, shots: raw.shots, tail, finish };
  if (raw.fanSize > 1 && raw.style !== "fountain") {
    effect.fanSize = raw.fanSize;
    if (raw.fanSweep > 0) {
      effect.fanSweep = raw.fanSweep;
      effect.fanDirection = raw.fanDirection ?? "ltr";
    }
  }
  if (raw.style === "fountain") {
    effect.fountainType = raw.fountainType ?? "cone";
    if (!FOUNTAIN_TYPES.includes(effect.fountainType)) throw new Error("Unsupported fountain type.");
    // Older effects used batches of shots to approximate a continuous spray.
    effect.shots = 1;
    effect.tail = "none";
  } else if (tail === "color" && raw.tailColor) effect.tailColor = raw.tailColor;
  return effect;
}

// A v1 file still opens as its first visual on older hosts. Additional
// stages start at percentages of the existing cue, never at device times.
export function validateEffect(raw) {
  const effect = validateStyle(raw);
  if (raw.previewSeconds != null) {
    if (!Number.isFinite(raw.previewSeconds) || raw.previewSeconds <= 0 || raw.previewSeconds > 600) {
      throw new Error("Preview length must be positive and at most 600 seconds.");
    }
    effect.previewSeconds = raw.previewSeconds;
  }
  if (raw.stages != null) {
    if (!Array.isArray(raw.stages) || raw.stages.length >= MAX_STAGES) throw new Error("Use up to " + MAX_STAGES + " visual stages.");
    let previous = 0;
    if (raw.stages.length) effect.stages = raw.stages.map((stage) => {
      if (!Number.isFinite(stage?.at) || stage.at <= previous || stage.at >= 100 || stage.stages != null) {
        throw new Error("Stage start percentages must increase and stay below 100.");
      }
      previous = stage.at;
      return { at: stage.at, ...validateStyle(stage) };
    });
  }
  return effect;
}

export function defaultHeight(style, type) {
  if (style === "mine") return 28;
  if (style === "comet" || style === "crossette") return 48;
  if (style === "fountain") return type === "FUSE" ? 2 : 12;
  return type === "AERIAL_SHELL" ? 90 : 54;
}

export function generateEffect(item, description = item.description || item.name, shell) {
  const tags = Array.isArray(shell?.effects) ? shell.effects.join(" ") : "";
  // Keep auto-tagged RISING_TAIL separate from the last word of the
  // description, which may be the color of the break.
  const parsed = describe(shell ? [shell.description, tags].join(" / ") : description, isFountainItem(item));
  if (shell?.description && tags) {
    // A "comet tail" or "crackling tail" may also have generated a
    // standalone COMET or CRACKLE tag. Respect the described break.
    const explicit = describe(shell.description);
    if (explicit.style && explicit.tail !== "none") {
      parsed.style = explicit.style;
      parsed.finish = explicit.finish;
    }
  }
  const style = parsed.style || (item.type === "FUSE" ? "fountain" :
    item.type === "MINE" ? "mine" : item.type === "COMET" ? "comet" : "peony");
  const repeating = /^(CAKE_|COMPOUND)/.test(item.type);
  const duration = Math.max(1, Number(item.duration) || 1);
  const packColors = Array.isArray(shell?.colors) ? shell.colors.filter(isColor).slice(0, 4) : [];
  const gold = ["willow", "nishiki willow", "brocade", "fish", "horsetail"].includes(style);
  // The pack editor often extracts *all* colors from a description,
  // including a named tail. Keep those two palettes separate.
  const usePackColors = packColors.length && !(parsed.tailColor && parsed.colors.length && packColors.length > parsed.colors.length);
  const colors = usePackColors ? packColors : parsed.colors.length ? parsed.colors :
    gold ? ["#ffc454"] : isColor(item.color) ? [item.color] : ["#ffd380", "#ff5978", "#62baff"];
  return {
    version: 1, style, colors,
    ...(style === "fountain" ? { fountainType: parsed.fountainType || "cone" } : {}),
    tail: isBreak(style) ? parsed.tail : "none",
    ...(isBreak(style) && parsed.tail === "color" && parsed.tailColor ? { tailColor: parsed.tailColor } : {}),
    finish: (isBreak(style) || style === "fountain") && parsed.finish !== style ? parsed.finish : "none",
    height: parsed.height >= 1 && parsed.height <= 500 ? parsed.height : defaultHeight(style, item.type),
    shots: repeating && style !== "fountain" ? Math.min(500, parsed.shots || Math.ceil(duration * 1.3)) : 1,
  };
}

export function shellEntries(item) {
  const shells = parseMetadata(item?.metadata).pack_shell_data?.shells;
  return Array.isArray(shells) ? shells.filter((s) => s?.number != null) : [];
}

// A numbered shell or a section owns its override independently of its parent.
export function savedEffect(item, part) {
  const raw = part ? part.simulation3d : parseMetadata(item?.metadata).simulation3d;
  if (!raw) return null;
  try { return validateEffect(raw); } catch { return null; }
}

export function generateSectionEffect(item, segment) {
  const effect = generateEffect({ type: item.type, duration: segment.duration }, segment.name || "");
  if (isColor(segment.color)) effect.colors = [segment.color];
  return effect;
}

// A standalone preview should use the section's current length, even after
// the user has edited it since import. This never changes the saved duration.
export function exportSectionEffect(item, segment) {
  const effect = savedEffect(item, segment) || generateSectionEffect(item, segment);
  const seconds = Number(segment.duration);
  return seconds > 0 && seconds <= 600 ? { ...effect, previewSeconds: seconds } : effect;
}

export function sectionSetFor(item) {
  const sections = getSegments(item).map((s) => ({ id: s.id, effect: exportSectionEffect(item, s) }));
  return { version: 1, sections };
}

function setVisual(obj, effect) {
  const copy = { ...obj };
  if (effect) copy.simulation3d = validateEffect(effect);
  else delete copy.simulation3d;
  return copy;
}

export function withSectionEffect(metadata, segmentId, effect) {
  const meta = parseMetadata(metadata);
  const sections = Array.isArray(meta.segments) ? meta.segments : [];
  if (!segmentId || sections.filter((s) => s?.id === segmentId).length !== 1) {
    throw new Error("Select an existing section.");
  }
  return { ...meta, segments: sections.map((s) => s?.id === segmentId ? setVisual(s, effect) : s) };
}

// Validate the complete set before updating the form. A section label may be
// repeated and a user can reorder sections, so only the saved IDs are keys.
export function readSectionSet(text, item) {
  if (!text || text.length > MAX_FILE_SIZE) throw new Error("Choose a section set up to 512 KB.");
  let file;
  try { file = JSON.parse(text.replace(/^\uFEFF/, "")); }
  catch { throw new Error("The section set is not valid JSON."); }
  const segments = getSegments(item);
  const ids = new Set(segments.map((s) => s.id));
  if (file?.version !== 1 || !Array.isArray(file.sections) || !segments.length ||
      ids.size !== segments.length || file.sections.length !== ids.size ||
      !file.sections.every((s) => ids.has(s?.id)) ||
      new Set(file.sections.map((s) => s.id)).size !== ids.size) {
    throw new Error("Choose a set matching all of this item's section IDs.");
  }
  const effects = new Map(file.sections.map((s) => [s.id, validateEffect(s.effect)]));
  const meta = parseMetadata(item.metadata);
  return { ...meta, segments: meta.segments.map((s) =>
    effects.has(s?.id) ? { ...s, simulation3d: effects.get(s.id) } : s) };
}

export function withEffect(metadata, effect, shellNumber) {
  if (shellNumber == null) return setVisual(parseMetadata(metadata), effect);
  const next = { ...parseMetadata(metadata) };
  const pack = next.pack_shell_data;
  next.pack_shell_data = {
    ...pack,
    shells: pack.shells.map((s) => s.number === shellNumber ? setVisual(s, effect) : s),
  };
  return next;
}

// Finale effect libraries can contain many products. Return choices without
// applying one until the user has selected the intended row.
export function readEffects(text, filename, item) {
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (!clean || clean.length > MAX_FILE_SIZE) throw new Error("Choose a non-empty effect file up to 512 KB.");
  if (/\.json$/i.test(filename)) {
    let raw;
    try { raw = JSON.parse(clean); } catch { throw new Error("The file is not valid JSON."); }
    return [{ label: filename, effect: validateEffect(raw) }];
  }
  const rows = [];
  if (/\.(vdl|txt)$/i.test(filename)) {
    rows.push({ description: clean });
  } else if (/\.(csv|tsv)$/i.test(filename)) {
    const [header, ...data] = new BaseShowConverter().parseDelimited(clean);
    const keys = header.map((key) => key.toLowerCase().replace(/[^a-z]/g, ""));
    if (!keys.some((key) => ["vdl", "vdldescription", "description"].includes(key))) {
      throw new Error("The effect list needs a VDL or Description column.");
    }
    if (data.length > 2000) throw new Error("Choose an effect list with at most 2,000 rows.");
    for (const row of data) {
      const field = (...names) => names.map((name) => row[keys.indexOf(name)]?.trim()).find(Boolean);
      rows.push({
        part: field("partnumber", "productid"),
        description: field("vdl", "vdldescription", "description"),
        height: field("height", "heightmeters", "effectheight"),
        color: field("color", "effectcolor"),
      });
    }
  } else {
    throw new Error("Choose BYH JSON, a VDL text description or a CSV/TSV effect list.");
  }
  const choices = [];
  for (const row of rows) {
    if (!row.description) continue;
    const description = [row.description, row.color].filter(Boolean).join(" ");
    const parsed = describe(description);
    const namedFountain = isFountainItem(item) && fountainTypeFor(description.toLowerCase());
    if (!parsed.style && !parsed.colors.length && !namedFountain) continue;
    const effect = generateEffect(item, description);
    if (row.height) effect.height = Number(row.height.replace(/\s*m$/i, ""));
    try {
      choices.push({ label: [row.part, row.description].filter(Boolean).join(" · ").slice(0, 140), effect: validateEffect(effect) });
    } catch (err) {
      if (rows.length === 1) throw err;
    }
  }
  if (!choices.length) throw new Error("No supported descriptions found. Try “Gold Willow” or “Red and Blue Peony”.");
  return choices;
}
