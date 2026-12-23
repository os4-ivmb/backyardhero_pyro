import React, { useState } from "react";
import { Badge, Table, THead, TH, TBody, TR, TD, cn, inputClass, selectClass } from "@/design";
import { GROUP_TYPES, channelText, kindLabel, roleLabel, typeName } from "@/util/dmx";
import { patternOf, sourcesOf } from "@/util/dmxSources";

const span = (from, to) => from === to ? from : `${from}–${to}`;
const missing = (mode) => mode.channels.filter(c => c.rest == null).length;
const different = (a, b) => JSON.stringify(a) !== JSON.stringify(b);

function RestInput({ mode, number, ranges, onRest, busy }) {
  const [error, setError] = useState("");
  const commit = ({ currentTarget: input }) => {
    if (busy) return;
    if (!input.validity.valid) return setError("Enter a whole number from 0 to 255.");
    if (!input.value) return;
    const value = input.valueAsNumber;
    if (ranges?.some(r => r.risky && value >= r.from && value <= r.to)) {
      return setError("Choose a value outside the service range.");
    }
    onRest(mode, number, value);
  };
  return (
    <div className="w-20 ml-auto">
      <input className={cn(inputClass, "num text-right disabled:opacity-50", error ? "border-danger" : "border-warn/60")}
        type="number" min={0} max={255} step={1} inputMode="numeric" placeholder="0–255"
        disabled={busy} aria-label={`${mode}, channel ${number} resting value`} aria-invalid={!!error}
        onChange={() => setError("")} onBlur={commit}
        onKeyDown={e => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }} />
      {error && <span role="alert" className="block text-xs text-danger-fg">{error}</span>}
    </div>
  );
}

