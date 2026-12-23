import React, { useState } from "react";

import { cn } from "@/design";
import { CONTROL_LED } from "@/util/control";
import { allOff, useControlOn } from "@/util/controlCues";

/** A strip above the status bar while any control cue is on, wherever it was
 *  turned on from, with one button to turn them all off. */
export default function ControlOnBar({ compact = false }) {
  const on = useControlOn();
  const [error, setError] = useState(null);
  if (!on) return null;
  return (
    <div
      role="status"
      className={cn(
        "flex items-center gap-2 border-b border-pink-500/60 bg-pink-950 text-pink-100",
        compact ? "min-h-9 px-2 text-2xs" : "min-h-9 px-3 text-xs",
      )}
    >
      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: CONTROL_LED.on }} aria-hidden />
      <span className="min-w-0 truncate font-semibold">{error || "Control cues are on"}</span>
      <button
        type="button"
        onClick={async () => setError(await allOff())}
        className="ml-auto inline-flex h-7 shrink-0 items-center rounded-sm border border-pink-400/70 px-3 font-medium hover:bg-pink-500/20"
      >
        All control cues off
      </button>
    </div>
  );
}
