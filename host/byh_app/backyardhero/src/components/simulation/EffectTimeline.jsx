import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiClipboard, FiCopy, FiEye, FiPlus, FiTrash2 } from "react-icons/fi";
import { Button, cn, inputClass } from "@/design";
import { asyncAlert, asyncConfirm } from "@/components/common/AsyncPrompt";
import { segmentLabel } from "@/util/segments";
import {
  MAX_TIMELINE_SECONDS, TAIL_EFFECTS, defaultHeight, firePeriod, isBreak, pasteTimeline,
  deleteTimelineEffects, sectionChunks, sectionTimeline, sectionsSettled, validateEntry, validateEffect, withEffect,
} from "@/util/simulation/effects";
import { previewOffset, timelineEntries } from "@/util/simulation/scene";
import { itemScene } from "@/util/simulation/itemScene";
import { sectionsFrom3d } from "@/util/simulation/sections";
import { videoReference } from "@/util/simulation/video";
import { Preview } from "./Simulation";
import VideoComparison from "./VideoComparison";
import { VideoWaveform } from "./VideoWaveform";
import EffectDialog from "./EffectDialog";
import EffectLegend from "./EffectLegend";
import { effectAtCursor } from "@/util/simulation/examples";

const round = n => Math.round(n * 1000) / 1000;
const pct = n => n + "%";
const nameFor = entry => {
  const multi = entry.multiFire;
  const style = entry.fountainType || entry.style;
  let name = entry.scrambler ? "Scrambler comet" : style[0].toUpperCase() + style.slice(1);
  if (entry.endBreak) name += " + " + entry.endBreak.style;
  if (!multi) return name;
  const sweep = firePeriod(entry) > 0 && multi.startAngle !== multi.endAngle;
  return name + " ×" + multi.count + (sweep ? (multi.direction === "rtl" ? " ←" : " →") : "");
};

const chunkName = c => "#" + (c.index + 1) + " · " + segmentLabel(c.segment, c.index);

function TimelineMenu({ menu, entries, clipboard, onCopy, onPaste, onDelete, onClose }) {
  const panel = useRef(null);
  const { x, y, index, chunk, at } = menu;
  useLayoutEffect(() => {
    const el = panel.current;
    el.style.left = Math.max(8, Math.min(x, window.innerWidth - el.offsetWidth - 8)) + "px";
    el.style.top = Math.max(8, Math.min(y, window.innerHeight - el.offsetHeight - 8)) + "px";
    el.querySelector("button")?.focus({ preventScroll: true });
    const outside = e => { if (!el.contains(e.target)) onClose(); };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("focusin", outside, true);
    window.addEventListener("scroll", onClose, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("focusin", outside, true);
      window.removeEventListener("scroll", onClose, true);
      window.removeEventListener("resize", onClose);
    };
  }, [x, y, onClose]);
  const itemClass = "w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-surface-3 focus-visible:bg-surface-3";
  return createPortal(
    <div ref={panel} role="group" aria-label="Timeline actions" onContextMenu={e => e.preventDefault()}
      className="fixed z-[200] w-60 max-w-[95vw] rounded-md border border-border bg-surface-2 py-1 shadow-e3 text-sm text-fg-primary">
      {index != null && <button type="button" className={itemClass} onClick={() => onCopy({ start: index, end: index })}>
        <FiCopy /> Copy effect
        <span className="ml-auto truncate text-xs text-fg-muted">{nameFor(entries[index])}</span>
      </button>}
      {chunk && <button type="button" className={itemClass} onClick={() => onCopy(chunk)}>
        <FiCopy className="shrink-0" /> <span className="shrink-0">Copy section</span>
        <span className="ml-auto truncate text-xs text-fg-muted">{chunkName(chunk)}</span>
      </button>}
      {clipboard && at != null && <button type="button" className={itemClass} onClick={() => onPaste(at)}>
        <FiClipboard /> Paste here <span className="ml-auto text-xs text-fg-muted">{round(at)}s</span>
      </button>}
      {(index != null || chunk) && <div className="my-1 border-t border-border-subtle" />}
      {index != null && <button type="button" className={cn(itemClass, "text-danger-fg")}
        onClick={() => onDelete({ start: index, end: index })}>
        <FiTrash2 /> Delete effect
      </button>}
      {chunk && <button type="button" className={cn(itemClass, "text-danger-fg")} onClick={() => onDelete(chunk)}>
        <FiTrash2 /> Delete section effects
      </button>}
    </div>, document.body,
  );
}

