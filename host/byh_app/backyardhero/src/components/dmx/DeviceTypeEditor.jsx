import React, { useEffect, useMemo, useRef, useState } from "react";
import { FiChevronDown, FiChevronRight, FiPlus, FiShare2, FiX } from "react-icons/fi";

import { Button, Field, IconButton, Modal, Slider, cn, inputClass, selectClass } from "@/design";
import { asyncConfirm } from "@/components/common/AsyncPrompt";
import { LightRating } from "@/components/inventory/LibraryFeedback";
import useAppStore from "@/store/useAppStore";
import { HARDWARE } from "@/util/clientEnv";
import { channelSender, sendDmx } from "@/util/dmxCommand";
import { dmxFeedback } from "@/util/dmxLibraryClient";
import {
  CHANNEL_ROLES, COLOR_PARTS, DEVICE_KINDS, ENDING_LABELS, GROUP_TYPES, channelText, deviceTypeId, endings,
  groupChannels, homeBytes, homeDegrees, newId, roleLabel, suggestGroups, toByte, typeName, validateDeviceType,
} from "@/util/dmx";
import { lightsUp, sourcesProblem } from "@/util/dmxSources";
import PreviewParts from "./PreviewParts";
import ShareLight from "./ShareLight";

const smallInput = "h-8 max-sm:h-10 max-sm:text-base w-full min-w-0 rounded-sm bg-surface-inset border border-border px-2 text-sm text-fg-primary focus:border-accent";
const linkButton = "text-xs font-medium text-accent hover:brightness-125 disabled:opacity-40";
// How long a tested channel stays up after its slider was last moved.
const TEST_HOLD_MS = 10000;

const newChannel = (does = "other") => ({ name: roleLabel(does), does, rest: 0, ranges: [] });
const newMode = (channels) => ({
  name: `${channels.length}-channel`, channels, groups: suggestGroups(channels),
});
const blankType = () => ({
  manufacturer: "", model: "", kind: "par", rdm: null,
  modes: [newMode(["dimmer", "r", "g", "b"].map(newChannel))],
});

function NumberInput({ value, onChange, min = 0, max = 255, className, ...rest }) {
  return (
    <input
      type="number" min={min} max={max} value={value ?? ""}
      onChange={(e) => onChange(e.target.value === "" ? min : Math.min(max, Math.max(min, Math.round(Number(e.target.value)))))}
      className={cn(smallInput, "num", className)} {...rest}
    />
  );
}

function ChannelSelect({ count, channels, value, onChange, none, ...rest }) {
  return (
    <select value={value ?? ""} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
      className={cn(smallInput, "cursor-pointer")} {...rest}>
      {none ? <option value="">{none}</option> : null}
      {Array.from({ length: count }, (_, i) => (
        <option key={i} value={i + 1}>{i + 1} {channels[i].name}</option>
      ))}
    </select>
  );
}

function RangeRows({ channel, onChange }) {
  const ranges = channel.ranges || [];
  const patch = (i, change) => onChange(ranges.map((r, n) => (n === i ? { ...r, ...change } : r)));
  return (
    <div className="flex flex-col gap-1.5 border-l-2 border-border pl-3 py-1">
      {ranges.map((r, i) => (
        <div key={i} className="grid grid-cols-[4rem_4rem_1fr_1.5rem] items-center gap-1.5 max-sm:border-b max-sm:border-border-subtle max-sm:pb-2 sm:grid-cols-[4rem_4rem_1fr_7rem_auto_1.5rem]">
          <NumberInput value={r.from} onChange={(from) => patch(i, { from })} aria-label="Range from" />
          <NumberInput value={r.to} onChange={(to) => patch(i, { to })} aria-label="Range to" />
          <input value={r.label || ""} onChange={(e) => patch(i, { label: e.target.value })}
            placeholder="What it does" className={cn(smallInput, "max-sm:col-span-4 max-sm:row-start-2")} aria-label="What the range does" />
          <select value={r.step ? "step" : "smooth"} onChange={(e) => patch(i, { step: e.target.value === "step" })}
            className={cn(smallInput, "cursor-pointer max-sm:col-span-2")} aria-label="How the range behaves">
            <option value="smooth">Changes smoothly</option>
            <option value="step">One setting</option>
          </select>
          <label className="flex items-center gap-1.5 whitespace-nowrap text-xs text-fg-secondary"
            title="Never offered as a choice, and a fade never passes through it.">
            <input type="checkbox" checked={!!r.risky} onChange={(e) => patch(i, { risky: e.target.checked })} />
            Reset or service
          </label>
          <button type="button" aria-label="Remove range" className="text-fg-muted hover:text-danger-fg max-sm:col-start-4 max-sm:row-start-1"
            onClick={() => onChange(ranges.filter((_, n) => n !== i))}><FiX /></button>
        </div>
      ))}
      <button type="button" className={cn(linkButton, "self-start")}
        onClick={() => {
          const from = Math.min(255, ranges.length ? ranges.at(-1).to + 1 : 0);
          onChange([...ranges, { from, to: 255, label: "", step: true }]);
        }}>
        + Add range
      </button>
    </div>
  );
}

