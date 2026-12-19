import React, { useState } from "react";
import { Button, Field, Modal, inputClass } from "@/design";

export default function CueLaunchModal({ initial, onApply, onClose }) {
  const [angle, setAngle] = useState(String(initial.launchAngle ?? 90));
  const [feet, setFeet] = useState(String(initial.launchElevationFt ?? 0));
  const angleValid = angle !== "" && Number(angle) >= 0 && Number(angle) <= 180;
  const feetValid = feet !== "" && Number.isFinite(Number(feet));
  const apply = (event) => {
    event.preventDefault();
    if (angleValid && feetValid) {
      onApply({ launchAngle: Number(angle), launchElevationFt: Number(feet) });
    }
  };

  return (
    <Modal isOpen layer={1} title="3D launch" eyebrow="This cue only" onClose={onClose}
      footerStart={<Button size="sm" variant="ghost" onClick={() => { setAngle("90"); setFeet("0"); }}>Reset</Button>}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" form="cue-launch" variant="primary" disabled={!angleValid || !feetValid}>Apply</Button>
      </>}>
      <form id="cue-launch" onSubmit={apply} className="space-y-4">
        <svg viewBox="0 0 320 112" aria-hidden="true" className="w-full rounded bg-surface-inset">
          <g stroke="currentColor" fill="none" className="text-fg-muted">
            <path d="M86 89a74 74 0 0 1 148 0M68 89h184" opacity=".6" />
            <path d="M160 15v74" strokeDasharray="3 4" />
          </g>
          <g fontSize="11" fill="currentColor" className="text-fg-secondary" textAnchor="middle">
            <text x="47" y="93">180°</text>
            <text x="270" y="93">0°</text>
            <text x="160" y="105">90°</text>
          </g>
          {angleValid && <g transform={`rotate(${90 - Number(angle)} 160 89)`} className="text-accent" fill="currentColor">
            <path d="M160 89V24" stroke="currentColor" strokeWidth="3" />
            <path d="M160 14l-6 12h12z" />
            <circle cx="160" cy="89" r="4" />
          </g>}
        </svg>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Angle (°)" htmlFor="cue-angle" error={!angleValid && "Enter 0° to 180°."}>
            <input autoFocus id="cue-angle" className={inputClass} type="number" required min="0" max="180"
              step="any" value={angle} onChange={e => setAngle(e.target.value)} />
          </Field>
          <Field label="Elevation (ft)" htmlFor="cue-feet" error={!feetValid && "Enter a height in feet."}>
            <input id="cue-feet" className={inputClass} type="number" required step="any"
              value={feet} onChange={e => setFeet(e.target.value)} />
          </Field>
        </div>
        <p className="text-xs text-fg-secondary leading-relaxed">
          90° points straight up. Lower angles point right from the audience.
          This shifts the whole effect in the preview, keeping its fan and any rack sweep intact.
          Inventory and firing times stay unchanged.
        </p>
      </form>
    </Modal>
  );
}
