"use client";

import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { aliases, BREAK_GROUPS } from "../../util/simulation/catalog.js";
import { descriptions, exampleName, exampleScene, extras, groups, variationFor } from "../../util/simulation/examples.js";
import { previewOffset } from "../../util/simulation/scene.js";
import { makeRenderer } from "./drawScene.js";
import css from "./EffectLegend.module.css";

const title = name => name[0].toUpperCase() + name.slice(1);

function Animation({ name }) {
  const canvas = useRef(null);
  const [paused, setPaused] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const cursor = useRef(null);
  useEffect(() => {
    const el = canvas.current;
    const scene = exampleScene(name);
    const event = scene.events[0];
    const period = Math.max(scene.duration + 0.23, 1.55);
    let draw, request;
    if (cursor.current?.name !== name) {
      cursor.current = { name, time: paused ? event.time + previewOffset(event) : Math.min(0.14, previewOffset(event)) };
    }
    function resize() {
      draw = makeRenderer(el, scene, { yaw: -0.08, pitch: 0.1, zoom: 1 }, false, 0, true);
      draw(cursor.current.time);
    }
    let last = performance.now();
    function frame(now) {
      cursor.current.time = (cursor.current.time + Math.max(0, Math.min(0.1, (now - last) / 1000))) % period;
      last = now;
      draw(cursor.current.time);
      request = requestAnimationFrame(frame);
    }
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    if (!paused) request = requestAnimationFrame(frame);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(request);
    };
  }, [name, paused]);
  return <div className={css.sky}>
    <canvas ref={canvas} aria-label={title(name) + " animation"} />
    <button type="button" onClick={() => setPaused(!paused)} aria-label={paused ? "Play example" : "Pause example"}>
      {paused ? "▶" : "Ⅱ"}
    </button>
  </div>;
}

