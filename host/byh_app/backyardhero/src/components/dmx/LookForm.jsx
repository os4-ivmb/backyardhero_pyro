import React, { useEffect, useRef, useState } from "react";
import { FiX } from "react-icons/fi";

import { Field, IconButton, Slider, cn, inputClass, selectClass } from "@/design";
import {
  COLOR_PARTS, ENDING_LABELS, endings, findGroup, fixtureChannels, fixtureGroups, fixtureKey, fromHex,
  groupChannels, groupClash, homeDegrees, mixColor, newLookGroup, sameTypeAndMode, toHex, toTimeMs, typeName,
} from "@/util/dmx";

// The part of a look you fill in: where it runs and what each group does.
// The show's look dialog and the manual DMX tab share it.
//
//   receivers  [{ id, label, fixtures }], fixtures with their device types
//   value      { zone, fixture, groups, also: ["<zone>/<fixture>"] }

const SWATCHES = [
  { name: "Red", r: 255 }, { name: "Orange", r: 255, g: 80 }, { name: "Yellow", r: 255, g: 190 },
  { name: "Green", g: 255 }, { name: "Cyan", g: 255, b: 255 }, { name: "Blue", b: 255 },
  { name: "Purple", r: 130, b: 255 }, { name: "Pink", r: 255, b: 110 },
];

export function lightAt(receivers, zone, fixture) {
  return receivers.find((r) => String(r.id) === String(zone))?.fixtures.find((f) => f.id === fixture) || null;
}

/** The first light on the list, with nothing chosen yet. */
export function blankLook(receivers, preset = {}) {
  const receiver = receivers.find((r) => String(r.id) === String(preset.zone))
    || receivers.find((r) => r.fixtures.some((f) => f.type)) || receivers[0];
  const fixture = receiver?.fixtures.find((f) => f.id === preset.fixture) || receiver?.fixtures.find((f) => f.type);
  const first = fixture && fixtureGroups(fixture)[0];
  return {
    zone: receiver?.id ?? "", fixture: fixture?.id ?? "",
    groups: first ? [newLookGroup(fixture, first)] : [], also: [],
  };
}

export function SecondsInput({ ms, onChange, min = 0, disabled, ...rest }) {
  const shown = String(Number(((ms || 0) / 1000).toFixed(2)));
  const [text, setText] = useState(shown);
  const typed = useRef(false);
  useEffect(() => { if (!typed.current) setText(shown); }, [shown]);
  return (
    <input
      type="number" min={min} step="0.1" value={text} disabled={disabled}
      onChange={(e) => { typed.current = true; setText(e.target.value); onChange(toTimeMs(Number(e.target.value) * 1000)); }}
      onBlur={() => { typed.current = false; setText(shown); }}
      className={cn(inputClass, "num disabled:opacity-50")} {...rest}
    />
  );
}

function ColorControl({ group, value, onChange }) {
  const has = (k) => !!group.channels?.[k];
  const rgb = has("r") && has("g") && has("b");
  const zero = Object.fromEntries(COLOR_PARTS.filter((p) => has(p.key)).map((p) => [p.key, 0]));
  const swatches = rgb ? [...SWATCHES, has("w") ? { name: "White", w: 255 } : { name: "White", r: 255, g: 255, b: 255 }] : [];
  const sliders = COLOR_PARTS.filter((p) => has(p.key) && !(rgb && "rgb".includes(p.key)));
  return (
    <div className="flex flex-col gap-2">
      {rgb ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {swatches.map(({ name, ...parts }) => {
            const next = { ...zero, ...parts };
            const on = Object.keys(zero).every((k) => (value[k] || 0) === next[k]);
            return (
              <button key={name} type="button" title={name} aria-label={name} aria-pressed={on} onClick={() => onChange(next)}
                className={cn("h-7 w-7 rounded border", on ? "border-fg-primary ring-2 ring-accent" : "border-border")}
                style={{ backgroundColor: mixColor(next) }} />
            );
          })}
          <label className="ml-1 flex items-center gap-1.5 text-xs text-fg-secondary">
            <input type="color" value={toHex(value)} aria-label="Pick a color" className="h-7 w-10 cursor-pointer rounded border border-border bg-transparent"
              onChange={(e) => onChange({ ...value, ...fromHex(e.target.value) })} />
            Pick
          </label>
        </div>
      ) : null}
      {sliders.map((p) => (
        <LevelRow key={p.key} label={p.label} value={value[p.key] || 0} max={255} onChange={(v) => onChange({ ...value, [p.key]: v })} />
      ))}
    </div>
  );
}

