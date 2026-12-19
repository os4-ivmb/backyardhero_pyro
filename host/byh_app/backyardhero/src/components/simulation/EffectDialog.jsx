import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiCopy, FiPlus, FiTrash2, FiX } from "react-icons/fi";
import { Button, cn, fieldLabelClass, inputClass } from "@/design";
import {
  BREAK_DIAMETERS, BREAK_HEIGHTS, DEFAULT_LIFT, FOUNTAIN_TYPES, MAX_TIMELINE_SECONDS, MIN_DECAY, MAX_DECAY,
  FAN_DIRECTIONS, FINISHES, FOUNTAIN_FINISHES, TAIL_EFFECTS, TIMELINE_TAILS,
  defaultHeight, fanAngles, firePeriod, isBreak, validateEntry,
} from "@/util/simulation/effects";
import { buildScene, previewOffset } from "@/util/simulation/scene";
import { BREAK_GROUPS, GROUND, RISING, hasFinish, hasSparks } from "@/util/simulation/catalog";
import { Preview, usePreviewClock } from "./Simulation";
import EffectLegend from "./EffectLegend";

const title = (word) => word[0].toUpperCase() + word.slice(1);
const seconds = (value) => Number(value.toFixed(3)) + "s";

function Numeric({ label, value, onChange, min = 0, max = MAX_TIMELINE_SECONDS, step = "any" }) {
  return (
    <label className="block min-w-0">
      <span className={fieldLabelClass}>{label}</span>
      <input className={inputClass} type="number" required min={min} max={max} step={step}
        value={value} onChange={e => onChange(e.target.value === "" ? "" : e.target.valueAsNumber)} />
    </label>
  );
}

function Choice({ label, value, options, onChange }) {
  const option = key => <option key={key} value={key}>{title(key)}</option>;
  return (
    <label className="block min-w-0">
      <span className={fieldLabelClass}>{label}</span>
      <select className={inputClass} value={value} onChange={e => onChange(e.target.value)}>
        {Array.isArray(options) ? options.map(option) : Object.entries(options).map(([group, keys]) =>
          <optgroup key={group} label={group}>{keys.map(option)}</optgroup>)}
      </select>
    </label>
  );
}

function Swatch({ label, value, onChange }) {
  return <input type="color" value={value} aria-label={label}
    className="w-8 h-8 rounded-sm bg-surface-inset border border-border cursor-pointer"
    onChange={e => onChange(e.target.value)} />;
}

function Colors({ label = "Colors", effect, patch, tail = false }) {
  const values = effect.colors;
  const first = tail ? effect.tailColor || values[0] : values[0];
  const fadeKey = tail ? "tailFadeTo" : "fadeTo";
  const fade = effect[fadeKey];
  const previous = useRef();
  const toggleFade = enabled => {
    if (!enabled) previous.current = fade;
    const defaultColor = first.toLowerCase() === "#ffffff" ? "#ffc454" : "#ffffff";
    patch({ [fadeKey]: enabled ? previous.current ?? defaultColor : undefined });
  };
  return (
    <div className="col-span-2" role="group" aria-label={label}>
      <span className={fieldLabelClass}>{label}</span>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 min-h-9">
        {tail ? <Swatch label={label} value={first} onChange={tailColor => patch({ tailColor })} /> :
          <div className="flex gap-1 items-center">
            {values.map((color, index) =>
              <Swatch key={index} value={color} label={label + " " + (index + 1)}
                onChange={next => patch({ colors: values.map((v, i) => i === index ? next : v) })} />
            )}
            {values.length < 4 && <Button type="button" size="xs" aria-label={"Add color to " + label}
              onClick={() => patch({ colors: [...values, "#ffffff"] })}>+</Button>}
            {values.length > 1 && <Button type="button" size="xs" aria-label={"Remove last color from " + label}
              onClick={() => patch({ colors: values.slice(0, -1) })}>−</Button>}
          </div>}
        <div className="flex items-center gap-2">
          <Switch label="Fade to" checked={!!fade} onChange={toggleFade} />
          {fade && <Swatch label="Fade to color" value={fade} onChange={next => patch({ [fadeKey]: next })} />}
        </div>
      </div>
    </div>
  );
}

