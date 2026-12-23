import React from "react";

import { Field, inputClass, selectClass } from "@/design";
import { MAX_HZ, MIN_HZ, dutyRange, settingsProblem, switching } from "@/util/control";

export const DEFAULT_CONTROL = { mode: "sustained", hz: 1, duty: 50 };

/** The type, frequency and duty cycle of a control action. */
export default function ControlSettings({ value, onChange, className = "" }) {
  const set = (patch) => onChange({ ...value, ...patch });
  const intermittent = value.mode === "intermittent";
  const hz = Number(value.hz);
  const problem = settingsProblem(value);
  const [min, max] = hz >= MIN_HZ && hz <= MAX_HZ ? dutyRange(hz) : [10, 90];
  const [on, off] = problem ? [0, 0] : switching({ ...value, hz, duty: Number(value.duty) });
  return (
    <div className={`flex flex-col gap-2 ${className}`}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label="Type">
          <select className={selectClass} value={value.mode} onChange={(e) => set({ mode: e.target.value })}>
            <option value="sustained">Sustained</option>
            <option value="intermittent">Intermittent</option>
          </select>
        </Field>
        {intermittent ? (
          <>
            <Field label="Frequency (Hz)">
              <input className={`${inputClass} num`} type="number" min={MIN_HZ} max={MAX_HZ} step="0.1" value={value.hz}
                onChange={(e) => set({ hz: e.target.value })} />
            </Field>
            <Field label="Duty cycle (%)">
              <input className={`${inputClass} num`} type="number" min={min} max={max} step="1" value={value.duty}
                onChange={(e) => set({ duty: e.target.value })} />
            </Field>
          </>
        ) : null}
      </div>
      {intermittent ? (
        <p className={`text-xs ${problem ? "text-warn-fg" : "text-fg-secondary"}`}>
          {problem || `On for ${on} ms, then off for ${off} ms. The frequency can be ${MIN_HZ} to ${MAX_HZ} Hz and the duty cycle ${min} to ${max}%.`}
        </p>
      ) : null}
    </div>
  );
}
