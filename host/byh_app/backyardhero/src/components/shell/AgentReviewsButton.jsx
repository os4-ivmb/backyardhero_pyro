import React, { useEffect, useId, useRef, useState } from "react";
import { FaRobot } from "react-icons/fa6";
import { FiExternalLink } from "react-icons/fi";
import { Card, IconButton } from "@/design";
import useAppStore from "@/store/useAppStore";

const reviewId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const kinds = {
  shell_pack_propose: "Shell pack",
  piece_propose: "Inventory piece",
  dmx_propose: "DMX device type",
  visual_propose: "3D visuals",
};

function ReviewLink({ href, name, detail, onOpen }) {
  return (
    <li>
      <a href={href} target="_blank" rel="noopener noreferrer" onClick={onOpen}
        className="group flex items-center gap-3 rounded-sm px-3 py-2.5 hover:bg-surface-3 focus-visible:bg-surface-3 focus-visible:outline-offset-[-2px]">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-fg-primary [overflow-wrap:anywhere]">{name}</span>
          <span className="block truncate text-xs text-fg-secondary">{detail}</span>
        </span>
        <FiExternalLink aria-hidden className="shrink-0 text-sm text-fg-secondary group-hover:text-fg-primary" />
        <span className="sr-only">Opens in a new window</span>
      </a>
    </li>
  );
}

function ReviewMenu({ drafts, reviews, count }) {
  const [open, setOpen] = useState(false);
  const container = useRef(null);
  const trigger = useRef(null);
  const panelId = useId();
  const label = `Agent drafts, ${count} pending ${count === 1 ? "decision" : "decisions"}`;

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  useEffect(() => {
    if (!open) return;
    const dismiss = event => {
      if (!container.current?.contains(event.target)) setOpen(false);
    };
    const escape = event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  return (
    <div ref={container} className="relative shrink-0">
      <IconButton ref={trigger} label={label} aria-expanded={open} aria-controls={open ? panelId : undefined}
        className="relative aria-expanded:bg-surface-3" onClick={() => setOpen(value => !value)}>
        <FaRobot aria-hidden className="mt-0.5 text-xl" />
        <span aria-hidden className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-bold tabular-nums text-fg-oncritical ring-2 ring-surface-base">
          {count}
        </span>
      </IconButton>
      {open && (
        <Card as="section" tone="raised" padding="none" id={panelId} aria-label="Agent drafts"
          className="fixed right-2 top-[3.25rem] z-50 flex max-h-[min(28rem,calc(100dvh-8rem))] w-80 max-w-[calc(100vw-1rem)] flex-col md:absolute md:right-0 md:top-full md:mt-2">
          <div className="flex items-center justify-between border-b border-border-subtle px-4 py-3">
            <h2 className="text-sm font-semibold text-fg-primary">Agent drafts</h2>
            <span className="text-xs text-fg-secondary">{count} pending</span>
          </div>
          <ul className="min-h-0 divide-y divide-border-subtle overflow-y-auto overscroll-contain p-1">
            {drafts.map(draft => (
              <ReviewLink key={"show-" + draft.id} name={draft.name} href={"/show-review/" + draft.id} onOpen={close}
                detail={`Show · ${draft.cues} ${draft.cues === 1 ? "cue" : "cues"}${draft.track ? " · " + draft.track : ""}`} />
            ))}
            {reviews.map(row => (
              <ReviewLink key={row.id} name={row.label} href={"/inventory-review/" + row.id} onOpen={close}
                detail={(kinds[row.kind] || "Inventory") + (row.count > 1 ? ` · ${row.count} items` : "")} />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

export default function AgentReviewsButton() {
  const shows = useAppStore(s => s.agentDrafts);
  const inventory = useAppStore(s => s.inventoryReviews) ?? [];
  const drafts = shows.filter(draft => typeof draft?.id === "string" && reviewId.test(draft.id));
  const reviews = inventory.filter(row => typeof row?.id === "string" && reviewId.test(row.id) && Number.isInteger(row.count) && row.count > 0 &&
    (row.expires == null || row.expires > Date.now()));
  const count = reviews.reduce((total, row) => total + row.count, drafts.length);
  return count ? <ReviewMenu drafts={drafts} reviews={reviews} count={count} /> : null;
}
