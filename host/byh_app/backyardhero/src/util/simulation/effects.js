import { getSegments, parseMetadata, segmentTiming } from "../segments.js";
import { BaseShowConverter } from "../showImport/BaseShowConverter.js";
import { aliases, FINISHES, FOUNTAIN_TYPES, goldStyles, hasFinish, hasSparks, isBreak, STYLES } from "./catalog.js";

export { FINISHES, FOUNTAIN_TYPES, isBreak, STYLES };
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
// V1 represents spark effects as tails. V2 keeps them in tailEffect.
export const TIMELINE_TAILS = ["none", "gold", "silver", "color"];
export const FOUNTAIN_FINISHES = [...FINISHES, "fish"];
export const MAX_FILE_SIZE = 512 * 1024;
export const isColor = (s) => typeof s === "string" && /^#[\da-f]{6}$/i.test(s);

// Artistic presets for the preview only. The renderer scales the burst
// radius from the same height, independently of the launch direction.
export const BREAK_HEIGHTS = { 0.5: 15, 1: 30, 1.25: 39, 1.75: 54, 2: 66, 3: 90 };
export const BREAK_DIAMETERS = Object.keys(BREAK_HEIGHTS).map(Number).sort((a, b) => a - b);
const canonicalStyle = style => style === "crosette" ? "crossette" : style;
export const TAIL_EFFECTS = ["none", "glitter", "crackle", "strobe", "tiger", "spinning"];
export const TAILS = [...TIMELINE_TAILS, ...TAIL_EFFECTS.filter(tail => tail !== "none")];
export const DEFAULT_LIFT = 1.4;
export const MIN_DECAY = 0.01;
export const MAX_DECAY = 100;
export const MAX_TIMELINE_SECONDS = 3600;

function numberIn(value, min, max, name) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(name + " must be between " + min + " and " + max + ".");
  }
  return value;
}

function visualPalette({ colors, fadeTo }) {
  if (!Array.isArray(colors) || !colors.length || colors.length > 4 || !colors.every(isColor)) {
    throw new Error("Choose one to four colors in #RRGGBB format.");
  }
  const result = { colors: [...colors] };
  if (fadeTo != null) {
    if (!isColor(fadeTo)) throw new Error("Choose a fade color in #RRGGBB format.");
    result.fadeTo = fadeTo;
  }
  return result;
}

function coloredTail(raw, fallback) {
  const tailColor = raw.tailColor ?? fallback;
  if (!isColor(tailColor)) throw new Error("Invalid tail color.");
  if (raw.tailFadeTo == null) return { tailColor };
  if (!isColor(raw.tailFadeTo)) throw new Error("Invalid tail fade color.");
  return { tailColor, tailFadeTo: raw.tailFadeTo };
}

function sparkFinish(raw, fountain = false) {
  const finish = raw.finish ?? "none";
  if (!(fountain ? FOUNTAIN_FINISHES : FINISHES).includes(finish)) {
    throw new Error("Unsupported spark effect.");
  }
  return finish;
}

// A comet's end break has a size and palette, but no launch of its own.
function breakAppearance(raw, allowOriginal = false) {
  const { style } = raw;
  const diameter = raw.diameter ?? 1.75;
  if (!STYLES.includes(style) || !isBreak(style)) throw new Error("Choose a supported break effect.");
  if (!(allowOriginal && diameter === "original") && !BREAK_DIAMETERS.includes(diameter)) {
    throw new Error("Choose a supported break diameter.");
  }
  const decay = numberIn(raw.decay ?? 1, MIN_DECAY, MAX_DECAY, "Decay");
  return { style, diameter, decay, finish: hasFinish(style) ? sparkFinish(raw) : "none" };
}

