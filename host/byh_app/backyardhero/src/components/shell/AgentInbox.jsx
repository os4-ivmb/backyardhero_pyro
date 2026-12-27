import React, { useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { FiCheck, FiExternalLink } from "react-icons/fi";
import { Badge, Button, Modal } from "@/design";
import { asyncConfirm } from "@/components/common/AsyncPrompt";
import useAppStore from "@/store/useAppStore";
import { batchBody, batchPlan, competing, inboxRows, pendingReviews, reviewLabels } from "@/util/agent/inbox";

const headers = { "X-BYH-Inventory-Review": "1" };
const count = (n, word) => n + " " + word + (n === 1 ? "" : "s");
const money = value => value == null ? "no cost" : "$" + value.toFixed(2);
const change = ([from, to], format = String) => from === to ? format(to) : format(from) + " → " + format(to);
const badges = { blocked: "Needs changes", stale: "Out of date" };

function Check({ rows, selected, toggle, ...rest }) {
  const on = rows.filter(row => selected.has(row.key)).length;
  return <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-accent" checked={on > 0 && on === rows.length}
    ref={el => { if (el) el.indeterminate = on > 0 && on < rows.length; }}
    onChange={e => toggle(rows, e.target.checked)} {...rest} />;
}

function OpenReview({ href, label }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" aria-label={"Review " + label + " in a new window"}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-sm px-2 py-0.5 text-xs text-accent hover:bg-surface-3">
      Review <FiExternalLink aria-hidden />
    </a>
  );
}

function Notes({ items, className }) {
  if (!items?.length) return null;
  const line = (text, i) => <p key={i} className={"mt-1 text-xs [overflow-wrap:anywhere] " + className}>{text}</p>;
  return <>
    {items.slice(0, 2).map(line)}
    {items.length > 2 && <details className="mt-1 text-xs text-fg-secondary">
      <summary className="cursor-pointer">{items.length - 2} more</summary>{items.slice(2).map(line)}
    </details>}
  </>;
}

function Row({ row, label, detail, href, rival, busy, ...check }) {
  return (
    <li className="flex items-start gap-3 px-5 py-2.5">
      <Check rows={[row]} disabled={busy} aria-label={"Select " + label} {...check} />
      <div className="min-w-0 flex-1">
        <p className="text-sm text-fg-primary [overflow-wrap:anywhere]">
          {label}{badges[row.status] && <Badge size="xs" tone="warn" className="ml-2">{badges[row.status]}</Badge>}
        </p>
        {detail && <p className="text-xs text-fg-secondary">{detail}</p>}
        {row.status === "stale" && <p className="mt-1 text-xs text-warn-fg">The original changed after this was proposed. Decline it and ask the agent for a new one.</p>}
        {rival && <p className="mt-1 text-xs text-warn-fg">Another proposal here changes the same thing. Select just one of them to approve it.</p>}
        <Notes items={row.blockers} className="text-warn-fg" />
        <Notes items={row.warnings} className={row.stock ? "text-warn-fg" : "text-fg-secondary"} />
      </div>
      {href && <OpenReview href={href} label={label} />}
    </li>
  );
}

const itemDetail = row => row.stock ?
  `On hand ${change(row.stock.count)} · Unit cost ${change(row.stock.cost, money)}` : row.detail;

// Everything waiting for a decision, with one selection across all of it.
export default function AgentInbox() {
  const open = useAppStore(s => s.agentInboxOpen);
  return open ? <Inbox onClose={() => useAppStore.setState({ agentInboxOpen: false })} /> : null;
}

