import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  FiCheck, FiMaximize, FiMaximize2, FiMinimize, FiMinus, FiPause, FiPlay,
  FiPlus, FiRefreshCcw, FiRotateCcw, FiUsers, FiX,
} from "react-icons/fi";
import EffectLegend from "./EffectLegend";
import { effectAtCursor } from "@/util/simulation/examples";
import usePersistentState from "@/utils/usePersistentState";
import { makeRenderer } from "./drawScene";

const home = { yaw: -0.16, pitch: 0.17, zoom: 1 };
// From the audience's spot. Yaw and pitch are offsets from its default aim.
const seat = { eye: true, yaw: 0, pitch: 0, zoom: 1 };
const clock = (sec) => {
  const ticks = Math.max(0, Math.round(sec * 10));
  return Math.floor(ticks / 600) + ":" + ((ticks % 600) / 10).toFixed(1).padStart(4, "0");
};

function Tool({ label, caption, children, ...props }) {
  return (
    <button type="button" title={label} aria-label={label}
      className="inline-flex h-7 min-w-7 items-center justify-center gap-1.5 rounded-sm text-white/90 enabled:hover:bg-white/15 disabled:opacity-40"
      {...props}>
      {children}
      {caption && <span className="pr-2 text-xs [@container(max-width:680px)]:hidden">{caption}</span>}
    </button>
  );
}

