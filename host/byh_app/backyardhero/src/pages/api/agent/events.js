import { ensureLocalDb } from "@/util/apiGuards";
import { localOrigin } from "@/util/agent/local";
import { watchChanges } from "@/util/agent/notifications";

export const config = { api: { responseLimit: false, externalResolver: true } };

// A browser-only change stream, independent of both MCP and the hardware
// socket. Send a snapshot on every connection so missed events are harmless.
export default function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).end();
  }
  if (!localOrigin(req) || (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) {
    return res.status(403).end();
  }
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "private, no-store, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  const write = text => {
    if (!res.write(text)) res.end(); // Let a slow reader reconnect to the latest snapshot.
  };
  const heartbeat = setInterval(() => write(":\n\n"), 25000);
  const unsubscribe = watchChanges(version => write("data: " + JSON.stringify(version) + "\n\n"));
  res.once("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}
