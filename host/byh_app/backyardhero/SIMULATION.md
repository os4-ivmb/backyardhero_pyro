# 3D previews

## Try a show

1. 3D previews are on by default. To turn them off in this browser, uncheck **Enable 3D previews in this browser** under **Settings → Show config**. To override the browser setting for one timeline show, choose **On for this show** or **Off for this show** under **Show Details → 3D simulation** and save the show.
2. Open **Inventory**, edit an item and expand **3D simulation**. For a pack, select a numbered shell or the default for cues without a shell number. Use the player to check the animation. The dashed line marks its visual height.
3. Open **Show Layout** to check the placement of receivers. The preview uses the relative positions of assigned map pins. Amber markers indicate estimated positions for missing coordinates. Moving the map viewport doesn't move the effects. Choose **Place audience** and drag the green dot to where people will watch from.
4. In the editor, open **3D Preview** or right-click a cue and choose **Preview in 3D**. Play, pause, rewind or scrub the shared timeline. Drag the sky to orbit, use the zoom buttons or reset the camera. The console also shows the preview before a show is loaded. Manual sequences have no fixed timeline and don't use this view.

### Cue angle and elevation

When adding or editing a cue, choose **3D launch** in the lower left. The default is 90° (straight up) at 0 ft. Lower angles point right from the audience and higher angles point left. Choose **Apply**, then save the cue. Use **Reset** and **Apply** to return to the defaults.

The cue angle becomes the vertical reference for the whole piece. For example, a fan with shots at 80°, 90° and 100° on a 75° cue renders at 65°, 75° and 85°. Cue elevation in feet adds to each effect’s elevation in meters. These settings affect the editor and console previews only. Inventory visuals and firing times stay unchanged.

### Rack sweeps

In **Racks**, click the pencil above the grid for the left-to-right spread across columns, or the pencil beside it for the front-to-back spread across rows. Enter the full angle between the outer tubes. The **?** shows a three-row example. With a 30° row sweep, the bottom row is at 75° toward the audience, the middle row at 90° and the top row at 105° away from the audience.

Both sweeps default to 0°. The preview spaces the angles evenly across the whole grid, including empty cells. A single row or column stays at 90°. Saved sweeps apply to existing single and fused rack cues the next time you open the preview. Drag the sky to see the spread from the side.

### Audience position

In **Show Layout**, choose **Place audience** and drag the green dot to the viewing area. The arrow on each receiver shows where it faces. In 3D, each receiver turns toward the dot, so its fans and column sweeps spread across its own line of sight. The caption shows the distance from the dot to the closest receiver. **Show distances** lists the rest.

In the 3D preview, **Audience view** stands at the dot at eye level. Distance and height appear as they would from that spot, so a closer audience looks up more steeply. Drag to look around. Choose **Audience view** again to return to the overview, which looks from the same side.

The dot saves with the receiver positions and overrides the audience angle below. **Remove audience** returns to the saved angle.

### Audience angle and framing

For a show without an audience position, you can save a viewing direction instead. In the editor or console, drag the sky until you see the show from the audience's position. Choose **Set audience angle**. The show remembers the direction and tilt. Fans and sweeps now spread left to right across that sightline. Orbit to inspect them from another side, then choose **Update audience angle** to change the saved angle or **×** to clear it.

**Fit to window** returns to the saved angle and centers the receiver pins with about 15% of the width free on each side. Deep layouts may need more side space to keep every pin visible. The framing adjusts when you resize the preview or enter full screen. For closely spaced receivers, tall effects may extend above the window. Choose **Reset view** to see the full height from the saved angle.

## Effect legend

Hover over **Effect legend** in the 3D preview, inventory timeline or effect dialog. It opens on the current effect, or the next one during a gap. Click or tap to keep it open. Search by name or alias, then point to a row, tap it or move through the results with the arrow keys. The example loops independently of your playhead and video. Pause it to compare details. If reduced motion is enabled, press Play to animate the still.

In **Add effect** or **Edit effect**, choose **Use** to put the example’s type in your draft. The example colors and scale are illustrative. Your own settings appear in **Effect preview**. For a comet with an **End break**, the smaller **Break legend** selects just its final burst. Press Escape to dismiss the legend. Browsing leaves the draft alone.

