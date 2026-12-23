import React, { useEffect, useMemo, useState } from "react";
import { Badge, Button, cn, fieldLabelClass, inputClass } from "@/design";

const fields = [
  ["name", "Pack name"],
  ["fuse_delay", "Fuse delay (s)"],
  ["lift_delay", "Lift delay (s)"],
];
const blank = value => value == null || String(value).trim() === "";

function ShellLabel({ shell, description }) {
  const tags = shell.effects.map(tag => tag.replaceAll("_", " ").toLowerCase()).join(" · ");
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere]">
      {description && <span>{description}</span>}
      {shell.colors.length > 0 && (
        <span className="inline-flex flex-wrap gap-1">
          {shell.colors.map((color, i) => (
            <span key={i} title={color} className="h-3 w-3 rounded-full border border-white/25"
              style={{ backgroundColor: color }}>
              <span className="sr-only">{color}</span>
            </span>
          ))}
        </span>
      )}
      {tags && <span className="text-xs text-fg-secondary">{tags}</span>}
      {!description && !tags && !shell.colors.length && (
        <span className="text-fg-secondary">{shell.has_visual ? "Preview only" : "Unidentified"}</span>
      )}
    </span>
  );
}

// Key the local corrections to the proposal revision, never the selected preview.
export default function McpPackReview(props) {
  return props.after ? <PackFields key={props.after.revision} {...props} /> : null;
}

function PackFields({ before, after, evidence = [], unresolved = [], selectedNumber, onSelect, onEdit, onDirtyChange, busy }) {
  const [edits, setEdits] = useState({});
  const [notes, setNotes] = useState({});
  const rows = useMemo(() => {
    const prior = new Map(before?.shells.map(s => [s.number, s]));
    return after.shells.map(shell => {
      const previous = prior.get(shell.number);
      const previewChanged = previous && JSON.stringify(previous.simulation3d) !== JSON.stringify(shell.simulation3d);
      const changed = previous && (previewChanged || previous.description !== shell.description ||
        JSON.stringify(previous.colors) !== JSON.stringify(shell.colors) ||
        JSON.stringify(previous.effects) !== JSON.stringify(shell.effects));
      return { shell, previous, changed, previewChanged };
    });
  }, [before, after]);
  const sources = new Map(evidence.map(e => [e.number, e.source]));
  const unknown = new Set(unresolved);
  const selected = after.shells.find(s => s.number === selectedNumber);
  const custom = after.shells.filter(s => s.has_visual).length;

  const patch = {};
  const invalid = new Set();
  for (const [key, raw] of Object.entries(edits)) {
    const value = raw.trim();
    if (blank(after[key]) && !value) continue;
    if (!value || (key !== "name" && (!Number.isFinite(Number(value)) || Number(value) < 0))) {
      invalid.add(key);
    } else if (key === "name" ? value !== after.name : blank(after[key]) || Number(value) !== Number(after[key])) {
      patch[key] = key === "name" ? value : Number(value);
    }
  }
  const corrections = after.shells.filter(s => notes[s.number] != null && notes[s.number].trim() !== s.description);
  if (corrections.length) patch.shells = corrections.map(({ number }) => ({ number, description: notes[number].trim() }));
  const dirty = Object.keys(patch).length > 0 || invalid.size > 0;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  return (
    <section aria-label="Shell pack review" className="min-w-0 space-y-3">
      {after.manufacturer && (
        <p className="break-words text-sm text-fg-secondary">
          {after.manufacturer}
          {before && before.manufacturer !== after.manufacturer && ` · Previously ${before.manufacturer || "unset"}`}
        </p>
      )}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_7rem_7rem]">
        {fields.map(([key, label]) => (
          <label key={key} className={cn("min-w-0", key === "name" && "col-span-2 sm:col-span-1")}>
            <span className={fieldLabelClass}>{label}</span>
            {onEdit ? (
              <input className={inputClass} disabled={busy} placeholder="Required" aria-invalid={invalid.has(key)}
                {...(key === "name" ? { type: "text", maxLength: 250 } : { type: "number", min: 0, step: "any" })}
                value={edits[key] ?? after[key] ?? ""}
                onChange={event => setEdits({ ...edits, [key]: event.target.value })} />
            ) : <span className="break-words text-sm text-fg-primary">{blank(after[key]) ? "Missing" : after[key]}</span>}
            {before && String(before[key] ?? "") !== String(after[key] ?? "") && (
              <span className="block break-words text-xs text-fg-secondary">Previously {blank(before[key]) ? "unset" : before[key]}</span>
            )}
          </label>
        ))}
      </div>
      {invalid.size > 0 && <p role="alert" className="text-xs text-danger-fg">Keep the pack name and use zero or more seconds for each delay.</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-secondary">
        <span className="font-semibold text-fg-primary">
          {after.shells.length} numbered {after.shells.length === 1 ? "shell" : "shells"}
        </span>
        <span>{custom} custom {custom === 1 ? "preview" : "previews"}</span>
        {unknown.size > 0 && <Badge size="xs" tone="warn">{unknown.size} unidentified</Badge>}
      </div>
      <ol className="max-h-[min(42vh,24rem)] divide-y divide-border-subtle overflow-y-auto rounded-sm border border-border bg-surface-1">
        {rows.map(({ shell, previous, changed, previewChanged }) => {
          const { number } = shell;
          const edited = corrections.includes(shell);
          const active = selectedNumber === number;
          return (
            <li key={number}>
              <button type="button" aria-pressed={active} onClick={() => onSelect(number)}
                className={cn("flex w-full items-start gap-2 border-l-2 px-2 py-2 text-left text-sm text-fg-primary",
                  active ? "border-accent bg-accent-muted/40" : "border-transparent hover:bg-surface-2")}>
                <span className={cn("num w-8 shrink-0 font-semibold", unknown.has(number) && "text-warn-fg")}>#{number}</span>
                <span className="min-w-0 flex-1">
                  <ShellLabel shell={shell} description={notes[number] ?? shell.description} />
                  {sources.has(number) && (
                    <span className="block text-xs text-fg-secondary [overflow-wrap:anywhere]">Source · {sources.get(number)}</span>
                  )}
                  {changed && (
                    <span className="block text-xs text-fg-secondary">
                      Previously <ShellLabel shell={previous} description={previous.description} />
                      {previewChanged && (previous.has_visual ? " · Custom preview replaced" : " · Preview added")}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1">
                  {edited ? <Badge size="xs" tone="accent">Edited</Badge> :
                    before && !previous ? <Badge size="xs">New</Badge> :
                    changed && <Badge size="xs" tone="accent">Changed</Badge>}
                  {shell.has_visual && <span className="text-xs text-fg-secondary">Custom 3D</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      {onEdit && (
        <div className="flex flex-wrap items-end gap-2">
          {selected ? (
            <label className="min-w-0 flex-1 basis-48">
              <span className={fieldLabelClass}>Description for #{selected.number}</span>
              <input className={inputClass} disabled={busy} maxLength={2000} placeholder="Enter the label text"
                value={notes[selected.number] ?? selected.description}
                onChange={event => setNotes({ ...notes, [selected.number]: event.target.value })} />
            </label>
          ) : <span className="mr-auto text-xs text-fg-secondary">Select a shell to edit its description.</span>}
          <Button type="button" size="md" disabled={busy || !dirty || invalid.size > 0}
            onClick={() => onEdit(patch)}>Update review</Button>
        </div>
      )}
    </section>
  );
}