export default function Preview({
  scene, time, playing, duration, onPlay, onSeek, single = false, height,
  audienceAngle, onAudienceAngleChange,
}) {
  const wrapper = useRef(null);
  const canvas = useRef(null);
  // A spot placed on the map sets the direction. The saved angle covers
  // shows without one.
  const { audience } = scene;
  const audienceYaw = audience?.yaw ?? audienceAngle?.yaw;
  const audiencePitch = audienceAngle?.pitch ?? home.pitch;
  const hasDirection = audienceYaw != null;
  const overview = useMemo(() => audienceYaw == null ? home :
    { yaw: audienceYaw, pitch: audiencePitch, zoom: 1 }, [audienceYaw, audiencePitch]);
  const [manualView, setManualView] = useState(null);
  // Remembered so that trying another spot on the map returns to this view.
  const [fromAudience, setFromAudience] = usePersistentState("byh.simulation.fromAudience", false);
  const seated = !!audience && fromAudience;
  const view = manualView && !!manualView.eye === seated ? manualView : seated ? seat : overview;
  const atAudience = view.yaw === audienceYaw && view.pitch === audiencePitch;
  const hasLights = !!scene.lights?.length;
  // Beams only show in the air when there is something for them to catch.
  const [haze, setHaze] = usePersistentState("byh.simulation.haze", 0.5);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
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
    const element = canvas.current;
    if (!element) return;
    const resize = () => {
      // Closing the editor can detach the canvas before passive cleanup
      // disconnects the last queued ResizeObserver notification.
      if (canvas.current !== element) return;
      frame.current = makeRenderer(element, scene, view, !single, audienceYaw, false, haze);
      frame.current(cursor.current.time);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => {
      observer.disconnect();
      frame.current = null;
    };
  }, [scene, view, single, audienceYaw, haze]);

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
  const zoom = (factor) => setManualView({
    ...view, zoom: Math.min(5, Math.max(view.fit ? 0.01 : 0.5, view.zoom * factor)),
  });
  const changeAudience = async (angle) => {
    setSaving(true);
    setError("");
    try {
      await onAudienceAngleChange(angle);
      if (!angle) setManualView(null);
    } catch (err) {
      setError(err.message || "Could not save audience angle. Try again.");
    } finally {
      setSaving(false);
    }
  };
  const dragHint = seated ? "Drag to look around" : "Drag to orbit";
  const angleLabel = audienceAngle ? "Update audience angle" : "Set audience angle";

  return (
    <div ref={wrapper} className="relative w-full overflow-hidden rounded-md bg-[#030614] text-white border border-border-subtle flex flex-col"
      style={{ height: expanded ? "100%" : height }}>
      <div className="relative flex-1 min-h-0 [container-type:inline-size]">
        <canvas ref={canvas} className="block w-full h-full touch-none cursor-grab active:cursor-grabbing"
          aria-label={"3D simulation. " + dragHint + "."}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, view };
          }}
          onLostPointerCapture={() => { drag.current = null; }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d) return;
            if (d.view.eye) setManualView({
              ...d.view,
              yaw: d.view.yaw + (e.clientX - d.x) * 0.0026 / d.view.zoom,
              pitch: Math.max(-1.4, Math.min(1.4, d.view.pitch + (e.clientY - d.y) * 0.0026 / d.view.zoom)),
            });
            else setManualView({
              ...d.view,
              yaw: d.view.yaw - (e.clientX - d.x) * 0.009,
              pitch: Math.max(0.01, Math.min(1.4, d.view.pitch + (e.clientY - d.y) * 0.008)),
            });
          }}
        />
        {!single && (
          <div className="absolute top-2 left-3 text-[11px] text-white/70 max-w-[calc(100%-230px)]">
            <span className="uppercase tracking-widest">3D preview</span>
            {!!scene.missing && (
              <span className="ml-2 text-amber-200 [@container(max-width:465px)]:block [@container(max-width:465px)]:ml-0" title="Set positions in Show Layout">
                {scene.missing} unmapped · estimated
              </span>
            )}
            {scene.missingRack && (
              <span className="block text-amber-200">Unavailable racks use a 0° sweep</span>
            )}
          </div>
        )}
        <div className="absolute right-2 top-1 flex items-center bg-black/20 rounded">
          {!single && (
            <>
              {audience ? (
                <button type="button" aria-pressed={seated}
                  title={seated ? "Return to the overview" : "See the show from the audience's spot on Show Layout"}
                  onClick={() => { setManualView(null); setFromAudience(!seated); }}
                  className={"mr-1 inline-flex h-7 items-center gap-1.5 rounded-sm px-2 text-xs " +
                    (seated ? "bg-sky-400/25 text-sky-200" : "text-white/90 hover:bg-white/15")}>
                  <FiUsers aria-hidden />
                  <span className="[@container(max-width:465px)]:sr-only">Audience view</span>
                </button>
              ) : atAudience ? (
                <span className="inline-flex items-center gap-1.5 px-1.5 text-sky-300" title="Audience angle set">
                  <FiCheck aria-hidden />
                  <span className="text-xs [@container(max-width:680px)]:sr-only">Audience angle set</span>
                </span>
              ) : (
                <Tool label={angleLabel} caption={saving ? "Saving…" : angleLabel}
                  title="Use this angle for the show and face fans toward the audience"
                  disabled={saving} onClick={() => changeAudience({ yaw: view.yaw, pitch: view.pitch })}>
                  <FiUsers />
                </Tool>
              )}
              {audienceAngle && !audience && (
                <Tool label="Clear audience angle" disabled={saving} onClick={() => changeAudience(null)}><FiX /></Tool>
              )}
              <Tool label="Fit to window" caption="Fit to window"
                title={hasDirection ? "Fit all receivers from the audience's direction" : "Set an audience angle first"}
                disabled={!hasDirection || !scene.pins.length || saving}
                onClick={() => { setFromAudience(false); setManualView({ ...overview, fit: true }); }}>
                <FiMaximize2 />
              </Tool>
              <span className="mx-1 h-4 w-px bg-white/20" />
            </>
          )}
          <Tool label="Zoom out" onClick={() => zoom(0.8)}><FiMinus /></Tool>
          <Tool label="Zoom in" onClick={() => zoom(1.25)}><FiPlus /></Tool>
          <Tool label="Reset view" title={hasDirection && !seated ? "Reset view to full height from the audience's direction" : "Reset view"}
            onClick={() => setManualView(null)}><FiRefreshCcw /></Tool>
          {typeof document !== "undefined" && document.fullscreenEnabled && (
            <Tool label={expanded ? "Exit full screen" : "Full screen"} onClick={() => {
              if (expanded) document.exitFullscreen();
              else wrapper.current.requestFullscreen().catch(() => {});
            }}>{expanded ? <FiMinimize /> : <FiMaximize />}</Tool>
          )}
        </div>
        {error && <p role="alert" className="absolute right-2 top-9 rounded bg-black/80 px-2 py-1 text-xs text-amber-200">{error}</p>}
        {!scene.events.length && !hasLights && (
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
        {hasLights && (
          <label className="flex shrink-0 items-center gap-1.5 text-xs text-white/70 [@container(max-width:465px)]:hidden"
            title="Haze or smoke in the air. Beams can't be seen without it.">
            Haze
            <input type="range" min="0" max="1" step="0.05" value={haze} aria-label="Haze in the air"
              className="h-1 w-16 cursor-pointer accent-sky-400" onChange={(e) => setHaze(Number(e.target.value))} />
          </label>
        )}
        {!single && <EffectLegend effect={() => effectAtCursor(scene, time)} />}
        {!single && <span className="hidden sm:block text-[11px] text-white/60 px-1">{dragHint}</span>}
      </div>
    </div>
  );
}