function PasteControls({ clipboard, cursor, onPaste, onCancel }) {
  const [input, setInput] = useState(null);
  const paste = () => onPaste(input == null ? round(cursor) : parseFloat(input));
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="font-medium text-sky-300" role="status">Click to place {clipboard.label}</span>
      <label className="flex items-center gap-2 text-fg-secondary">
        Start (s)
        <input className={inputClass + " max-w-24"} type="number" min={0} step="any"
          value={input ?? round(cursor)} onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); paste(); } }} />
      </label>
      <Button type="button" size="sm" variant="primary" leading={<FiClipboard />} onClick={paste}>Paste</Button>
      <Button type="button" size="sm" variant="outline" onClick={onCancel}>Cancel</Button>
    </div>
  );
}

const SectionRanges = React.memo(function SectionRanges({ entries, chunks, settled, from3d, onConfirm, onCut, onPreview, selected, onMenu, onCopy }) {
  const options = entries.map((entry, i) => (
    <option key={i} value={i}>#{i + 1} · {nameFor(entry)} · {round(entry.at)}s</option>
  ));
  return (
    <div className="space-y-2">
      <h4 className="text-sm font-semibold">Section ranges</h4>
      <p className="text-xs text-fg-secondary">
        Choose the first or last effect of a section. The neighboring section adjusts automatically.
      </p>
      {!settled && entries.length > chunks.length && <div role="status"
        className="flex flex-wrap items-center justify-between gap-2 rounded border border-warn/40 p-2 text-xs">
        <span>These ranges are a guess. Section durations and colors come from 3D once you adjust or confirm them.</span>
        <Button type="button" size="sm" variant="outline" onClick={onConfirm}>Ranges are right</Button>
      </div>}
      <div className="rounded border border-border-subtle divide-y divide-border-subtle">
        {chunks.map((chunk, i) => {
          const { segment, start, end } = chunk;
          const previous = chunks[i - 1], next = chunks[i + 1];
          const active = chunk === selected;
          const label = chunkName(chunk);
          const empty = end < start;
          const fixedEnd = !next || (next.start >= entries.length && next.segment.simulationRange?.afterId === undefined);
          return (
            <div key={segment.id} onContextMenu={empty ? undefined : e => onMenu(e, { chunk })}
              className={cn("grid items-center gap-2 p-2 grid-cols-2 md:grid-cols-[1fr_1fr_1fr_auto]",
              active && "bg-accent-muted")}>
              <span className="flex items-center min-w-0 gap-2 text-sm font-medium">
                <span className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: from3d.get(segment.id)?.color || segment.color || "#67c6f7" }} />
                <span className="truncate">{label}</span>
                {from3d.has(segment.id) && <span className="shrink-0 text-xs font-normal text-fg-muted">{from3d.get(segment.id).duration}s</span>}
              </span>
              {empty ? <span className="col-span-2 text-xs text-fg-muted">Add another effect to the whole item for this section.</span> :
                <>
                  <label className="min-w-0 text-xs text-fg-secondary">
                    First effect
                    <select aria-label={"First effect for " + label} className={inputClass + " mt-1"} value={start}
                      disabled={!previous} onChange={e => onCut(segment.id, Number(e.target.value))}>
                      {options.slice(previous ? Math.min(start, previous.start + 1) : start, previous ? end + 1 : start + 1)}
                    </select>
                  </label>
                  <label className="min-w-0 text-xs text-fg-secondary">
                    Last effect
                    <select aria-label={"Last effect for " + label} className={inputClass + " mt-1"} value={end}
                      disabled={fixedEnd} onChange={e => onCut(next.segment.id, Number(e.target.value) + 1)}>
                      {options.slice(fixedEnd ? end : start, fixedEnd ? end + 1 : Math.max(end + 1, next.end))}
                    </select>
                  </label>
                </>}
              <div className="row-start-1 col-start-2 justify-self-end md:row-auto md:col-auto md:mt-4 flex gap-1">
                <Button type="button" size="sm" variant="ghost" className="px-2" disabled={empty}
                  title="Copy section" aria-label={"Copy section " + label} onClick={() => onCopy(chunk)}><FiCopy /></Button>
                <Button type="button" size="sm" variant={active ? "primary" : "outline"}
                  disabled={empty} aria-pressed={active} aria-label={"Preview section " + label}
                  leading={<FiEye />} onClick={() => onPreview(active ? null : segment.id)}>Preview</Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function Track({ entries, duration, onSeek, onAdd, onEdit, cursor, selected, onMenu, placement, onPaste, waveform, videoZero }) {
  const ruler = useRef(null);
  const placed = useRef(false);
  const [widthPx, setWidthPx] = useState(900);
  const [hover, setHover] = useState(null);
  useEffect(() => {
    const observer = new ResizeObserver(([rect]) => setWidthPx(rect.contentRect.width));
    observer.observe(ruler.current);
    return () => observer.disconnect();
  }, []);
  // One time axis for every effect. Only colliding labels need extra rows.
  const { blocks, rows } = useMemo(() => {
    const ends = [], blocks = [];
    entries.forEach((entry, index) => {
      const span = entry.duration ?? (firePeriod(entry) + (entry.liftDuration ?? entry.liftDelay ?? 0));
      const position = 100 * entry.at / duration;
      const width = Math.min(100, Math.max(11400 / Math.max(1, widthPx), 100 * span / duration));
      const left = Math.min(position, 100 - width);
      let row = ends.findIndex(end => end + 0.5 < left);
      if (row < 0) row = ends.length;
      ends[row] = left + width;
      blocks.push({ entry, index, row, left, width, position, span });
    });
    return { blocks, rows: Math.max(1, ends.length) };
  }, [entries, duration, widthPx]);
  // Measure every click against the same time axis, including clicks on
  // blocks whose labels are wider than the effect itself.
  const timeAt = e => {
    const rect = ruler.current.getBoundingClientRect();
    const seconds = (e.clientX - rect.left) / rect.width * duration;
    return Math.min(duration, Math.max(0, Math.round(seconds * 100) / 100));
  };
  const actions = index => {
    const open = at => index == null ? onAdd(at) : onEdit(index);
    return {
      onContextMenu: e => onMenu(e, { index, at: timeAt(e) }),
      onClick: e => {
        if (e.detail > 1) return;
        placed.current = !!placement;
        if (placement) {
          setHover(null);
          onPaste(e.detail ? timeAt(e) : cursor);
        } else if (e.detail === 0) open(cursor); // Keyboard or assistive activation
        else onSeek(timeAt(e));
      },
      onDoubleClick: e => { if (!placed.current) open(timeAt(e)); },
    };
  };
  return (
    <div className={cn("rounded border bg-surface-inset overflow-hidden select-none touch-manipulation",
      placement ? "border-sky-400 [&_button]:cursor-copy" : "border-border")}
      onPointerMove={e => setHover(timeAt(e))} onPointerLeave={() => setHover(null)}>
      <button ref={ruler} type="button" aria-label="Timeline ruler. Click to seek, double-click to add an effect" {...actions()}
        className="relative block h-7 w-full cursor-crosshair text-[11px] text-fg-muted font-mono hover:bg-sky-400/5">
        {[0, 1, 2, 3, 4].map(i => <span key={i} className="absolute top-1.5"
          style={{ left: pct(i * 25), transform: i === 0 ? "translateX(6px)" :
            i === 4 ? "translateX(calc(-100% - 6px))" : "translateX(-50%)" }}>
          {Number((duration * i / 4).toFixed(2))}s
        </span>)}
      </button>
      {waveform?.visible && (
        <button type="button" {...actions()} aria-label="Audio waveform. Click to seek, double-click to add an effect"
          title={waveform.filename || "YouTube audio"}
          className="relative block w-full h-11 border-t border-border-subtle bg-teal-400/5 cursor-crosshair hover:bg-teal-400/10">
          <VideoWaveform waveform={waveform} zero={videoZero} duration={duration} width={widthPx} />
          <span className="absolute inset-y-0 w-px pointer-events-none bg-sky-400" style={{ left: pct(100 * cursor / duration) }} />
          {hover != null && <span className="absolute inset-y-0 w-px pointer-events-none bg-white/60" style={{ left: pct(100 * hover / duration) }} />}
        </button>
      )}
      <div className="max-h-48 overflow-y-auto border-t border-border-subtle">
        <div className="relative min-h-16"
          style={{ height: rows * 36 + 16, backgroundImage: "linear-gradient(to right, #8195b420 1px, transparent 1px)", backgroundSize: "25% 100%" }}>
          <button type="button" aria-label="Effect timeline. Click to seek, double-click to add an effect" {...actions()}
            className="absolute inset-0 w-full h-full cursor-crosshair transition-colors hover:bg-sky-400/5 text-fg-secondary text-xs">
            {!blocks.length && <span className="inline-flex gap-1 items-center"><FiPlus /> Double-click to add an effect</span>}
          </button>
          {blocks.map(({ entry, index, row, left, width, position, span }) => {
            const text = "#" + (index + 1) + " " + nameFor(entry);
            const detail = text + " at " + round(entry.at) + "s";
            const color = entry.colors[0];
            const offset = (position - left) * 100 / width;
            const units = 10000 / (duration * width);
            const period = firePeriod(entry);
            return (
              <button type="button" key={index} title={placement ? undefined : detail + " · Double-click to edit · Right-click to copy or delete"} aria-label={"Edit " + detail}
                className="absolute h-8 overflow-hidden rounded-sm border px-1.5 text-left hover:brightness-125 focus-visible:z-10"
                style={{ left: pct(left), width: pct(width), top: row * 36 + 10,
                  opacity: selected && (index < selected.start || index > selected.end) ? 0.4 : 1,
                  borderColor: color + "85", backgroundColor: color + "22" }}
                {...actions(index)}>
                <span className="block truncate text-xs font-medium text-fg-primary">{text}</span>
                <span className="absolute bottom-0 h-0.5 min-w-0.5"
                  style={{ left: pct(offset), width: pct(units * span), backgroundColor: color }} />
                {period > 0 && <span className="absolute bottom-0 h-1.5 flex justify-between"
                  style={{ left: pct(offset), width: pct(units * period) }}>
                  {Array.from({ length: entry.multiFire.count }, (_, i) =>
                    <span key={i} className="w-px" style={{ backgroundColor: color }} />)}
                </span>}
                <span className="absolute inset-y-0 w-0.5" style={{ left: pct(offset), backgroundColor: color }} />
              </button>
            );
          })}
          <span className="absolute inset-y-0 w-px pointer-events-none bg-sky-400" style={{ left: pct(100 * cursor / duration) }} />
          {hover != null && placement?.entries.slice(1).map((entry, i) => (
            hover + entry.at <= duration && <span key={i} className="absolute inset-y-0 border-l border-dashed border-sky-300 pointer-events-none"
              style={{ left: pct(100 * (hover + entry.at) / duration) }} />
          ))}
          {hover != null && <span className="absolute inset-y-0 w-px bg-white/60 pointer-events-none" style={{ left: pct(100 * hover / duration) }}>
            <span className={"absolute top-2 px-1.5 py-1 rounded text-xs text-white bg-surface-3 whitespace-nowrap " +
              (hover > duration / 2 ? "right-1" : "left-1")}>{placement ? "Paste at " : ""}{hover.toFixed(2)}s</span>
          </span>}
        </div>
      </div>
    </div>
  );
}

export default function EffectTimeline({ item, shell, effect, custom, onChange, onMetadataChange, segments, onCut, onConfirm, onConvert }) {
  const video = useMemo(() => videoReference(item), [item]);
  const [audio, setAudio] = useState(null);
  const waveform = video && audio?.videoId === video.videoId ? audio : null;
  const [time, setTime] = useState(null);
  const [focusTime, setFocusTime] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [dialog, setDialog] = useState(null);
  const [previewId, setPreviewId] = useState(null);
  const [menu, setMenu] = useState(null);
  const [clipboard, setClipboard] = useState(null);
  const [placing, setPlacing] = useState(false);
  const [pasteError, setPasteError] = useState("");
  const [lastEdit, setLastEdit] = useState(null);
  const trackHeader = useRef(null);
  const player = useRef(null);
  const whole = useMemo(() => itemScene(item, shell), [item, shell]);
  const entries = useMemo(() => custom ? timelineEntries(item, effect, !!segments.length) : [], [custom, item, effect, segments]);
  const chunks = useMemo(() => effect.timeline ? sectionChunks(entries, segments) : [], [effect, entries, segments]);
  const settled = useMemo(() => sectionsSettled(item.metadata), [item]);
  const from3d = useMemo(() => shell ? new Map() : sectionsFrom3d(item), [item, shell]);
  const selected = chunks.find(c => c.segment.id === previewId && c.start <= c.end);
  const scene = useMemo(() => selected ? itemScene(item, shell, selected.segment) : whole, [item, shell, whole, selected]);
  const firstBlock = entries[selected?.start ?? 0];
  const first = scene.events.find(e => e.style === firstBlock?.style) || scene.events[0];
  const duration = scene.duration;
  const still = first.time + previewOffset(first, firstBlock && firePeriod(firstBlock));
  const cursor = Math.min(time ?? focusTime ?? still, duration);
  // The player uses section-local time. The editable track always uses
  // absolute offsets from the start of the whole piece.
  const sectionStart = selected ? firstBlock.at : 0;
  const globalCursor = Math.min(whole.duration, cursor + sectionStart);
  const openMenu = useCallback((e, { index, at, chunk }) => {
    const section = chunk || (index == null ? selected :
      chunks.find(c => index >= c.start && index <= c.end));
    if (index == null && !section && !clipboard) return;
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, index, at, chunk: section });
  }, [chunks, selected, clipboard]);
  const closeMenu = useCallback(() => setMenu(null), []);
  const cancelPaste = useCallback(() => {
    setPlacing(false);
    setPasteError("");
  }, []);
  useEffect(() => {
    if (!menu && !placing) return;
    // Capture Escape before the inventory modal's own dismissal handler.
    const escape = e => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (menu) closeMenu();
      else cancelPaste();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [menu, placing, closeMenu, cancelPaste]);
  const copy = useCallback(range => {
    const copied = sectionTimeline(entries, range);
    const count = copied.length === 1 ? "1 effect" : copied.length + " effects";
    const label = range.segment ? chunkName(range) + " (" + count + ")" : nameFor(copied[0]);
    setMenu(null);
    setPlaying(false);
    setClipboard({ entries: copied, label });
    setPasteError("");
    setPlacing(true);
    requestAnimationFrame(() => trackHeader.current?.scrollIntoView({ block: "nearest" }));
  }, [entries]);
  const rememberEdit = (metadata, action, message) => {
    setLastEdit({ before: item.metadata, after: metadata, action, message });
    onMetadataChange(metadata);
  };
  const paste = at => {
    closeMenu();
    try {
      const next = pasteTimeline(entries, clipboard.entries, at);
      rememberEdit(withEffect(item.metadata, next, shell?.number), "paste", "Pasted at " + round(at) + "s");
      setPlaying(false);
      setPreviewId(null);
      setTime(at);
      cancelPaste();
    } catch (err) {
      setPlacing(true);
      setPasteError(err.message);
    }
  };
  // Only undo when no other metadata has changed since this edit.
  const canUndo = lastEdit && item.metadata === lastEdit.after;
  const seek = at => {
    const local = at - sectionStart;
    if (selected && (local < 0 || local > duration)) {
      setPreviewId(null);
      setTime(at);
    } else setTime(local);
  };
  const returnToZero = () => {
    setPlaying(false);
    setPreviewId(null);
    setFocusTime(null);
    setTime(0);
  };
  const preview = useCallback(id => {
    setPlaying(false);
    setTime(null);
    setFocusTime(null);
    setPreviewId(id);
    requestAnimationFrame(() => player.current?.scrollIntoView({ block: "nearest" }));
  }, []);
  const cut = useCallback((id, start) => {
    onCut(id, start);
    setLastEdit(null);
    setTime(null);
    setFocusTime(null);
    setPlaying(false);
  }, [onCut]);
  const add = at => {
    setPlaying(false);
    const style = effect.style || "peony";
    const texture = TAIL_EFFECTS.includes(effect.tail) && effect.tail !== "none";
    const initial = validateEntry({
      at: Math.min(MAX_TIMELINE_SECONDS, round(at)), style, colors: effect.colors || ["#ffc454"],
      height: defaultHeight(style, item.type),
      duration: Math.min(MAX_TIMELINE_SECONDS, Math.max(0.01, Number(item.duration) || 5)),
      fountainType: effect.fountainType, finish: effect.finish,
      tail: texture ? "gold" : effect.tail, tailColor: effect.tailColor,
      scrambler: effect.scrambler, tailEffect: texture ? effect.tail : "none",
    });
    setDialog({ initial });
  };
  const edit = index => {
    setPlaying(false);
    setDialog({ index, initial: entries[index] });
  };
  const commit = (next, focus) => {
    onChange(validateEffect({ version: 2, timeline: next }));
    setLastEdit(null);
    setPreviewId(null);
    setTime(null);
    setFocusTime(focus ? focus.at + (isBreak(focus.style) ? focus.liftDelay : 0) +
      previewOffset(focus, firePeriod(focus)) : null);
    setDialog(null);
  };
  const apply = (entry, duplicate) => {
    const next = entries.slice();
    if (dialog.index == null || duplicate) next.push({ ...entry, id: undefined });
    else next[dialog.index] = entry;
    commit(next, entry);
  };
  const remove = async range => {
    closeMenu();
    cancelPaste();
    setPlaying(false);
    const clear = !range;
    const target = range || { start: 0, end: entries.length - 1 };
    const count = target.end - target.start + 1;
    const all = count === entries.length;
    if (clear || target.segment) {
      const scope = target.segment ? chunkName(target) :
        shell ? "shell #" + shell.number : "the whole item";
      const confirmed = await asyncConfirm({
        title: clear ? "Clear all effects?" : "Delete section effects?",
        message: `Remove ${count} effect${count === 1 ? "" : "s"} from ${scope}? ` +
          (all ? "The automatic preview will return. " : "Other effects keep their timing. ") +
          "This keeps your inventory sections and saved shot profile.",
        okLabel: clear ? "Clear all effects" : "Delete section effects",
        destructive: true,
      });
      if (!confirmed) return;
    }
    try {
      const metadata = deleteTimelineEffects(item, entries, target, shell?.number);
      rememberEdit(metadata, clear ? "clear" : "delete",
        clear ? "Timeline cleared" : count === 1 ? "Effect deleted" : count + " effects deleted");
      setDialog(null);
      returnToZero();
      if (!all) setTime(globalCursor);
    } catch (error) {
      if (dialog) throw error;
      await asyncAlert(error.message);
    }
  };
  return (
    <>
      <div ref={player}>
        {!!chunks.length && <div className="flex h-10 items-center justify-between gap-2 pb-2 text-sm">
          <span className="truncate">Previewing {selected ? chunkName(selected) : "whole item"}</span>
          {selected && <Button type="button" size="sm" variant="outline" onClick={() => preview(null)}>Show whole item</Button>}
        </div>}
        <VideoComparison item={item} video={video} waveform={waveform} onWaveform={setAudio}
          onMetadataChange={onMetadataChange} sectionStart={sectionStart} onZero={returnToZero}
          time={cursor} playing={playing} duration={duration} setTime={setTime} setPlaying={setPlaying}>
          <Preview scene={scene} single height={280} playing={playing} time={cursor}
            duration={duration} onSeek={setTime} onPlay={play => {
              if (play && (time == null || time >= duration)) setTime(0);
              setPlaying(play);
            }} />
        </VideoComparison>
      </div>
      <div ref={trackHeader} className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm text-fg-primary font-semibold">Effect timeline</h4>
        {placing ? <PasteControls clipboard={clipboard} cursor={globalCursor} onCancel={cancelPaste} onPaste={paste} /> :
          <div className="flex flex-wrap gap-2 items-center">
            <EffectLegend effect={() => effectAtCursor(scene, cursor)} />
            {canUndo && <>
              <span role="status" className="text-xs text-fg-secondary">{lastEdit.message}</span>
              <Button type="button" size="sm" variant="ghost" onClick={() => {
                onMetadataChange(lastEdit.before);
                setLastEdit(null);
                returnToZero();
              }}>Undo {lastEdit.action}</Button>
            </>}
            {!!entries.length && <Button type="button" size="sm" variant="ghost" className="text-danger-fg"
              leading={<FiTrash2 />} title="Clear this timeline and return to the automatic preview"
              onClick={() => remove()}>Clear all effects</Button>}
            <Button type="button" size="sm" variant="primary" leading={<FiPlus />}
              onClick={() => add(time == null && !selected ? 0 : globalCursor)}>Add effect</Button>
          </div>}
      </div>
      <Track entries={entries} duration={whole.duration} cursor={globalCursor} onSeek={seek} onAdd={add} onEdit={edit}
        waveform={waveform} videoZero={video && video.start + video.offset}
        selected={selected} onMenu={openMenu} placement={placing ? clipboard : null} onPaste={paste} />
      {pasteError && <p role="alert" className="text-xs text-danger">{pasteError}</p>}
      <p className="text-xs text-fg-secondary">
        {placing ? "Click the timeline to place the first effect, or enter a start time. Esc cancels." :
          "Click to seek. Double-click to add or edit. Right-click an effect or section to copy or delete."}{" "}
        {selected ? "Highlighted effects play in this section. Edits apply to the whole item." :
          custom ? "Save the item to keep changes." : "Showing the automatic preview."}
      </p>
      {!!chunks.length && <SectionRanges entries={entries} chunks={chunks} settled={settled} from3d={from3d} onConfirm={onConfirm} selected={selected} onPreview={preview}
        onCut={cut} onMenu={openMenu} onCopy={copy} />}
      {menu && <TimelineMenu menu={menu} entries={entries} clipboard={clipboard} onCopy={copy} onPaste={paste}
        onDelete={remove} onClose={closeMenu} />}
      {!!segments.length && !effect.timeline && <div className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
        {custom ? <Button size="sm" type="button" variant="outline" onClick={onConvert}>Use these effects for sections</Button> :
          "Add or generate effects once for the whole item, then choose where each section starts."}
      </div>}
      {dialog && <EffectDialog initial={dialog.initial} editing={dialog.index != null}
        onClose={() => setDialog(null)} onApply={apply}
        onDelete={() => remove({ start: dialog.index, end: dialog.index })} />}
    </>
  );
}
