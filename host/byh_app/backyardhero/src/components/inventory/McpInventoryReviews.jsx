import React from "react";
import { Button, Card } from "@/design";
import useAppStore from "@/store/useAppStore";
import { reviewLabels } from "@/util/agent/inbox";

export default function McpInventoryReviews() {
  const pending = useAppStore(s => s.inventoryReviews);
  if (!pending.length) return null;
  return (
    <Card padding="none" className="mb-4">
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-2">
        <h3 className="text-sm font-semibold">Inventory changes from your agent</h3>
        <Button size="sm" onClick={() => useAppStore.setState({ agentInboxOpen: true })}>Approve or decline several</Button>
      </div>
      <ul className="max-h-60 divide-y divide-border-subtle overflow-auto">
        {pending.map(row => (
          <li key={row.id} className="flex items-center gap-3 px-4 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{row.label}{row.count > 1 && " +" + (row.count - 1) + " more"}</p>
              <p className="text-xs text-fg-secondary">{reviewLabels[row.kind]}</p>
            </div>
            <Button as="a" href={"/inventory-review/" + row.id} target="_blank" rel="noopener noreferrer"
              size="sm" variant="primary">Review</Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
