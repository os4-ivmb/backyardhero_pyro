import React from "react";

import { findGroup, groupLengthMs, mixColor } from "@/util/dmx";

/** Inside a look's timeline block: one strip per group with its fade, its hold
 *  and its trip home. Color strips use the real color, and a group that stays
 *  ends in an arrow because it has no end. */
export default function LookStrips({ look, fixture, seconds }) {
  const total = Math.max(1, seconds * 1000);
  return (
    <span className="flex h-full min-w-0 flex-1 flex-col gap-1 py-1" aria-hidden>
      {(look?.groups || []).map((g) => {
        const group = findGroup(fixture, g.group);
        const color = group?.type === "color" ? mixColor(g.value) : "#6b7280";
        const length = groupLengthMs(g);
        const at = (ms) => `${length ? (ms / length) * 100 : 0}%`;
        const back = g.then === "home" ? length - g.fadeMs : length;
        return (
          <span key={g.group} className="relative flex min-h-0 flex-1 items-center">
            <span
              className="absolute inset-y-0 left-0"
              style={{
                width: `${Math.min(100, (length / total) * 100)}%`,
                backgroundColor: color,
                clipPath: `polygon(0 100%, ${at(g.fadeMs)} 0, ${at(back)} 0, 100% ${g.then === "home" ? "100%" : "0"}, 100% 100%)`,
              }}
            />
            <span className="relative truncate pl-2 text-[10px] font-semibold text-white" style={{ textShadow: "0 1px 2px #000" }}>
              {group?.name || "Missing group"}{g.then === "stay" ? " · stays →" : ""}
            </span>
          </span>
        );
      })}
    </span>
  );
}
