import React, { useEffect, useRef, useState } from "react";
import { FiMaximize, FiMinimize, FiMinus, FiPause, FiPlay, FiPlus, FiRefreshCcw, FiRotateCcw } from "react-icons/fi";
import { makeRenderer } from "./drawScene";

const home = { yaw: -0.16, pitch: 0.17, zoom: 1 };
const clock = (sec) => {
  const ticks = Math.max(0, Math.round(sec * 10));
  return Math.floor(ticks / 600) + ":" + ((ticks % 600) / 10).toFixed(1).padStart(4, "0");
};

function Tool({ label, children, ...props }) {
  return (
    <button type="button" title={label} aria-label={label}
      className="inline-flex h-7 w-7 items-center justify-center rounded-sm text-white/90 hover:bg-white/15 disabled:opacity-40"
      {...props}>
      {children}
    </button>
  );
}

export default function Preview({ scene, time, playing, duration, onPlay, onSeek, single = false, height }) {
  const wrapper = useRef(null);
  const canvas = useRef(null);
  const [view, setView] = useState(home);
  const [expanded, setExpanded] = useState(false);
  const drag = useRef(null);
  const frame = useRef(null);
  const cursor = useRef({ time, stamp: 0 });

  // Interpolate between the editor's throttled audio samples. The host
  // cursor is authoritative, including seeks, pauses and audio stalls.
  useEffect(() => {
    cursor.current = { time, stamp: performance.now() };
    if (!playing) frame.current?.(time);
  }, [time, playing]);

  useEffect(() => {
    const resize = () => {
      frame.current = makeRenderer(canvas.current, scene, view, !single);
      frame.current(cursor.current.time);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas.current);
    resize();
    return () => {
      observer.disconnect();
      frame.current = null;
    };
  }, [scene, view, single]);

  useEffect(() => {
    if (!playing) return;
    let id;
    const tick = (now) => {
      const { time, stamp } = cursor.current;
      frame.current?.(time + Math.min(0.12, Math.max(0, (now - stamp) / 1000)));
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [playing]);

  useEffect(() => {
    const change = () => setExpanded(document.fullscreenElement === wrapper.current);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);
  const zoom = (factor) => setView((v) => ({ ...v, zoom: Math.min(5, Math.max(0.5, v.zoom * factor)) }));

  return (
    <div ref={wrapper} className="relative w-full overflow-hidden rounded-md bg-[#030614] text-white border border-border-subtle flex flex-col"
      style={{ height: expanded ? "100%" : height }}>
      <div className="relative flex-1 min-h-0">
        <canvas ref={canvas} className="block w-full h-full touch-none cursor-grab active:cursor-grabbing"
          aria-label="3D simulation. Drag to orbit."
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, ...view };
          }}
          onLostPointerCapture={() => { drag.current = null; }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (d) setView({
              yaw: d.yaw - (e.clientX - d.x) * 0.009,
              pitch: Math.max(0.01, Math.min(1.4, d.pitch + (e.clientY - d.y) * 0.008)),
              zoom: d.zoom,
            });
          }}
        />
        {!single && (
          <div className="absolute top-2 left-3 text-[11px] text-white/70 max-w-[55%]">
            <span className="uppercase tracking-widest">3D preview</span>
            {!!scene.missing && (
              <span className="ml-2 text-amber-200" title="Set positions in Show Layout">
                {scene.missing} unmapped · estimated
              </span>
            )}
          </div>
        )}
        <div className="absolute right-2 top-1 flex items-center bg-black/20 rounded">
          <Tool label="Zoom out" onClick={() => zoom(0.8)}><FiMinus /></Tool>
          <Tool label="Zoom in" onClick={() => zoom(1.25)}><FiPlus /></Tool>
          <Tool label="Reset view" onClick={() => setView(home)}><FiRefreshCcw /></Tool>
          {typeof document !== "undefined" && document.fullscreenEnabled && (
            <Tool label={expanded ? "Exit full screen" : "Full screen"} onClick={() => {
              if (expanded) document.exitFullscreen();
              else wrapper.current.requestFullscreen().catch(() => {});
            }}>{expanded ? <FiMinimize /> : <FiMaximize />}</Tool>
          )}
        </div>
        {!scene.events.length && (
          <p className="absolute inset-0 flex items-center justify-center text-sm text-white/70 pointer-events-none">Add a cue to preview the show</p>
        )}
      </div>
      <div className="flex gap-2 items-center h-10 shrink-0 border-t border-white/10 px-2 bg-white/5">
        <Tool label={playing ? "Pause 3D preview" : "Play 3D preview"} onClick={() => onPlay(!playing)} disabled={!duration}>
          {playing ? <FiPause /> : <FiPlay />}
        </Tool>
        <Tool label="Rewind preview" onClick={() => onSeek(0)}><FiRotateCcw /></Tool>
        <span className="text-xs tabular-nums">{clock(time)}</span>
        <input aria-label="Preview time" type="range" min="0" max={duration} step="0.01"
          className="min-w-0 flex-1 h-1 accent-sky-400 cursor-pointer" value={Math.min(duration, time)}
          onChange={(e) => onSeek(Number(e.target.value))} />
        <span className="text-xs tabular-nums text-white/70">{clock(duration)}</span>
        {!single && <span className="hidden sm:block text-[11px] text-white/60 px-1">Drag to orbit</span>}
      </div>
    </div>
  );
}
