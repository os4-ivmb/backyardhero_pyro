import React, { useEffect, useMemo, useState } from "react";

import { Button, Field, Modal, inputClass, selectClass } from "@/design";
import { ITEM_TYPE_DMX, lookName, lookProblem, lookSeconds } from "@/util/dmx";
import { measurePresetsAt } from "@/util/dmxTimeline";
import LookForm, { blankLook, lightAt, lookTargets } from "./LookForm";

const clock = (sec) => {
  const v = Math.max(0, Number(sec) || 0);
  const m = Math.floor(v / 60);
  return `${String(m).padStart(2, "0")}:${(v - m * 60).toFixed(2).padStart(5, "0")}`;
};
const parseClock = (text) => {
  const parts = String(text).trim().split(":");
  if (parts.length > 2 || parts.some((p) => p.trim() === "")) return null;
  const sec = parts.length === 2 ? Number(parts[0]) * 60 + Number(parts[1]) : Number(parts[0]);
  return Number.isFinite(sec) && sec >= 0 ? sec : null;
};
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Add or edit a look in a show. `onSave(items, edited)` gets one item per
 * light: `edited` replaces the item being edited (or is null when adding), and
 * `items` are new. They share a start time.
 */
export default function LookDialog({
  isOpen, onClose, onSave, receivers, startTime = 0, editItem = null, preset, stepLabel = null,
  insertMode = false, itemTypes, onItemType, audioTracks,
}) {
  const [value, setValue] = useState(null);
  const [label, setLabel] = useState("");
  const [startText, setStartText] = useState("00:00.00");
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!isOpen) { setValue(null); return; }
    setStartText(clock(startTime));
    setError(null);
    if (editItem) {
      const dmx = JSON.parse(JSON.stringify(editItem.dmx || {}));
      setValue({ zone: editItem.zone, fixture: dmx.fixture ?? "", groups: dmx.groups || [], also: [] });
      const light = lightAt(receivers, editItem.zone, dmx.fixture);
      // A name nobody typed keeps following the look.
      setLabel(light && editItem.name === lookName(dmx, light) ? "" : editItem.name || "");
    } else {
      setValue(blankLook(receivers, preset));
      setLabel("");
    }
    // Seed on open only. Later show edits must not clear the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, editItem]);

  const fixture = value && lightAt(receivers, value.zone, value.fixture);
  const targets = useMemo(() => (value ? lookTargets(receivers, value) : []), [receivers, value]);
  if (!isOpen || !value) return null;

  const problem = lookProblem(value, fixture);
  const seconds = lookSeconds(value);
  const automatic = fixture ? lookName(value, fixture) : "";
  const start = stepLabel ? Number(startTime) || 0 : parseClock(startText);
  const measurePresets = stepLabel ? [] : measurePresetsAt(audioTracks, start);

  const save = () => {
    if (start === null) { setError("Enter the start as minutes:seconds."); return; }
    if (problem) { setError(problem); return; }
    const make = ({ zone, fixture: light }) => ({
      type: ITEM_TYPE_DMX, zone, startTime: start, duration: seconds, delay: 0, name: label.trim() || automatic,
      dmx: { fixture: light.id, groups: JSON.parse(JSON.stringify(value.groups)) },
    });
    const made = targets.map(make);
    if (editItem) {
      const { stepId } = editItem;
      onSave(made.slice(1).map((it) => (stepId != null ? { ...it, stepId } : it)), { ...editItem, ...made[0] });
    } else {
      onSave(made, null);
    }
    onClose();
  };

  return (
    <Modal
      isOpen onClose={onClose} size="xl" dismissOnBackdrop={false}
      title={editItem ? "Edit look" : stepLabel ? `Add look to ${stepLabel}` : "Add look to timeline"}
      eyebrow={stepLabel ? `DMX light · ${stepLabel}` : "DMX light"}
      footerStart={
        <span className="num truncate text-sm text-fg-secondary">
          {seconds.toFixed(2)} s long · {plural(value.groups.length, "group")} · {plural(targets.length, "fixture")}
        </span>
      }
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={save} disabled={!!problem} title={problem || undefined}>
          {editItem ? "Save changes" : targets.length > 1 ? `Add ${targets.length} looks` : "Add look"}
        </Button>
      </>}
    >
      <div className="flex flex-col gap-4">
        {insertMode && !editItem ? (
          <div className="rounded-sm border border-accent/40 bg-accent-muted px-3 py-2 text-xs text-accent-fg">
            Everything at or after {clock(startTime)} moves later by the length of this look.
          </div>
        ) : null}
        {!editItem && itemTypes ? (
          <Field label="Item type">
            <select className={selectClass} value={ITEM_TYPE_DMX} onChange={(e) => onItemType(e.target.value)}>
              {itemTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          </Field>
        ) : null}
        {receivers.length ? (
          <>
            <LookForm receivers={receivers} value={value} measurePresets={measurePresets}
              onChange={(next) => { setValue(next); setError(null); }} />
            <div className="grid grid-cols-2 gap-3 border-t border-border-subtle pt-4">
              <Field label="Label" className={stepLabel ? "col-span-2" : undefined}>
                <input className={inputClass} value={label} placeholder={automatic} onChange={(e) => setLabel(e.target.value)} />
              </Field>
              {!stepLabel ? (
                <Field label="Start at" hint="Minutes and seconds.">
                  <input className={`${inputClass} num`} value={startText} onChange={(e) => setStartText(e.target.value)}
                    onBlur={() => { const s = parseClock(startText); if (s !== null) setStartText(clock(s)); }} />
                </Field>
              ) : null}
            </div>
          </>
        ) : (
          <p className="text-sm text-fg-secondary">
            This show has no DMX receiver. Add one in the Target Grid, then add its lights.
          </p>
        )}
        {error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      </div>
    </Modal>
  );
}