function Inbox({ onClose }) {
  const drafts = useAppStore(s => s.agentDrafts);
  const pending = useAppStore(s => s.inventoryReviews);
  const [reviews, setReviews] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const sequence = useRef(0);

  // The store hears about new and finished proposals. Reload the details then.
  useEffect(() => {
    const seq = ++sequence.current;
    if (!pending.length) { setReviews([]); return; }
    axios.get("/api/agent/inventory", { headers, params: { details: 1 } }).then(({ data }) => {
      if (seq === sequence.current) { setReviews(data); setError(""); }
    }).catch(() => {
      if (seq === sequence.current) setError("Could not load the proposals. Close this list and open it again.");
    });
  }, [pending]);

  const shows = pendingReviews(drafts, []).drafts;
  const rows = useMemo(() => inboxRows(drafts, reviews ?? []), [drafts, reviews]);
  const byKey = new Map(rows.map(row => [row.key, row]));
  const rivals = competing(rows);
  const picked = rows.filter(row => selected.has(row.key)).length;
  const { all, approve, decline, skipped } = batchPlan(rows, selected);
  const toggle = (some, on) => setSelected(current => {
    const next = new Set(current);
    for (const row of some) on ? next.add(row.key) : next.delete(row.key);
    return next;
  });

  // Act on the rows that were on screen, never on ones that arrive meanwhile.
  async function decide(action, targets) {
    const apply = action === "apply";
    const draftIds = targets.flatMap(row => row.draft ?? []);
    const warned = targets.filter(row => row.warnings?.length).length;
    if (all || (!apply && draftIds.length)) {
      const ok = await asyncConfirm({
        title: `${apply ? "Approve" : "Decline"} ${count(targets.length, "proposal")}?`,
        message: apply ? ["This saves them to Backyard Hero.", warned && `${warned} ${warned === 1 ? "has" : "have"} notes to check in the list.`,
          skipped && `${skipped} that can’t be approved from here will stay in the list.`].filter(Boolean).join(" ") :
          "Nothing in your inventory or shows changes. " + (draftIds.length ? `${count(draftIds.length, "show draft")} will be deleted. ` : "") +
          "To get these back, the agent has to propose them again.",
        okLabel: apply ? "Approve" : "Decline", destructive: !apply,
      });
      if (!ok) return;
    }
    setBusy(true);
    setError("");
    setResult(null);
    let done = 0;
    const failed = [];
    try {
      const body = batchBody(action, targets);
      if (body.reviews.length) {
        const { data } = await axios.post("/api/agent/inventory", body, { headers });
        sequence.current++;
        setReviews(data.reviews);
        done += data.done;
        failed.push(...data.failed);
      }
      for (const id of draftIds) {
        const { name } = drafts.find(draft => draft.id === id) ?? {};
        if (await useAppStore.getState().discardAgentDraft(id)) done++;
        else failed.push({ label: name, error: "Could not delete the draft." });
      }
      setSelected(new Set());
      setResult({ text: `${apply ? "Approved" : "Declined"} ${count(done, "proposal")}.`, failed });
    } catch (e) {
      setError(e.response?.data?.error || "Could not reach Backyard Hero. Check the list before trying again.");
    } finally {
      setBusy(false);
      useAppStore.getState().fetchInventoryReviews();
    }
  }

  const check = { selected, toggle, busy };
  const loading = reviews === null && !error;
  return (
    <Modal isOpen title="Agent proposals" size="xl" onClose={busy ? undefined : onClose}
      footerStart={rows.length > 0 && <label className="flex items-center gap-3 text-sm text-fg-secondary">
        <Check rows={rows} selected={selected} toggle={toggle} disabled={busy} />
        <span className="max-sm:sr-only">{picked ? `${picked} of ${rows.length} selected` : "Select all"}</span>
      </label>}
      footer={rows.length > 0 && <>
        <Button disabled={busy || loading} onClick={() => decide("decline", decline)}>
          {all ? "Decline all" : "Decline"} ({decline.length})
        </Button>
        <Button variant="primary" leading={<FiCheck />} loading={busy} disabled={loading || !approve.length}
          onClick={() => decide("apply", approve)}>{all ? "Approve all" : "Approve"} ({approve.length})</Button>
      </>}>
      <div className="sticky -top-4 z-10 -mx-5 -mt-4 bg-surface-1" aria-live="polite">
        {error && <p role="alert" className="px-5 pt-3 text-sm text-danger-fg">{error}</p>}
        {result && <div className="border-b border-border-subtle px-5 py-3 text-sm">
          <p>{result.text}{result.failed.length > 0 && ` ${result.failed.length} didn’t go through:`}</p>
          {result.failed.length > 0 && <ul className="mt-1 max-h-32 list-disc overflow-auto pl-5 text-xs text-warn-fg">
            {result.failed.map((row, i) => <li key={i}>{[row.label, row.error].filter(Boolean).join(": ")}</li>)}
          </ul>}
        </div>}
        {loading && <p role="status" className="px-5 py-6 text-sm text-fg-secondary">Loading proposals…</p>}
        {!loading && !error && !rows.length && <p className="px-5 py-6 text-sm text-fg-secondary">Nothing is waiting for you.</p>}
      </div>
      <ul className="-mx-5 -mb-4 divide-y divide-border-subtle">
        {shows.map(draft => (
          <Row key={draft.id} row={byKey.get("draft:" + draft.id)} label={draft.name} href={"/show-review/" + draft.id} {...check}
            detail={`New show · ${count(draft.cues, "cue")}${draft.track ? " · " + draft.track : ""}. Open the review to create it.`} />
        ))}
        {(reviews ?? []).map(({ id, kind, items }) => {
          const kindLabel = reviewLabels[kind] || "Inventory";
          const href = "/inventory-review/" + id;
          const own = items.map(item => byKey.get(id + ":" + item.index));
          if (own.length === 1) {
            const [row] = own;
            return <Row key={id} row={row} label={row.label} href={href} rival={rivals.has(row.key)} {...check}
              detail={[kindLabel, itemDetail(row)].filter(Boolean).join(" · ")} />;
          }
          const title = items.find(item => item.document)?.document || kindLabel;
          return (
            <li key={id}>
              <div className="flex items-start gap-3 bg-surface-2 px-5 py-2">
                <Check rows={own} selected={selected} toggle={toggle} disabled={busy} aria-label={`Select all ${own.length} in ${title}`} />
                <p className="min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">{title}
                  <span className="ml-2 text-xs font-normal text-fg-secondary">{title === kindLabel ? "" : kindLabel + " · "}{own.length} items</span></p>
                <OpenReview href={href} label={title} />
              </div>
              <ul className="divide-y divide-border-subtle pl-4">
                {own.map(row => <Row key={row.key} row={row} label={row.label} detail={itemDetail(row)} rival={rivals.has(row.key)} {...check} />)}
              </ul>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
