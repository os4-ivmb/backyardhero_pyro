import React, { useState } from "react";
import { FiEdit2, FiHelpCircle } from "react-icons/fi";
import { Button, Field, IconButton, Modal, inputClass } from "@/design";
import { axisAngle } from "@/util/simulation/launch";

const degrees = value => `${Number(value.toFixed(2))}°`;

function Axis({ vertical, sweep, onClick }) {
  const label = vertical ? "Edit Y sweep across rows" : "Edit X sweep across columns";
  return (
    <div className="relative flex items-center justify-center">
      <span aria-hidden="true" className={"absolute bg-border-strong " +
        (vertical ? "h-full w-px" : "w-full h-px")} />
      <span aria-hidden="true" className={"absolute border-border-strong " +
        (vertical ? "h-full w-2 border-y" : "w-full h-2 border-x")} />
      <button type="button" onClick={onClick} title={label} aria-label={`${label}, ${sweep}°`}
        className={"relative flex items-center justify-center gap-1 rounded-sm border px-2 h-7 text-xs font-semibold tabular-nums hover:border-accent " +
          (sweep ? "bg-surface-3 text-accent border-accent/50" : "bg-surface-1 text-fg-secondary border-border")}>
        {degrees(sweep)} <FiEdit2 aria-hidden="true" />
      </button>
    </div>
  );
}

// The arc is centered at the intersection of the two outer projection
// lines below the base. At zero sweep the lines are parallel.
function SweepDiagram({ count, sweep, vertical }) {
  const span = count > 1 ? sweep : 0;
  const tilt = span * Math.PI / 360;
  const halfWidth = count > 1 ? 46 : 0;
  const length = 104 - halfWidth * Math.tan(tilt / 2);
  const reach = halfWidth + length * Math.sin(tilt);
  const top = 152 - length * Math.cos(tilt);
  const radius = span ? reach / Math.sin(tilt) : 0;
  // Sample large racks so the tubes stay distinguishable.
  const tubes = Math.min(count % 2 ? 7 : 6, count);
  const width = Math.min(24, 70 / Math.max(1, tubes - 1));
  const ends = vertical ? ["Top", "Bottom"] : ["Left", "Right"];
  return (
    <svg viewBox="0 0 340 224" className="w-full bg-surface-inset rounded" role="img"
      aria-label={`${degrees(span)} sweep across ${count} ${vertical ? "rows" : "columns"}`}>
      <g transform="translate(170 0)" textAnchor="middle" fill="currentColor">
        <g className="text-accent">
          {span > 0 && <path d={`M${-reach} ${top} A${radius} ${radius} 0 0 1 ${reach} ${top}`}
            fill="none" stroke="currentColor" strokeWidth="2" />}
          <text y="34" fontSize="15" fontWeight="600">
            {degrees(span)} sweep
          </text>
        </g>
        {Array.from({ length: tubes }, (_, i) => {
          const x = tubes > 1 ? (i / (tubes - 1) * 2 - 1) * halfWidth : 0;
          const edge = i === 0 || i === tubes - 1;
          return (
            <g key={i} transform={`translate(${x} 152) rotate(${90 - axisAngle(i, tubes, span)})`}>
              <path d={`M0 -43V${-length}`} className={edge ? "text-accent" : "text-fg-muted"}
                stroke="currentColor" strokeWidth={edge ? 1.75 : 1} strokeDasharray="4 3" />
              {edge && <circle cy={-length} r="2.75" className="text-accent" />}
              <rect x={-width / 2} y="-47" width={width} height="52" rx="2" fill="#b7383e" />
              <rect x={-width * 0.29} y="-45" width={width * 0.23} height="46" fill="#ee6c62" />
              <ellipse cy="-47" rx={width / 2} ry="3" fill="#462124" stroke="#fa9187" strokeWidth="1.5" />
            </g>
          );
        })}
        <path d="M-66 162l-7-31h15l8 31m116 0 7-31H58l-8 31" fill="#aa7543" />
        <rect x="-80" y="129" width="160" height="13" rx="2" fill="#e1b482" />
        <rect x="-84" y="159" width="168" height="10" rx="2" fill="#d49b62" />
        <g fill="#795432"><circle cx="-66" cy="135" r="2" /><circle cx="66" cy="135" r="2" /></g>
        {(count === 1 ? [0] : [0, ...(count % 2 ? [(count - 1) / 2] : []), count - 1]).map(i => {
          const middle = count === 1 || (i > 0 && i < count - 1);
          return <g key={i} transform={`translate(${middle ? 0 : i ? 84 : -84} 0)`}>
            <text y="193" className="text-fg-primary" fontWeight="600" fontSize="14">{degrees(axisAngle(i, count, span))}</text>
            <text y="209" className="text-fg-secondary" fontSize="11">{middle ? "Center" : ends[i ? 1 : 0]}</text>
          </g>;
        })}
      </g>
    </svg>
  );
}