See the [effect reference and visual audit](EFFECTS.md) for the full list, terminology, sources and limitations.

## Automatic and custom effects

Automatic effects follow the item description or name. Numbered shells use their own descriptions, effect tags and colors. Try `Blue mine 30m`, `Green comet 150ft` or `Red ghost ring with silver tail`. In a shell animation the break lands on the cue. Ascent uses the inventory lift delay, including an explicit zero. A missing delay gets a 1.6 second visual default. A rise before timeline zero is clipped. Mines, comets and fountains start at the cue.

### Build a single effect or a cake

1. In **Inventory → 3D simulation**, click anywhere on the timeline to seek the preview and linked video. Double-click an empty spot to add an effect, then choose **Aerial** or **Ground**. Double-click the ruler to add at a time already covered by another block. **Add effect** starts at zero or the time you scrubbed to. Adjust **Start (s)** for precise placement.
2. Choose the effect and check the isolated preview. A **Break** has its own lift delay (1.4 s by default), colors, shape, finish, optional rising tail and optional lift mine. The 0.5″, 1″, 1.25″, 1.75″, 2″ and 3″ tube diameter presets scale the burst and use illustrative heights of 15, 30, 39, 54, 66 and 90 m respectively. **Mine**, **Comet**, **Crossette**, **Pearl** and **Girandola** have independent height and color settings. A lift mine uses the same settings as a standalone mine and appears at each lift. A rising tail shares the comet's tail effects.
3. Choose **Add effect** in the dialog to place the block. The first block replaces the automatic preview in the form. Layer as many blocks as needed, including simultaneous starts. Double-click a block to change its time or settings, duplicate it with the displayed settings, or remove it. The main player previews the full sequence.
4. Choose **Save changes** on the inventory item. A cube in **Tags** indicates a saved custom render on the item, a section or a numbered shell. **Export JSON** copies the selected visual.

Set **Decay** on a break or a comet’s **End break** to change how long the burst lasts. The default is 1. A peony’s colored streaks normally spread outward and fade over 2.3 seconds. At 0.5 they linger for 4.6 seconds. At 2 they fade in 1.15 seconds. **Break duration** shows the result for each launch. Lift times, lift mines and the spacing between launches stay the same.

Check **Fade to** beside the color swatches and choose an ending color. Each starting color blends into that color between 20% and 70% of the effect's duration. Each launch fades independently. A fountain changes color over its full run, and a crossette keeps its starting color until it splits. Colored rising tails and lift mines have their own **Fade to** controls. Uncheck the box to remove a fade.

Right-click a block and choose **Delete effect** to remove it, including all launches in a multi-fire block. **Delete section effects** removes the blocks in that section and keeps the section itself. The remaining effects keep their times. **Clear all effects** removes every block on the current item or selected shell and returns to the automatic preview. Section and whole-timeline deletions ask for confirmation. You can undo the deletion before making another timeline edit. Choose **Save changes** to keep the result. The saved shot profile stays independent.

The timeline counts seconds from the start of the visual cue. Each break follows its own lift. The preview plays the authored sequence once, even if the item also has a shot profile. Editing the render leaves show cues, inventory duration and device commands unchanged.

**Aerial → Break → Salute** produces a brief white flash with a halo in the selected color. A larger tube diameter makes a larger flash. The flash starts after the lift delay and fades in 0.32 seconds at the default decay.

### Save a shot timing profile

On a multishot item, choose **Save as shot timing profile** below a custom 3D timeline. Review the count and end time, then confirm to save the item and the profile together. This uses the entire item even when you’re previewing one section. You can open the profile from the chart icon in **Inventory → Tags** with or without a video.

Each entry stores the shot’s launch and end times in milliseconds, along with its starting color. For an aerial break, the profile starts at launch and ends when the burst fades, so the duration includes the lift. Each launch in a multi-fire block keeps its own start time.

Color fades stay in the 3D render. Lift mines get separate entries. A comet and its end break share one entry, as do a crossette and its split. Simultaneous effects keep separate entries, and a fountain keeps its full duration.

The profile is a snapshot. Later edits to either timeline stay independent. Choose **Save as shot timing profile** again to replace the profile after confirmation. The video offset and the item duration stay as entered.