function MineFields({ mine, patch, lift = false }) {
  const prefix = lift ? "Lift mine" : "Mine";
  return (
    <>
      <Numeric label={prefix + " height (m)"} min={1} max={500} value={mine.height}
        onChange={height => patch({ height })} />
      <Choice label={prefix + " effect"} value={mine.finish} options={FINISHES}
        onChange={finish => patch({ finish })} />
      <Colors label={prefix + " colors"} effect={mine} patch={patch} />
    </>
  );
}

function Switch({ label, checked, onChange }) {
  return <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
    <input type="checkbox" className="h-4 w-4 accent-sky-400" checked={checked}
      onChange={e => onChange(e.target.checked)} />{label}
  </label>;
}

function BreakFields({ effect, patch, originalHeight, atTip = false }) {
  return (
    <>
      <Choice label="Break effect" options={BREAK_GROUPS} value={effect.style} onChange={style => patch({ style })} />
      {hasFinish(effect.style) && <Choice label="Finish" options={FINISHES} value={effect.finish}
        onChange={finish => patch({ finish })} />}
      <label>
        <span className={fieldLabelClass}>{atTip ? "Break size" : "Tube diameter"}</span>
        <select className={inputClass} value={effect.diameter}
          onChange={e => patch({ diameter: e.target.value === "original" ? "original" : Number(e.target.value) })}>
          {originalHeight != null && <option value="original">Original · {originalHeight} m</option>}
          {BREAK_DIAMETERS.map(size => <option key={size} value={size}>
            {size}″{!atTip && " · " + BREAK_HEIGHTS[size] + " m"}
          </option>)}
        </select>
      </label>
      <Numeric label="Decay" min={MIN_DECAY} max={MAX_DECAY} value={effect.decay ?? 1}
        onChange={decay => patch({ decay })} />
      <p className="col-span-2 text-xs text-fg-secondary">
        Use 1 for normal decay, 0.5 for twice the duration, or 2 for half.
      </p>
    </>
  );
}

function CometBreak({ entry, patch }) {
  const burst = entry.endBreak;
  const previous = useRef();
  const toggle = enabled => {
    if (!enabled) previous.current = burst;
    patch({ endBreak: enabled ? previous.current ?? {
      style: "peony", diameter: 1.75, finish: "none", colors: entry.fadeTo ? [entry.fadeTo] : [...entry.colors],
    } : undefined });
  };
  const update = change => patch({ endBreak: { ...burst, ...change } });
  return (
    <div className="border-t border-border-subtle pt-3">
      <div className="flex justify-between items-center">
        <Switch label="End break" checked={!!burst} onChange={toggle} />
        {burst && <EffectLegend effect={burst} breaksOnly label="Break legend" onChoose={style => update({ style })} />}
      </div>
      {burst && <div className="grid grid-cols-2 gap-3 mt-3">
        <BreakFields effect={burst} patch={update} atTip />
        <Colors label={burst.style === "salute" ? "Flash colors" : "Break colors"} effect={burst} patch={update} />
        <p className="col-span-2 text-xs text-fg-secondary">
          The break opens at the comet’s tip when the lift ends. Break size controls the spread.
        </p>
      </div>}
    </div>
  );
}

