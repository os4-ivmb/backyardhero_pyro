// Visual vocabulary shared by the description reader, editors and renderer.
// These are illustrative burn times in seconds. See EFFECTS.md for references.
const groups = {
  "Flowers": {
    peony: "Short, tapered streaks of color shoot outward in a round burst.",
    dahlia: "Fewer, larger points travel farther apart and hold their color.",
    chrysanthemum: "Fine spark trails trace every spoke of a round bloom.",
    wave: "Fast metallic trails burn away to leave bare colored tips.",
    cycas: "A few thick bright rays turn into large colored points.",
    pistil: "A small contrasting sphere opens inside a larger sphere.",
    diadem: "A tight, slow cluster hangs in the center of a trailing bloom.",
    "half and half": "Two differently colored hemispheres share a clean dividing line.",
    "color change": "The stars switch color together as the shell opens.",
    ghost: "A band of changing color sweeps across the expanding sphere.",
    spider: "Fast, straight spokes reach out from the center with very little droop.",
    irregular: "Uneven speeds give the edge of the break a ragged outline.",
  },
  "Trails and cascades": {
    willow: "Long, soft trails arch over and weep toward the ground.",
    "nishiki willow": "Fine glitter hangs in long, nearly vertical strands as the canopy fades.",
    brocade: "A round canopy of bright, closely woven sparkling trails.",
    crown: "The outer points of a broad, long-lived bloom bend down together.",
    palm: "A handful of heavy, bright fronds arch over like palm branches.",
    coconut: "A compact palm with more short, thick sprays that burn out quickly.",
    horsetail: "A narrow bundle coasts up briefly, then pours down together.",
    "time rain": "Large, slow stars shed coarse, crackling sparks along their paths.",
    "falling leaves": "Light points flutter from side to side as they sink.",
    parachute: "Widely spaced flares hang and sway as they descend slowly.",
    mobiles: "Pairs of linked lights twirl slowly as they fall.",
    jellyfish: "A domed cap of stars floats above a skirt of trailing tentacles.",
  },
  "Rings and patterns": {
    ring: "A single circle of evenly spaced stars expands in one plane.",
    "ghost ring": "A dark gap travels around the circle, revealing a new color.",
    "half ring": "One open semicircle expands above the break.",
    "double half ring": "Two adjacent arches of stars open side by side.",
    "double ring": "Two parallel circles expand and separate.",
    "triple ring": "Three parallel circles spread out in a stack.",
    "concentric rings": "Two circles of different sizes expand in the same plane.",
    barrel: "A stack of parallel circles forms a hollow cylinder.",
    "maltese ring": "Closely spaced rings outline a thick, rounded torus.",
    atomic: "Three perpendicular hoops expand around the same center.",
    saturn: "A tilted ring wraps around a smaller globe of stars.",
    sunflower: "A ring of bright tips trails spokes toward the center.",
    spiral: "A curling line of stars unwinds outward from the middle.",
    heart: "Two round lobes taper to a point.",
    "smiley face": "A circular outline surrounds two eyes and a curved smile.",
    star: "Colored points trace a five-pointed star.",
    cube: "Twelve edges of light draw a box in depth.",
    bowtie: "Two cones of stars open in opposite directions.",
    "bowtie rings": "Two rings spread apart on a shared horizontal axis.",
    butterfly: "Two flared wings open with a pair of bright antennae.",
    aniseed: "Groups of stars pull apart, each leaving a spray of fine gold threads.",
    octopus: "Eight tightly grouped arms spread from a common center.",
    "stained glass": "Separate clusters form patches of contrasting color.",
  },
  "Moving stars": {
    fish: "Stars swim away, making several independent turns with short trails.",
    bees: "A restless swarm curls and buzzes around the break.",
    "go getters": "Each light accelerates away on a different heading.",
    serpents: "Bright trailing stars corkscrew downward.",
    farfalle: "A ring of spinning inserts casts paired sprays of sparks.",
    whirls: "Small spinning sprays wander away from their original circle.",
    ear: "A one-sided cone of stars sprays out of the break.",
  },
  "Split and multiple breaks": {
    "crossette shell": "Each outward-moving comet splits into four smaller branches.",
    scattering: "After a dark interval, pairs of stars shoot in opposite directions.",
    "double break": "Two blooms open in succession at different heights.",
    "triple break": "Three successive blooms step through the air.",
    "shell of shells": "Small shells spread out, then bloom together across the sky.",
    "multi salute": "Scattered inserts flash in quick succession.",
  },
  "Light and sound": {
    glitter: "Individual sparks flash once at different points behind the stars.",
    strobe: "Each star blinks repeatedly on its own rhythm.",
    crackle: "Small, sharp clusters of sparks pop across the spread.",
    "popcorn crackle": "Delayed bursts of crackle appear in distinct puffs.",
    lace: "Gentle, delayed colored flashes leave delicate amber sparks.",
    salute: "One brief white flash with a tinted halo. Sound is omitted.",
    "titanium salute": "A white flash scatters a dense spray of silver sparks.",
    lampare: "A compact fireball rolls outward and dims to embers.",
    smoke: "Colored puffs spread out and dissipate like a daylight shell.",
  },
};

export const RISING = {
  mine: "One simultaneous spray of stars rises from the launch point.",
  comet: "One bright head climbs with a continuous fading trail.",
  crossette: "A single comet splits into four smaller comets forming a cross.",
  pearl: "A single point of color rises without a trail.",
  girandola: "A spinning wheel climbs, shedding two spiraling streams of sparks.",
};