New imports from the cloud catalog include any 3D effect saved by an admin. This is a copy, so later catalog edits leave existing inventory alone. To update an existing or local item, import the exported BYH JSON file.

Automatic and version 1 cake previews still use the shot profile when available. Without a profile, the preview distributes each stage’s shots across that stage. Editing an older effect or choosing **Use these effects for sections** converts the visual to timeline blocks. To start with the generated shots, choose **Generate from item** before editing.

**Fish (swimming snake)** starts with a brocade spread. Each star then makes several independent turns, leaving a curved glitter trail. The same cue follows the same paths on replay. The generator recognizes both “fish” and “swimming snakes”, including descriptions such as “gold brocade with swimming snakes”. Saved custom effects keep their settings until you clear the timeline or change the effect.

**Aerial → Comet** uses **Lift duration (s)** for the time from launch to the tip of the path. It defaults to 1.4 seconds. The trail dims over the following half second. Check **Scrambler comet** for a gently wandering path. Each comet in a fan takes a different path that repeats when you scrub or replay it.

Check **End break** to open a burst at the comet’s tip when the lift ends. Choose the break effect, size, colors, fade and finish separately. The comet sets the height and angle. **Break size** changes only the spread. For multi-fire, each comet breaks after its own lift. The fire period still measures the time between the first and last launches.

**Aerial → Crossette** lifts as a colored comet and splits into four smaller comets of the same color. **Lift delay (s)** controls how long each comet rises before it splits. Timeline blocks default to 1.4 seconds. Set it to zero for an immediate split. For a multi-fire, successive shots cycle through the selected colors. Each shot counts once. Both “crosette” and “crossette” resolve to this effect.

**Horsetail** produces a compact bundle of parallel sparks. The tips curl down together. A fan can display several bunches at once.

### Compare with a YouTube video

Add a YouTube link under **Timing source**. In **3D simulation**, choose **Show video** to load it beside the model. Use either player to play, pause or scrub. A section preview automatically adds its first effect’s position on the whole timeline. **Hide video** unloads the player and restores the full-width preview at the current playhead.

Move YouTube to the desired starting frame and choose **Set 3D zero here**. Both players pause and the whole item’s 3D timeline returns to 0:00 at that video frame, even during a section preview. Effect positions stay the same.

**Video offset (s)** adjusts the alignment relative to the item’s YouTube start time. A positive offset moves the start later in the recording. The − and + buttons adjust it by 0.05 seconds. **Reset offset** restores the original alignment. Choose **Save changes** to keep the offset for this item and video. The comparison leaves the timing source and shot profile unchanged.

Choose **Show waveform** to see the linked recording’s audio under the effect ruler. Click a peak to seek or double-click to add an effect there. The waveform follows the video offset and the 3D zero point. It stays on the whole item’s time axis during section playback. **Hide waveform** and **Hide video** work independently. Keep the video open to hear it.

The local app uses its YouTube audio tools and FFmpeg on demand. It keeps recent waveforms in memory. In the cloud editor, choose **Load waveform from file**. The file icon also works in the local app if YouTube audio is unavailable. Choose a matching file that starts at the beginning of the video, up to one hour and 96 MB. The browser reads the file locally for this editing session.

### Sections

Build the piece once in **3D simulation**. Use **Break down into sections** to add the sections in firing order. Names, durations and colors are optional. Under the shared timeline, **Section ranges** shows each section's first and last included effect. With one effect per section the ranges are set for you. Otherwise the editor suggests boundaries from the durations, or an even split if any are blank. Adjust them or choose **Ranges are right**.

Once the ranges are set, each section's 3D effects replace its duration and color. The duration runs from the first launch to the last fade. The color is the one most launches use, leaving out white and pale tones unless there is nothing else. Both are written when you save the item, and the section table marks them **from 3D**. If you remove the effects, the last saved values stay and can be edited again. A section with no duration and no 3D shares the time the other sections leave over, shown with a **~**.

In a show, a section's bar has a tick at each launch in its 3D color. Placed cues keep their length until you accept the timing review.

Change **First effect** on one section or **Last effect** on the previous section to move their shared boundary. The first section begins at block #1 and the last goes through the final block. A multi-fire block stays together. Effects that start at the same time can be split by block number. If there are fewer blocks than sections, the remaining sections stay empty until you add more effects.

