import React from "react";
import { FaRobot } from "react-icons/fa6";
import { IconButton } from "@/design";
import useAppStore from "@/store/useAppStore";
import { pendingReviews } from "@/util/agent/inbox";

export default function AgentReviewsButton() {
  const shows = useAppStore(s => s.agentDrafts);
  const inventory = useAppStore(s => s.inventoryReviews);
  const { count } = pendingReviews(shows, inventory);
  if (!count) return null;
  return (
    <IconButton label={`Agent proposals, ${count} pending ${count === 1 ? "decision" : "decisions"}`} aria-haspopup="dialog"
      className="relative shrink-0" onClick={() => useAppStore.setState({ agentInboxOpen: true })}>
      <FaRobot aria-hidden className="mt-0.5 text-xl" />
      <span aria-hidden className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-bold tabular-nums text-fg-oncritical ring-2 ring-surface-base">
        {count}
      </span>
    </IconButton>
  );
}