// Timeline entries have absolute offsets in seconds from the start of
// the visual. Whitelist every field, including nested effects.
export function validateEntry(raw) {
  const style = canonicalStyle(raw?.style);
  if (!STYLES.includes(style)) throw new Error("Choose a supported effect.");
  const entry = {
    at: numberIn(raw.at, 0, MAX_TIMELINE_SECONDS, "Start time"),
    style, ...visualPalette(raw),
  };
  if (raw.id != null) {
    if (typeof raw.id !== "string" || !/^[\w-]{1,80}$/.test(raw.id)) throw new Error("Invalid effect ID.");
    entry.id = raw.id;
  }
  if (!isBreak(style)) entry.height = numberIn(raw.height, 1, 500, "Height");
  if (style === "fountain") {
    const fountainType = raw.fountainType ?? "cone";
    if (!FOUNTAIN_TYPES.includes(fountainType)) throw new Error("Unsupported fountain type.");
    return { ...entry, fountainType, finish: hasSparks(fountainType) ? sparkFinish(raw, true) : "none",
      duration: numberIn(raw.duration, 0.01, MAX_TIMELINE_SECONDS, "Fountain duration") };
  }
  entry.angle = numberIn(raw.angle ?? 90, 0, 180, "Firing angle");
  entry.elevation = numberIn(raw.elevation ?? 0, 0, 500, "Elevation");
  const multi = raw.multiFire;
  if (multi != null) {
    if (!Number.isInteger(multi.count)) throw new Error("Count must be a whole number.");
    const startAngle = numberIn(multi.startAngle ?? 90, 0, 180, "Start angle");
    const endAngle = numberIn(multi.endAngle ?? 90, 0, 180, "End angle");
    // Older blocks fired in endpoint order. Higher angles are on the
    // audience's left, so an ascending angle range used to sweep right to left.
    const direction = multi.direction ?? (startAngle < endAngle ? "rtl" : "ltr");
    if (direction !== "ltr" && direction !== "rtl") throw new Error("Choose a valid fan direction.");
    entry.multiFire = {
      count: numberIn(multi.count, 1, 500, "Count"),
      startAngle, endAngle, direction,
      firePeriod: numberIn(multi.firePeriod ?? 0, 0, MAX_TIMELINE_SECONDS, "Fire period"),
    };
  }
  if (style === "mine") return { ...entry, finish: sparkFinish(raw) };
  if (style === "pearl" || style === "girandola") return entry;
  entry.tailEffect = raw.tailEffect ?? "none";
  if (!TAIL_EFFECTS.includes(entry.tailEffect)) throw new Error("Unsupported tail effect.");
  if (style === "comet") {
    entry.liftDuration = numberIn(raw.liftDuration ?? DEFAULT_LIFT, 0.01, 60, "Lift duration");
    if (raw.scrambler != null && typeof raw.scrambler !== "boolean") throw new Error("Invalid scrambler option.");
    if (raw.scrambler) entry.scrambler = true;
    if (raw.endBreak != null) {
      entry.endBreak = { ...breakAppearance(raw.endBreak), ...visualPalette(raw.endBreak) };
    }
    return entry;
  }
  entry.liftDelay = numberIn(raw.liftDelay ?? DEFAULT_LIFT, 0, 60, "Lift delay");
  if (style === "crossette") return entry;
  Object.assign(entry, breakAppearance(raw, true));
  if (entry.diameter === "original") {
    // Preserve a custom height when editing an imported version 1 effect.
    entry.height = numberIn(raw.height, 1, 500, "Height");
  } else {
    entry.height = BREAK_HEIGHTS[entry.diameter];
  }
  entry.tail = raw.tail ?? "none";
  if (!TIMELINE_TAILS.includes(entry.tail)) throw new Error("Unsupported rising tail.");
  if (entry.tail === "color") Object.assign(entry, coloredTail(raw, entry.colors[0]));
  if (raw.liftMine != null) {
    entry.liftMine = {
      height: numberIn(raw.liftMine.height, 1, 500, "Lift mine height"),
      ...visualPalette(raw.liftMine), finish: sparkFinish(raw.liftMine),
    };
  }
  return entry;
}

export function firePeriod(entry) {
  return entry.multiFire?.count > 1 ? entry.multiFire.firePeriod : 0;
}

export function fanAngles({ startAngle, endAngle, count, direction }) {
  if (count === 1) return [startAngle, startAngle];
  const left = Math.max(startAngle, endAngle);
  const right = Math.min(startAngle, endAngle);
  return direction === "rtl" ? [right, left] : [left, right];
}