function AxisFields({ label, axis, count, channels, onChange, max }) {
  if (!axis) {
    return (
      <button type="button" className={cn(linkButton, "self-start")}
        onClick={() => onChange({ channel: 1, fine: null, min: 0, max })}>+ Add {label.toLowerCase()}</button>
    );
  }
  const set = (change) => onChange({ ...axis, ...change });
  return (
    <div className="grid grid-cols-[1fr_1fr_1.5rem] sm:grid-cols-[2.5rem_1fr_1fr_4rem_4rem_1.5rem] items-end gap-1.5 text-xs text-fg-muted">
      <span className="pb-2 text-fg-secondary max-sm:col-span-2 max-sm:pb-0">{label}</span>
      <label>Channel<ChannelSelect {...{ count, channels }} value={axis.channel} onChange={(channel) => set({ channel })} /></label>
      <label>Fine channel<ChannelSelect {...{ count, channels }} none="None" value={axis.fine} onChange={(fine) => set({ fine })} /></label>
      <label>From °<NumberInput min={-720} max={720} value={axis.min} onChange={(min) => set({ min })} /></label>
      <label>To °<NumberInput min={-720} max={720} value={axis.max} onChange={(v) => set({ max: v })} /></label>
      <button type="button" aria-label={`Remove ${label}`} className="pb-2 text-fg-muted hover:text-danger-fg max-sm:col-start-3 max-sm:row-start-1 max-sm:pb-0"
        onClick={() => onChange(undefined)}><FiX /></button>
    </div>
  );
}

