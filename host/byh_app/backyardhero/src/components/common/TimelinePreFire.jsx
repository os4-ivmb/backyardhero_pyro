import { FiZap } from "react-icons/fi";

const delays = {
  extra: { label: "Additional", color: "#c4a2ff" },
  fuse: { label: "Fuse", color: "#ffbc56" },
  lift: { label: "Lift", color: "#59dcf5" },
  unknown: { label: "Unspecified", color: "#b0bac9" },
};

const duration = (seconds) => `${Number(seconds.toFixed(3))}s`;

function DelayKey({ kind }) {
  const { label, color } = delays[kind];
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="h-2 w-2 rounded-xs" style={{ backgroundColor: color }} />
      {label}
    </span>
  );
}

export function PreFireLegend({ hasUnknown }) {
  return (
    <div className="flex items-center gap-3 text-xs text-fg-secondary whitespace-nowrap">
      <span className="inline-flex items-center gap-1 text-fg-primary"><FiZap aria-hidden />Fire</span>
      {Object.keys(delays).map(kind =>
        (kind !== "unknown" || hasUnknown) && <DelayKey key={kind} kind={kind} />
      )}
    </div>
  );
}

export function PreFireDetails({ timing, fireClock, early }) {
  return (
    <div className="mt-1 border-t border-border-subtle pt-1">
      <div className="flex items-center justify-between gap-3">
        <span className={early ? "text-warn" : "text-fg-primary"}>
          <FiZap className="inline mr-1" aria-hidden />
          {early ? "Before show start" : "Fires"} <span className="font-mono">{fireClock}</span>
        </span>
        {timing.parts.length > 1 && <span className="font-mono">{duration(timing.delay)} total</span>}
      </div>
      {timing.parts.map(({ kind, seconds }) => (
        <div key={kind} className="flex items-center justify-between gap-3 text-fg-secondary">
          <DelayKey kind={kind} />
          <span className="font-mono">{duration(seconds)}</span>
        </div>
      ))}
    </div>
  );
}

// The parent spans the exact saved delay. Let even subpixel parts share
// that space proportionally, with the full breakdown available on hover.
export function PreFireStrip({ timing, pxPerSec, early }) {
  return (
    <>
      <div className="absolute inset-x-0 inset-y-1 flex overflow-hidden">
        {timing.parts.map(({ kind, seconds }) => {
          const { label, color } = delays[kind];
          const text = `${label} ${duration(seconds)}`;
          return (
            <span
              key={kind}
              className="flex min-w-0 items-center justify-center overflow-hidden whitespace-nowrap border-y text-[10px] font-medium"
              style={{
                width: `${100 * seconds / timing.delay}%`,
                color,
                borderColor: color + "99",
                backgroundColor: color + "24",
                backgroundImage: `repeating-linear-gradient(-45deg, ${color}24 0 2px, transparent 2px 6px)`,
              }}
            >
              {seconds * pxPerSec >= text.length * 6 + 8 ? text : <span className="sr-only">{text}</span>}
            </span>
          );
        })}
      </div>
      {!early && (
        <span className="absolute left-0 inset-y-0 w-[2px] bg-white">
          <span className="absolute top-0 left-1/2 -translate-x-1/2 border-x-4 border-t-[5px] border-x-transparent border-t-white" />
        </span>
      )}
    </>
  );
}
