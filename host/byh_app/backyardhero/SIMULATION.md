# 3D previews

## Try a show

1. In **Settings → Show config**, enable **3D previews in this browser**. It starts off. A timeline show's **Show Details → 3D simulation** can also override this default. Save the show to share that choice.
2. Open **Inventory**, edit an item and expand **3D simulation**. For a pack, select a numbered shell or the default for cues without a shell number. Use the player to check the animation. The dashed line marks its visual height.
3. Open **Show Layout** to check the placement of receivers. The preview uses the relative positions of assigned map pins. Amber markers indicate estimated positions for missing coordinates. Moving the map viewport doesn't move the effects.
4. In the editor, open **3D Preview** or right-click a cue and choose **Preview in 3D**. Play, pause, rewind or scrub the shared timeline. Drag the sky to orbit, use the zoom buttons or reset the camera. The console also shows the preview before a show is loaded. Manual sequences have no fixed timeline and don't use this view.

## Automatic and custom effects

Automatic effects follow the item description or name. Numbered shells use their own descriptions, effect tags and colors. Try `Blue mine 30m`, `Green comet 150ft` or `Red ghost ring with silver tail`. In a shell animation the break lands on the cue. Ascent uses the inventory lift delay, including an explicit zero. A missing delay gets a 1.6 second visual default. A rise before timeline zero is clipped. Mines, comets and fountains start at the cue.

Editing a value, generating a snapshot or importing an effect creates a custom effect in the form. **Use automatic** clears that override. Save the inventory item to keep changes. **Export JSON** copies only the selected visual effect. Show timing, lift delay and map positions stay with the inventory and show.

New imports from the cloud catalog include any 3D effect saved by an admin. This is a copy, so later catalog edits leave existing inventory alone. To update an existing or local item, import the exported BYH JSON file. The inventory editor adjusts its first stage and preserves later stages.

Cake previews can repeat one effect or play several visual stages. A saved shot profile supplies the timing and any per-shot colors. Without a profile, the preview distributes each stage’s shots across that stage. Existing timing analysis can still use links under **Timing source (optional)**.

**Fish (swimming snake)** starts with a brocade spread. Each star then makes several independent turns, leaving a curved glitter trail. The same cue follows the same paths on replay. The generator recognizes both “fish” and “swimming snakes”, including descriptions such as “gold brocade with swimming snakes”. Saved custom effects keep their settings until you choose **Use automatic** or change the effect.

**Crossette** starts as a single moving point, then splits into four smaller comets with separate curved trails. The preview counts the original comet once. Both “crosette” and “crossette” resolve to this effect.

**Horsetail** produces a compact bundle of parallel sparks. The tips curl down together. A fan can display several bunches at once.

### Sections

For an item with saved sections, open **3D simulation → Preview and edit**. Choose **Whole item** or a numbered section. Each section has its own preview, **Import effect**, **Export JSON** and **Use automatic** controls. Duplicate names are fine. Reordering a section moves its artwork with it. The automatic preview uses the section label, color and duration. A custom section keeps its own colors and scales its visual stages to the current section length. The whole item's profile applies only to its full preview.

To load all sections together, choose **Import section set**, select the matching `.sections.byh.json` file and choose **Save changes**. The editor checks every effect and matches the complete list by saved section ID. A mismatched set leaves the form unchanged. If the sections were recreated with new IDs, import the individual effects instead. **Export section set** includes the current visuals for every section, including automatic ones. The whole-item effect stays separate.

### Moving fans

Choose a **Visual fan** of at least two across. **Fan motion** can keep the lights together, move across the screen in either direction, reverse direction on each pass, or open from the center or edges. **Sweep duration (s)** specifies the time from the first light to the last light of one pass. A shorter duration gives a quicker sweep. Previewing a short section can compress the movement to keep it within that stage. Existing profile timestamps take priority.

### Fountains

Select **Fountain** under **Effect**, then choose a **Fountain type**. Fountain Cake items select this effect automatically. The preview uses the full cue or section duration, and **Sparks** lets you combine any pattern with steady, strobing or crackling sparks. Colors and visual height are editable.

| Type | Appearance | Example description |
| --- | --- | --- |
| Cone | Broad spray | Gold cone fountain |
| Gerb (jet) | Narrow vertical stream | Silver gerb |
| Fan | Three distinct streams | Blue crackling fan fountain |
| Spinner | Two rotating streams | Spinning red fountain |
| Pulsing | A spray that rises and falls in waves | Pulsing gold fountain |
| Waterfall | A falling curtain of sparks | Silver strobe waterfall fountain |

## Import formats

[Finale 3D stores effect libraries as FDB files or spreadsheets](https://finale3d.com/documentation/saving-a-backup-file/). Its [effect table](https://finale3d.com/documentation/effects-table-columns/) separates VDL, height and other simulation parameters from the display name. [FWsim uses FWE files for effects and FWS files for shows](https://www.fwsim.com/faq.html). Backyard Hero reads the formats below. Native FDB, XLSX, FWE and FWS files need conversion first.

- **BYH JSON** preserves the supported visual settings. **Import effect** reads one effect. **Import section set** reads a version 1 object with a `sections` array of `{ id, effect }` entries. Each `effect` is a complete BYH visual.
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

- `style` accepts peony, chrysanthemum, willow, nishiki willow, brocade, palm, horsetail, ring, ghost ring, crackle, fish, strobe, mine, comet, crossette or fountain.
- For fountains, `fountainType` accepts `cone`, `gerb`, `fan`, `spinner`, `pulsing` or `waterfall`. Older fountain files default to `cone`. A fountain runs as one continuous effect, with `shots` normalized to 1. Its `finish` sets the spark texture.
- `colors` contains one to four six-digit hex colors. Visual `height` ranges from 1 to 500 meters. `shots` is an integer from 1 to 500. Individual aerial shells use one shot.
- Optional `tail` accepts none, gold, silver, color, glitter or crackle. A color tail uses `tailColor` or the primary color. Optional `finish` accepts none, crackle or strobe.
- Optional `fanSize` groups visuals into fans of 2–12 across without changing the total count. A value of 1 keeps individual bursts. Existing shot profiles retain their timestamps.
- Optional `fanSweep` is the duration in seconds of one visual pass, from 0 to 30. An absent or zero value groups the lights together. For a positive value, `fanDirection` accepts `ltr` (default), `rtl`, `alternate-ltr`, `alternate-rtl`, `inward` or `outward`. Each stage can have different motion.
- Optional `stages` adds up to 15 more version 1 visuals. Each adds an `at` percentage greater than the previous start and below 100. The main effect starts at 0. For example, `"at": 75` starts the last quarter of the animation. Stages cannot nest.
- Optional `previewSeconds` supplies a fallback visual duration up to 600 seconds when no cue or item duration is available.
- The item stores its override at `metadata.simulation3d`. Each section can store its own `simulation3d` in `metadata.segments`. Each numbered shell can store its own `simulation3d` in `metadata.pack_shell_data.shells`. No migration is required.

The renderer evaluates 3D particle positions at the current playhead and projects them onto a canvas. It caches the background and glow sprites, samples up to 60 simultaneous effects and reduces particle density in busy scenes. The preview illustrates appearance and timing. Estimated heights and trajectories are artistic approximations.