Choose **Preview** to play a section from zero with its original spacing and complete trails. Its blocks are highlighted on the whole timeline. Double-clicking a block edits the original at its whole-item time. **Show whole item** or seeking outside the section’s playback range returns the player to the full sequence. Builder and Show Status use the same blocks when previewing a section cue.

Right-click a block and choose **Copy section** to copy its entire section, or **Copy effect** for just that block. You can also use the copy icon in **Section ranges**. Click the timeline where the first lift should go, or enter **Start (s)** and choose **Paste**. The copied blocks keep their spacing and settings. They join the existing section ranges at their new positions. Other effects stay where they are.

Press **Esc** to cancel placement. Right-click and choose **Paste here** to repeat the copy. **Undo paste** removes the latest placement before further edits.

For legacy data, **Combine saved sections** builds a whole-item timeline from the existing section previews in order. **Import effect** also accepts a matching `.sections.byh.json` file and combines it into one timeline. **Export section set** writes standalone snapshots of the selected chunks. Save the inventory item to keep changes.

### Moving fans

All aerials default to 90° (vertical) and 0 m elevation. In the audience view, lower angles point right and higher angles point left. Enable **Multi-fire** and enter the two fan angles in either order. Choose **L → R** or **R → L** under **Fan direction** to pick the first side. For a 60° to 120° fan, left to right starts at 120° and ends at 60°. A single shot uses angle A. Older fans keep their original order.

**Fire period (s)** spans the first through last lift. Zero gives simultaneous lifts. For example, five lifts over two seconds start half a second apart. With a 1.4 s lift delay the first break appears at 1.4 s and the last at 3.4 s.

### Ground effects and fountains

Select **Ground** and choose a **Ground effect**, height and duration. Each spark picks a random color from the palette and follows the same path and color when replayed. For sprays, **Spark effect** offers steady, glitter, strobe, crackle or fish. Automatic fountain previews use the whole cue or section duration.

| Type | Appearance | Example description |
| --- | --- | --- |
| Cone | Broad spray | Gold cone fountain |
| Gerb (jet) | Narrow vertical stream | Silver gerb |
| Fan | Three distinct streams | Blue crackling fan fountain |
| Spinner | Two rotating streams | Spinning red fountain |
| Pulsing | A spray that rises and falls in waves | Pulsing gold fountain |
| Waterfall | A falling curtain of sparks | Silver strobe waterfall fountain |
| Wheel | Sparks tracing a vertical circle | Catherine wheel |
| Ground bloom | Low spinning sparks | Red and blue ground spinner |
| Flare | Steady light | Red Bengal fire |
| Ground flash | One short pulse | White flash pot |
| Ground strobe | Repeated pulses | Blue strobe pot |
| Smoke plume | Drifting puffs | Purple smoke plume |
| Fireball | Rising flame | Orange fireball |

## Import formats

