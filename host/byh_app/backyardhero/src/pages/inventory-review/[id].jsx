import React, { useEffect, useMemo, useState } from "react";
import Head from "next/head";
import { FiBox, FiCheck, FiLayers, FiPackage, FiSliders, FiZap } from "react-icons/fi";
import { Badge, Button, cn } from "@/design";
import McpDmxReview from "@/components/inventory/McpDmxReview";
import McpPackReview from "@/components/inventory/McpPackReview";
import McpShowEditReview from "@/components/inventory/McpShowEditReview";
import McpPieceReview, { PieceVideo, pieceSaveLabel } from "@/components/inventory/McpPieceReview";
import McpStockReview from "@/components/inventory/McpStockReview";
import McpVisualReview from "@/components/inventory/McpVisualReview";
import { generateEffect, withEffect } from "@/util/simulation/effects";

export function getServerSideProps({ params, res }) {
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "private, no-store");
  return { props: { id: params.id } };
}

const kinds = {
  dmx_propose: [FiSliders, "DMX device type", "Check each mode against the device manual or the channel list you supplied. Saving adds or updates the local type without assigning a fixture."],
  shell_pack_propose: [FiLayers, "Numbered shell pack", "Select a number to inspect its preview. Pack definitions do not change stock counts."],
  piece_propose: [FiBox, "Inventory piece", "Compare the 3D preview with the product video and check the timing and colors before saving."],
  stock_propose: [FiPackage, "Counts and costs", "Check the case quantities and prices against your order. Unit cost is averaged with the stock you already have. Lines with a warning start unselected."],
  visual_propose: [FiBox, "3D visuals", "Check each preview before saving. Stock, shot timing profiles and shows stay unchanged."],
  show_edit_propose: [FiZap, "Show changes", "Check every cue and rack below. Nothing changes until you save. Audio, lights and map positions of other receivers stay as they are."],
  visual_preview: [FiBox, "3D preview", "Explore the visual and export a copy. This preview cannot change inventory."],
};

function Pack({ item, busy, submit, onDirtyChange }) {
  const { after, before, unresolved, references } = item;
  const [number, select] = useState(() => after.shells.find(s => s.has_visual)?.number ??
    after.shells.find(s => !unresolved.includes(s.number))?.number ?? 1);
  const shell = after.shells.find(s => s.number === number);
  const preview = useMemo(() => {
    if (shell.has_visual) return after;
    if (unresolved.includes(number)) return null;
    const effect = generateEffect(after, undefined, shell);
    return { ...after, metadata: withEffect(after.metadata, effect, number) };
  }, [after, shell, number, unresolved]);
  const targets = useMemo(() => [{ shell_number: number }], [number]);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <McpPackReview {...item} busy={busy} selectedNumber={number} onSelect={select}
        onDirtyChange={onDirtyChange} onEdit={patch => submit({ action: "edit_pack", patch })} />
      <div className="min-w-0 space-y-3">
        <PieceVideo video={item.video} isNew={!before} />
        {preview ? <McpVisualReview after={preview} before={before} targets={targets} /> :
          <p className="grid min-h-48 place-items-center rounded border border-dashed border-border text-sm text-fg-secondary">
            Add a description for shell #{number} to see a preview.
          </p>}
        {preview && !shell.has_visual &&
          <p className="text-xs text-fg-secondary">Automatic estimate from the label. No custom visual will be saved for this number.</p>}
        {references && <p className="text-xs text-fg-secondary">
          Referenced by {references.show_ids.length} shows and {references.rack_ids.length} racks.
        </p>}
      </div>
    </div>
  );
}

