import { FiX } from "react-icons/fi";

import { cn } from "@/design";
import { newId } from "@/util/dmx";
import { MAX_SOURCES, PATTERNS, axisGroups, patternOf, sourcesOf } from "@/util/dmxSources";
import DecimalInput from "./DecimalInput";

const input = "h-8 max-sm:h-10 max-sm:text-base w-full min-w-0 rounded-sm bg-surface-inset border border-border px-2 text-sm text-fg-primary focus:border-accent";
const link = "text-xs font-medium text-accent hover:brightness-125 disabled:opacity-40";

/** How the parts lit by one channel group look in the 3D preview. `onChange`
 *  gets the mode's whole list, or undefined to work it out again. */
export default function PreviewParts({ group, type, mode, onChange }) {
  const sources = sourcesOf(type, mode);
  const key = group.type === "color" ? "color" : "level";
  const mine = sources.filter((s) => s[key] === group.id);
  const patch = (id, change) => onChange(sources.map((s) => (s.id === id ? { ...s, ...change } : s)));
  const add = () => onChange([...sources, {
    id: newId("s", sources.map((s) => s.id)), name: mine.length ? `${group.name} ${mine.length + 1}` : group.name,
    pattern: "beam", angle: patternOf("beam").angle, color: null, level: null, pan: null, tilt: null,
    ...mine[0] && { pattern: mine[0].pattern, angle: mine[0].angle, pan: mine[0].pan }, [key]: group.id,
  }]);

  return (
    <div className="flex flex-col gap-2 border-t border-border-subtle pt-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-fg-secondary">In the 3D preview</span>
        {mode.sources ? (
          <button type="button" className={link} title="Applies to every group on this light"
            onClick={() => onChange(undefined)}>Work it out again</button>
        ) : null}
      </div>
      {mine.map((s) => (
        <div key={s.id} className="grid grid-cols-2 gap-1.5 rounded-sm border border-border-subtle p-2 text-xs text-fg-muted">
          <label className="col-span-2">Part
            <span className="flex items-center gap-1.5">
              <input value={s.name} className={input} onChange={(e) => patch(s.id, { name: e.target.value })} />
              <button type="button" aria-label={`Remove ${s.name}`} className="shrink-0 text-fg-muted hover:text-danger-fg"
                onClick={() => onChange(sources.filter((x) => x.id !== s.id))}><FiX /></button>
            </span>
          </label>
          <label>Looks like
            <select value={s.pattern} className={cn(input, "cursor-pointer")}
              onChange={(e) => patch(s.id, { pattern: e.target.value, angle: patternOf(e.target.value).angle })}>
              {PATTERNS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </label>
          {s.pattern === "glow" ? <span /> : (
            <label>Beam angle °
              <DecimalInput min={0.1} max={170} value={s.angle} className={cn(input, "num")}
                onChange={(angle) => patch(s.id, { angle })} />
            </label>
          )}
          {s.pattern === "glow" ? null : [["pan", "Pans with"], ["tilt", "Tilts with"]].map(([axis, label]) => (
            <label key={axis}>{label}
              <select value={s[axis] ?? ""} className={cn(input, "cursor-pointer")}
                onChange={(e) => patch(s.id, { [axis]: e.target.value || null })}>
                <option value="">Nothing, it&apos;s fixed</option>
                {axisGroups(mode, axis).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
            </label>
          ))}
        </div>
      ))}
      <button type="button" className={cn(link, "self-start")} disabled={sources.length >= MAX_SOURCES} onClick={add}>
        + Add a part lit by this group
      </button>
    </div>
  );
}
