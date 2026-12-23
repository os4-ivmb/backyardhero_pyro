import { FiAlertTriangle } from "react-icons/fi";
import { Button, Modal } from "@/design";

const seconds = (value) => `${Number((Number(value) || 0).toFixed(9))}s`;

function timingSummary(before, after) {
  const changes = [];
  if (seconds(before.duration) !== seconds(after.duration)) {
    changes.push(`Duration ${seconds(before.duration)} → ${seconds(after.duration)}`);
  }
  if (seconds(before.delay) !== seconds(after.delay)) {
    changes.push(`Delay ${seconds(before.delay)} → ${seconds(after.delay)}`);
  }
  return changes.join(" · ") || (after.steps ? "Line timing changed" : "Shot spacing changed");
}

export default function InventoryTimingNotice({
  warning, receiverLabels, placementTime, isSequence, reviewing, onReview, onClose, onReload,
}) {
  return (
    <>
      <div role="status" className="mb-2 flex shrink-0 items-center gap-2 rounded-sm border border-warn/40 bg-warn/10 px-3 py-1.5 text-sm">
        <FiAlertTriangle className="shrink-0 text-warn" aria-hidden />
        <span className="font-medium text-fg-primary">{warning.title}</span>
        <span className="hidden lg:inline text-fg-secondary">This show still uses its saved timing.</span>
        <Button className="ml-auto shrink-0" size="xs" variant="warn" onClick={onReview}>
          Review changes
        </Button>
      </div>
      {reviewing && (
        <Modal
          isOpen
          title="Reload inventory timing?"
          size="xl"
          onClose={onClose}
          footer={<>
            <Button variant="ghost" onClick={onClose}>Keep current timing</Button>
            <Button variant="primary" onClick={onReload}>Reload items</Button>
          </>}
        >
          <p className="text-sm text-fg-secondary">
            Reloading updates these cues and autosaves the show.{" "}
            {isSequence
              ? "Step order and cue assignments stay in place."
              : "Start times and cue assignments stay in place. Changing a delay changes when the cue fires."}
          </p>
          <ul className="mt-3 divide-y divide-border-subtle text-sm">
            {warning.changes.map(({ before, after }) => (
              <li key={before.id} className="flex items-baseline gap-3 py-2">
                <span className="max-w-[40%] shrink-0 break-words font-mono text-xs text-fg-muted">
                  {receiverLabels[before.zone] || before.zone} · Cue {before.target}
                  <span className="block">{placementTime(before)}</span>
                </span>
                <div className="min-w-0 break-words">
                  <div className="font-medium text-fg-primary">{before.name}</div>
                  <div className="num text-fg-secondary">{timingSummary(before, after)}</div>
                  {after.steps !== before.steps && after.steps.map((step, i) => (
                    step !== before.steps[i] && (
                      <div key={i} className="mt-1 border-l border-border pl-2 text-xs text-fg-secondary">
                        Line item {i + 1} · {step.name} · {timingSummary(before.steps[i], step)}
                      </div>
                    )
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </Modal>
      )}
    </>
  );
}