function SweepEditor({ axis, rack, onUpdate, onClose }) {
  const [value, setValue] = useState(String(rack.sweep?.[axis] ?? 0));
  const [saving, setSaving] = useState(false);
  const vertical = axis === "y";
  const count = vertical ? rack.y_rows : rack.x_rows;
  const valid = value !== "" && Number(value) >= 0 && Number(value) <= 180;
  const save = async event => {
    event.preventDefault();
    if (!valid || saving) return;
    setSaving(true);
    const saved = await onUpdate({ ...rack, sweep: { ...rack.sweep, [axis]: Number(value) } });
    if (saved) onClose();
    else setSaving(false);
  };
  return (
    <Modal isOpen title={vertical ? "Y sweep · rows" : "X sweep · columns"} eyebrow={rack.name}
      onClose={saving ? undefined : onClose}
      footerStart={<Button variant="ghost" size="sm" disabled={saving} onClick={() => setValue("0")}>Reset</Button>}
      footer={<>
        <Button disabled={saving} onClick={onClose}>Cancel</Button>
        <Button variant="primary" type="submit" form="rack-sweep" loading={saving} disabled={!valid}>Save sweep</Button>
      </>}>
      <form id="rack-sweep" onSubmit={save} className="space-y-3">
        <Field label="Total sweep (°)" htmlFor="sweep-angle" error={!valid && "Enter 0° to 180°."}>
          <input id="sweep-angle" autoFocus className={inputClass} type="number" min="0" max="180"
            step="any" required value={value} onChange={e => setValue(e.target.value)} />
        </Field>
        <SweepDiagram count={count} sweep={valid ? Number(value) : 0} vertical={vertical} />
        <p className="text-xs text-fg-secondary">
          {count === 1 ? "A single row or column stays at 90°. The sweep applies when you expand the grid."
            : `The ${count} ${vertical ? "rows" : "columns"} spread evenly around 90°, ${degrees((valid ? Number(value) : 0) / (count - 1))} apart.`}
        </p>
      </form>
    </Modal>
  );
}

export default function RackSweep({ rack, onUpdate, children }) {
  const [dialog, setDialog] = useState(null);
  const close = () => setDialog(null);
  return (
    <>
      <div className="overflow-x-auto py-2">
        <div className="grid grid-cols-[auto_auto] gap-2 w-max mx-auto">
          <IconButton className="justify-self-center" label="How angle sweeps work" size="sm" onClick={() => setDialog("help")}>
            <FiHelpCircle className="w-4 h-4" />
          </IconButton>
          <Axis sweep={rack.sweep?.x ?? 0} onClick={() => setDialog("x")} />
          <Axis vertical sweep={rack.sweep?.y ?? 0} onClick={() => setDialog("y")} />
          {children}
        </div>
      </div>
      {dialog === "help" ? (
        <Modal isOpen title="How angle sweeps work" onClose={close}
          footer={<Button variant="primary" onClick={close}>Got it</Button>}>
          <div className="space-y-3 text-sm text-fg-secondary">
            <p>The sweep is the full angle between the outer tubes. A 30° sweep across three rows puts each outer row 15° from vertical.</p>
            <SweepDiagram count={3} sweep={30} vertical />
            <p>The line above the grid controls columns from left to right. The line beside it controls rows from back to front, with the bottom closest to the audience.</p>
            <p>Both angles apply together in 3D. Set a sweep to 0° to keep that axis straight.</p>
          </div>
        </Modal>
      ) : dialog && <SweepEditor axis={dialog} rack={rack} onUpdate={onUpdate} onClose={close} />}
    </>
  );
}
