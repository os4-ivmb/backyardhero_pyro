# Fireworks effect reference

Backyard Hero has 69 break styles, 5 rising effects and 13 ground effects. The [editor guide](SIMULATION.md#effect-legend) explains how to preview them. For JSON, use the lowercase names below, including spaces. Ground effects use `style: "fountain"` and their name in `fountainType`. The [catalog](src/util/simulation/catalog.js) contains the searchable aliases.

## What to look for

These are representative appearances. Manufacturers use some of the same names for different effects. Compare the shape, how the stars move, when they relight and what their trails leave behind. The example uses the show renderer with a closer view and a sample palette. The editor preview shows the actual settings.

### Flowers and trails

| Break | Visual check | Reference |
| --- | --- | --- |
| Peony, dahlia | A peony opens in short, tapered streaks of color. A dahlia has fewer, larger points and a wider spread. | [Phantom glossary][ph] |
| Chrysanthemum, wave, cycas | A chrysanthemum keeps a trail behind each star. Wave loses its metallic trails as colored tips emerge. Cycas does this with fewer, thicker rays. | [Finale glossary][vdl] |
| Pistil, diadem | A pistil expands as an inner globe. Diadem keeps a tight cluster near the center. | [Phantom effects][effects], [Phantom glossary][ph] |
| Half and half, color change | Two hemispheres separate the colors spatially. Color change switches the whole bloom together. | [Finale glossary][vdl] |
| Ghost, ghost ring | The change passes through the stars in sequence. The sphere changes from side to side and the ring changes around its circumference. | [HEX][hex], [Finale glossary][vdl] |
| Spider, irregular | Spider has quick straight spokes. An irregular break has an uneven outline. | [Phantom glossary][ph], [Finale glossary][vdl] |
| Willow, nishiki willow | Willow forms a drooping dome. Nishiki opens wide, then fine glitter hangs in nearly vertical strands and fades in place. Kamuro and Nishiki Kamuro use this dense variant. | [Phantom glossary][ph], [Capital Fireworks][nishiki] |
| Brocade, crown | Brocade fills out with bright sparkling trails. Crown is a broad globe with a late droop. “Brocade crown” retains brocade. | [Phantom effects][effects], [Finale glossary][vdl] |
| Palm, coconut | The palm has a few broad fronds and usually a rising trunk. Coconut uses more branches and shorter trails. A saved choice of no tail is respected. | [FireworksLand][land], [Finale glossary][vdl] |
| Horsetail | A soft, compact spill climbs briefly before falling together. An aerial waterfall uses this motion. | [Phantom glossary][ph], [Finale glossary][vdl] |
| Time rain | Large stars shed coarse, lingering pops along the trail. | [Phantom glossary][ph], [Finale glossary][vdl] |
| Falling leaves, parachute, mobiles | Leaves flutter sideways. Parachute represents the suspended lights. Mobiles turn in pairs. | [Zeus][zeus], [Finale glossary][vdl] |
| Jellyfish | A rounded cap with distinct, falling strands beneath it. | [Matsuri Biyori][jelly] |

### Patterns and motion

| Break | Visual check | Reference |
| --- | --- | --- |
| Ring, half ring, double half ring | One circle, one arc or two adjacent arches. Orbit to see the plane edge-on. | [Finale glossary][vdl] |
| Double ring, triple ring, concentric rings | Double and triple stack parallel circles. Concentric rings share a plane and center. | [Finale glossary][vdl] |
| Barrel, maltese ring, atomic | A hollow cylinder, a thick torus and three mutually perpendicular hoops. | [Finale glossary][vdl], [FireworksLand][land] |
| Saturn, sunflower | Saturn wraps a tilted hoop around a globe. Sunflower has inward-pointing trails behind the expanding rim. | [Motegi festival][jp], [FireworksLand][land] |
| Spiral, heart, smiley face, star, cube | The outlines grow together. Cube has edges in depth. Flat designs face the audience by default. | [FireworksLand][land], [Motegi festival][jp] |
| Bowtie, bowtie rings, butterfly | Two opposed cones, two separated hoops or two wings with antennae. The bowtie uses Finale’s interpretation. | [Finale glossary][vdl] |
| Aniseed, octopus, stained glass | Gold threads in clusters, eight separate arms or patches of different colors. | [Finale glossary][vdl], [FireworksLand][land] |
| Fish, bees, go getters, serpents | Fish steer independently, bees swarm, go getters dart in one direction and serpents spiral down. | [FireworksLand][land], [Spirit of ’76][spirit] |
| Farfalle, whirls, ear | Paired spinning sprays fly out in a ring. Whirls wander more. Ear is a one-sided cone. | [Finale glossary][vdl] |
| Crossette shell, scattering | Several moving comets each divide into four. Scattering reveals pairs after a dark interval. | [Phantom glossary][ph], [Finale glossary][vdl] |
| Double break, triple break, shell of shells | Successive blooms at different heights versus many small blooms appearing together after a delay. Senrin uses the latter. | [Motegi festival][jp], [Phantom glossary][ph], [Finale glossary][vdl] |

### Light, rising and ground effects

| Effect | Visual check | Reference |
| --- | --- | --- |
| Glitter, strobe | Each glitter spark peaks once. A strobing star repeatedly dims and relights. | [FireworksLand][land], [HEX][hex] |
| Crackle, popcorn crackle, lace | Sharp groups of small sparks, delayed puffs or softer late flashes. Dragon eggs use crackle. | [Zeus][zeus], [Finale glossary][vdl] |
| Salute, titanium salute, multi salute | A short white pulse, a white pulse plus a silver cloud, or a spread of separate flashes. | [Finale glossary][vdl] |
| Lampare, smoke | A compact aerial fireball or a drifting cloud of colored puffs. | [Phantom glossary][ph], [UKFR daylight display][day] |
| Mine, comet, pearl | A simultaneous rising spray, one trailing head or one untrailed point. The mine is under Aerial in the editor because it uses the launch angle. | [Finale glossary][vdl], [Phantom effects][effects] |
| Crossette, girandola | A single comet splits into four. A girandola climbs as a spinning wheel. | [Phantom glossary][ph], [Finale glossary][vdl] |
| Cone, gerb, fan, spinner, pulsing | A broad spray, focused jet, three distinct streams, rotating jets or a spray with changing height. The number of streams is a preset. | [Finale glossary][vdl], [Sparky’s examples][sprays], [pulsing example][pulse] |
| Waterfall, wheel, ground bloom | A suspended curtain, a rotating vertical display or a low spinning spray. | [FireworksLand][land], [Titanium Fireworks][wheel], [Phantom glossary][ph] |
| Flare, ground flash, ground strobe | A steady glow, a single pulse or repeated pulses at a fixed source. | [Finale glossary][vdl] |
| Smoke plume, fireball | A continuous drifting plume or a single rising mass of flame. | [UKFR daylight display][day], [Finale glossary][vdl] |
| Comet variations | Scrambler wanders. Tiger leaves orange embers. Spinning coils around the flight. Glitter, strobe and crackle change the light along the trail. | [FireworksLand][land], [Finale glossary][vdl] |

## Scope and checks

- Trade names overlap. In particular, the VDL meaning of wave describes changing trails, while [Spirit of ’76][spirit] also uses wave for a sequence. The importer interprets one phrase as one principal effect. Use timeline blocks for combinations and separate timings.
- Cases, cakes, candles, rockets, slices and fan directions describe packaging, delivery or sequencing. Use the existing shot, tail, fan and end-break controls to represent them. A multi-break example stays one visual launch and one shot-profile entry.
- The simulation is silent. A whistle, hum or report has no audio track here. Flashes and sparks depict the visual part. Parachute fabric, custom letters and logos, lancework, mechanical set pieces, novelty items, water surfaces and wind are outside this preset library. Color, size and duration vary by product. Smoke and fire are stylized.
- The audit compares the visible features described in these references with representative rendered frames. It does not measure a specific product against footage. Use the linked video comparison for product-specific timing.
- Run `node --test tests/effect-catalog.test.mjs tests/simulation.test.mjs` to check name resolution, round-trips, split timing, pattern geometry, scrubbing, rotation and bounded rendering. Both the gateway and training worker copy the shared renderer at build time. Older releases may reject files containing new names.

[ph]: https://fireworks.com/safety/glossary
[effects]: https://fireworks.com/safety/fireworks-effects
[vdl]: https://finale3d.com/documentation/vdl-effect-glossary/
[land]: https://fireworksland.com/fun-stuff/fireworks-effects
[hex]: https://www.hexfireworks.co.uk/blogs/news/firework-jargon-explained
[zeus]: https://zeusfireworks.co.uk/glossary/
[nishiki]: https://capfireworks.com/product.php?slug=5-nishiki-kamuro
[jp]: https://www.mr-motegi.jp/eng/fireworks/guide/guide.html
[jelly]: https://matsuribiyori.jp/en/tama/kurage-tadayou.html
[day]: https://www.firework-review.org.uk/features/daylight/index.htm
[spirit]: https://76fireworks.com/2018/06/01/fireworks-effects/
[sprays]: https://www.sparkys-fireworks.com/fountains.html
[pulse]: https://www.bboom88.com/products/daIHwyjU722uTTao4CBR
[wheel]: https://titaniumfireworks.com/2024/08/different-types-fireworks-guide/
