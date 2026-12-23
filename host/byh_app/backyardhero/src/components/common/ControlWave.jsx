import React from "react";

import { controlText } from "@/util/control";

const MIN_CYCLE_PX = 9;     // narrower than this, the edges only shimmer

/** Inside a control action's timeline block: a filled bar while its output is
 *  held on, or its square wave. Fast waves are drawn wider than they are. */
export default function ControlWave({ item, color, pxPerSec }) {
  const { mode, hz, duty } = item.control || {};
  const cycle = Math.max(MIN_CYCLE_PX, (Number(pxPerSec) || 0) / (Number(hz) || 1));
  const wave = mode === "intermittent"
    ? `repeating-linear-gradient(90deg, ${color} 0, ${color} ${(cycle * duty) / 100}px, transparent ${(cycle * duty) / 100}px, transparent ${cycle}px)`
    : `linear-gradient(${color}, ${color})`;
  return (
    <div className="pointer-events-none flex h-full overflow-hidden">
      <span className="flex w-4 shrink-0 items-center justify-center text-[8px] font-bold text-white" style={{ backgroundColor: color }}>
        <span style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}>CTRL</span>
      </span>
      <span className="relative min-w-0 flex-1">
        <span className="absolute inset-x-0 bottom-0 top-[35%] opacity-60" style={{ backgroundImage: wave }} aria-hidden />
        <span className="absolute inset-x-0 bottom-0 h-px" style={{ backgroundColor: color }} aria-hidden />
        <span className="absolute inset-y-0 left-1 flex items-center truncate font-mono text-[10px] text-white" style={{ textShadow: "0 0 3px #000, 0 1px 2px #000" }}>
          {controlText(item.control)}
        </span>
      </span>
    </div>
  );
}