const palette = {
  copper: "#ff8b45", red: "#ff354b", gold: "#ffc454", golden: "#ffc454", silver: "#e3eeff",
  orange: "#ff8236", green: "#3cffa1", blue: "#4294ff", turquoise: "#27e9fd",
  purple: "#b977ff", violet: "#9b73ff", pink: "#ff65b4", white: "#fff6de",
  magenta: "#ff47be", cyan: "#44efff", emerald: "#39e879", crimson: "#ff2149",
  yellow: "#ffed60", lemon: "#ffed60", aqua: "#27e9fd", lime: "#b5ff4c",
};
// Specific names win over their components. Texture words can also
// qualify another shape, e.g. "strobing willow" or "crackling mine".
function namesFor(names) {
  return names.flatMap(style => [style, ...(aliases[style] || [])].map(name => {
    const stem = name.endsWith("s") && !name.endsWith("ss") && !["cycas", "octopus", "chrys"].includes(name) ? name.slice(0, -1) : name;
    return { style, name, pattern: new RegExp("\\b" + stem + "s?\\b") };
  })).sort((a, b) => b.name.length - a.name.length);
}
const shapes = namesFor(STYLES.filter(name => !FINISHES.includes(name)));
const textures = namesFor(FINISHES.slice(1));
const matchName = (list, text) => list.find(({ pattern }) => pattern.test(text))?.style;

function shapeFor(text) {
  if (/\bghost\b.*\brings?\b|\brings?\b.*\bghost\b/.test(text)) return "ghost ring";
  if (/\b(swimming snakes?|fish)\b/.test(text)) return "fish";
  if (/\bmines?\b/.test(text)) return "mine";
  if (/\bwaterfalls?\b/.test(text)) return "horsetail";
  if (/\b(pistil|pistill)s?\b/.test(text)) return "pistil";
  if (/\bstars?\b/.test(text) && !/\bstar (shape|pattern|shell)\b/.test(text) && text !== "star" && !/\bmoving stars?\b/.test(text)) {
    // "Star" is also the generic name of a point of light.
    text = text.replace(/\bstars?\b/g, "");
  }
  return matchName(shapes, text);
}

const tailPattern = new RegExp(
  "\\b(?:(?:rising|trailing|with|no|crackling|crackle|glittering|glitter|comet|sparkling|tiger|strobe|strobing|spinning|" +
    Object.keys(palette).join("|") + ")\\s+)*tails?\\b",
);

const isFountainItem = (item) => item.type === "CAKE_FOUNTAIN" || item.type === "FOUNTAIN";

const groundNames = namesFor(["ground bloom", "wheel", "flare", "ground flash", "ground strobe", "smoke plume", "fireball"]);
function fountainTypeFor(body) {
  const named = matchName(groundNames, body);
  if (named) return named;
  if (/\b(waterfall|curtain|cascade|niagara fall)s?\b/.test(body)) return "waterfall";
  if (/\b(spin|spinner|spinning|rotary|rotating|whirl\w*|twirl\w*)\b/.test(body)) return "spinner";
  if (/\b(fan|fanned|fanning|trident|three way|3 way|v shape\w*)\b/.test(body)) return "fan";
  if (/\b(puls\w*|surging|wave)\b/.test(body)) return "pulsing";
  if (/\b(gerb|jet|plume)s?\b/.test(body)) return "gerb";
  if (/\b(cone|volcano)s?\b/.test(body)) return "cone";
}