function GroupFields({ group, mode, onChange, onChannels }) {
  const { channels } = mode;
  const count = channels.length;
  const set = (change) => onChange({ ...group, ...change });
  const pick = { count, channels };

  if (group.type === "color") {
    const opens = group.opens || [];
    return (
      <>
        <div className="grid grid-cols-3 gap-1.5 text-xs text-fg-muted">
          {COLOR_PARTS.map((p) => (
            <label key={p.key}>{p.label}
              <ChannelSelect {...pick} none="None" value={group.channels?.[p.key]}
                onChange={(n) => {
                  const { [p.key]: _old, ...rest } = group.channels || {};
                  set({ channels: n ? { ...rest, [p.key]: n } : rest });
                }} />
            </label>
          ))}
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-fg-muted">
            Also opens. Set these with the color if it stays dark while the dimmer is closed.
          </span>
          {opens.map((o, i) => (
            <div key={i} className="grid grid-cols-[1fr_4.5rem_1.5rem] items-center gap-1.5">
              <ChannelSelect {...pick} value={o.channel} aria-label="Channel to open"
                onChange={(channel) => set({ opens: opens.map((x, n) => (n === i ? { ...x, channel } : x)) })} />
              <NumberInput value={o.value} aria-label="Open value"
                onChange={(value) => set({ opens: opens.map((x, n) => (n === i ? { ...x, value } : x)) })} />
              <button type="button" aria-label="Remove" className="text-fg-muted hover:text-danger-fg"
                onClick={() => set({ opens: opens.filter((_, n) => n !== i) })}><FiX /></button>
            </div>
          ))}
          <button type="button" className={cn(linkButton, "self-start")}
            onClick={() => set({ opens: [...opens, { channel: 1, value: 255 }] })}>+ Add channel to open</button>
        </div>
      </>
    );
  }

  if (group.type === "position") {
    const fixture = { type: { mode } };
    const setHome = (axis, degrees) => {
      const bytes = homeBytes(axis, degrees);
      onChannels(channels.map((c, i) => (i + 1 in bytes ? { ...c, rest: bytes[i + 1] } : c)));
    };
    return (
      <>
        <AxisFields label="Pan" axis={group.pan} {...pick} max={540} onChange={(pan) => set({ pan })} />
        <AxisFields label="Tilt" axis={group.tilt} {...pick} max={180} onChange={(tilt) => set({ tilt })} />
        <div className="grid grid-cols-2 gap-1.5 text-xs text-fg-muted">
          {[["pan", "Home pan °"], ["tilt", "Home tilt °"]].map(([key, label]) => group[key] && group[key].max > group[key].min ? (
            <label key={key}>{label}
              <input type="number" className={cn(smallInput, "num")} min={group[key].min} max={group[key].max}
                value={homeDegrees(fixture, group[key])}
                onChange={(e) => setHome(group[key], e.target.value)} />
            </label>
          ) : null)}
        </div>
      </>
    );
  }

  if (group.type === "level") {
    return (
      <>
        <div className="grid grid-cols-[1fr_4.5rem_4.5rem] gap-1.5 text-xs text-fg-muted">
          <label>Channel<ChannelSelect {...pick} value={group.channel} onChange={(channel) => set({ channel })} /></label>
          <label>Lowest<NumberInput value={group.from ?? 0} onChange={(from) => set({ from })} /></label>
          <label>Full<NumberInput value={group.to ?? 255} onChange={(to) => set({ to })} /></label>
        </div>
        <label className="flex items-center gap-2 text-xs text-fg-secondary">
          <input type="checkbox" checked={!!group.holdRequired} onChange={(e) => set({ holdRequired: e.target.checked })} />
          Fog or haze. It always needs a hold time and always ends off.
        </label>
      </>
    );
  }

  if (group.type === "choice") {
    const options = group.options || [];
    return (
      <>
        <label className="text-xs text-fg-muted">Channel
          <ChannelSelect {...pick} value={group.channel} onChange={(channel) => set({ channel })} />
        </label>
        {options.map((o, i) => (
          <div key={i} className="grid grid-cols-[1fr_4.5rem_1.5rem] items-center gap-1.5">
            <input value={o.label} aria-label="Choice name" className={smallInput}
              onChange={(e) => set({ options: options.map((x, n) => (n === i ? { ...x, label: e.target.value } : x)) })} />
            <NumberInput value={o.value} aria-label="Choice value"
              onChange={(value) => set({ options: options.map((x, n) => (n === i ? { ...x, value } : x)) })} />
            <button type="button" aria-label="Remove choice" className="text-fg-muted hover:text-danger-fg"
              onClick={() => set({ options: options.filter((_, n) => n !== i) })}><FiX /></button>
          </div>
        ))}
        <div className="flex gap-4">
          <button type="button" className={linkButton}
            onClick={() => set({ options: [...options, { label: `Choice ${options.length + 1}`, value: 0 }] })}>+ Add choice</button>
          {channels[group.channel - 1]?.ranges?.length ? (
            <button type="button" className={linkButton}
              onClick={() => set({ options: channels[group.channel - 1].ranges.filter((r) => !r.risky)
                .map((r) => ({ label: r.label || `${r.from}`, value: toByte(r.from) })) })}>Use the channel&apos;s ranges</button>
          ) : null}
        </div>
      </>
    );
  }

  const chosen = new Set(group.channels || []);
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-1">
      {channels.map((c, i) => (
        <label key={i} className="flex min-w-0 items-center gap-2 text-xs text-fg-secondary">
          <input type="checkbox" checked={chosen.has(i + 1)}
            onChange={(e) => {
              if (e.target.checked) chosen.add(i + 1); else chosen.delete(i + 1);
              set({ channels: [...chosen].sort((a, b) => a - b) });
            }} />
          <span className="truncate"><span className="num text-fg-muted">{i + 1}</span> {c.name}</span>
        </label>
      ))}
    </div>
  );
}

