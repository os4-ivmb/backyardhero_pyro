import React, { useEffect, useMemo, useRef, useState } from "react";
import { controlText, cueNumber, isControlItem } from "@/util/control";
import { fixtureIndex, isDmxItem, lightOf } from "@/util/dmx";

// "Currently Firing" tiles, shared by the desktop ShowDetails drawer and the
// mobile console's details card. One tile per cue whose timeline bar spans
// the time cursor: name on top, receiver/cue bottom-left, time remaining
// bottom-right.

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// Zero-length cues (single-shot items) would otherwise flash for one frame;
// keep them on screen briefly so the operator can see them go.
const MIN_TILE_SECONDS = 1;

function fmtRemaining(sec) {
  const s = Math.max(0, sec);
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

export default function CurrentlyFiring({ show, timeCursor }) {
  const receiverLabels = useMemo(() => {
    const out = {};
    for (const entry of show?.showReceivers || []) {
      if (entry?.id && entry.label) out[entry.id] = entry.label;
    }
    return out;
  }, [show?.showReceivers]);

  const lights = useMemo(() => fixtureIndex(show?.showReceivers), [show?.showReceivers]);

  const t = num(timeCursor);
  const firing = (show?.items || [])
    .filter((item) => {
      const start = num(item.startTime);
      const end = start + Math.max(num(item.duration), MIN_TILE_SECONDS);
      return start <= t && t < end;
    })
    .sort((a, b) => num(a.startTime) - num(b.startTime));

  if (!firing.length) return <p className="text-fg-muted">Nothing firing right now.</p>;

  return (
    <div className="grid gap-2 grid-cols-[repeat(auto-fill,minmax(150px,1fr))]">
      {firing.map((item, i) => {
        const remaining = num(item.startTime) + num(item.duration) - t;
        const receiver = item.zone ? receiverLabels[item.zone] || item.zone : null;
        return (
          <div
            key={item.id ?? `${item.zone}:${cueNumber(item)}:${item.startTime}:${i}`}
            className={`flex flex-col justify-between gap-2 rounded-md border bg-surface-2 px-3 py-2 min-h-[64px] ${isControlItem(item) ? "border-purple-500/70" : "border-border-subtle"}`}
          >
            <span className="font-medium text-fg-primary truncate" title={item.name}>
              {item.name || "Unnamed item"}
            </span>
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="text-fg-secondary truncate">
                {isDmxItem(item) ? `${receiver} · ${lightOf(item, lights)?.name || "Missing light"}`
                  : receiver ? `${receiver} · Cue ${cueNumber(item) ?? "?"}${isControlItem(item) ? ` · ${controlText(item.control)}` : ""}` : "No cue"}
              </span>
              <span className="num tabular-nums text-fg-primary shrink-0">
                {fmtRemaining(remaining)}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// The daemon publishes fw_cursor on change, not every frame. While the show
// runs, advance a local copy by wall-clock time between updates (re-anchored
// on each new value) so the countdowns tick smoothly instead of stepping.
// Extrapolation is capped so a stalled daemon doesn't run the clock away.
const MAX_EXTRAPOLATE_SECONDS = 2;

export function useLiveCursor(fwCursor, running) {
  const [cursor, setCursor] = useState(() => num(fwCursor));
  const anchorRef = useRef({ value: num(fwCursor), at: 0 });

  useEffect(() => {
    anchorRef.current = { value: num(fwCursor), at: performance.now() };
    setCursor(num(fwCursor));
  }, [fwCursor]);

  useEffect(() => {
    if (!running) return undefined;
    anchorRef.current = { ...anchorRef.current, at: performance.now() };
    let raf;
    const tick = () => {
      const { value, at } = anchorRef.current;
      const ahead = Math.min((performance.now() - at) / 1000, MAX_EXTRAPOLATE_SECONDS);
      setCursor(value + ahead);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [running]);

  return cursor;
}
