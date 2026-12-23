import { localOrigin, isJson } from "./local.js";
import { handleMessage, PROTOCOLS } from "./protocol.mjs";

// Check the switch on every request, including discovery and calls from
// clients that connected before the user turned access off.
export async function authorizeAgent(req, res, enabled) {
  res.setHeader("Cache-Control", "no-store");
  const origin = localOrigin(req);
  if (!origin) {
    res.status(403).json({ error: "Only local agents may connect." });
    return null;
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).end();
    return null;
  }
  if (!isJson(req)) {
    res.status(415).json({ error: "Send application/json." });
    return null;
  }
  if (!await enabled()) {
    res.status(403).json({ error: "Agent access is off. Turn it on in Backyard Hero under Settings → AI agents." });
    return null;
  }
  return origin;
}

// Streamable HTTP permits one JSON response per request. BYH has no
// server-initiated messages, sessions, or persistent SSE stream.
export async function serveMcp(req, res, { enabled, tools, invoke }) {
  const origin = await authorizeAgent(req, res, enabled);
  if (!origin) return;
  const accept = req.headers.accept;
  if (accept && !accept.split(",").some(type => /^(?:application\/json|application\/\*|\*\/\*)(?:\s*;|$)/i.test(type.trim()))) {
    return res.status(406).json({ error: "Accept application/json." });
  }
  const version = req.headers["mcp-protocol-version"];
  if (version !== undefined && !PROTOCOLS.includes(version)) {
    return res.status(400).json({ error: "Unsupported MCP protocol version." });
  }
  const message = req.body;
  if (message?.jsonrpc !== "2.0" ||
      (message.id !== undefined && typeof message.id !== "string" && !Number.isSafeInteger(message.id)) ||
      (typeof message.method !== "string" && !(message.id !== undefined && ("result" in message || "error" in message)))) {
    return res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
  }
  const reply = await handleMessage(message, tools, origin, invoke);
  if (!reply) return res.status(202).end();
  return res.status(200).json(reply);
}