const emptyGroup = (type) => ({
  color: { channels: {}, opens: [] },
  position: { pan: { channel: 1, fine: null, min: 0, max: 540 } },
  level: { channel: 1, from: 0, to: 255 },
  choice: { channel: 1, options: [] },
  custom: { channels: [] },
}[type]);

function GroupCard({ group, type, mode, open, onToggle, onChange, onChannels, onSources, onRemove }) {
  return (
    <div className="rounded border border-border bg-surface-2">
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={onToggle} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          {open ? <FiChevronDown className="shrink-0 text-fg-muted" /> : <FiChevronRight className="shrink-0 text-fg-muted" />}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold text-fg-primary">{group.name || "Unnamed"}</span>
            <span className="block truncate text-xs text-fg-muted">
              {groupChannels(group).length ? `Channel${groupChannels(group).length > 1 ? "s" : ""} ${channelText(groupChannels(group))}` : "No channels yet"}
              {group.opens?.length ? `, also opens ${channelText(group.opens.map((o) => o.channel))}` : ""}
            </span>
          </span>
          <span className="shrink-0 text-xs text-fg-muted">{GROUP_TYPES.find((t) => t.value === group.type)?.label}</span>
        </button>
        <IconButton size="sm" label={`Remove ${group.name || "group"}`} onClick={onRemove}><FiX /></IconButton>
      </div>
      {open ? (
        <div className="flex flex-col gap-2.5 border-t border-border-subtle px-3 py-2.5">
          <div className="grid grid-cols-2 gap-1.5 text-xs text-fg-muted">
            <label>Name<input value={group.name} className={smallInput} onChange={(e) => onChange({ ...group, name: e.target.value })} /></label>
            <label>Type
              <select value={group.type} className={cn(smallInput, "cursor-pointer")}
                onChange={(e) => onChange({ id: group.id, name: group.name, type: e.target.value, ...emptyGroup(e.target.value) })}>
                {GROUP_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </label>
          </div>
          <GroupFields group={group} mode={mode} onChange={onChange} onChannels={onChannels} />
          <p className="text-xs text-fg-muted">
            Afterwards: {endings(group).map((e) => ENDING_LABELS[e].toLowerCase()).join(" or ")}.
          </p>
          {lightsUp(mode, group) ? <PreviewParts group={group} type={type} mode={mode} onChange={onSources} /> : null}
        </div>
      ) : null}
    </div>
  );
}

// One channel: a single line, or two on a phone.
const channelRow = "grid items-center gap-1.5 grid-cols-[1.75rem_1fr_5rem] sm:grid-cols-[1.75rem_1fr_1fr_4rem_5.5rem]";
const testRow = "grid items-center gap-1.5 grid-cols-[1.75rem_1fr_8rem_2.5rem] sm:grid-cols-[1.75rem_1fr_9rem_2.5rem]";

/** Add or edit a DMX device type. `type` is null for a new one. `imported` is
 *  set for a light just fetched from the DMX Library and not saved yet. */
export default function DeviceTypeEditor({ isOpen, type, imported = null, onClose, onSaved, layer = 0 }) {
  const saveDmxType = useAppStore((s) => s.saveDmxType);
  const dmxTypes = useAppStore((s) => s.dmxTypes);
  const receivers = useAppStore((s) => s.receivers);
  const [draft, setDraft] = useState(blankType);
  const [modeIndex, setModeIndex] = useState(0);
  const [openRanges, setOpenRanges] = useState(null);
  const [openGroup, setOpenGroup] = useState(null);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [testing, setTesting] = useState(null); // { receiver, address, levels }
  const startRef = useRef("");

  useEffect(() => {
    if (!isOpen) return;
    const start = type ? JSON.parse(JSON.stringify(type)) : blankType();
    startRef.current = JSON.stringify(start);
    setDraft(start);
    setModeIndex(0);
    setOpenRanges(null);
    setOpenGroup(null);
    setError(null);
    setTesting(null);
  }, [isOpen, type]);

  const sender = useMemo(() => channelSender((problem) => setError(problem)), []);
  useEffect(() => () => sender.stop(), [sender]);

  const mode = draft.modes[modeIndex] || draft.modes[0];
  const setMode = (change) => setDraft((d) => ({
    ...d, modes: d.modes.map((m, i) => (i === modeIndex ? { ...m, ...change } : m)),
  }));
  const setChannel = (i, change) => setMode({ channels: mode.channels.map((c, n) => (n === i ? { ...c, ...change } : c)) });
  const setGroup = (id, next) => setMode({ groups: mode.groups.map((g) => (g.id === id ? next : g)) });
  const dmxReceivers = Object.entries(receivers || {}).filter(([, r]) => Array.isArray(r.fixtures));

  const setCount = (count) => {
    const channels = mode.channels.slice(0, count);
    while (channels.length < count) channels.push(newChannel());
    // Keep a name that only counts the channels in step with them.
    setMode({ channels, ...(/^\d+-channel$/.test(mode.name) && { name: `${count}-channel` }) });
  };

  const setRole = (i, does) => {
    const c = mode.channels[i];
    setChannel(i, { does, ...((!c.name || c.name === roleLabel(c.does)) && { name: roleLabel(does) }) });
  };

  const suggest = async () => {
    if (mode.groups.length && !(await asyncConfirm(
      "Replace these groups with new suggestions? Looks already using this light may need choosing again."))) return;
    // New groups get new IDs, so the preview works its parts out again too.
    setMode({ groups: suggestGroups(mode.channels), sources: undefined });
    setOpenGroup(null);
  };

  const close = async () => {
    if (JSON.stringify(draft) !== startRef.current
      && !(await asyncConfirm({ message: "Discard your changes to this device type?", destructive: true }))) return;
    onClose();
  };

  const save = async () => {
    const drawn = draft.modes.map((m) => [m.name, sourcesProblem(m.sources)]).find(([, p]) => p);
    const problem = validateDeviceType(draft) || (drawn && `${drawn[0]}, ${drawn[1]}`);
    if (problem) { setError(problem); return; }
    // A maker and model can only be listed once.
    const listed = !draft.id && dmxTypes?.[deviceTypeId(draft)];
    if (listed && !(await asyncConfirm(
      `${typeName(listed)} is already in your list. Replace it? Lights already set up on a receiver will use the new version.`))) return;
    setSaving(true);
    setError(null);
    try {
      // Not inside the call: without an onSaved it would never run.
      const saved = await saveDmxType(listed ? { ...draft, id: listed.id } : draft);
      const { id, receipt } = saved.library || {};
      // Counts the import. Opening the saved type later tries again.
      if (imported && receipt) dmxFeedback({ action: "pull", id, receipt }).catch(() => {});
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(err?.response?.data?.error || "The device type could not be saved.");
    } finally {
      setSaving(false);
    }
  };

  const testChannel = (i, value) => {
    setTesting((t) => ({ ...t, levels: { ...t.levels, [i]: value } }));
    sender.send(testing.receiver, testing.address + i, [value], TEST_HOLD_MS);
  };
  const stopTest = () => {
    sender.stop();
    if (Object.keys(testing.levels).length) {
      sendDmx({
        type: "dmx_channels", receiver: testing.receiver, channel: testing.address,
        values: mode.channels.map((c) => toByte(c.rest)), hold_ms: 0,
      });
    }
    setTesting(null);
  };
  const leaveTest = () => { if (testing) stopTest(); };

  const grouped = new Set(mode.groups.flatMap((g) => [...groupChannels(g), ...(g.opens || []).map((o) => o.channel)]));
  const loose = mode.channels.map((_, i) => i + 1).filter((n) => !grouped.has(n));

  return (
    <>
    <Modal
      isOpen={isOpen} onClose={() => { leaveTest(); close(); }} layer={layer} size="3xl"
      dismissOnBackdrop={false} dismissOnEscape={!sharing}
      eyebrow="DMX device type" title={[draft.manufacturer, draft.model].filter(Boolean).join(" ") || "New device type"}
      footerStart={error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      footer={<>
        {draft.id ? <Button leading={<FiShare2 />} onClick={() => { leaveTest(); setSharing(true); }}>Share</Button> : null}
        <Button onClick={() => { leaveTest(); close(); }}>Cancel</Button>
        <Button variant="primary" loading={saving} onClick={() => { leaveTest(); save(); }}>Save<span className="max-sm:hidden">&nbsp;device type</span></Button>
      </>}
    >
      <div className="flex flex-col gap-4">
        {imported ? (
          <p className="rounded border border-warn/40 bg-warn-bg p-3 text-sm text-warn-fg">
            Check this against the light&apos;s manual before you save it.
            {draft.source ? " The resting values and channel groups were worked out from what each channel does." : ""}
            {imported.tested ? " The person who shared it tested it on a real light." : " It is not marked as tested on a real light."}
          </p>
        ) : null}
        {draft.source ? (
          <p className="text-xs text-fg-muted">
            From the <a className="underline hover:text-fg-secondary" href={draft.source.url} target="_blank" rel="noreferrer">{draft.source.name}</a>, used under the MIT license.
          </p>
        ) : null}
        {!imported && type ? <LightRating type={type} /> : null}
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Manufacturer">
            <input className={inputClass} value={draft.manufacturer} autoFocus={!type}
              onChange={(e) => setDraft({ ...draft, manufacturer: e.target.value })} />
          </Field>
          <Field label="Model">
            <input className={inputClass} value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} />
          </Field>
          <Field label="Kind">
            <select className={selectClass} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
              {DEVICE_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </select>
          </Field>
        </div>

        <div className="flex flex-wrap items-end gap-3 border-t border-border-subtle pt-4">
          {draft.modes.length > 1 ? (
            <Field label="Mode" className="w-44">
              <select className={selectClass} value={modeIndex}
                onChange={(e) => { leaveTest(); setModeIndex(Number(e.target.value)); setOpenGroup(null); setOpenRanges(null); }}>
                {draft.modes.map((m, i) => <option key={i} value={i}>{m.name || "Unnamed mode"}</option>)}
              </select>
            </Field>
          ) : null}
          <Field label="Mode name" className="w-44">
            <input className={inputClass} value={mode.name} onChange={(e) => setMode({ name: e.target.value })} />
          </Field>
          <Field label="Channels" className="w-24">
            <input type="number" min={1} max={512} className={cn(inputClass, "num")} value={mode.channels.length}
              onChange={(e) => { const n = Math.round(Number(e.target.value)); if (n >= 1 && n <= 512) setCount(n); }} />
          </Field>
          <Button variant="ghost" leading={<FiPlus />} title="Starts as a copy of this one"
            onClick={() => {
              leaveTest();
              setDraft((d) => ({ ...d, modes: [...d.modes, { ...JSON.parse(JSON.stringify(mode)), name: "" }] }));
              setModeIndex(draft.modes.length);
            }}>
            Add mode
          </Button>
          {draft.modes.length > 1 ? (
            <Button variant="ghost" onClick={async () => {
              if (!(await asyncConfirm({ message: `Remove the mode ${mode.name || "without a name"}?`, destructive: true }))) return;
              leaveTest();
              setDraft((d) => ({ ...d, modes: d.modes.filter((_, i) => i !== modeIndex) }));
              setModeIndex(0);
            }}>Remove mode</Button>
          ) : null}
        </div>

        {testing ? (
          <div className="flex flex-wrap items-end gap-3 rounded border border-accent/40 bg-accent-muted/30 p-3">
            <Field label="Receiver" className="w-48">
              <select className={selectClass} value={testing.receiver}
                onChange={(e) => setTesting({ ...testing, receiver: e.target.value, levels: {} })}>
                {dmxReceivers.map(([id, r]) => <option key={id} value={id}>{r.label && r.label !== id ? `${r.label} (${id})` : id}</option>)}
              </select>
            </Field>
            <Field label="The light's address" className="w-32">
              <input type="number" min={1} max={512} className={cn(inputClass, "num")} value={testing.address}
                onChange={(e) => setTesting({ ...testing, address: Math.min(512, Math.max(1, Math.round(Number(e.target.value)) || 1)), levels: {} })} />
            </Field>
            <p className="min-w-48 flex-1 text-sm text-fg-secondary">
              Move a slider to send that channel. It goes back to zero {TEST_HOLD_MS / 1000} seconds after you let go.
            </p>
            <Button onClick={stopTest}>Stop testing</Button>
          </div>
        ) : null}

        <div className="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <div className="min-w-0">
            <div className={cn("pb-1.5 text-xs font-semibold text-fg-secondary", testing ? testRow : channelRow)}>
              <span>Ch</span><span>Name</span>
              {testing ? <><span>Level</span><span /></> : <><span className="max-sm:hidden">What it does</span><span>At rest</span><span className="max-sm:hidden">Ranges</span></>}
            </div>
            <div className="flex flex-col gap-1">
              {mode.channels.map((c, i) => (
                <React.Fragment key={i}>
                  <div className={cn(testing ? testRow : channelRow, "max-sm:border-b max-sm:border-border-subtle max-sm:py-1.5")}>
                    <span className="num text-sm text-fg-muted">{i + 1}</span>
                    {testing ? (
                      <>
                        <span className="truncate text-sm text-fg-primary">{c.name}</span>
                        <Slider min={0} max={255} value={testing.levels[i] ?? toByte(c.rest)} ariaLabel={`Level of channel ${i + 1}`}
                          onChange={(e) => testChannel(i, Number(e.target.value))} />
                        <span className="num text-right text-sm text-fg-secondary">{testing.levels[i] ?? toByte(c.rest)}</span>
                      </>
                    ) : (
                      <>
                        <input value={c.name} className={smallInput} aria-label={`Name of channel ${i + 1}`}
                          onChange={(e) => setChannel(i, { name: e.target.value })} />
                        <select value={c.does || "other"} className={cn(smallInput, "cursor-pointer max-sm:col-start-2 max-sm:row-start-2")}
                          aria-label={`What channel ${i + 1} does`} onChange={(e) => setRole(i, e.target.value)}>
                          {CHANNEL_ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                        </select>
                        <NumberInput value={c.rest} onChange={(rest) => setChannel(i, { rest })} aria-label={`Resting value of channel ${i + 1}`} />
                        <button type="button" className={cn(linkButton, "text-left max-sm:col-start-3 max-sm:row-start-2 max-sm:h-10")} aria-expanded={openRanges === i}
                          onClick={() => setOpenRanges(openRanges === i ? null : i)}>
                          {c.ranges?.length ? `${c.ranges.length} range${c.ranges.length === 1 ? "" : "s"}` : "0 to 255"}
                        </button>
                      </>
                    )}
                  </div>
                  {!testing && openRanges === i ? <RangeRows channel={c} onChange={(ranges) => setChannel(i, { ranges })} /> : null}
                </React.Fragment>
              ))}
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-fg-secondary">Channel groups</span>
              <button type="button" className={linkButton} onClick={suggest}>Suggest groups</button>
            </div>
            {mode.groups.map((g) => (
              <GroupCard key={g.id} group={g} type={draft} mode={mode} open={openGroup === g.id}
                onToggle={() => setOpenGroup(openGroup === g.id ? null : g.id)}
                onChange={(next) => setGroup(g.id, next)} onChannels={(channels) => setMode({ channels })}
                onSources={(sources) => setMode({ sources })}
                onRemove={() => setMode({
                  groups: mode.groups.filter((x) => x.id !== g.id),
                  ...(mode.sources && { sources: mode.sources.filter((s) => s.color !== g.id && s.level !== g.id) }),
                })} />
            ))}
            {!mode.groups.length ? (
              <p className="text-sm text-fg-muted">
                A group is what you pick when you add a look to a show. Say what each channel does, then press Suggest groups.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2 pt-1">
              <Button size="sm" leading={<FiPlus />} onClick={() => {
                const id = newId("g", mode.groups.map((g) => g.id));
                setMode({ groups: [...mode.groups, { id, name: "New group", type: "level", ...emptyGroup("level") }] });
                setOpenGroup(id);
              }}>Add group</Button>
              {!testing && HARDWARE ? (
                <Button size="sm" disabled={!dmxReceivers.length}
                  title={dmxReceivers.length ? "Send one channel at a time to a real light" : "Add a DMX receiver first"}
                  onClick={() => setTesting({ receiver: dmxReceivers[0][0], address: 1, levels: {} })}>
                  Test on a light
                </Button>
              ) : null}
            </div>
            {loose.length ? <p className="text-xs text-fg-muted">Not in a group: {channelText(loose)}</p> : null}
          </div>
        </div>
      </div>
    </Modal>
    {sharing ? <ShareLight type={draft} layer={layer + 1} onClose={() => setSharing(false)} /> : null}
    </>
  );
}
