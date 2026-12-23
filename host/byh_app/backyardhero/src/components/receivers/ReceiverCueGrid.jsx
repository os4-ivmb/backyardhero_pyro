import { useState } from "react";
import { MdClose } from "react-icons/md";
import { cn } from "@/design/cn";
import { IconButton } from "@/design/IconButton";
import { controlLed, controlStateText } from "@/util/control";
import { useControlCueStates } from "@/util/controlCues";
import { CUES_PER_PAGE, cueHasContinuity, cueModules } from "@/util/receiverCues";

function cueColors(active, assigned, mobile) {
  if (mobile) {
    return cn(
      active === null
        ? "bg-surface-1 border-border-subtle text-fg-muted"
        : active
          ? "bg-ok-bg border-ok/60 text-ok-fg"
          : "bg-danger-bg/70 border-danger/40 text-danger-fg",
      assigned && "ring-2 ring-inset ring-accent/70",
    );
  }
  return cn(
    "text-black",
    active ? "bg-green-400" : "bg-red-200",
    assigned ? "border-2 border-purple-800" : "border-gray-500",
  );
}

export default function ReceiverCueGrid({ cues, continuity, itemsByTarget, zone, mobile = false }) {
  const controls = useControlCueStates(zone);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(null);
  if (!cues?.length) return null;

  const pageCount = Math.ceil(cues.length / CUES_PER_PAGE);
  const currentPage = Math.min(page, pageCount - 1);
  const modules = cueModules(cues, currentPage);
  const compact = modules.length > 2;
  const selectedItem = selected != null && itemsByTarget?.[selected];

  function renderCue({ target, index }) {
    const item = itemsByTarget?.[target];
    const active = cueHasContinuity(continuity, index);
    const control = controls[target];
    const label = control ? `Cue ${target} · ${controlStateText(control, active)}` : item ? `Cue ${target} · ${item.name || "assigned"}` : `Cue ${target}`;
    const number = compact && String(target).length > 2
      ? <span className="scale-x-[0.7]">{target}</span>
      : target;
    const className = cn(
      "num relative flex min-w-0 items-center justify-center rounded-sm border font-medium",
      "hover:z-10 hover:brightness-110 hover:outline hover:outline-1 hover:outline-white",
      "focus-visible:z-10 aria-expanded:outline aria-expanded:outline-1 aria-expanded:outline-white",
      "motion-safe:transition-transform motion-safe:hover:scale-110",
      compact ? "h-6 text-[10px]" : "h-8 text-xs",
      control ? "border-transparent text-white" : cueColors(active, !!item, mobile),
    );
    const style = control ? { backgroundColor: controlLed(control, active) } : undefined;

    if (!item) {
      return <span key={index} title={label} aria-label={control ? label : undefined} className={className} style={style}>{number}</span>;
    }
    return (
      <button
        key={index}
        type="button"
        className={className}
        style={style}
        title={label}
        aria-label={label}
        aria-expanded={selected === target}
        onClick={() => setSelected(selected === target ? null : target)}
      >
        {number}
      </button>
    );
  }

  return (
    <div
      className="relative"
      onKeyDown={(e) => { if (e.key === "Escape") setSelected(null); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setSelected(null); }}
    >
      {pageCount > 1 && (
        <div className="mb-3 flex flex-wrap gap-1" role="group" aria-label="Cue ranges">
          {Array.from({ length: pageCount }, (_, i) => (
            <button
              key={i}
              type="button"
              className="rounded-sm px-2 py-1 text-xs text-gray-300 hover:bg-gray-600 aria-pressed:bg-gray-900 aria-pressed:text-white aria-pressed:ring-1 aria-pressed:ring-gray-400"
              aria-pressed={currentPage === i}
              onClick={() => { setSelected(null); setPage(i); }}
            >
              {cues[i * CUES_PER_PAGE]}–{cues[Math.min((i + 1) * CUES_PER_PAGE, cues.length) - 1]}
            </button>
          ))}
        </div>
      )}
      <div className={cn("grid items-end gap-y-3", compact ? "grid-cols-3 gap-x-3" : "grid-cols-2 gap-x-5")}>
        {modules.map((rows, i) => (
          <div key={i} className="relative grid gap-1">
            {i % 3 !== 0 && (
              <span
                aria-hidden="true"
                className={cn("absolute -inset-y-1 w-0.5 rounded-full bg-gray-400/80", compact ? "-left-[7px]" : "-left-[11px]")}
              />
            )}
            {rows.map((row, j) => (
              <div key={j} className="grid grid-cols-4 gap-0.5">
                {row.map(renderCue)}
              </div>
            ))}
          </div>
        ))}
      </div>
      {selectedItem && (
        <div className="absolute inset-x-0 bottom-full z-20 mb-2 flex items-center gap-2 rounded-md border border-gray-500 bg-gray-700 p-2 text-white shadow-lg">
          {selectedItem.image && (
            <img src={selectedItem.image} alt={selectedItem.name} className="h-16 w-16 shrink-0 rounded-sm object-cover" />
          )}
          <div className="min-w-0 flex-1" aria-live="polite">
            <div className="text-xs text-gray-300">Cue {selected}</div>
            <h4 className="text-sm font-semibold [overflow-wrap:anywhere]">{selectedItem.name}</h4>
          </div>
          <IconButton size="sm" label="Close" onClick={() => setSelected(null)}>
            <MdClose className="h-5 w-5" />
          </IconButton>
        </div>
      )}
    </div>
  );
}
