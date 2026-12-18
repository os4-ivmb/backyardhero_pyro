import React, { useMemo, useRef, useState } from "react";
import { FiBox } from "react-icons/fi";
import { Button, selectClass } from "@/design";
import useAppStore from "@/store/useAppStore";
import { showConfigOf } from "@/util/showConfig";
import { getSegments } from "@/util/segments";
import {
  shellEntries, MAX_FILE_SIZE, generateEffect, savedEffect, withEffect,
  readEffects, sectionSetFor, readSectionSet, withSectionCut,
} from "@/util/simulation/effects";
import { combineSectionEffects, timelineEntries } from "@/util/simulation/scene";
import EffectTimeline from "./EffectTimeline";

function downloadJSON(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name.replace(/[/\\:*?"<>|]+/g, "-") + ".byh.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function EffectFields({ item, shell, onChange }) {
  const file = useRef(null);
  const [choices, setChoices] = useState([]);
  const [error, setError] = useState("");
  const segments = useMemo(() => shell ? [] : getSegments(item), [item, shell]);
  const custom = useMemo(() => savedEffect(item, shell), [item, shell]);
  const generated = useMemo(() => generateEffect(item, undefined, shell), [item, shell]);
  const effect = custom || generated;
  const filename = item.name || "effect";
  const oldSections = !effect.timeline && segments.some(section => savedEffect(item, section));
  const commit = next => {
    setError("");
    onChange(withEffect(item.metadata, next, shell?.number));
  };
  const replace = visual => {
    try {
      // Convert a generated or imported cake once, so the same blocks
      // are used for inventory playback and for every section cue.
      commit(segments.length && !visual.timeline
        ? { version: 2, timeline: timelineEntries(item, visual, true) } : visual);
    } catch (err) { setError(err.message); }
  };
  const combine = (source = item) => {
    try {
      setError("");
      onChange(combineSectionEffects(item, source));
    } catch (err) { setError(err.message); }
  };
  const importFile = async e => {
    const input = e.target.files?.[0];
    e.target.value = "";
    if (!input) return;
    setChoices([]);
    setError("");
    try {
      if (input.size > MAX_FILE_SIZE) throw new Error("Choose a file up to 512 KB.");
      const text = await input.text();
      if (!file.current) return;
      if (segments.length && /\.json$/i.test(input.name) && /"sections"\s*:/.test(text)) {
        const { segments } = readSectionSet(text, item);
        combine({ ...item, metadata: { segments } });
        return;
      }
      const result = readEffects(text, input.name, item);
      if (result.length === 1) replace(result[0].effect);
      else setChoices(result);
    } catch (err) { setError(err.message); }
  };
  return (
    <div className="space-y-3 pt-3">
      <EffectTimeline item={item} shell={shell} effect={effect} custom={!!custom}
        onChange={commit} onMetadataChange={onChange} segments={segments}
        onCut={(id, start) => onChange(withSectionCut(item, effect.timeline, id, start))}
        onConvert={() => replace(effect)} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => replace(generated)}>
          {shell ? "Generate from shell" : "Generate from item"}
        </Button>
        {oldSections && <Button type="button" size="sm" variant="outline" onClick={() => combine()}>Combine saved sections</Button>}
        <Button type="button" size="sm" variant="outline" onClick={() => file.current?.click()}>Import effect</Button>
        <input type="file" aria-label="Import 3D effect" ref={file} accept=".json,.vdl,.txt,.csv,.tsv" className="hidden" onChange={importFile} />
        <Button type="button" size="sm" variant="ghost" onClick={() => downloadJSON(effect, filename)}>Export JSON</Button>
        {segments.length > 0 && effect.timeline?.length >= segments.length &&
          <Button type="button" size="sm" variant="ghost" onClick={() => downloadJSON(sectionSetFor(item), filename + ".sections")}>
            Export section set
          </Button>}
        {custom && <Button type="button" size="sm" variant="ghost" onClick={() => commit(null)}>Use automatic</Button>}
      </div>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {!!choices.length && (
        <select className={selectClass} aria-label="Choose an imported effect" value="" onChange={e => {
          replace(choices[Number(e.target.value)].effect);
          setChoices([]);
        }}>
          <option value="" disabled>Choose from {choices.length} matching effects…</option>
          {choices.map((choice, i) => <option key={i} value={i}>{choice.label}</option>)}
        </select>
      )}
    </div>
  );
}

export default function InventoryEffect({ item, onChange, enabled }) {
  const [open, setOpen] = useState(false);
  const [number, setNumber] = useState("");
  const header = useRef(null);
  const shells = useMemo(() => shellEntries(item), [item]);
  const shell = shells.find(s => String(s.number) === number);
  const defaultOn = useAppStore(s => s.simulationDefault);
  const showOn = useAppStore(s => showConfigOf(s.stagedShow).simulation3d);
  if (!(enabled ?? (defaultOn || showOn))) return null;
  const toggle = () => {
    setOpen(!open);
    requestAnimationFrame(() => header.current?.scrollIntoView({ block: "start" }));
  };
  return (
    <div ref={header} data-3d-editor={open ? "" : undefined} className="border-t border-border-subtle pt-4">
      <button type="button" className="flex w-full items-center gap-2 text-sm font-medium text-fg-primary"
        aria-expanded={open} onClick={toggle}>
        <FiBox aria-hidden /> 3D simulation
        <span className="ml-auto text-xs font-normal text-fg-secondary">{savedEffect(item, shell) ? "Custom" : "Automatic"} {open ? "−" : "+"}</span>
      </button>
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
      {open && <EffectFields key={number} item={item} shell={shell} onChange={onChange} />}
    </div>
  );
}