function LaunchFields({ entry, patch }) {
  const multi = entry.multiFire;
  const update = change => patch({ multiFire: { ...multi, ...change } });
  return (
    <div className="space-y-3 border-t border-border-subtle pt-3">
      <Switch label="Multi-fire" checked={!!multi} onChange={enabled => patch({ multiFire: enabled ?
        { count: 5, startAngle: 90, endAngle: 90, firePeriod: 1, direction: "ltr" } : undefined })} />
      <div className="grid grid-cols-2 gap-3">
        {multi ? (
          <>
            <Numeric label="Count" value={multi.count} min={1} max={500} step={1} onChange={count => update({ count })} />
            <Numeric label="Fire period (s)" value={multi.firePeriod} onChange={firePeriod => update({ firePeriod })} />
            <Numeric label="Fan angle A (°)" value={multi.startAngle} max={180} onChange={startAngle => update({ startAngle })} />
            <Numeric label="Fan angle B (°)" value={multi.endAngle} max={180} onChange={endAngle => update({ endAngle })} />
            <div>
              <span className={fieldLabelClass}>Fan direction</span>
              <div role="group" aria-label="Fan direction" className="flex gap-1 rounded border border-border bg-surface-inset p-0.5">
                {["ltr", "rtl"].map(direction => (
                  <button type="button" key={direction} title={FAN_DIRECTIONS[direction]} aria-label={FAN_DIRECTIONS[direction]}
                    aria-pressed={multi.direction === direction} onClick={() => update({ direction })}
                    className={cn("flex-1 rounded py-1.5 text-sm font-medium whitespace-nowrap",
                      multi.direction === direction ? "bg-accent-muted text-sky-300" : "text-fg-secondary hover:bg-surface-2")}>
                    {direction === "ltr" ? "L → R" : "R → L"}
                  </button>
                ))}
              </div>
            </div>
          </>
        ) : (
          <Numeric label="Firing angle (°)" value={entry.angle} max={180} onChange={angle => patch({ angle })} />
        )}
        <Numeric label="Elevation (m)" max={500} value={entry.elevation} onChange={elevation => patch({ elevation })} />
      </div>
      <p className="text-xs text-fg-secondary">
        90° is straight up. Lower angles point right and higher angles point left from the audience.{" "}
        {multi && (multi.count === 1 ? "One shot uses angle A." : "Enter the angles in either order. Direction sets which side fires first.")}
      </p>
    </div>
  );
}

function EntryPreview({ entry }) {
  // Preview this block on its own clock, even when it starts late in a cake.
  const scene = useMemo(() => {
    const simulation3d = { version: 2, timeline: [{ ...entry, at: 0 }] };
    const preview = buildScene({ items: [{ zone: "Item", metadata: { simulation3d } }] });
    if (isBreak(entry.style)) preview.referenceHeight = BREAK_HEIGHTS[3] * 1.48;
    return preview;
  }, [entry]);
  const [time, setTime] = useState(null);
  const [playing, setPlaying] = useState(false);
  const first = scene.events.find(event => event.style === entry.style);
  const burst = isBreak(first.style) ? first : first.endBreak;
  // A faster decay can move the end behind a manually scrubbed playhead.
  useEffect(() => {
    setTime(t => t >= scene.duration ? null : t);
  }, [scene.duration]);
  const cursor = Math.min(time ?? first.time + previewOffset(first, firePeriod(entry)), scene.duration);
  usePreviewClock(playing, cursor, scene.duration, setTime, setPlaying);
  const last = entry.at + firePeriod(entry);
  const range = (delay) => seconds(entry.at + delay) + (last > entry.at ? " – " + seconds(last + delay) : "");
  return (
    <div className="space-y-3">
      <Preview single scene={scene} height={234} duration={scene.duration} time={cursor}
        playing={playing} onSeek={setTime} onPlay={play => {
          if (play && (time == null || time >= scene.duration)) setTime(0);
          setPlaying(play);
        }} />
      <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1.5 text-xs text-fg-secondary [&_dd]:text-right [&_dd]:text-fg-primary">
        {entry.style === "fountain" ?
          <><dt>Active</dt><dd>{seconds(entry.at)} – {seconds(entry.at + entry.duration)}</dd></> :
          <><dt>Launches</dt><dd>{entry.multiFire?.count ?? 1}</dd>
            {entry.multiFire?.count > 1 && <><dt>Fan angles</dt>
              <dd>{fanAngles(entry.multiFire).join("° → ")}°</dd></>}
            <dt>Lift time</dt><dd>{range(0)}</dd>
            {entry.style === "comet" && <>
              <dt>{entry.endBreak ? "Break time" : "Lift ends"}</dt><dd>{range(entry.liftDuration)}</dd>
            </>}
            {entry.liftDelay != null && <>
              <dt>{entry.style === "crossette" ? "Split time" : "Break time"}</dt><dd>{range(entry.liftDelay)}</dd>
            </>}
            {burst && <><dt>Break duration</dt><dd>{seconds(burst.life)}</dd></>}</>}
      </dl>
      {entry.multiFire && <p className="text-xs text-fg-muted">The fire period runs from first lift to last lift. Set it to zero for simultaneous launches.</p>}
    </div>
  );
}