async function request(id, body, signal) {
  const response = await fetch("/api/agent/inventory/" + encodeURIComponent(id), {
    method: body ? "POST" : "GET", signal,
    headers: { "X-BYH-Inventory-Review": "1", "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Review unavailable.");
  return result;
}

function Notices({ item }) {
  return (
    <>
      {item.blockers?.length > 0 && (
        <ul className="max-h-36 overflow-auto rounded border border-warn/40 bg-warn-bg px-4 py-2 text-sm text-warn-fg">
          {item.blockers.map((text, i) => <li key={i}>{text}</li>)}
        </ul>
      )}
      {item.warnings?.length > 0 && (
        <details open={item.warnings.length < 5} className="text-sm text-fg-secondary">
          <summary className="cursor-pointer text-fg-primary">Review notes ({item.warnings.length})</summary>
          <ul className="mt-1 max-h-40 list-inside list-disc overflow-auto">
            {item.warnings.map((text, i) => <li key={i}>{text}</li>)}
          </ul>
        </details>
      )}
    </>
  );
}

function nextDecision(items) {
  const pending = items.findIndex(row => row.status === "pending");
  return pending >= 0 ? pending : items.findIndex(row => row.status === "stale");
}

const ready = row => row.status === "pending" && !row.blockers.length;

function Review({ id }) {
  const [review, setReview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [index, select] = useState(0);
  const [selected, setSelected] = useState([]);
  useEffect(() => {
    const controller = new AbortController();
    request(id, null, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      select(Math.max(0, nextDecision(data.items)));
      // An order is reviewed as one table. Start with every line that has no
      // warning, so a doubtful case quantity is never saved unseen.
      if (data.kind === "stock_propose") {
        setSelected(data.items.flatMap((row, i) => ready(row) && !row.warnings.length ? [i] : []));
      }
      setReview(data);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [id]);
  if (!review) return <p role="status" className="p-8">{error || "Opening review…"}</p>;
  const { kind, items } = review;
  const [Icon, title, hint] = kinds[kind];
  const item = items[index];
  const stock = kind === "stock_propose";
  const batch = !stock && items.length > 1;
  const pending = item.status === "pending";
  const savable = items.flatMap((row, i) => ready(row) ? [i] : []);
  const submit = async data => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await request(id, { revision: review.revision, ...data });
      setReview(next);
      if (data.indices) {
        setSelected(current => current.filter(i => !data.indices.includes(i)));
        const remaining = nextDecision(next.items);
        if (remaining >= 0) select(remaining);
      }
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  // Clearing every line of an order must not fall back to the first one.
  const indices = selected.length || stock ? selected : [index];
  const saveLabel = stock ? "Save changes (" + selected.length + ")" : selected.length ? "Save selected (" + selected.length + ")" :
    kind === "piece_propose" ? pieceSaveLabel(item) :
    kind === "dmx_propose" ? "Save device type" : kind === "shell_pack_propose" ? "Save pack" : kind === "show_edit_propose" ? "Save show" : "Save visual";
  const show = kind === "show_edit_propose";

  return (
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-7 sm:py-10">
      <header className="flex items-start gap-4">
        <span className="hidden rounded-lg border border-border bg-surface-2 p-3 text-accent sm:block"><Icon size={24} /></span>
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-fg-secondary">Backyard Hero · {show ? "Show" : "Inventory"} review</p>
          <h1 className="mt-1 text-2xl font-semibold">{title}</h1>
          <p className="mt-1 text-sm text-fg-secondary">{hint}</p>
        </div>
      </header>
      <div className={cn("grid gap-4", batch && "md:grid-cols-[15rem_minmax(0,1fr)]")}>
        {batch && (
          <aside className="max-h-[55vh] space-y-1 overflow-auto text-sm">
            <label className="mb-3 flex gap-2 px-3 text-xs text-fg-secondary">
              <input type="checkbox" disabled={busy || !savable.length} checked={savable.length > 0 && savable.every(i => selected.includes(i))}
                onChange={e => setSelected(e.target.checked ? savable : [])} />
              Select all to save or decline together
            </label>
            {items.map((row, i) => (
              <div key={i} className={cn("flex gap-2 rounded border px-3 py-2",
                i === index ? "border-accent bg-surface-2" : "border-transparent bg-surface-1")}>
                <input type="checkbox" aria-label={"Select " + row.label} disabled={busy || !ready(row)}
                  checked={selected.includes(i)}
                  onChange={e => setSelected(e.target.checked ? [...selected, i] : selected.filter(n => n !== i))} />
                <button className="min-w-0 flex-1 text-left" onClick={() => select(i)}>
                  <span className="block truncate">{row.label}</span>
                  <span className="text-xs text-fg-secondary">{row.blockers?.length ? "Needs changes" : row.status}</span>
                </button>
              </div>
            ))}
          </aside>
        )}
        {stock ? <McpStockReview items={items} selected={selected} onSelect={setSelected} busy={busy} /> :
        <article className="min-w-0 space-y-4 rounded-lg border border-border bg-surface-1 p-4 sm:p-5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 flex-1 break-words text-lg font-semibold">
              {kind === "piece_propose" ? item.after?.name || item.label : item.label}
            </h2>
            <Badge tone={item.status === "applied" ? "ok" : item.blockers?.length ? "warn" : "neutral"}>
              {item.blockers?.length ? "Needs changes" : item.status}
            </Badge>
          </div>
          <Notices item={item} />
          {item.after && (kind === "dmx_propose" ?
            <McpDmxReview {...item} busy={busy} onRest={(mode, channel, rest) => submit({ action: "edit_rest", mode, channel, rest })} /> :
            kind === "shell_pack_propose" ? <Pack {...{ item, busy, submit }} onDirtyChange={setDirty} /> :
            kind === "piece_propose" ? <McpPieceReview key={index} {...item} /> :
            <McpVisualReview key={index} {...item} />)}
          {item.show_edit && <McpShowEditReview show_edit={item.show_edit} />}
          {item.status === "applied" && <p role="status" className="text-sm text-ok-fg">{show ? "Saved to the show." : "Saved in inventory · ID " + item.record_id}</p>}
          {item.can_undo && <Button disabled={busy} onClick={() => submit({ action: "undo", indices: [index] })}>Undo</Button>}
          {item.status === "undone" && <p role="status">Undone. The show is back to how it was.</p>}
          {item.status === "declined" && <p role="status">Declined. {show ? "The show" : "Inventory"} is unchanged.</p>}
          {item.status === "stale" && <p role="alert">The original record changed. Ask the agent for a new proposal.</p>}
        </article>}
      </div>
      {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
      <footer className="sticky bottom-0 flex flex-wrap items-center gap-2 border-t border-border-subtle bg-surface-base py-4">
        <span className="mr-auto text-xs text-fg-secondary">
          {dirty ? "Update the review to include your edits." : "Link expires " + new Date(review.expires_at).toLocaleString()}
        </span>
        {(stock ? items.some(row => row.status === "pending") : pending || item.status === "stale" || selected.length > 0) && <>
          <Button disabled={busy || dirty || !indices.length} onClick={() => submit({ action: "decline", indices })}>
            {selected.length > 0 ? "Decline selected" : "Decline"}
          </Button>
          <Button variant="primary" leading={<FiCheck />} disabled={busy || dirty || !indices.length || indices.some(i => !ready(items[i]))}
            onClick={() => submit({ action: "apply", indices })}>{saveLabel}</Button>
        </>}
      </footer>
    </main>
  );
}

export default function InventoryReview({ id }) {
  return <><Head><title>Inventory review · Backyard Hero</title></Head><Review key={id} id={id} /></>;
}
