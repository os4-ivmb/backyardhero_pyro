import React, { useMemo, useRef, useState } from "react";
import { FiBox } from "react-icons/fi";
import { Button, selectClass } from "@/design";
import useAppStore from "@/store/useAppStore";
import { showConfigOf } from "@/util/showConfig";
import { getSegments, segmentLabel } from "@/util/segments";
import {
  STYLES, FOUNTAIN_TYPES, TAILS, defaultHeight, isBreak, shellEntries, MAX_FILE_SIZE,
  generateEffect, generateSectionEffect, savedEffect, withEffect, withSectionEffect, readEffects,
  exportSectionEffect, sectionSetFor, readSectionSet, FAN_DIRECTIONS, MAX_SWEEP_SECONDS,
} from "@/util/simulation/effects";
import { buildScene, effectFor, previewOffset } from "@/util/simulation/scene";
import { Preview, usePreviewClock } from "./Simulation";

function ItemPlayer({ item, shell }) {
  const scene = useMemo(() => {
    const cue = { ...item, shellNumber: shell?.number, zone: "Item" };
    const { style, rise, previewSeconds } = effectFor(cue, {});
    cue.duration = Number(item.duration) || previewSeconds || 2;
    const preview = buildScene({ items: [{ ...cue, startTime: rise }] });
    preview.referenceHeight = defaultHeight(style, item.type) * (isBreak(style) ? 1.48 : 1.15);
    return preview;
  }, [item, shell?.number]);
  const [time, setTime] = useState(null);
  const [playing, setPlaying] = useState(false);
  const first = scene.events[0];
  const cursor = time == null ? first.time + previewOffset(first) : Math.min(time, scene.duration);
  usePreviewClock(playing, cursor, scene.duration, setTime, setPlaying);
  return <Preview scene={scene} single height={248} playing={playing} time={cursor}
    duration={scene.duration} onSeek={setTime} onPlay={(play) => {
      if (play && (time == null || time >= scene.duration)) setTime(0);
      setPlaying(play);
    }} />;
}

