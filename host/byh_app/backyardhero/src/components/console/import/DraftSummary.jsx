import React from "react";
import { FaExclamationTriangle } from "react-icons/fa";

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// What the agent proposed, and anything that has to be fixed before the draft
// can become a show.
export default function DraftSummary({ draft, error }) {
  if (error) {
    return (
      <div role="alert" className="rounded-sm border border-danger/40 bg-danger-bg/60 px-3 py-2 text-sm text-danger-fg">
        {error}
      </div>
    );
  }
  if (!draft) return <p className="text-sm text-fg-muted">Opening the draft…</p>;

  const { errors, summary } = draft.check;
  const { notes } = draft.draft;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-fg-secondary">
        <span className="font-semibold text-fg-primary">{draft.draft.name}</span> uses{" "}
        {summary.cue_slots_used} of {plural(summary.cue_slots_available, "cue slot")} on{" "}
        {plural(summary.receivers, "receiver")}. Known cost is ${summary.known_cost.toFixed(2)}
        {summary.unpriced_cues ? `, with no price for ${plural(summary.unpriced_cues, "cue")}` : ""}.
        {" "}Creating the show does not deduct stock.
      </p>
      {notes ? (
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-sm border border-border-subtle bg-surface-1 px-3 py-2 text-fg-secondary">
          {notes}
        </p>
      ) : null}
      {errors.length ? (
        <div role="alert" className="flex gap-2 rounded-sm border border-danger/40 bg-danger-bg/60 px-3 py-2 text-danger-fg">
          <FaExclamationTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div className="min-w-0">
            <p>Your inventory or receivers have changed, so this draft no longer fits. Fix these, or ask your agent for a new draft.</p>
            <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-4">
              {errors.map((e, i) => <li key={i}>{e.message}</li>)}
            </ul>
          </div>
        </div>
      ) : null}
    </div>
  );
}
