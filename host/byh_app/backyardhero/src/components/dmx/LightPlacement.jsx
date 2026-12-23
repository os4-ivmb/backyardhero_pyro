import { useState } from "react";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";

import { Field, inputClass, selectClass } from "@/design";
import { findGroup } from "@/util/dmx";
import { HANGING_FT, MOUNTS, axisPlace, defaultZero, fixtureSources, placeOf } from "@/util/dmxSources";
import DecimalInput from "./DecimalInput";

const number = `${inputClass} num`;

/** Where one light stands in the 3D preview and which way is zero. `place` is
 *  the saved form (util/dmxSources), or undefined for the usual one. */
export default function LightPlacement({ fixture, types, index, count, place, onChange }) {
  const [open, setOpen] = useState(!!place);
  const full = placeOf({ place }, index, count);
  const set = (change) => onChange({ ...place, ...change });
  const sources = fixtureSources(fixture, types).filter((s) => s.pattern !== "glow");
  // Each movement once, however many parts share it.
  const axes = ["pan", "tilt"].flatMap((name) => [...new Set(sources.map((s) => s[name]).filter(Boolean))]
    .map((group) => ({ key: `${group}.${name}`, name, group, axis: axisPlace({ ...fixture, place }, group, name) })))
    .filter((a) => a.axis);
  const setAxis = (key, axis, change) => set({
    axes: { ...place?.axes, [key]: { zero: axis.zero, flip: axis.flip, ...change } },
  });
  const fixed = { lean: sources.some((s) => !axisPlace(fixture, s.tilt, "tilt")), turn: sources.some((s) => !axisPlace(fixture, s.pan, "pan")) };
  // A hanging light is upside down, so its middle points at the ground.
  const straight = full.mount === "hanging" ? "straight down" : "straight up";
  const distance = (key, label, min = -2000) => (
    <Field label={label}>
      <DecimalInput className={number} min={min} max={2000} value={full[key]} onChange={(v) => set({ [key]: v })} />
    </Field>
  );

  return (
    <div className="rounded border border-border">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-semibold text-fg-primary">
        {open ? <FiChevronDown className="text-fg-muted" /> : <FiChevronRight className="text-fg-muted" />}
        Position in the 3D preview
      </button>
      {open ? (
        <div className="flex flex-col gap-4 border-t border-border-subtle p-3">
          <p className="text-sm text-fg-secondary">
            This only changes the preview. It never changes what the light is sent.
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Mount">
              <select className={selectClass} value={full.mount}
                onChange={(e) => set({ mount: e.target.value, heightFt: e.target.value === "hanging" ? Math.max(full.heightFt, HANGING_FT) : 0 })}>
                {MOUNTS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </Field>
            {distance("heightFt", "Height (ft)", 0)}
            {distance("rightFt", "Right (ft)")}
            {distance("forwardFt", "Forward (ft)")}
          </div>
          <p className="-mt-2 text-xs text-fg-muted">
            Right and forward are measured from the receiver, as the audience sees it. Forward is toward them.
          </p>
          {axes.map(({ key, name, group, axis }) => (
            <div key={key} className="grid grid-cols-[1fr_auto] items-end gap-3">
              <Field label={`${findGroup(fixture, group)?.name}: ${name} that ${name === "pan" ? "faces the audience" : `points ${straight}`} (°)`}>
                <DecimalInput className={number} min={axis.min} max={axis.max} value={axis.zero}
                  onChange={(zero) => setAxis(key, axis, { zero })} />
              </Field>
              <label className="flex h-9 items-center gap-2 text-sm text-fg-secondary"
                title={name === "pan" ? "Tick this if it turns the wrong way" : "Tick this if it leans the wrong way"}>
                <input type="checkbox" checked={axis.flip} onChange={(e) => setAxis(key, axis, { flip: e.target.checked })} />
                Reverse
              </label>
              <p className="col-span-2 -mt-2 text-xs text-fg-muted">
                {axis.assumed
                  ? `This group is saved as a plain level, so ${axis.min} to ${axis.max}° is a guess. Change it to Pan and tilt on the device type to set the real travel.`
                  : `Moves ${axis.min} to ${axis.max}°. Usually ${defaultZero(fixture, axis, name)}.`}
              </p>
            </div>
          ))}
          {fixed.lean ? (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Fixed parts lean (°)" hint={`From ${straight}, toward the audience.`}>
                <DecimalInput className={number} min={-180} max={180} value={full.lean} onChange={(lean) => set({ lean })} />
              </Field>
              {fixed.turn ? (
                <Field label="Fixed parts turn (°)" hint="Counterclockwise from above.">
                  <DecimalInput className={number} min={-360} max={360} value={full.turn} onChange={(turn) => set({ turn })} />
                </Field>
              ) : null}
            </div>
          ) : null}
          {axes.some((a) => a.name === "tilt") ? (
            <p className="text-xs text-fg-muted">
              To find these on the real light, tilt it until it points {straight} and note the tilt. Then lean it a little
              and pan until it leans toward the audience. For a laser, keep the output off for that second part.
            </p>
          ) : null}
          {place ? (
            <button type="button" className="self-start text-xs font-medium text-accent hover:brightness-125"
              onClick={() => onChange(undefined)}>Use the usual position</button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
