import React, { useEffect, useMemo, useState } from "react";

import { Button, Field, Modal, inputClass, selectClass } from "@/design";
import { isBilusocnEntry, isDmxEntry } from "@/util/showReceivers";
import {
  HOLD_SECONDS, ITEM_TYPE_CONTROL, MIN_SECONDS, cleanSettings, controlConflicts, cueNumber, settingsProblem,
} from "@/util/control";
import ControlSettings, { DEFAULT_CONTROL } from "../common/ControlSettings";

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

/** Add or edit a control action: a cue switched on for a time, not fired. */
export default function ControlDialog({
  isOpen, onClose, onSave, showReceivers, receiverLabels, items, startTime = 0, editItem = null, preset,
  stepLabel = null, stepId, insertMode = false, itemTypes, onItemType,
}) {
  const [zone, setZone] = useState("");
  const [cue, setCue] = useState(1);
  const [control, setControl] = useState(DEFAULT_CONTROL);
  const [duration, setDuration] = useState("5");
  const [label, setLabel] = useState("");
  const [startText, setStartText] = useState("00:00.00");
  const [error, setError] = useState(null);

  // 433 MHz receivers can only fire, and DMX receivers have no cues.
  const receivers = useMemo(
    () => (showReceivers || []).filter((e) => e?.id && !isDmxEntry(e) && !isBilusocnEntry(e)),
    [showReceivers]
  );
  const cuesOf = (id) => Array.from({ length: Number(receivers.find((e) => e.id === id)?.cues) || 0 }, (_, i) => i + 1);
  const others = (items || []).filter((it) => it.id !== editItem?.id);
  const firingItem = (z, c) => others.find((it) => it.type !== ITEM_TYPE_CONTROL && it.zone === z && cueNumber(it) === c);

  useEffect(() => {
    if (!isOpen) return;
    const first = preset && receivers.some((e) => e.id === preset.zone) ? preset.zone : receivers[0]?.id || "";
    const saved = editItem?.control;
    setZone(editItem?.zone ?? first);
    setCue(saved?.cue ?? (preset?.zone === first ? preset.target : null)
      ?? cuesOf(first).find((c) => !firingItem(first, c)) ?? 1);
    setControl({ ...DEFAULT_CONTROL, ...saved });
    setDuration(String(editItem?.duration ?? 5));
    setLabel(editItem?.name === "Control action" ? "" : editItem?.name || "");
    setStartText(clock(startTime));
    setError(null);
    // Seed on open only. Later show edits must not clear the form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, editItem]);

  if (!isOpen) return null;

  const change = (fn) => (value) => { fn(value); setError(null); };
  const chooseZone = (next) => {
    setZone(next);
    if (!cuesOf(next).includes(cue) || firingItem(next, cue)) {
      setCue(cuesOf(next).find((c) => !firingItem(next, c)) ?? 1);
    }
    setError(null);
  };

  const save = () => {
    const start = stepLabel ? Number(startTime) || 0 : parseClock(startText);
    const seconds = Number(duration);
    if (start === null) { setError("Enter the start as minutes:seconds."); return; }
    if (!(seconds >= MIN_SECONDS)) { setError(`Enter a duration of at least ${MIN_SECONDS} seconds.`); return; }
    const problem = settingsProblem(control);
    if (problem) { setError(problem); return; }
    const made = {
      type: ITEM_TYPE_CONTROL, zone, startTime: start, duration: seconds, delay: 0,
      name: label.trim() || "Control action", control: { cue, ...cleanSettings(control) },
    };
    const step = editItem?.stepId ?? stepId;
    const probe = { ...made, id: editItem?.id ?? "new", ...(step != null && { stepId: step }) };
    // An insert moves later items out of the way, so it cannot overlap them.
    const near = insertMode && !editItem ? others.filter((it) => (Number(it.startTime) || 0) < start) : others;
    const conflict = controlConflicts([...near, probe], { steps: !!stepLabel })
      .find((c) => c.item.id === probe.id || c.other.id === probe.id);
    if (conflict) {
      const other = conflict.item.id === probe.id ? conflict.other : conflict.item;
      setError(conflict.kind === "fires"
        ? `Cue ${cue} fires ${other.name} in this show. A cue can fire or be a control action, not both.`
        : `Cue ${cue} already runs ${other.name} ${stepLabel ? "in this step" : "at that time"}.`);
      return;
    }
    if (editItem) onSave([], { ...editItem, ...made });
    else onSave([made], null);
    onClose();
  };

  return (
    <Modal
      isOpen onClose={onClose} size="lg" dismissOnBackdrop={false}
      title={editItem ? "Edit control action" : stepLabel ? `Add control action to ${stepLabel}` : "Add control action to timeline"}
      eyebrow={stepLabel ? `Control action · ${stepLabel}` : "Control action"}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={save} disabled={!receivers.length}>
          {editItem ? "Save changes" : "Add control action"}
        </Button>
      </>}
    >
      <div className="flex flex-col gap-4">
        {insertMode && !editItem ? (
          <div className="rounded-sm border border-accent/40 bg-accent-muted px-3 py-2 text-xs text-accent-fg">
            Everything at or after {clock(startTime)} moves later by the length of this action.
          </div>
        ) : null}
        {!editItem && itemTypes ? (
          <Field label="Item type">
            <select className={selectClass} value={ITEM_TYPE_CONTROL} onChange={(e) => onItemType(e.target.value)}>
              {itemTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          </Field>
        ) : null}
        <p className="text-sm text-fg-secondary">
          Turns a cue on for a set time, to switch a relay or similar load. It fires anything else connected to that
          cue, such as an igniter. A relay coil needs its own flyback diode.
        </p>
        {receivers.length ? (
          <>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Receiver">
                <select className={selectClass} value={zone} onChange={(e) => chooseZone(e.target.value)}>
                  {receivers.map((e) => (
                    <option key={e.id} value={e.id}>
                      {receiverLabels?.[e.id] ? `${receiverLabels[e.id]} (${e.id})` : e.id}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Cue">
                <select className={selectClass} value={cue} onChange={(e) => change(setCue)(Number(e.target.value))}>
                  {cuesOf(zone).map((c) => {
                    const used = firingItem(zone, c);
                    return <option key={c} value={c} disabled={!!used}>{c}{used ? ` (fires ${used.name})` : ""}</option>;
                  })}
                </select>
              </Field>
            </div>
            <ControlSettings value={control} onChange={change(setControl)} />
            <div className="grid grid-cols-2 gap-3 border-t border-border-subtle pt-4">
              <Field label="Duration (seconds)">
                <input className={`${inputClass} num`} type="number" min={MIN_SECONDS} step="0.1" value={duration}
                  onChange={(e) => change(setDuration)(e.target.value)} />
              </Field>
              {!stepLabel ? (
                <Field label="Start at" hint="Minutes and seconds.">
                  <input className={`${inputClass} num`} value={startText} onChange={(e) => change(setStartText)(e.target.value)}
                    onBlur={() => { const s = parseClock(startText); if (s !== null) setStartText(clock(s)); }} />
                </Field>
              ) : null}
              <Field label="Label" className={stepLabel ? undefined : "col-span-2"}>
                <input className={inputClass} value={label} placeholder="Control action" onChange={(e) => setLabel(e.target.value)} />
              </Field>
            </div>
            {stepLabel && Number(duration) > HOLD_SECONDS ? (
              <p className="text-sm text-fg-secondary">
                In a manual sequence, this action stops after {HOLD_SECONDS} seconds if the app closes or loses its connection.
              </p>
            ) : null}
          </>
        ) : (
          <p className="text-sm text-fg-secondary">
            This show has no receiver that can run a control action. Add a cue receiver in the Target Grid. Bilusocn
            receivers can only fire.
          </p>
        )}
        {error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      </div>
    </Modal>
  );
}
