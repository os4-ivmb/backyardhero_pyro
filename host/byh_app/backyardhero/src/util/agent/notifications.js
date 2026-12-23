import { randomUUID } from "node:crypto";

// Next bundles each API route separately. The installed app runs them all
// in one Node process. Keep only counters here, never draft or show data.
const key = Symbol.for("byh.agent.notifications");
const bus = globalThis[key] ??= {
  version: { instance: randomUUID(), drafts: 0, reviews: 0, inventory: 0, profiles: 0, dmx: 0, shows: 0 },
  listeners: new Set(),
};

export function watchChanges(listener) {
  bus.listeners.add(listener);
  listener(bus.version);
  return () => bus.listeners.delete(listener);
}

// Publish only after a successful commit. A disconnected client must never
// turn a completed save into an error or block other clients.
export function notifyChanges(...topics) {
  const next = { ...bus.version };
  for (const topic of topics) next[topic]++;
  bus.version = next;
  for (const send of bus.listeners) {
    try { send(next); } catch { bus.listeners.delete(send); }
  }
}