function describe(text, fountainItem = false) {
  const normalized = String(text || "").slice(0, 1024).toLowerCase()
    .replace(/[_-]/g, " ").replace(/[’']/g, "").replace(/\s+/g, " ").trim().replace(/\b(?:horse|falling)\s+tails?\b/g, "horsetail");
  const tailText = normalized.match(tailPattern)?.[0] || "";
  const body = normalized.replace(tailText, "");
  // A fountain's spark texture (e.g. "crackling") isn't an aerial break.
  const fountain = fountainItem || /\b(fountain|gerb|volcano|jet|ground waterfall|waterfall lance|niagara fall)s?\b/.test(body)
    || (!/\bflying wheels?\b/.test(body) && matchName(groundNames, body));
  const texture = matchName(textures, body);
  const style = fountain ? "fountain" : shapeFor(body) || texture ||
    (tailText && !/\bno\b/.test(tailText) ? "comet" : undefined);
  const fountainType = fountain ? fountainTypeFor(body) : undefined;
  const colors = new Set();
  for (const word of body.match(/#[a-f0-9]{6}|[a-z]+/g) || []) {
    if (isColor(word)) colors.add(word);
    if (Object.hasOwn(palette, word)) colors.add(palette[word]);
  }
  const tailColor = tailText.split(/\s+/).map((word) => palette[word]).find(Boolean);
  if (style === "comet" && !colors.size && tailColor) colors.add(tailColor);
  const tail = /\bno\b/.test(tailText) ? "none" :
    /tiger/.test(tailText) ? "tiger" : /strob/.test(tailText) ? "strobe" :
    /spinning/.test(tailText) || /\bspinning comets?\b/.test(body) ? "spinning" : !tailText ? "none" :
    /crackl/.test(tailText) ? "crackle" : /glitt|sparkl/.test(tailText) ? "glitter" :
    /silver|white/.test(tailText) ? "silver" :
    /gold/.test(tailText) ? "gold" : tailColor || /comet/.test(tailText) ? "color" : "gold";
  const finish = fountain && /\bfish\b/.test(body) ? "fish" : texture || "none";
  const shots = Number(/\b(\d+)\s*[- ]?\s*shots?\b/i.exec(body)?.[1]);
  const match = body.match(/\b(\d+(?:\.\d+)?)\s*(m|meters?|ft|feet)\b/);
  const height = match && Number(match[1]) * (match[2].startsWith("f") ? 0.3048 : 1);
  const scrambler = /\bscrambl(?:ing|er) comets?\b/.test(body);
  return { style, fountainType, scrambler, colors: [...colors].slice(0, 4), tail, tailColor, finish, shots, height };
}

// The file and metadata contract is strictly visual. Never accept cue, device
// or timing edits from an effect file. Copy only known, bounded properties.
function validateStyle(raw) {
  const style = canonicalStyle(raw?.style);
  if (raw?.version !== 1 || !STYLES.includes(style)) {
    throw new Error("Expected a version 1 effect with a supported style.");
  }
  const palette = visualPalette(raw);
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
  if (!TAILS.includes(tail) || !(style === "fountain" ? FOUNTAIN_FINISHES : FINISHES).includes(finish)) {
    throw new Error("Unsupported tail or finish.");
  }
  if (raw.tailColor != null && !isColor(raw.tailColor)) throw new Error("Invalid tail color.");
  const effect = { version: 1, style, ...palette, height: raw.height, shots: raw.shots, tail, finish };
  if (isBreak(style) && raw.decay != null) effect.decay = numberIn(raw.decay, MIN_DECAY, MAX_DECAY, "Decay");
  if (style === "comet" && raw.scrambler === true) effect.scrambler = true;
  if (raw.fanSize > 1 && style !== "fountain") {
    effect.fanSize = raw.fanSize;
    if (raw.fanSweep > 0) {
      effect.fanSweep = raw.fanSweep;
      effect.fanDirection = raw.fanDirection ?? "ltr";
    }
  }
  if (style === "fountain") {
    effect.fountainType = raw.fountainType ?? "cone";
    if (!FOUNTAIN_TYPES.includes(effect.fountainType)) throw new Error("Unsupported fountain type.");
    // Older effects used batches of shots to approximate a continuous spray.
    if (!hasSparks(effect.fountainType)) effect.finish = "none";
    effect.shots = 1;
    effect.tail = "none";
  } else if (tail === "color" && (raw.tailColor || raw.tailFadeTo != null)) {
    Object.assign(effect, coloredTail(raw, effect.colors[0]));
  }
  return effect;
}

// A v1 file still opens as its first visual on older hosts. Additional
// stages start at percentages of the existing cue, never at device times.
export function validateEffect(raw) {
  if (raw?.version === 2) {
    if (!Array.isArray(raw.timeline) || !raw.timeline.length || raw.timeline.length > 500) {
      throw new Error("Use between 1 and 500 effects on the timeline.");
    }
    const timeline = raw.timeline.map(validateEntry).sort((a, b) => a.at - b.at);
    const ids = timeline.map(e => e.id).filter(Boolean);
    if (ids.length !== new Set(ids).size) throw new Error("Effect IDs must be unique.");
    if (timeline.reduce((n, entry) => n + (entry.multiFire?.count ?? 1), 0) > 2000) {
      throw new Error("Use up to 2,000 launches per item.");
    }
    return { version: 2, timeline };
  }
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
  if (["comet", "crossette", "pearl", "girandola"].includes(style)) return 48;
  if (style === "fountain") return type === "FUSE" ? 2 : 12;
  return type === "AERIAL_SHELL" || type === "SINGLE_SHOT_ARTILLERY" ? 90 : 54;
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
  const gold = goldStyles.has(style);
  const palm = style === "palm" || style === "coconut";
  const breakTail = palm && parsed.tail === "none" && !/\bno (?:rising )?tail/i.test(shell?.description || description)
    ? "gold" : parsed.tail;
  // The pack editor often extracts *all* colors from a description,
  // including a named tail. Keep those two palettes separate.
  const usePackColors = packColors.length && !(parsed.tailColor && parsed.colors.length && packColors.length > parsed.colors.length);
  const colors = usePackColors ? packColors : parsed.colors.length ? parsed.colors :
    gold ? ["#ffc454"] : isColor(item.color) ? [item.color] : style === "salute" ? ["#ffffff"] : ["#ffd380", "#ff5978", "#62baff"];
  return {
    version: 1, style, colors,
    ...(style === "fountain" ? { fountainType: parsed.fountainType || "cone" } : {}),
    ...(style === "comet" && parsed.scrambler ? { scrambler: true } : {}),
    tail: isBreak(style) ? breakTail : style === "comet" && TAIL_EFFECTS.includes(parsed.tail) ? parsed.tail : "none",
    ...(isBreak(style) && parsed.tail === "color" && parsed.tailColor ? { tailColor: parsed.tailColor } : {}),
    finish: hasFinish(style) && (isBreak(style) || style === "mine" || (style === "fountain" && hasSparks(parsed.fountainType)))
      && parsed.finish !== style ? parsed.finish : "none",
    height: parsed.height >= 1 && parsed.height <= 500 ? parsed.height : defaultHeight(style, item.type),
    shots: repeating && style !== "fountain" ? Math.min(500, parsed.shots || Math.ceil(duration * 1.3)) : 1,
  };
}

export function shellEntries(item) {
  const shells = parseMetadata(item?.metadata).pack_shell_data?.shells;
  return Array.isArray(shells) ? shells.filter((s) => s?.number != null) : [];
}

// A section starts at a block, including when several blocks share a time.
// Until the user picks the cuts, use the inventory durations as hints, or an
// even split when some are blank. Reserve at least one block per section
// where possible.
export function sectionChunks(entries, segments) {
  const indices = new Map();
  entries.forEach((entry, i) => { if (entry.id) indices.set(entry.id, i); });
  const chunks = segments.map((segment, index) => {
    const range = segment.simulationRange;
    let start = indices.get(range?.startId);
    // A cleared section starts immediately after its left neighbor's last
    // block. An insertion in that gap belongs to the cleared section.
    if (range?.afterId === null) start = 0;
    else if (indices.has(range?.afterId)) start = indices.get(range.afterId) + 1;
    return { segment, index, start };
  });
  // Moving a section in inventory keeps its assigned artwork with its ID.
  const anchored = chunks.every(c => c.start != null);
  const gap = chunk => chunk.segment.simulationRange?.afterId !== undefined;
  if (anchored) chunks.sort((a, b) => a.start - b.start || Number(gap(b)) - Number(gap(a)));
  const allowEmpty = anchored && chunks.some(gap);
  const timed = chunks.slice(0, -1).every(c => Number(c.segment.duration) > 0);
  let elapsed = 0, previous = -1;
  chunks.forEach((chunk, i) => {
    const last = Math.max(i, entries.length - (chunks.length - i));
    const suggested = i === 0 ? 0 : chunk.start ??
      (timed ? entries.findIndex(e => e.at >= elapsed) : Math.round(i * entries.length / chunks.length));
    chunk.start = allowEmpty ? suggested :
      Math.min(entries.length, last, Math.max(previous + 1, suggested < 0 ? last : suggested));
    previous = chunk.start;
    elapsed += Number(chunk.segment.duration) || 0;
  });
  chunks.forEach((chunk, i) => {
    chunk.end = (chunks[i + 1]?.start ?? entries.length) - 1;
    // Respect an explicit last block on previously saved ranges.
    const end = indices.get(chunk.segment.simulationRange?.endId);
    if (end >= chunk.start && end < chunk.end) chunk.end = end;
  });
  return chunks;
}

// Whether the cuts are known, not guessed from typed durations or an even
// split. One block per section leaves nothing to guess. Only settled cuts may
// replace a section's duration and color.
export function sectionsSettled(metadata, entries = parseMetadata(metadata).simulation3d?.timeline) {
  const { segments, segmentsGuessed } = parseMetadata(metadata);
  if (!entries?.length || !segments?.length) return false;
  const ids = new Set(entries.map(e => e.id).filter(Boolean));
  const linked = segments.every(({ simulationRange: range }) =>
    range && (range.afterId === null || ids.has(range.afterId ?? range.startId)));
  return linked ? !segmentsGuessed : entries.length === segments.length;
}

export function sectionBounds(entries, segments, segment) {
  const chunk = sectionChunks(entries, segments).find(c => c.segment.id === segment?.id);
  if (!chunk || chunk.end < chunk.start) return null;
  return { start: chunk.start, end: chunk.end };
}

// Rebase the first lift to zero without truncating the last block's
// multi-fire, tails or breaks. Never copy the slice into segment metadata.
export function sectionTimeline(entries, { start, end }) {
  return entries.slice(start, end + 1).map(entry => ({
    ...entry, at: Number((entry.at - entries[start].at).toFixed(9)),
  }));
}

const newEffectId = () => "fx_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2);

// The clipboard holds a zero-based sectionTimeline. Keep the originals'
// IDs so section boundaries still follow them after the timeline is sorted.
export function pasteTimeline(entries, copied, at) {
  numberIn(at, 0, MAX_TIMELINE_SECONDS, "Paste time");
  const additions = copied.map(entry => ({
    ...entry, id: newEffectId(), at: Number((at + entry.at).toFixed(9)),
  }));
  return validateEffect({ version: 2, timeline: [...entries, ...additions] });
}

export function savedEffect(item, part) {
  if (part?.id != null) {
    const segments = getSegments(item);
    const entries = savedEffect(item)?.timeline;
    if (entries && segments.some(s => s.id === part.id)) {
      const range = sectionBounds(entries, segments, part);
      return range ? { version: 2, timeline: sectionTimeline(entries, range) } : null;
    }
  }
  const raw = part ? part.simulation3d : parseMetadata(item?.metadata).simulation3d;
  if (!raw) return null;
  try { return validateEffect(raw); } catch { return null; }
}

export function hasSavedRender(item) {
  const source = { type: item?.type, metadata: parseMetadata(item?.metadata) };
  return !!savedEffect(source) || getSegments(source).some(part => savedEffect(source, part)) ||
    shellEntries(source).some(part => savedEffect(source, part));
}

export function generateSectionEffect(item, segment) {
  const effect = generateEffect({ type: item.type, duration: segmentTiming(item, segment).seconds }, segment.name || "");
  if (isColor(segment.color)) effect.colors = [segment.color];
  return effect;
}

// A standalone preview should use the section's current length, even after
// the user has edited it since import. This never changes the saved duration.
export function exportSectionEffect(item, segment) {
  const effect = savedEffect(item, segment) || generateSectionEffect(item, segment);
  if (effect.timeline) return effect;
  const { seconds } = segmentTiming(item, segment);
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

function unlink(segment) {
  const copy = { ...segment };
  delete copy.simulationRange;
  return copy;
}

// Store only the shared cuts. Editing either side of a boundary changes
// the same start ID and leaves the whole item's timing and colors alone.
export function withSectionCut(item, entries, segmentId, start) {
  const chunks = sectionChunks(entries, getSegments(item));
  const index = chunks.findIndex(c => c.segment.id === segmentId);
  if (index <= 0 || !Number.isInteger(start) || start <= chunks[index - 1].start ||
      start >= (chunks[index + 1]?.start ?? entries.length)) {
    throw new Error("Choose a boundary that leaves an effect in each adjacent section.");
  }
  chunks[index].start = start;
  return withSectionStarts(item, entries, chunks);
}

// The user has checked the suggested cuts and wants them as they are.
export function confirmSectionCuts(item, entries) {
  return withSectionStarts(item, entries, sectionChunks(entries, getSegments(item)));
}

// `guessed` marks cuts nobody has checked, so they stay put through edits
// without being trusted for a section's duration and color.
export function withSectionStarts(item, entries, chunks, guessed = false) {
  const timeline = entries.map(entry => entry.id ? entry : { ...entry, id: newEffectId() });
  const cuts = new Map(chunks.map((c, i) => {
    const empty = c.start === (chunks[i + 1]?.start ?? timeline.length);
    const range = empty ? { afterId: timeline[c.start - 1]?.id ?? null } : { startId: timeline[c.start].id };
    return [c.segment.id, range];
  }));
  const { segmentsGuessed, ...meta } = parseMetadata(item.metadata);
  return {
    ...meta, ...(guessed && { segmentsGuessed: true }), simulation3d: validateEffect({ version: 2, timeline }),
    segments: meta.segments.map(s => cuts.has(s?.id) ? { ...s, simulationRange: cuts.get(s.id) } : s),
  };
}

// Remove an inclusive range without shifting any surviving launch times.
// Move cuts by the number of deleted blocks to their left, even when the
// deleted block was itself the start of a section.
export function deleteTimelineEffects(item, entries, { start, end }, shellNumber) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= entries.length) {
    throw new Error("Select effects on the current timeline.");
  }
  const next = [...entries.slice(0, start), ...entries.slice(end + 1)];
  if (!next.length) return withEffect(item.metadata, null, shellNumber);
  const segments = shellNumber == null ? getSegments(item) : [];
  if (!segments.length || !savedEffect(item)?.timeline) {
    return withEffect(item.metadata, { version: 2, timeline: next }, shellNumber);
  }
  const chunks = sectionChunks(entries, segments);
  for (const chunk of chunks) {
    chunk.start -= Math.max(0, Math.min(chunk.start, end + 1) - start);
  }
  return withSectionStarts(item, next, chunks, !sectionsSettled(item.metadata, entries));
}

// Freeze suggested cuts when the item is saved, after all blocks and
// sections have been added. Later timing edits then follow the same IDs.
export function saveSectionCuts(item) {
  const sections = getSegments(item);
  if (!sections.length || sections.every(s => s.simulationRange?.startId || s.simulationRange?.afterId !== undefined)) return item.metadata;
  const entries = savedEffect(item)?.timeline;
  if (!entries || entries.length < sections.length) return item.metadata;
  return withSectionStarts(item, entries, sectionChunks(entries, sections), !sectionsSettled(item.metadata, entries));
}

export function withSectionEffect(metadata, segmentId, effect) {
  const meta = parseMetadata(metadata);
  const sections = Array.isArray(meta.segments) ? meta.segments : [];
  if (!segmentId || sections.filter((s) => s?.id === segmentId).length !== 1) {
    throw new Error("Select an existing section.");
  }
  return { ...meta, segments: sections.map((s) => s?.id === segmentId ? setVisual(unlink(s), effect) : s) };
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
    effects.has(s?.id) ? { ...unlink(s), simulation3d: effects.get(s.id) } : s) };
}

export function withEffect(metadata, effect, shellNumber) {
  if (shellNumber == null) {
    const previous = parseMetadata(metadata);
    const meta = setVisual(previous, effect);
    // Replacing the whole render with an unrelated import or automatic
    // preview must not leave dangling references to its former blocks.
    if (Array.isArray(meta.segments) && meta.segments.some(s => s?.simulationRange)) {
      const ids = new Set(meta.simulation3d?.timeline?.map(e => e.id).filter(Boolean));
      const original = previous.simulation3d?.timeline;
      const sameTimeline = Array.isArray(original) && original.some(e => ids.has(e?.id));
      meta.segments = meta.segments.map(s => {
        const range = s?.simulationRange;
        if (!range) return s;
        const linked = range.afterId === null ? sameTimeline : ids.has(range.afterId ?? range.startId);
        return linked ? s : unlink(s);
      });
    }
    return meta;
  }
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
