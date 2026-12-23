import React, { useState } from "react";

import useAppStore from "@/store/useAppStore";
import { Button, Card } from "@/design";
import { asyncAlert, asyncConfirm } from "@/components/common/AsyncPrompt";
import ImportShowModal from "@/components/console/import/ImportShowModal";
import { formatShowCreatedAt } from "@/util/showStats";

// Show drafts from the local agent helper, waiting for review. Renders
// nothing when there are none.
export default function AgentDrafts() {
  const drafts = useAppStore((s) => s.agentDrafts);
  const discardAgentDraft = useAppStore((s) => s.discardAgentDraft);
  const [openId, setOpenId] = useState(null);

  const handleDiscard = async (draft) => {
    if (!(await asyncConfirm({ message: `Discard the draft "${draft.name}"?`, destructive: true }))) return;
    if (!(await discardAgentDraft(draft.id))) await asyncAlert("The draft could not be discarded. Try again.");
  };

  return (
    <>
      {drafts.length ? (
        <Card padding="none" className="mb-4">
          <h3 className="border-b border-border-subtle px-4 py-2 text-sm font-semibold text-fg-primary">
            Drafts from your agent
          </h3>
          <ul className="divide-y divide-border-subtle">
            {drafts.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-4 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-fg-primary">{d.name}</p>
                  <p className="truncate text-xs text-fg-muted">
                    {d.cues} cue{d.cues === 1 ? "" : "s"}
                    {d.track ? `, timed to ${d.track}` : ""}, {formatShowCreatedAt(d.created_at)}
                  </p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => handleDiscard(d)}>Discard</Button>
                <Button size="sm" variant="primary" onClick={() => setOpenId(d.id)}>Review</Button>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      <ImportShowModal isOpen={openId != null} draftId={openId} onClose={() => setOpenId(null)} />
    </>
  );
}
