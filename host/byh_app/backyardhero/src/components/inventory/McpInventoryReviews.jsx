import React, { useEffect, useState } from "react";
import { Button, Card } from "@/design";
import useAppStore from "@/store/useAppStore";

const labels = { shell_pack_propose: "Shell pack", piece_propose: "Inventory piece",
  dmx_propose: "DMX device type", visual_propose: "3D visuals" };

export default function McpInventoryReviews() {
  const [pending, setPending] = useState([]);
  useEffect(() => {
    if (!["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname)) return;
    let request;
    let previous;
    const refresh = async () => {
      request?.abort();
      request = new AbortController();
      try {
        const res = await fetch("/api/agent/inventory", {
          headers: { "X-BYH-Inventory-Review": "1" }, signal: request.signal,
        });
        if (!res.ok) return;
        const rows = await res.json();
        // A link can open in a separate browser from Electron, where a
        // BroadcastChannel message does not reach this inventory view.
        const completed = previous?.filter(old => !rows.some(row => row.id === old.id && row.count === old.count));
        if (completed?.length) {
          useAppStore.getState().fetchInventory();
          useAppStore.getState().fetchDmxTypes();
          if (completed.some(row => row.kind === "piece_propose")) useAppStore.getState().shotProfileChanged();
        }
        previous = rows;
        setPending(rows);
      } catch { /* Keep the last list until the next focus. */ }
    };
    const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("byh:inventory") : null;
    if (channel) channel.onmessage = refresh;
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      request?.abort();
      channel?.close();
      window.removeEventListener("focus", refresh);
    };
  }, []);
  if (!pending.length) return null;
  return (
    <Card padding="none" className="mb-4">
      <h3 className="border-b border-border-subtle px-4 py-2 text-sm font-semibold">Inventory changes from your agent</h3>
      <ul className="max-h-60 divide-y divide-border-subtle overflow-auto">
        {pending.map(row => (
          <li key={row.id} className="flex items-center gap-3 px-4 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{row.label}{row.count > 1 && " +" + (row.count - 1) + " more"}</p>
              <p className="text-xs text-fg-secondary">{labels[row.kind]}</p>
            </div>
            <Button as="a" href={"/inventory-review/" + row.id} target="_blank" rel="noopener noreferrer"
              size="sm" variant="primary">Review</Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}