function Channel({ row }) {
  const role = roleLabel(row.does);
  return (
    <>
      <span className="font-medium">{row.name}</span>
      {row.name !== role && <span className="ml-2 text-xs text-fg-muted">{role}</span>}
      {row.ranges?.length > 0 && (
        <ul className="mt-1 space-y-1 text-xs">
          {row.ranges.map((r, i) => (
            <li key={i} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-fg-secondary">
              <span className="num font-mono text-fg-primary">{span(r.from, r.to)}</span>
              <span>{r.label}</span>
              {r.risky ? <Badge tone="warn" size="xs">Reset or service</Badge>
                : <span className="text-fg-muted">{r.step ? "Fixed" : "Smooth"}</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function groupDetails(g) {
  if (g.type === "color") {
    const parts = Object.entries(g.channels).map(([part, n]) => `${part.toUpperCase()} ${n}`);
    const opens = (g.opens || []).map(o => `Opens ch ${o.channel} at ${o.value}`);
    return [...parts, ...opens].join(" · ");
  }
  if (g.type === "position") {
    return ["pan", "tilt"].filter(part => g[part]).map(part => {
      const { channel, fine, min, max } = g[part];
      return `${roleLabel(part)} ch ${channel}${fine ? ` + fine ${fine}` : ""} (${min}° to ${max}°)`;
    }).join(" · ");
  }
  if (g.type === "level") return `Ch ${g.channel} · ${span(g.from, g.to)}${g.holdRequired ? " · Timed hold" : ""}`;
  if (g.type === "choice") return `Ch ${g.channel} · ${g.options.map(o => `${o.value} ${o.label}`).join(" · ")}`;
  return `Ch ${channelText(g.channels)}`;
}

function Groups({ mode, previous }) {
  const groups = mode.groups || [];
  const saved = previous?.groups || [];
  const removed = saved.filter(old => !groups.some(g => g.id === old.id));
  return (
    <div>
      <h4 className="mb-1.5 text-sm font-semibold text-fg-primary">Control groups</h4>
      {!groups.length && <p className="text-xs text-fg-muted">No groups in this mode.</p>}
      <ul className="divide-y divide-border-subtle">
        {[...groups, ...removed].map((g, i) => {
          const old = saved.find(item => item.id === g.id);
          const status = i >= groups.length ? "Removed" : !previous ? null : !old ? "Added" : different(old, g) ? "Changed" : null;
          return (
            <li key={g.id} className="grid gap-x-3 gap-y-1 py-2 text-xs sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-fg-primary">{g.name}</span>
                <span className="text-fg-muted">{GROUP_TYPES.find(t => t.value === g.type)?.label}</span>
                {status && <Badge size="xs" tone={status === "Removed" ? "warn" : "neutral"}>{status}</Badge>}
              </div>
              <div className="text-fg-secondary">
                {groupDetails(g)}
                {status === "Changed" && <p className="mt-1 text-fg-muted">Previously {old.name} · {groupDetails(old)}</p>}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function partDetails(mode, part) {
  const named = id => mode.groups?.find(g => g.id === id)?.name || "a missing group";
  return [
    patternOf(part.pattern).label + (part.angle ? `, ${part.angle}°` : ""),
    `Lit by ${named(part.color || part.level)}`,
    part.pan && `Pans with ${named(part.pan)}`, part.tilt && `Tilts with ${named(part.tilt)}`,
  ].filter(Boolean).join(" · ");
}

function PreviewParts({ type, mode, previousType, previous }) {
  const describe = (t, m) => sourcesOf(t, m).map(s => `${s.name}: ${partDetails(m, s)}`);
  const parts = sourcesOf(type, mode);
  const old = previous && describe(previousType, previous);
  const changed = old && different(old, describe(type, mode));
  return (
    <div>
      <h4 className="mb-1.5 flex flex-wrap items-center gap-1.5 text-sm font-semibold text-fg-primary">
        In the 3D preview {changed && <Badge size="xs">Changed</Badge>}
      </h4>
      {!parts.length && <p className="text-xs text-fg-muted">This mode shows no light.</p>}
      <ul className="divide-y divide-border-subtle">
        {parts.map(part => (
          <li key={part.id} className="grid gap-x-3 gap-y-1 py-2 text-xs sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <span className="font-medium text-fg-primary">{part.name}</span>
            <span className="text-fg-secondary">{partDetails(mode, part)}</span>
          </li>
        ))}
      </ul>
      {!mode.sources && parts.length > 0 && <p className="text-xs text-fg-muted">Worked out from the groups above.</p>}
      {changed && (
        <details className="mt-1 text-xs text-fg-secondary">
          <summary className="cursor-pointer text-fg-muted hover:text-fg-primary">Previous preview</summary>
          <ul className="mt-1 space-y-1">{old.map((line, i) => <li key={i}>{line}</li>)}</ul>
          {!old.length && <p>It showed no light.</p>}
        </details>
      )}
    </div>
  );
}

/** The parent owns the pending draft. A resting byte only revises that draft. */
export default function McpDmxReview({ before, after, onRest, busy }) {
  const modes = after.modes.map(mode => {
    const previous = before?.modes.find(m => m.name === mode.name);
    const status = !previous ? "New" : different(previous, mode) ? "Changed" : "Unchanged";
    return { mode, previous, status, unknown: missing(mode) };
  });
  const [selected, setSelected] = useState(() => (
    modes.find(m => m.unknown) || modes.find(m => m.status !== "Unchanged") || modes[0]
  ).mode.name);
  const { mode, previous, status, unknown } = modes.find(m => m.mode.name === selected) || modes[0];
  const removed = previous?.channels.slice(mode.channels.length) || [];
  const serviceCount = mode.channels.filter(c => c.ranges?.some(r => r.risky)).length;
  return (
    <section aria-label="DMX device type" className="min-w-0 space-y-3 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-semibold text-fg-primary">{typeName(after)}</h3>
          <p className="text-xs text-fg-secondary">
            {kindLabel(after.kind)}
            {before && before.kind !== after.kind && ` (previously ${kindLabel(before.kind)})`}
          </p>
        </div>
        {modes.length > 1 && (
          <select aria-label="Channel mode" className={cn(selectClass, "sm:max-w-72")} disabled={busy}
            value={mode.name} onChange={e => setSelected(e.target.value)}>
            {modes.map(m => (
              <option key={m.mode.name} value={m.mode.name}>
                {m.mode.name} · {m.status}{m.unknown ? ` · ${m.unknown} missing` : ""}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
        {modes.length === 1 && <span className="font-semibold text-fg-primary">{mode.name}</span>}
        <Badge size="xs">{status}</Badge>
        <span>{mode.channels.length} {mode.channels.length === 1 ? "channel" : "channels"}</span>
        {serviceCount > 0 && <Badge tone="warn" size="xs">Service ranges</Badge>}
        {unknown > 0 && <span className="text-warn-fg">{unknown} missing resting {unknown === 1 ? "value" : "values"}</span>}
      </div>
      {unknown > 0 && (
        <p className="text-xs text-warn-fg">
          Check the resting values against the manual or your channel list. {onRest
            ? "Press Enter or leave each field to update the draft."
            : "Unknown values need confirmation before saving."}
        </p>
      )}
      <Table>
        <THead><TH className="w-10">Ch</TH><TH>Channel <span className="max-sm:hidden">and ranges</span></TH><TH align="right" className="w-24">At rest</TH></THead>
        <TBody>
          {[...mode.channels, ...removed].map((row, i) => {
            const old = previous?.channels[i];
            const deleted = i >= mode.channels.length;
            const changed = old && different(row, old);
            const label = deleted ? "Removed" : changed ? "Changed" : previous && !old ? "Added" : null;
            return (
              <TR key={`${after.id}-${mode.name}-${i}`} attention={deleted || row.rest == null} selected={changed}>
                <TD numeric className="align-top py-2.5">{i + 1}</TD>
                <TD className="py-2">
                  {label && <Badge size="xs" tone={deleted ? "warn" : "neutral"} className="mr-2">{label}</Badge>}
                  <Channel row={row} />
                  {changed && (
                    <details className="mt-1 text-xs text-fg-secondary">
                      <summary className="cursor-pointer text-fg-muted hover:text-fg-primary">Previous channel</summary>
                      <Channel row={old} />
                    </details>
                  )}
                </TD>
                <TD numeric className="align-top py-2.5">
                  {changed && old.rest != null && old.rest !== row.rest && <del className="mr-2 text-fg-muted">{old.rest}</del>}
                  {row.rest != null ? row.rest : onRest && !deleted
                    ? <RestInput mode={mode.name} number={i + 1} ranges={row.ranges} onRest={onRest} busy={busy} />
                    : <span className="text-warn-fg">Unknown</span>}
                </TD>
              </TR>
            );
          })}
        </TBody>
      </Table>
      <Groups mode={mode} previous={previous} />
      {after.kind !== "fogger" && <PreviewParts type={after} mode={mode} previousType={before} previous={previous} />}
    </section>
  );
}