function LevelRow({ label, value, max, suffix = "", onChange }) {
  return (
    <div className="grid grid-cols-[5rem_1fr_3.5rem] items-center gap-3 text-sm">
      <span className="truncate text-fg-secondary">{label}</span>
      <Slider min={0} max={max} value={value} ariaLabel={label} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="num text-right text-fg-primary">{value}{suffix}</span>
    </div>
  );
}

const PAD_W = 220;
const PAD_H = 110;

function PositionControl({ fixture, group, value, onChange }) {
  const { pan, tilt } = group;
  const round = (v) => Math.round(v * 10) / 10;
  const share = (axis, v) => (axis ? (Number(v) - axis.min) / (axis.max - axis.min) : 0.5);
  const drag = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = (pos, size, axis) => round(axis.min + Math.min(1, Math.max(0, pos / size)) * (axis.max - axis.min));
    onChange({
      ...value,
      ...(pan && { pan: at(e.clientX - box.left, box.width, pan) }),
      ...(tilt && { tilt: at(e.clientY - box.top, box.height, tilt) }),
    });
  };
  const home = { ...(pan && { pan: homeDegrees(fixture, pan) }), ...(tilt && { tilt: homeDegrees(fixture, tilt) }) };
  const dot = (v) => ({ cx: share(pan, v.pan) * PAD_W, cy: share(tilt, v.tilt) * PAD_H });
  return (
    <div className="flex flex-wrap items-start gap-4">
      <svg viewBox={`0 0 ${PAD_W} ${PAD_H}`} width={PAD_W} height={PAD_H} role="img" aria-label="Pan and tilt pad"
        className="shrink-0 cursor-crosshair touch-none rounded border border-border bg-surface-inset"
        onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); drag(e); }}
        onPointerMove={(e) => { if (e.buttons) drag(e); }}>
        <path d={`M${PAD_W / 2} 0V${PAD_H}M0 ${PAD_H / 2}H${PAD_W}`} className="stroke-border" fill="none" />
        <circle {...dot(home)} r="4" className="fill-none stroke-fg-muted" strokeWidth="1.5"><title>Home</title></circle>
        <circle {...dot(value)} r="6" className="fill-accent stroke-fg-primary" strokeWidth="1.5" />
      </svg>
      <div className="flex flex-col gap-2">
        {[["pan", "Pan", pan], ["tilt", "Tilt", tilt]].map(([key, label, axis]) => axis ? (
          <label key={key} className="grid grid-cols-[2rem_6rem_auto] items-center gap-2 text-sm text-fg-secondary">
            {label}
            <input type="number" min={axis.min} max={axis.max} step="1" value={value[key] ?? ""} className={cn(inputClass, "num")}
              onChange={(e) => onChange({ ...value, [key]: Math.min(axis.max, Math.max(axis.min, Number(e.target.value))) })} />
            <span className="text-fg-muted">of {axis.max}°</span>
          </label>
        ) : null)}
        <button type="button" className="self-start text-xs font-medium text-accent hover:brightness-125" onClick={() => onChange(home)}>
          Use home position
        </button>
      </div>
    </div>
  );
}

