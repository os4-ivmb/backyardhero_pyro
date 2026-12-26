// Finale3D native show converter (".fin").
//
// A .fin file is a ZIP archive; the show data lives in a tab-separated
// `show_tables.txt` member made of several stacked tables, each row prefixed
// with `##<table>Header` / `##<table>Row`:
//
//   ##partsHeader   insertButton  partNumber  ... description ...
//   ##partsRow      P10000        P10000      ... Grand Union ...
//   ##scriptHeader  externalDelay actionTime  partNumber duration ... railAddress pinAddress ...
//   ##scriptRow                   00:00.000   G5032      65.58    ... 1           1          ...
//
// Every `##scriptRow` with a rail+pin address is one cue:
//   actionTime  -> startTime   ("MM:SS.mmm"), Finale's Effect Time: when the
//                  effect is first seen, NOT when it is lit
//   eventTime   -> fire time   Finale's Event Time: ignition. Not in the .fin
//                  files seen so far (version 17100), but used when it is there
//   duration    -> duration    (seconds)
//   railAddress -> receiverKey (the imported receiver/module)
//   pinAddress  -> target      (cue number on that receiver)
//   partNumber  -> label       (resolved to the part's description)
//
// The lead between the two becomes the cue's `delay`. Without an eventTime it is
// externalDelay (Delay) + internalDelay (Prefire, in seconds on the ##partsRow).
// Names and meanings: finale3d.com/documentation/script-table-columns. Checked
// against a real show: actionTime - internalDelay landed within 15 ms of a hit in
// its soundtrack for every cue, actionTime itself did not.
//
// ##songsRow places each song (startTime, cropStart, cropEnd). The soundtrack
// Finale exports starts at show time 0; the original song file often doesn't.
//
// Columns are resolved by header name (not fixed index) so a differing export
// column order still imports. Unlike the BRP CSV export, a .fin is binary, so
// we override convert() to unzip first, then reuse the shared row parser.

import { BaseShowConverter } from "./BaseShowConverter.js";
import { readZipTextEntry } from "./zip.js";

const SHOW_TABLES_ENTRY = "show_tables.txt";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const ms = (seconds) => Math.round(seconds * 1000) / 1000;