export default function EffectDialog({ initial, editing, onClose, onApply, onDelete }) {
  const dialog = useRef(null);
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState("");
  const patch = changes => { setDraft({ ...draft, ...changes }); setError(""); };
  const ground = draft.style === "fountain";
  const burst = isBreak(draft.style);
  const kind = burst ? "break" : draft.style;
  const comet = kind === "comet" || kind === "crossette";
  const selectStyle = style => {
    const tail = draft.tail === "none" && (style === "palm" || style === "coconut") ? "gold" : draft.tail;
    patch({ style, tail, finish: hasFinish(style) ? draft.finish : "none" });
  };
  const selectKind = choice => {
    if (choice === kind) return;
    if (comet && (choice === "comet" || choice === "crossette")) return patch({ style: choice });
    const style = choice === "break" ? "peony" : choice;
    if (burst && isBreak(style)) return selectStyle(style);
    patch({ style, height: defaultHeight(style), finish: "none", angle: draft.angle ?? 90,
      elevation: draft.elevation ?? 0, fountainType: "cone", duration: 5,
      liftDelay: DEFAULT_LIFT, diameter: 1.75, tail: ["palm", "coconut"].includes(style) ? "gold" : "none", tailEffect: "none" });
  };
  const choose = (name, variation) => {
    if (name === "comet") {
      return patch({ style: "comet", angle: draft.angle ?? 90, elevation: draft.elevation ?? 0,
        height: comet ? draft.height : defaultHeight("comet"), scrambler: false, tailEffect: "none", ...variation });
    }
    if (!Object.hasOwn(GROUND, name)) return selectKind(name);
    if (!ground) return patch({ style: "fountain", height: defaultHeight("fountain"), duration: 5, fountainType: name, finish: "none" });
    patch({ fountainType: name, finish: hasSparks(name) ? draft.finish : "none" });
  };
  const { entry, issue } = useMemo(() => {
    try { return { entry: validateEntry(draft) }; }
    catch (err) { return { issue: err.message }; }
  }, [draft]);
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => el.close();
  }, []);
  const apply = duplicate => {
    try { onApply(entry, duplicate); }
    catch (err) { setError(err.message); }
  };
  const option = (label, selected, change) => (
    <button type="button" aria-pressed={selected} onClick={change}
      className={cn("flex-1 rounded px-2 py-1.5 text-sm font-medium",
        selected ? "bg-accent-muted text-sky-300" : "text-fg-secondary hover:bg-surface-2")}>
      {label}
    </button>
  );
  const heading = editing ? "Edit effect" : "Add effect";
  return createPortal(
    <dialog ref={dialog} aria-label={heading} onCancel={onClose}
      onKeyDown={e => e.stopPropagation()} onClick={e => { if (e.target === dialog.current) onClose(); }}
      className="m-auto max-w-[min(1080px,95vw)] w-full rounded-lg border border-border bg-surface-1 text-fg-primary shadow-e3 backdrop:bg-black/70">
      <form className="flex max-h-[90dvh] flex-col" onSubmit={e => { e.preventDefault(); e.stopPropagation(); apply(false); }}>
        <header className="flex items-center justify-between px-5 py-3 border-b border-border-subtle">
          <h3 className="font-semibold mr-auto">{heading}</h3>
          <div className="mr-3 text-sky-300"><EffectLegend effect={draft} onChoose={choose} /></div>
          <button type="button" aria-label="Close effect editor" className="p-1 text-fg-secondary hover:text-fg-primary" onClick={onClose}><FiX /></button>
        </header>
        <div className="grid items-start md:grid-cols-[1fr_46%] gap-5 p-4 sm:p-5 overflow-y-auto overscroll-contain">
          <div className="space-y-4 min-w-0">
            <div className="grid grid-cols-[1fr_32%] gap-3 items-end">
              <div className="min-w-0">
                <span className={fieldLabelClass}>Effect type</span>
                <div className="flex p-0.5 bg-surface-inset border border-border rounded">
                  {option("Aerial", !ground, () => ground && selectKind("break"))}
                  {option("Ground", ground, () => selectKind("fountain"))}
                </div>
              </div>
              <Numeric label="Start (s)" value={draft.at} onChange={at => patch({ at })} />
            </div>
            {!ground && (
              <div className="grid grid-cols-2 sm:grid-cols-3 p-0.5 bg-surface-inset border border-border rounded">
                {["break", ...Object.keys(RISING)].map(value => <React.Fragment key={value}>
                  {option(title(value), kind === value, () => selectKind(value))}
                </React.Fragment>)}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              {ground && (
                <>
                  <Choice label="Ground effect" options={FOUNTAIN_TYPES} value={draft.fountainType}
                    onChange={choose} />
                  {hasSparks(draft.fountainType) && <Choice label="Spark effect" options={FOUNTAIN_FINISHES} value={draft.finish} onChange={finish => patch({ finish })} />}
                  <Numeric label="Height (m)" min={1} max={500} value={draft.height} onChange={height => patch({ height })} />
                  <Numeric label="Duration (s)" min={0.01} value={draft.duration} onChange={duration => patch({ duration })} />
                </>
              )}
              {kind === "mine" && <MineFields mine={draft} patch={patch} />}
              {(comet || kind === "pearl" || kind === "girandola") && <Numeric label={title(kind) + " height (m)"} min={1} max={500} value={draft.height}
                onChange={height => patch({ height })} />}
              {kind === "comet" && <Numeric label="Lift duration (s)" min={0.01} max={60}
                value={draft.liftDuration ?? DEFAULT_LIFT} onChange={liftDuration => patch({ liftDuration })} />}
              {burst && <BreakFields effect={draft} patch={change => change.style ? selectStyle(change.style) : patch(change)}
                originalHeight={initial.diameter === "original" ? initial.height : undefined} />}
              {(burst || kind === "crossette") && <Numeric label="Lift delay (s)" max={60}
                value={draft.liftDelay ?? DEFAULT_LIFT} onChange={liftDelay => patch({ liftDelay })} />}
              {burst && <Choice label="Rising tail" options={TIMELINE_TAILS} value={draft.tail}
                onChange={tail => patch({ tail })} />}
              {(comet || (burst && draft.tail !== "none")) && (
                <Choice label="Tail effect" value={draft.tailEffect} options={TAIL_EFFECTS}
                  onChange={tailEffect => patch({ tailEffect })} />
              )}
              {kind === "comet" && <div className="flex items-end pb-2">
                <Switch label="Scrambler comet" checked={!!draft.scrambler} onChange={scrambler => patch({ scrambler })} />
              </div>}
              {kind !== "mine" && (
                <Colors label={kind === "crossette" ? "Comet and split colors" : draft.style === "salute" ? "Flash colors" : "Colors"}
                  effect={draft} patch={patch} />
              )}
              {burst && draft.tail === "color" && (
                <Colors label="Tail color" tail effect={draft} patch={patch} />
              )}
            </div>
            {kind === "comet" && <CometBreak entry={draft} patch={patch} />}
            {burst && (
              <div className="border-t border-border-subtle pt-3">
                <Switch label="Lift mine" checked={!!draft.liftMine}
                  onChange={enabled => patch({ liftMine: enabled ?
                    { colors: [draft.colors[0]], height: defaultHeight("mine"), finish: "none" } : undefined })} />
                {draft.liftMine && <div className="grid grid-cols-2 gap-3 mt-3">
                  <MineFields lift mine={draft.liftMine} patch={values => patch({ liftMine: { ...draft.liftMine, ...values } })} />
                </div>}
              </div>
            )}
            {!ground && <LaunchFields entry={draft} patch={patch} />}
          </div>
          <aside className="min-w-0 md:sticky md:top-0">
            <div className={fieldLabelClass}>Effect preview</div>
            {entry && <EntryPreview entry={entry} />}
          </aside>
        </div>
        {(issue || error) && <p role="alert" className="px-4 py-2 text-sm text-danger-fg">{issue || error}</p>}
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle px-4 py-3">
          {editing && <div className="mr-auto flex items-center gap-1">
            <Button type="button" size="sm" variant="ghost" aria-label="Delete effect" title="Delete effect"
              onClick={async () => { try { await onDelete(); } catch (err) { setError(err.message); } }}
              className="text-danger-fg"><FiTrash2 /></Button>
            <Button type="button" size="sm" variant="ghost" aria-label="Duplicate effect" title="Duplicate effect" disabled={!entry}
              onClick={() => apply(true)} leading={<FiCopy />}><span className="hidden sm:inline">Duplicate</span></Button>
          </div>}
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!entry} leading={editing ? null : <FiPlus />}>
            {editing ? "Apply changes" : "Add effect"}
          </Button>
        </footer>
      </form>
    </dialog>, document.body,
  );
}
