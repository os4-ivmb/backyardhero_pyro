import { BREAKS, BREAK_GROUPS, GROUND, RISING, goldStyles, isBreak } from "./catalog.js";
import { defaultHeight } from "./effects.js";
import { buildScene, visibleEvents } from "./scene.js";

export const extras = {
  "scrambler comet": "A comet wanders in depth and sideways as it rises.",
  "tiger tail": "Tiny orange embers linger in a long dim wake.",
  "spinning tail": "A rotating spray coils around the rising comet.",
  "glitter tail": "Individual sparks light up along the rising trail.",
  "strobe tail": "Pulses of light travel along the trail.",
  "crackle tail": "Little flashes scatter to either side of the rising trail.",
};
export const descriptions = { ...BREAKS, ...RISING, ...GROUND, ...extras };
export const groups = { ...BREAK_GROUPS, Rising: Object.keys(RISING), Ground: Object.keys(GROUND), "Comet variations": Object.keys(extras) };

// Read the playhead only when opening the legend. Once open, the user
// can inspect a different example even while the show keeps playing.
export function effectAtCursor(scene, time) {
  let latest, next;
  for (const event of visibleEvents(scene, time)) {
    const phase = event.endBreak?.time <= time ? event.endBreak : event;
    if (phase.time <= time) {
      if (!latest || phase.time >= latest.time) latest = phase;
    } else if (!next || phase.time < next.time) next = phase;
  }
  return latest ?? next ?? scene.events.find(event => event.time > time) ?? scene.events.at(-1);
}

export function exampleName(effect) {
  const current = effect?.style === "fountain" ? effect.fountainType || "cone" : effect?.style;
  const variation = effect?.scrambler ? "scrambler comet" : effect?.tailEffect + " tail";
  if (current === "comet" && Object.hasOwn(extras, variation)) return variation;
  return Object.hasOwn(descriptions, current) ? current : "peony";
}

export function variationFor(name) {
  return { scrambler: name === "scrambler comet", tailEffect: name.endsWith(" tail") ? name.split(" ")[0] : "none" };
}

export function exampleScene(name) {
  const ground = Object.hasOwn(GROUND, name);
  const style = ground ? "fountain" : Object.hasOwn(extras, name) ? "comet" : name;
  const gold = goldStyles.has(name) || ground || name === "tiger tail";
  const colors = gold ? ["#ffc058"] : ["#ff455d", "#64baff"];
  if (name === "ground bloom" || name === "jellyfish") colors.push("#7adfff");
  const trunk = name === "palm" || name === "coconut";
  const entry = {
    at: 0, style, colors, height: defaultHeight(style),
    liftDelay: style === "crossette" || trunk ? 0.95 : 0,
    tail: trunk ? "gold" : "none",
    ...variationFor(name),
    ...(ground && { fountainType: name, duration: 3.5 }),
  };
  const simulation3d = { version: 2, timeline: [entry] };
  const scene = buildScene({ items: [{ zone: "Example", metadata: { simulation3d } }] });
  // Crop empty air under high shells, keeping room for falling embers.
  if (isBreak(style) && !trunk) {
    const height = scene.events[0].height;
    scene.floor = height * (["horsetail", "parachute", "nishiki willow", "falling leaves", "willow"].includes(name) ? 0.1 : 0.33);
    scene.height = height * 1.55;
  }
  return scene;
}