[Finale 3D stores effect libraries as FDB files or spreadsheets](https://finale3d.com/documentation/saving-a-backup-file/). Its [effect table](https://finale3d.com/documentation/effects-table-columns/) separates VDL, height and other simulation parameters from the display name. [FWsim uses FWE files for effects and FWS files for shows](https://www.fwsim.com/faq.html). Backyard Hero reads the formats below. Native FDB, XLSX, FWE and FWS files need conversion first.

- **BYH JSON** preserves the supported visual settings. **Import effect** reads one effect. For a sectioned item it also accepts a version 1 object with a `sections` array of `{ id, effect }` entries. Each `effect` is a complete BYH visual.
- **TXT or VDL** accepts a single descriptive phrase. The importer recognizes common English effect names, colors, tails, heights and shot counts. It approximates a subset of VDL. Complex sequences and layers will lose detail.
- **CSV or TSV** accepts an effect table with a `VDL` or `Description` column. VDL takes priority. Optional columns include `Part Number`, `Height Meters` and `Color`. Choose one of the recognized rows if several match. A single match fills in the form directly.

Files are read locally, up to 512 KiB and 2,000 data rows. A sample effect list follows.

```csv
Part Number,VDL,Height Meters
A1,"Red, Blue Ghost Ring with Silver Tail",80
A2,Gold Nishiki Willow with Strobe,85
A3,Green Comet,42
A4,Gold and Blue Crackling Fan Fountain,7
```

### BYH JSON version 2

```json
{
  "version": 2,
  "timeline": [
    { "at": 0, "style": "fountain", "colors": ["#ffc454", "#ffffff"],
      "height": 12, "duration": 4, "finish": "fish" },
    { "at": 1, "style": "peony", "colors": ["#4294ff"], "fadeTo": "#ff354b", "diameter": 2,
      "liftDelay": 1.4, "decay": 0.5, "tail": "silver", "tailEffect": "glitter",
      "liftMine": { "height": 24, "colors": ["#ff354b"], "finish": "strobe" },
      "multiFire": { "count": 5, "startAngle": 120, "endAngle": 60, "direction": "ltr", "firePeriod": 2 } },
    { "at": 5, "style": "comet", "colors": ["#ffc454"], "height": 48,
      "scrambler": true, "liftDuration": 2.25,
      "endBreak": { "style": "ring", "diameter": 1.25, "colors": ["#ff2266"] } }
  ]
}
```

The timeline accepts up to 500 blocks and 2,000 visual launches. Each block has an `at` offset in seconds. Aerials have optional `angle` and `elevation`. Angles range from 0 to 180 degrees. One launch uses the starting angle. Inventory sections reference the whole item's blocks by `simulationRange.startId`. The next section's start determines the end.

Both file versions accept an optional `fadeTo` color in `#RRGGBB` format alongside `colors`. A nested `liftMine` can have its own `fadeTo`. A rising tail with `"tail": "color"` accepts `tailFadeTo` alongside `tailColor`.

Both file versions accept an optional `decay` number from 0.01 to 100 on breaks. The renderer divides the style’s usual duration by this value. Omitting it is equivalent to setting it to 1.

Version 2 comets accept `liftDuration` from 0.01 to 60 seconds, a boolean `scrambler` and an optional `endBreak`. The break requires a break `style` and `colors`, with optional `diameter`, `decay`, `finish` and `fadeTo`.

### BYH JSON version 1

```json
{
  "version": 1,
  "style": "brocade",
  "colors": ["#ffc454", "#ff354b"],
  "height": 80,
  "shots": 1,
  "tail": "color",
  "tailColor": "#4294ff",
  "finish": "strobe"
}
```

- Both file versions accept the lowercase [break and rising names](EFFECTS.md) as `style`. For ground effects use `"style": "fountain"` and a lowercase `fountainType` from the table above.
- Older fountain files default to `cone`. A fountain runs as one continuous effect, with `shots` normalized to 1. Its `finish` sets the spark texture.
- `colors` contains one to four six-digit hex colors. Visual `height` ranges from 1 to 500 meters. `shots` is an integer from 1 to 500. Individual aerial shells use one shot.
- Optional `tail` accepts none, gold, silver, color, glitter, crackle, strobe, tiger or spinning. In version 2, use `tailEffect` for the last five, independently of `tail`. A color tail uses `tailColor` or the primary color. Optional `finish` accepts none, glitter, crackle or strobe. Spark fountains also support fish.
- Optional `fanSize` groups visuals into fans of 2–12 across without changing the total count. A value of 1 keeps individual bursts. Existing shot profiles retain their timestamps.
- Optional `fanSweep` is the duration in seconds of one visual pass, from 0 to 30. An absent or zero value groups the lights together. For a positive value, `fanDirection` accepts `ltr` (default), `rtl`, `alternate-ltr`, `alternate-rtl`, `inward` or `outward`. Each stage can have different motion.
- Optional `stages` adds up to 15 more version 1 visuals. Each adds an `at` percentage greater than the previous start and below 100. The main effect starts at 0. For example, `"at": 75` starts the last quarter of the animation. Stages cannot nest.
- Optional `previewSeconds` supplies a fallback visual duration up to 600 seconds when no cue or item duration is available.
- The item stores its override at `metadata.simulation3d`. Each section can store its own `simulation3d` in `metadata.segments`. Each numbered shell can store its own `simulation3d` in `metadata.pack_shell_data.shells`. No migration is required.

The renderer evaluates 3D particle positions at the current playhead and projects them onto a canvas. It caches the background and glow sprites, samples up to 60 simultaneous effects and reduces particle density in busy scenes. The preview illustrates appearance and timing. Estimated heights and trajectories are artistic approximations.
