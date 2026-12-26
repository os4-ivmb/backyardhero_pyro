import test from "node:test";
import assert from "node:assert/strict";
import { inventoryTimingChanges, keepPlacedTiming } from "../src/util/showInventoryTiming.js";
import { BaseShowConverter } from "../src/util/showImport/BaseShowConverter.js";
import { Finale3DFinConverter } from "../src/util/showImport/Finale3DFinConverter.js";
import { Finale3DBrpCsvConverter } from "../src/util/showImport/Finale3DBrpCsvConverter.js";

const shell = { id: 7, type: "AERIAL_SHELL", name: "Peony", duration: 2, fuse_delay: 3, lift_delay: 2.5 };
// Small tables in the shape of a real .fin (version 17100), plus the documented
// eventTime and script-row delays that file didn't have.
const fin = (columns, rows, parts = []) => new Finale3DFinConverter().buildConversion([
  ["##partsHeader", "partNumber", "description", "internalDelay"],
  ...parts.map((p) => ["##partsRow", ...p]),
  ["##scriptHeader", ...columns, "partNumber", "duration", "railAddress", "pinAddress"],
  ...rows.map((r, i) => ["##scriptRow", ...r, "SH3", "2", "1", String(i + 1)]),
]);
const build = (conversion, matched) => JSON.parse(BaseShowConverter.buildShowPayload({
  conversion, itemMatches: matched ? { Peony: 7, SH3: 7 } : {}, inventoryById: { 7: shell },
}).display_payload);
// What the daemon does (pc_daemon.process_display_payload).
const fires = (items) => items.map((i) => Math.round((i.startTime - i.delay) * 1000) / 1000);

test("a .fin cue is lit at Finale's Event Time, matched to inventory or not", () => {
  const conv = fin(["eventTime", "actionTime"], [["00:07.900", "00:10.000"], ["01:00.000", "01:00.000"]]);
  assert.equal(conv.warnings, undefined);
  for (const matched of [false, true]) {
    const items = build(conv, matched);
    assert.deepEqual(fires(items), [7.9, 60]);
    assert.deepEqual(items.map((i) => i.startTime), [10, 60]);
  }
  assert.deepEqual(fires(build(fin(["eventTime", "actionTime"], [["7900", "10000"]]))), [7.9]);
});

test("without an Event Time the lead is Delay + Prefire, from the row or the part", () => {
  assert.deepEqual(fires(build(fin(["actionTime", "externalDelay", "internalDelay"],
    [["00:10.000", "", "2.1"], ["00:10.000", "1.5", "2.1"]]))), [7.9, 6.4]);
  assert.deepEqual(fires(build(fin(["actionTime", "internalDelay"], [["00:10.000", "2100"]]))), [7.9]);
  const part = fin(["actionTime", "externalDelay"], [["00:10.000", ""]], [["SH3", "Peony", "2.1"]]);
  assert.deepEqual(fires(build(part, true)), [7.9]);
});

test("a missing or ambiguous lead is reported, not guessed", () => {
  for (const conv of [
    fin(["actionTime"], [["00:10.000"]]),
    fin(["actionTime", "internalDelay"], [["00:10.000", "3"]]),
  ]) {
    assert.match(conv.warnings[0], /when 1 cue should be lit/);
    assert.deepEqual(fires(build(conv)), [10]);
    const matched = build(conv, true);
    assert.deepEqual(fires(matched), [4.5]);
    assert.equal(matched[0].metaDelaySec, 0);
  }
  assert.throws(() => fin(["other"], [["1"]]), /no cue times/);
});

test("a cue that has to be lit before the show starts is reported", () => {
  const conv = fin(["eventTime", "actionTime"], [["-00:01.100", "00:01.000"], ["00:01.000", "00:03.100"]]);
  assert.deepEqual(fires(build(conv)), [-1.1, 1]);
  assert.equal(conv.warnings.length, 1);
  assert.match(conv.warnings[0], /^1 cue should be lit before 0:00/);
});

test("a BRP CSV cue is lit at its Event Time, with the effect after the item's delays", () => {
  const row = Array(14).fill("");
  Object.assign(row, { 0: "1", 1: "00:00:10.000", 4: "2", 6: "Peony", 12: "A", 13: "1" });
  const conv = new Finale3DBrpCsvConverter().buildConversion([row]);
  assert.deepEqual(fires(build(conv)), [10]);
  const matched = build(conv, true);
  assert.deepEqual(fires(matched), [10]);
  assert.equal(matched[0].startTime, 15.5);
});

test("inventory edits and renames leave an imported fire time alone", () => {
  const [cue] = build(fin(["eventTime", "actionTime"], [["00:07.900", "00:10.000"]]), true);
  assert.deepEqual(inventoryTimingChanges([cue], { 7: { ...shell, lift_delay: 9 } }), []);
  const edited = { ...cue, name: "Renamed", metaDelaySec: 0, delay: 5.5 };
  assert.equal(keepPlacedTiming(cue, edited).delay, cue.delay);
});

test("the soundtrack's length and crop come from the songs table", () => {
  const track = (...songs) => new Finale3DFinConverter().buildConversion([
    ["##songsHeader", "songRef", "songName", "startTime", "duration", "cropStart", "cropEnd"],
    ...songs.map((s) => ["##songsRow", "1", ...s]),
    ["##perShowSettingsRow", "durationMs", "74382"],
  ]).track;
  // As in the real file: a 2:00 song that the show starts 45.7s in.
  const cropped = track(["1812.mp3", "00:00.000", "02:00.111", "00:45.729", "02:00.111"]);
  assert.deepEqual(cropped, { name: "1812.mp3", source: "Finale show", lengths_s: [74.382], exported: true });
  assert.equal(track(["a.mp3", "00:00.000", "01:30.000", "00:00.000", "01:30.000"]).exported, false);
  const late = track(["a.mp3", "00:05.000", "01:00.000", "00:00.000", "01:00.000"]);
  assert.deepEqual([late.exported, late.lengths_s], [true, [65, 74.382]]);
  assert.equal(track(), undefined);
});