// "MM:SS.mmm" or decimal seconds; a bare integer is milliseconds, the unit
// Finale documents. Ignition can be before 0:00. Null when there is no time.
export function parseFinaleTime(raw) {
  const s = String(raw ?? "").trim();
  const m = /^(-?)((?:\d+:){0,2}\d+(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  const value = /^\d+$/.test(m[2]) ? Number(m[2]) / 1000 : BaseShowConverter.clockToSeconds(m[2]);
  return m[1] ? -value : value;
}

// Reader for a whole delay column, which carries no unit. Decimals mean seconds
// and integers mean milliseconds. Integers that are all below 100 could be
// either, so such a column is unknown rather than guessed.
export function finaleDelayReader(cells) {
  const values = cells.map((c) => String(c ?? "").trim()).filter(Boolean);
  const seconds = values.some((v) => v.includes("."));
  const largest = Math.max(0, ...values.map((v) => Math.abs(Number(v)) || 0));
  const ambiguous = !seconds && largest > 0 && largest < 100;
  return (raw) => {
    const s = String(raw ?? "").trim();
    if (!s || ambiguous || !Number.isFinite(Number(s))) return null;
    return seconds ? Number(s) : Number(s) / 1000;
  };
}

// The soundtrack the cues were timed to, for the check on the chosen file:
// { name, source, lengths_s, exported }. `exported` means that only Finale's
// exported soundtrack fits. Null for a show without songs.
function soundtrack(songs, showSeconds) {
  let end = 0;
  let exported = songs.length > 1;
  for (const song of songs) {
    const start = parseFinaleTime(song.startTime) ?? 0;
    const length = parseFinaleTime(song.duration);
    const from = parseFinaleTime(song.cropStart) ?? 0;
    const to = parseFinaleTime(song.cropEnd) ?? length;
    if (to === null || to <= from) return null;
    end = Math.max(end, start + to - from);
    if (start > 0.01 || from > 0.01 || (length !== null && length - to > 0.01)) exported = true;
  }
  if (!end) return null;
  return {
    name: songs.map((s) => s.songName).filter(Boolean).join(", ") || "a song",
    source: "Finale show",
    // An export can also run to the end of the show.
    lengths_s: [ms(end), ...(showSeconds > end ? [showSeconds] : [])],
    exported,
  };
}

export class Finale3DFinConverter extends BaseShowConverter {
  static sourceId = "finale3d";
  static typeId = "fin";
  static label = "Finale3D Show (.fin)";
  static accept = ".fin,.zip";

  async convert(file, { onProgress } = {}) {
    onProgress?.(5);
    const buf = await this.readFileArrayBuffer(file);
    onProgress?.(30);
    const text = await readZipTextEntry(buf, SHOW_TABLES_ENTRY);
    if (text == null) {
      throw new Error(
        `This .fin has no "${SHOW_TABLES_ENTRY}" — is it a Finale3D show export?`,
      );
    }
    onProgress?.(55);
    const rows = this.parseDelimited(text);
    onProgress?.(75);
    const conversion = this.buildConversion(rows);
    onProgress?.(100);
    return conversion;
  }

  readFileArrayBuffer(file) {
    if (file && typeof file.arrayBuffer === "function") return file.arrayBuffer();
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error || new Error("Failed to read file"));
      fr.readAsArrayBuffer(file);
    });
  }

  buildConversion(rows) {
    const partsCols = {};
    const scriptCols = {};
    const partDesc = new Map(); // partNumber -> description
    const partPrefire = new Map(); // partNumber -> raw internalDelay
    const scriptRows = [];
    let songCols = {};
    const songs = [];
    let showSeconds = 0;

    // Map a `##...Header` row to { columnName: index }. Field names start at
    // index 1 (index 0 is the `##table` tag).
    const mapHeader = (row) => {
      const cols = {};
      for (let i = 1; i < row.length; i++) {
        const name = (row[i] || "").trim();
        if (name && !(name in cols)) cols[name] = i;
      }
      return cols;
    };

    for (const row of rows) {
      if (!Array.isArray(row) || row.length === 0) continue;
      const tag = (row[0] || "").trim();
      switch (tag) {
        case "##partsHeader":
          Object.assign(partsCols, mapHeader(row));
          break;
        case "##partsRow": {
          const pn = (row[partsCols.partNumber] || "").trim();
          if (pn) {
            partDesc.set(pn, (row[partsCols.description] || "").trim());
            partPrefire.set(pn, row[partsCols.internalDelay]);
          }
          break;
        }
        case "##songsHeader":
          songCols = mapHeader(row);
          break;
        case "##songsRow":
          songs.push(Object.fromEntries(
            Object.entries(songCols).map(([name, i]) => [name, (row[i] || "").trim()])));
          break;
        case "##perShowSettingsRow":
          if ((row[1] || "").trim() === "durationMs") showSeconds = Number(row[2]) / 1000 || 0;
          break;
        case "##scriptHeader":
          Object.assign(scriptCols, mapHeader(row));
          break;
        case "##scriptRow":
          scriptRows.push(row);
          break;
        default:
          break;
      }
    }

    if (scriptRows.length && scriptCols.actionTime == null && scriptCols.eventTime == null) {
      throw new Error("This .fin has no cue times (no actionTime or eventTime column).");
    }
    const column = (name) => scriptRows.map((row) => row[scriptCols[name]]);
    const readPrefire = finaleDelayReader(column("internalDelay"));
    const readPartPrefire = finaleDelayReader([...partPrefire.values()]);
    const readDelay = finaleDelayReader(column("externalDelay"));

    // { startTime, delay } or { startTime, startIsIgnition }. No delay when the
    // file doesn't give the lead.
    const timing = (row, pn) => {
      const effect = parseFinaleTime(row[scriptCols.actionTime]);
      const event = parseFinaleTime(row[scriptCols.eventTime]);
      if (event !== null) {
        if (effect === null || effect < event) return { startTime: event, startIsIgnition: true };
        return { startTime: effect, delay: ms(effect - event) };
      }
      const startTime = effect ?? 0;
      const prefire = readPrefire(row[scriptCols.internalDelay]) ?? readPartPrefire(partPrefire.get(pn));
      const rawDelay = String(row[scriptCols.externalDelay] ?? "").trim();
      const external = rawDelay ? readDelay(rawDelay) : 0; // blank = no delay fuse
      if (prefire === null || external === null || prefire + external < 0) return { startTime };
      return { startTime, delay: ms(prefire + external) };
    };

    const cues = [];
    const receiverMap = new Map(); // key -> { key, maxTarget, items: [] }

    for (const row of scriptRows) {
      const receiverKey = (row[scriptCols.railAddress] || "").trim();
      const target = parseInt((row[scriptCols.pinAddress] || "").trim(), 10);
      // Skip rows with no firing address (e.g. DMX-only cues).
      if (!receiverKey || !Number.isFinite(target) || target <= 0) continue;

      const durationRaw = parseFloat((row[scriptCols.duration] || "").trim());
      const duration =
        Number.isFinite(durationRaw) && durationRaw >= 0 ? durationRaw : 0;
      const pn = (row[scriptCols.partNumber] || "").trim();
      const label = (partDesc.get(pn) || pn || "").trim() || "Imported cue";

      cues.push({ ...timing(row, pn), duration, target, label, receiverKey });

      let rec = receiverMap.get(receiverKey);
      if (!rec) {
        rec = { key: receiverKey, maxTarget: 0, items: [] };
        receiverMap.set(receiverKey, rec);
      }
      if (target > rec.maxTarget) rec.maxTarget = target;
      rec.items.push({ target, label });
    }

    const receivers = [...receiverMap.values()].map((rec) => ({
      key: rec.key,
      maxTarget: rec.maxTarget,
      neededCues: BaseShowConverter.ceilCues(rec.maxTarget),
      items: rec.items.slice().sort((a, b) => a.target - b.target),
    }));
    receivers.sort((a, b) =>
      String(a.key).localeCompare(String(b.key), undefined, { numeric: true }),
    );

    const warnings = [];
    const unknown = cues.filter((c) => !c.startIsIgnition && c.delay == null).length;
    if (unknown) {
      warnings.push(
        `This file doesn't say when ${plural(unknown, "cue")} should be lit, only when the effect is seen. ` +
        "Cues matched to inventory will use its fuse and lift delays. Unmatched cues will fire at the effect time, " +
        "so anything with a lift or fuse will be late.",
      );
    }
    const early = cues.filter((c) => c.startTime - (c.delay || 0) < 0).length;
    if (early) {
      warnings.push(
        `${plural(early, "cue")} should be lit before 0:00. Nothing can fire before the show starts, so expect late effects. ` +
        "Move the whole show and its music later in Finale, then export it again.",
      );
    }

    const track = soundtrack(songs, showSeconds);
    return {
      sourceId: this.sourceId, typeId: this.typeId, cues, receivers,
      ...(track ? { track } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }
}

export default Finale3DFinConverter;
