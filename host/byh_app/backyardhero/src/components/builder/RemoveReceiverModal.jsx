import React from "react";
import { Button, Modal } from "@/design";
import { controlItems } from "@/util/control";
import { isBilusocnEntry, isDmxEntry } from "@/util/showReceivers";

const countLabel = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export default function RemoveReceiverModal({ entry, items = [], onCancel, onMigrate, onConfirm }) {
  if (!entry) return null;

  const isZone = isBilusocnEntry(entry);
  const isDmx = isDmxEntry(entry);
  const kind = isZone ? "zone" : "receiver";
  const id = isZone ? `Bilusocn zone ${entry.id}` : entry.id;
  const name = entry.label && entry.label !== id ? `${entry.label} (${id})` : id;
  // Count placements, since several timed control actions can share one cue.
  const assigned = items.filter((item) => item.zone === entry.id);
  const count = assigned.length;
  const controls = controlItems(assigned).length;
  const summary = countLabel(count, isDmx ? "look" : "item");

  return (
    <Modal
      isOpen
      onClose={onCancel}
      title={`Remove ${kind} from this show?`}
      size="lg"
      footer={
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button size="sm" type="button" autoFocus onClick={onCancel}>Cancel</Button>
          {count > 0 && !isDmx && (
            <Button size="sm" type="button" onClick={onMigrate}>Migrate items…</Button>
          )}
          <Button size="sm" type="button" variant="danger" onClick={onConfirm}>
            {count ? `Remove ${kind} and ${summary}` : `Remove ${kind}`}
          </Button>
        </div>
      }
    >
      <div className="space-y-2 text-sm text-fg-secondary">
        <p className="break-words">
          {count ? (
            <>
              Removing <strong>{name}</strong> also deletes <strong>{summary}</strong>
              {controls > 0 && `, including ${countLabel(controls, "control action")}`}.
            </>
          ) : (
            <><strong>{name}</strong> has no assigned {isDmx ? "looks" : "items"}.</>
          )}
        </p>
        <p className="text-fg-muted">
          {isDmx
            ? "The receiver and its fixtures on the Receivers page stay unchanged."
            : isZone
              ? "Your inventory stays unchanged."
              : "Your inventory and saved receivers stay unchanged."}
        </p>
      </div>
    </Modal>
  );
}