function downloadJSON(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name.replace(/[/\\:*?"<>|]+/g, "-") + ".byh.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function EffectFields({ item, shell, segment, filename, onChange }) {
  const file = useRef(null);
  const [choices, setChoices] = useState([]);
  const [error, setError] = useState("");
  const custom = savedEffect(item, segment || shell);
  const generated = segment ? generateSectionEffect(item, segment) : generateEffect(item, undefined, shell);
  const effect = custom || generated;
  const fountain = effect.style === "fountain";
  const commit = (next) => {
    setError("");
    onChange(segment ? withSectionEffect(item.metadata, segment.id, next) :
      withEffect(item.metadata, next, shell?.number));
  };
  const importFile = async (e) => {
    const input = e.target.files?.[0];
    e.target.value = "";
    if (!input) return;
    setChoices([]);
    setError("");
    try {
      if (input.size > MAX_FILE_SIZE) throw new Error("Choose a file up to 512 KB.");
      const text = await input.text();
      if (!file.current) return;
      const result = readEffects(text, input.name, item);
      if (result.length === 1) commit(result[0].effect);
      else setChoices(result);
    } catch (err) { setError(err.message); }
  };
  return (
    <div className="space-y-3 pt-3">
      <ItemPlayer item={item} shell={shell} />
      {effect.stages && (
        <p className="text-xs text-fg-secondary">
          This file contains {effect.stages.length + 1} visual stages. The controls below edit the first stage.
          Export JSON to edit the complete sequence.
        </p>
      )}
      {item.type === "AERIAL_SHELL" && isBreak(effect.style) && (
        <p className="text-xs text-fg-secondary">
          Ascent follows lift delay ({effectFor({ ...item, shellNumber: shell?.number }, {}).rise}s). The break lands on the cue.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => commit(generated)}>{segment ? "Generate from section" : shell ? "Generate from shell" : "Generate from item"}</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => file.current?.click()}>Import effect</Button>
        <input type="file" aria-label="Import 3D effect" ref={file} accept=".json,.vdl,.txt,.csv,.tsv" className="hidden" onChange={importFile} />
        <Button type="button" size="sm" variant="ghost" onClick={() =>
          downloadJSON(segment ? exportSectionEffect(item, segment) : effect, filename)}>Export JSON</Button>
        {custom && <Button type="button" size="sm" variant="ghost" onClick={() => commit(null)}>Use automatic</Button>}
      </div>
      <p className="text-xs text-fg-secondary">
        Import BYH JSON or approximate a Finale 3D effect from a VDL description or CSV/TSV list.{" "}
        {segment ? "The preview follows this section’s duration. Saving changes updates this section’s artwork." :
          fountain ? "The fountain runs for the cue’s duration." : "Show timing follows the cue and any saved shot profile."}
      </p>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {!!choices.length && (
        <select className={selectClass} aria-label="Choose an imported effect" value="" onChange={(e) => {
          commit(choices[Number(e.target.value)].effect);
          setChoices([]);
        }}>
          <option value="" disabled>Choose from {choices.length} matching effects…</option>
          {choices.map((choice, i) => <option key={i} value={i}>{choice.label}</option>)}
        </select>
      )}
      <div className="flex flex-wrap gap-4 text-xs text-fg-secondary">
        <label>{item.type === "AERIAL_SHELL" ? "Break / effect" : "Effect"}
          <select className={selectClass + " block mt-1 capitalize"} value={effect.style} onChange={(e) => {
            const style = e.target.value;
            const height = isBreak(style) && isBreak(effect.style) ? effect.height : defaultHeight(style, item.type);
            commit({ ...effect, style, height,
              shots: style === "fountain" ? 1 : fountain ? generated.shots : effect.shots,
              tail: isBreak(style) ? effect.tail : "none",
              finish: isBreak(style) ? effect.finish : "none",
            });
          }}>
            {STYLES.map((style) => (
              <option key={style} value={style}>{style === "fish" ? "Fish (swimming snake)" : style}</option>
            ))}
          </select>
        </label>
        {fountain && (
          <label>Fountain type
            <select className={selectClass + " block mt-1 capitalize"} value={effect.fountainType}
              onChange={(e) => commit({ ...effect, fountainType: e.target.value })}>
              {FOUNTAIN_TYPES.map((type) => (
                <option key={type} value={type}>{type === "gerb" ? "Gerb (jet)" : type}</option>
              ))}
            </select>
          </label>
        )}
        {isBreak(effect.style) && (
          <>
            <label>Rising tail
              <select className={selectClass + " block mt-1 capitalize"} value={effect.tail}
                onChange={(e) => commit({ ...effect, tail: e.target.value })}>
                {TAILS.map((tail) => <option key={tail} value={tail}>{tail}</option>)}
              </select>
            </label>
            {effect.tail === "color" && (
              <label>Tail color
                <input type="color" className="block mt-1 w-10 h-8" value={effect.tailColor || effect.colors[0]}
                  onChange={(e) => commit({ ...effect, tailColor: e.target.value })} />
              </label>
            )}
          </>
        )}
        {(isBreak(effect.style) || fountain) && (
          <label>{fountain ? "Sparks" : "Finish"}
            <select className={selectClass + " block mt-1 capitalize"} value={effect.finish}
              onChange={(e) => commit({ ...effect, finish: e.target.value })}>
              {["none", "strobe", "crackle"].map((finish) => (
                <option key={finish} value={finish}>{fountain && finish === "none" ? "Steady" : finish}</option>
              ))}
            </select>
          </label>
        )}
        {(fountain || item.type === "AERIAL_SHELL" ? ["height"] : ["height", "shots"]).map((key) => (
          <label key={key} className="flex flex-col gap-1">
            {key === "height" ? "Visual height (m)" : "Shots"}
            <input type="number" min="1" max="500" step={key === "height" ? "any" : 1} key={effect[key]} defaultValue={effect[key]}
              className="h-9 w-24 rounded-sm bg-surface-1 border border-border px-2 text-fg-primary"
              onBlur={(e) => {
                const n = Number(e.target.value) || effect[key];
                const value = Math.min(500, Math.max(1, key === "height" ? n : Math.round(n)));
                e.target.value = value;
                if (value !== effect[key]) commit({ ...effect, [key]: value });
              }} />
          </label>
        ))}
        {!fountain && item.type !== "AERIAL_SHELL" && (
          <label>Visual fan
            <select className={selectClass + " block mt-1"} value={effect.fanSize || 1}
              onChange={(e) => commit({ ...effect, fanSize: Number(e.target.value) })}>
              {Array.from({ length: 12 }, (_, i) => <option key={i} value={i + 1}>{i ? (i + 1) + " across" : "Single"}</option>)}
            </select>
          </label>
        )}
        {effect.fanSize > 1 && (
          <label>Fan motion
            <select className={selectClass + " block mt-1"} value={effect.fanDirection || ""}
              onChange={(e) => commit({ ...effect, fanDirection: e.target.value || undefined,
                fanSweep: e.target.value ? effect.fanSweep || 0.25 : 0 })}>
              <option value="">All together</option>
              {Object.entries(FAN_DIRECTIONS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
        )}
        {effect.fanSweep > 0 && (
          <label className="flex flex-col gap-1">Sweep duration (s)
            <input type="number" min="0" max={MAX_SWEEP_SECONDS} step="any"
              key={effect.fanSweep} defaultValue={effect.fanSweep}
              className="h-9 w-24 rounded-sm bg-surface-1 border border-border px-2 text-fg-primary"
              onBlur={(e) => {
                const raw = e.target.valueAsNumber;
                const fanSweep = Number.isFinite(raw) ? Math.max(0, Math.min(MAX_SWEEP_SECONDS, raw)) : effect.fanSweep;
                e.target.value = fanSweep;
                if (fanSweep !== effect.fanSweep) commit({ ...effect, fanSweep });
              }} />
          </label>
        )}
        <div>Colors
          <div className="flex items-center gap-1 mt-1 h-9">
            {effect.colors.map((color, i) => (
              <input key={i} aria-label={`Effect color ${i + 1}`} className="w-7 h-7 cursor-pointer" type="color" value={color}
                onChange={(e) => commit({ ...effect, colors: effect.colors.map((c, j) => i === j ? e.target.value : c) })} />
            ))}
            {effect.colors.length < 4 && <Button type="button" size="xs" variant="outline" aria-label="Add color"
              onClick={() => commit({ ...effect, colors: [...effect.colors, "#ffffff"] })}>+</Button>}
            {effect.colors.length > 1 && <Button type="button" size="xs" variant="outline" aria-label="Remove last color"
              onClick={() => commit({ ...effect, colors: effect.colors.slice(0, -1) })}>−</Button>}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function InventoryEffect({ item, onChange, enabled }) {
  const [open, setOpen] = useState(false);
  const [number, setNumber] = useState("");
  const [segmentId, setSegmentId] = useState("");
  const [setMessage, setSetMessage] = useState(null);
  const setFile = useRef(null);
  const segments = useMemo(() => getSegments(item), [item]);
  const index = segments.findIndex((s) => String(s.id) === segmentId);
  const segment = segments[index];
  const selected = useMemo(() => segment ? {
    ...item, segmentId: segment.id, duration: segment.duration, color: segment.color || "",
  } : item, [item, segment]);
  const shells = useMemo(() => shellEntries(item), [item]);
  const shell = shells.find((s) => String(s.number) === number);
  const defaultOn = useAppStore((s) => s.simulationDefault);
  const showOn = useAppStore((s) => showConfigOf(s.stagedShow).simulation3d);
  if (!(enabled ?? (defaultOn || showOn))) return null;
  const itemName = item.name || "effect";
  const filename = segment ? `${itemName} [${String(index + 1).padStart(2, "0")}] - ${segmentLabel(segment, index)}` : itemName;
  const importSet = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      if (file.size > MAX_FILE_SIZE) throw new Error("Choose a section set up to 512 KB.");
      const text = await file.text();
      if (!setFile.current) return;
      onChange(readSectionSet(text, item));
      setSetMessage({ text: `Loaded ${segments.length} section effects. Save changes to keep them.` });
    } catch (err) {
      setSetMessage({ error: true, text: err.message });
    }
  };
  const exportSet = () => downloadJSON(sectionSetFor(item), itemName + ".sections");
  return (
    <div className="border-t border-border-subtle pt-4">
      <button type="button" className="flex w-full items-center gap-2 text-sm font-medium text-fg-primary" aria-expanded={open}
        onClick={() => setOpen(!open)}>
        <FiBox aria-hidden /> 3D simulation
        <span className="ml-auto text-xs font-normal text-fg-secondary">{savedEffect(item, segment || shell) ? "Custom" : "Automatic"} {open ? "−" : "+"}</span>
      </button>
      {open && segments.length > 0 && (
        <div className="space-y-2 pt-3">
          <label className="block text-xs text-fg-secondary">
            Preview and edit
            <select className={selectClass + " mt-1 w-full min-w-0"} value={segment?.id ?? ""}
              onChange={(e) => setSegmentId(e.target.value)}>
              <option value="">Whole item</option>
              {segments.map((s, i) => (
                <option key={s.id} value={s.id}>
                  #{i + 1} · {segmentLabel(s, i)} · {s.duration}s{savedEffect(item, s) ? " · Custom" : ""}
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setFile.current?.click()}>Import section set</Button>
            <input type="file" ref={setFile} aria-label="Import section set" className="hidden" accept=".json" onChange={importSet} />
            <Button type="button" size="sm" variant="ghost" onClick={exportSet}>Export section set</Button>
          </div>
          <p className="text-xs text-fg-secondary">
            A set covers all {segments.length} sections. The whole item has a separate effect.
          </p>
          {setMessage && <p role={setMessage.error ? "alert" : "status"} className={setMessage.error ? "text-xs text-danger" : "text-xs text-fg-secondary"}>{setMessage.text}</p>}
        </div>
      )}
      {open && shells.length > 0 && (
        <label className="block mt-3 text-xs text-fg-secondary">
          Pack shell
          <select className={selectClass + " mt-1"} value={number} onChange={(e) => setNumber(e.target.value)}>
            <option value="">Default for unspecified shells</option>
            {shells.map((s) => (
              <option key={s.number} value={s.number}>#{s.number} · {s.description || s.effects?.join(", ") || "Untitled"}</option>
            ))}
          </select>
        </label>
      )}
      {open && <EffectFields key={segment?.id ?? number} item={selected} shell={shell} segment={segment}
        filename={filename} onChange={onChange} />}
    </div>
  );
}