export const GROUND = {
  cone: "A broad, continuous fountain of arching sparks.",
  gerb: "A tall, tightly focused jet of sparks.",
  fan: "Three separate streams spread left, up and right.",
  spinner: "Two opposed jets rotate around a vertical axis.",
  pulsing: "The height of the spray rises and falls in waves.",
  waterfall: "A suspended line releases a falling curtain of sparks.",
  wheel: "Opposed jets spin in a vertical circle and shed curling trails.",
  "ground bloom": "A low spinning spray skims the ground and changes color.",
  flare: "A steady colored flame shines at one point.",
  "ground flash": "A bright pulse at ground level fades almost instantly.",
  "ground strobe": "A fixed point pulses brightly throughout the effect.",
  "smoke plume": "Colored smoke curls up from a fixed source and drifts away.",
  fireball: "A single rounded mass of flame rises and fades.",
};

export const BREAK_GROUPS = Object.fromEntries(Object.entries(groups).map(([name, entries]) => [name, Object.keys(entries)]));
export const BREAKS = Object.assign({}, ...Object.values(groups));
export const STYLES = [...Object.keys(BREAKS), ...Object.keys(RISING), "fountain"];
export const FOUNTAIN_TYPES = Object.keys(GROUND);
export const FINISHES = ["none", "glitter", "strobe", "crackle"];
export const isBreak = style => Object.hasOwn(BREAKS, style);
export const hasSparks = type => !["flare", "ground flash", "ground strobe", "smoke plume", "fireball"].includes(type);
export const hasFinish = style => !["salute", "popcorn crackle", "lace", "multi salute", "titanium salute", "smoke", "lampare"].includes(style);

export const lifetimes = {
  salute: 0.32, "titanium salute": 1.05, "multi salute": 1.8, lampare: 1.35,
  willow: 3.6, "nishiki willow": 4.6, brocade: 3.3, crown: 3.4, fish: 3.3,
  fountain: 1.4, comet: 1.9, crossette: 3.65, horsetail: 2.6, mine: 1.65, crackle: 1.85,
  "time rain": 3.8, "falling leaves": 4.4, parachute: 5.2, mobiles: 4.5, smoke: 4.2,
  spider: 1.5, dahlia: 2.6, "crossette shell": 3.1, "shell of shells": 3.5,
  "double break": 3.3, "triple break": 3.9, jellyfish: 3.3, girandola: 2.7, pearl: 1.6,
};

// Match specific compounds before the simpler words inside them. Keep aliases
// beside the canonical name so the legend can also find trade names.
export const aliases = {
  "nishiki willow": ["nishiki kamuro", "kamuro", "nishiki", "weeping willow nishiki"],
  brocade: ["brocade crown", "nishiki brocade"],
  horsetail: ["horse tail", "waterfall shell", "falling tail", "curtain"],
  "ghost ring": ["ring ghost"], ghost: ["sweeper ghost"],
  "crossette shell": ["crosette shell", "aerial crossette"],
  crossette: ["crosette", "splitting comet", "split comet", "xette"],
  "shell of shells": ["multi break", "multibreak", "thousand flowers", "senrin", "bouquet shell"],
  "double break": ["peanut shell", "delayed break", "time break", "double burst"],
  "triple break": ["triple burst"], "multi salute": ["artillery salute"],
  "titanium salute": ["ti salute", "titanium report", "ti report"],
  salute: ["report", "maroon", "photoflash", "photo flash", "flash"],
  "popcorn crackle": ["popcorn crackling", "crackle flower"],
  "color change": ["color changing", "colour change", "colour changing"],
  "half and half": ["half & half", "half half"], "stained glass": ["kaleidoscope"],
  ring: ["halo", "circle"], "smiley face": ["smiley", "smile", "happy face", "smiling face"],
  bowtie: ["bow tie"], "bowtie rings": ["bow tie rings"],
  sunflower: ["daisy"], "time rain": ["timerain"], mobiles: ["windbell"],
  bees: ["beehive", "hummers", "bumblebees"], fish: ["flying fish", "swimming snake", "tadpole"],
  whirls: ["tourbillon", "tourbillion", "whirlwind", "spinner", "swirl"],
  "go getters": ["gogetters", "moving stars"], serpents: ["humming snake"],
  farfalle: ["farfalla"], irregular: ["ragged", "dirty", "broken"],
  "falling leaves": ["falling leaf"], dahlia: ["meatball", "chunky"],
  chrysanthemum: ["chrys", "mum"], peony: ["peonies"], pistil: ["pistill"],
  pearl: ["meteor"], girandola: ["flying wheel", "ufo"],
  crackle: ["crackling", "dragon eggs", "dragons eggs", "micro crackle"],
  glitter: ["glittering", "spangle", "flitter"], strobe: ["strobing", "blink", "blinking", "firefly"],
  mine: ["pot a feu"], waterfall: ["niagara falls"], wheel: ["catherine wheel"],
  gerb: ["jet"], cone: ["volcano"], flare: ["bengal fire", "bengal light", "flame pot"],
  "ground strobe": ["strobe pot"], "ground flash": ["flash pot", "ground photoflash"],
  "ground bloom": ["ground spinner"], fireball: ["ghost mine"],
};

export const goldStyles = new Set(["willow", "nishiki willow", "brocade", "crown", "fish", "horsetail",
  "aniseed", "time rain", "palm", "coconut", "spider", "lampare", "glitter", "sunflower", "lace", "serpents"]);