function Browser({ id, trigger, initial, close, onChoose, breaksOnly, pin }) {
  const panel = useRef(null);
  const [name, setName] = useState(initial);
  const hover = useRef();
  useEffect(() => () => clearTimeout(hover.current), []);
  const [query, setQuery] = useState("");
  const results = useMemo(() => {
    const search = query.trim().toLowerCase().replace(/[-_]/g, " ").replace(/[’']/g, "");
    return Object.entries(breaksOnly ? BREAK_GROUPS : groups).map(([group, entries]) =>
      [group, entries.filter(value => [group, value, ...(aliases[value] || []), ...(group === "Ground" ? ["fountain"] : [])]
        .some(term => term.toLowerCase().includes(search)))]);
  }, [query, breaksOnly]);
  const choices = results.flatMap(([, entries]) => entries);
  const active = choices.includes(name) ? name : choices[0];

  useLayoutEffect(() => {
    const el = panel.current;
    function position() {
      const rect = trigger.current.getBoundingClientRect();
      const gap = 8;
      const below = rect.bottom + gap;
      const above = rect.top - gap - el.offsetHeight;
      const top = below + el.offsetHeight <= window.innerHeight - gap ? below : above >= gap ? above :
        (window.innerHeight - el.offsetHeight) / 2;
      el.style.left = Math.max(gap, Math.min(rect.left, window.innerWidth - gap - el.offsetWidth)) + "px";
      el.style.top = Math.max(gap, top) + "px";
    }
    position();
    const selected = el.querySelector('[aria-pressed="true"]');
    if (selected && selected.offsetTop > selected.parentElement.clientHeight - 40) {
      selected.parentElement.scrollTop = selected.offsetTop - 40;
    }
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [trigger]);

  const move = e => {
    if (e.key === "Enter" && e.target.tagName === "INPUT") e.preventDefault();
    if (!choices.length || !["ArrowDown", "ArrowUp"].includes(e.key)) return;
    e.preventDefault();
    const next = (choices.indexOf(active) + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length;
    const row = panel.current.querySelectorAll("[data-option]")[next];
    setName(choices[next]);
    row.scrollIntoView({ block: "nearest" });
    if (e.target.tagName !== "INPUT") row.focus({ preventScroll: true });
  };

  return <div ref={panel} id={id} role="dialog" aria-label="Effect legend" className={css.panel}
    onPointerDown={pin} onFocus={pin} onKeyDown={move}>
    <div className={css.header}>
      <input type="search" value={query} placeholder="Find an effect or alias" aria-label="Search effects"
        onChange={e => setQuery(e.target.value)} />
      <button type="button" aria-label="Close legend" onClick={close}>×</button>
    </div>
    <div className={css.body}>
      <div className={css.list}>
        {results.map(([group, entries]) => entries.length > 0 && <React.Fragment key={group}>
          <div className={css.group}>{group}</div>
          {entries.map(value => <button key={value} data-option type="button" tabIndex={value === active ? 0 : -1}
            aria-pressed={value === active} onPointerEnter={e => {
              // Pass over other rows on the way to Use without selecting them.
              if (e.pointerType === "mouse") hover.current = setTimeout(() => setName(value), 100);
            }} onPointerLeave={() => clearTimeout(hover.current)}
            onFocus={() => setName(value)} onClick={() => setName(value)}>{title(value)}</button>)}
        </React.Fragment>)}
      </div>
      {active ? <div className={css.detail}>
        <Animation name={active} />
        <div aria-live="polite">
          <strong>{title(active)}</strong>
          <p>{descriptions[active]}</p>
        </div>
        {onChoose && <button className={css.choose} type="button"
          onClick={() => {
            if (Object.hasOwn(extras, active)) onChoose("comet", variationFor(active));
            else onChoose(active);
            close();
          }}>Use {active}</button>}
      </div> : <p>No matching effects</p>}
    </div>
  </div>;
}

// Keep the panel inside its owning dialog, including when showModal() has
// made the rest of the page inert. Hover is temporary, click or tap pins it.
/**
 * @typedef {{ style: string, fountainType?: string, scrambler?: boolean, tailEffect?: string }} LegendEffect
 * @param {{ effect?: LegendEffect | (() => LegendEffect | undefined),
 *   onChoose?: (name: string, variation?: { scrambler: boolean, tailEffect: string }) => void,
 *   breaksOnly?: boolean, label?: string }} props
 */
export default function EffectLegend({ effect, onChoose = undefined, breaksOnly = false, label = "Effect legend" }) {
  const id = useId();
  const trigger = useRef(null);
  const root = useRef(null);
  const timer = useRef();
  const [mode, setMode] = useState("");
  const initial = () => exampleName(typeof effect === "function" ? effect() : effect);
  const pin = () => { clearTimeout(timer.current); setMode("pinned"); };
  const close = () => {
    clearTimeout(timer.current);
    trigger.current?.focus({ preventScroll: true });
    setMode("");
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!mode) return;
    const dismiss = e => { if (!root.current?.contains(e.target)) setMode(""); };
    const escape = e => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    window.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
      window.removeEventListener("keydown", escape, true);
    };
  }, [mode]);
  return <div ref={root} className={css.root} onPointerEnter={e => {
    clearTimeout(timer.current);
    if (!mode && e.pointerType === "mouse") timer.current = setTimeout(() => setMode("hover"), 180);
  }} onPointerLeave={() => {
    clearTimeout(timer.current);
    if (mode === "hover") timer.current = setTimeout(() => setMode(""), 200);
  }} onKeyDown={e => e.stopPropagation()}>
    <button className={css.trigger} type="button" ref={trigger} aria-haspopup="dialog" aria-expanded={!!mode}
      aria-controls={mode ? id : undefined} onClick={() => mode === "pinned" ? close() : pin()}>
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <circle cx="10" cy="10" r="8" /><path d="M7.6 7.9a2.5 2.5 0 1 1 3.9 2.1Q10 11 10 12.2M10 14v1.4" />
      </svg>
      {label}
    </button>
    {mode && <Browser id={id} trigger={trigger} initial={initial} close={close} pin={pin}
      onChoose={onChoose} breaksOnly={breaksOnly} />}
  </div>;
}