function ValueControl({ fixture, group, value, onChange }) {
  if (group.type === "color") return <ColorControl group={group} value={value} onChange={onChange} />;
  if (group.type === "position") return <PositionControl {...{ fixture, group, value, onChange }} />;
  if (group.type === "level") {
    return <LevelRow label="Level" value={value.level ?? 0} max={100} suffix="%" onChange={(level) => onChange({ level })} />;
  }
  if (group.type === "choice") {
    return (
      <div className="flex flex-wrap gap-1.5">
        {group.options.map((o, i) => (
          <button key={i} type="button" aria-pressed={value.value === o.value} onClick={() => onChange({ value: o.value })}
            className={cn("rounded-sm border px-2.5 py-1 text-sm", value.value === o.value
              ? "border-accent bg-accent-muted text-accent-fg" : "border-border text-fg-secondary hover:border-border-strong")}>
            {o.label}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col">
      {groupChannels(group).map((n) => (
        <LevelRow key={n} label={fixtureChannels(fixture)[n - 1]?.name || `Channel ${n}`} max={255}
          value={value[n] ?? 0} onChange={(v) => onChange({ ...value, [n]: v })} />
      ))}
    </div>
  );
}

function MeasureButtons({ group, label, presets, value, onChange, className }) {
  return (
    <div role="group" aria-label={`${group.name} ${label.toLowerCase()} in measures`}
      className={cn("col-span-3 flex items-center gap-2 sm:col-span-1", className)}>
      <span className="w-16 text-xs text-fg-secondary sm:hidden">{label}</span>
      <div className="grid flex-1 grid-cols-3 gap-1">
        {presets.map(({ fraction, ms }) => (
          <button key={fraction} type="button" aria-pressed={value === ms}
            title={`Set ${label.toLowerCase()} to ${fraction} measure (${ms / 1000} s)`}
            onClick={() => onChange(ms)}
            className={cn("rounded-sm border py-1 text-xs transition-colors",
              value === ms ? "border-accent bg-accent-muted text-accent-fg"
                : "border-border text-fg-secondary hover:border-border-strong hover:bg-surface-3 hover:text-fg-primary")}>
            <span className="block font-semibold">{fraction} bar</span>
            <span className="num block">{ms / 1000} s</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function GroupCard({ fixture, group, entry, manual, measurePresets, onChange, onRemove }) {
  const set = (change) => onChange({ ...entry, ...change });
  const ends = endings(group);
  const open = entry.holdMs === null;
  const movement = group.type === "position" ||
    (group.type === "level" && ["pan", "tilt"].includes(fixtureChannels(fixture)[group.channel - 1]?.does));
  const hasPresets = measurePresets.length > 0;
  const setMove = (fadeMs) => set({ fadeMs });
  const setHold = (holdMs) => set({ holdMs });
  return (
    <div className="flex flex-col gap-3 rounded border border-border bg-surface-2 p-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-fg-primary">{group.name}</h4>
        <IconButton size="sm" label={`Remove ${group.name}`} onClick={onRemove}><FiX /></IconButton>
      </div>
      <ValueControl fixture={fixture} group={group} value={entry.value || {}} onChange={(value) => set({ value })} />
      <div className="grid grid-cols-3 items-end gap-x-3 gap-y-1.5">
        {group.type === "choice" ? (
          <Field label="Change"><p className="flex h-9 items-center text-sm text-fg-muted">At once</p></Field>
        ) : (
          <Field label={movement ? "Move time (s)" : "Fade in (s)"}>
            <SecondsInput ms={entry.fadeMs} onChange={setMove} step={movement && hasPresets ? "0.01" : "0.1"}
              aria-label={`${group.name} ${movement ? "move time" : "fade"}`} />
          </Field>
        )}
        <Field label="Hold (s)">
          <SecondsInput ms={entry.holdMs ?? 0} disabled={open} step={hasPresets ? "0.01" : "0.1"}
            onChange={setHold} aria-label={`${group.name} hold`} />
        </Field>
        <Field label="Then">
          {open ? <p className="flex h-9 items-center text-sm text-fg-muted">—</p> : (
            <select className={selectClass} value={entry.then} disabled={ends.length < 2} aria-label={`After ${group.name}`}
              onChange={(e) => set({ then: e.target.value })}>
              {ends.map((e) => <option key={e} value={e}>{ENDING_LABELS[e]}</option>)}
            </select>
          )}
        </Field>
        {hasPresets && movement && (
          <MeasureButtons group={group} label="Move time" presets={measurePresets} value={entry.fadeMs} onChange={setMove} />
        )}
        {hasPresets && !open && (
          <MeasureButtons group={group} label="Hold" presets={measurePresets} value={entry.holdMs} onChange={setHold}
            className="sm:col-start-2" />
        )}
      </div>
      {manual && !group.holdRequired ? (
        <label className="flex items-center gap-2 text-sm text-fg-secondary">
          <input type="checkbox" checked={open} onChange={(e) => set({ holdMs: e.target.checked ? null : 2000 })} />
          Hold until changed
        </label>
      ) : null}
    </div>
  );
}

export default function LookForm({ receivers, value, onChange, manual = false, measurePresets = [] }) {
  const receiver = receivers.find((r) => String(r.id) === String(value.zone)) || null;
  const fixture = lightAt(receivers, value.zone, value.fixture);
  const chosen = value.groups.map((g) => g.group);
  const usable = (receiver?.fixtures || []).filter((f) => f.type);

  // Moving to a light of the same type and mode keeps what was set up.
  const moveTo = (zone, id) => {
    const next = lightAt(receivers, zone, id);
    onChange({
      ...(sameTypeAndMode(next, fixture) ? value : blankLook(receivers, { zone, fixture: id })),
      zone, fixture: id, also: [],
    });
  };
  const toggle = (group) => onChange({
    ...value,
    groups: chosen.includes(group.id) ? value.groups.filter((g) => g.group !== group.id)
      : [...value.groups, newLookGroup(fixture, group)],
  });
  const twins = fixture ? receivers.flatMap((r) => r.fixtures
    .filter((f) => sameTypeAndMode(f, fixture) && !(r.id === receiver.id && f.id === fixture.id))
    .map((f) => ({ key: fixtureKey(r.id, f.id), text: receivers.length > 1 ? `${f.name} (${r.label})` : f.name }))) : [];

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Receiver">
          <select className={selectClass} value={value.zone}
            onChange={(e) => {
              const next = receivers.find((r) => String(r.id) === e.target.value);
              const twin = next.fixtures.find((f) => sameTypeAndMode(f, fixture)) || next.fixtures.find((f) => f.type);
              moveTo(next.id, twin?.id ?? "");
            }}>
            {!receiver ? <option value={value.zone} disabled>{value.zone ? `${value.zone} is not in the show` : "Choose…"}</option> : null}
            {receivers.map((r) => <option key={r.id} value={r.id}>{r.label !== r.id ? `${r.label} (${r.id})` : r.id}</option>)}
          </select>
        </Field>
        <Field label="Fixture" hint={fixture ? `${typeName(fixture.type)}, address ${fixture.address}` : undefined}>
          <select className={selectClass} value={value.fixture} onChange={(e) => moveTo(value.zone, e.target.value)}>
            {!fixture ? <option value={value.fixture} disabled>{usable.length ? "Choose…" : "No lights on this receiver"}</option> : null}
            {usable.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        </Field>
      </div>

      {fixture ? (
        <Field label="Channel groups">
          <div className="flex flex-wrap gap-1.5">
            {fixtureGroups(fixture).map((g) => {
              const on = chosen.includes(g.id);
              const clash = !on && groupClash(fixture, g, chosen);
              return (
                <button key={g.id} type="button" aria-pressed={on} disabled={!!clash} onClick={() => toggle(g)}
                  title={clash ? `Uses the same channel as ${clash.name}` : undefined}
                  className={cn("rounded-full border px-3 py-1 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                    on ? "border-accent bg-accent-muted font-semibold text-accent-fg" : "border-border text-fg-secondary hover:border-border-strong")}>
                  {g.name}
                </button>
              );
            })}
            {!fixtureGroups(fixture).length ? (
              <p className="text-sm text-fg-muted">This device type has no channel groups. Add some on the Inventory page.</p>
            ) : null}
          </div>
        </Field>
      ) : null}

      {fixture ? value.groups.map((entry) => {
        const group = findGroup(fixture, entry.group);
        const remove = () => onChange({ ...value, groups: value.groups.filter((g) => g.group !== entry.group) });
        return group ? (
          <GroupCard key={entry.group} {...{ fixture, group, entry, manual, measurePresets }} onRemove={remove}
            onChange={(next) => onChange({ ...value, groups: value.groups.map((g) => (g.group === entry.group ? next : g)) })} />
        ) : (
          <div key={entry.group} className="flex items-center justify-between rounded border border-warn/40 px-3 py-2 text-sm text-warn-fg">
            One group is no longer part of this device type.
            <button type="button" className="underline" onClick={remove}>Remove it</button>
          </div>
        );
      }) : null}

      {twins.length ? (
        <Field label="Also run on">
          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
            {twins.map(({ key, text }) => (
              <label key={key} className="flex items-center gap-2 text-sm text-fg-secondary">
                <input type="checkbox" checked={value.also.includes(key)}
                  onChange={(e) => onChange({ ...value, also: e.target.checked ? [...value.also, key] : value.also.filter((k) => k !== key) })} />
                {text}
              </label>
            ))}
          </div>
        </Field>
      ) : null}
    </div>
  );
}

/** Every light the look goes to: [{ zone, fixture }]. */
export function lookTargets(receivers, value) {
  return [fixtureKey(value.zone, value.fixture), ...value.also].map((key) => {
    const receiver = receivers.find((r) => key.startsWith(`${r.id}/`));
    return { zone: receiver?.id, fixture: receiver?.fixtures.find((f) => fixtureKey(receiver.id, f.id) === key) || null };
  }).filter((t) => t.fixture);
}
