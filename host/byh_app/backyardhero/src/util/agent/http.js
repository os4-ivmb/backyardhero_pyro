import { permits } from "./permissions.js";
import { localOrigin, isJson } from "./local.js";
import { handleMessage, PROTOCOLS } from "./protocol.mjs";

// Check the switch on every request, including discovery and calls from
// clients that connected before the user turned access off.
export async function authorizeAgent(req, res, authenticate) {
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
  const client = await authenticate(req.headers.authorization);
  if (client.error) {
    if (client.status === 401) res.setHeader("WWW-Authenticate", 'Bearer realm="Backyard Hero"');
    res.status(client.status).json({ error: client.error });
    return null;
  }
  return { origin, client };
}

// Streamable HTTP permits one JSON response per request. BYH has no
// server-initiated messages, sessions, or persistent SSE stream.
export async function serveMcp(req, res, { authenticate, tools, invoke }) {
  const access = await authorizeAgent(req, res, authenticate);
  if (!access) return;
  const { origin, client } = access;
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
  const visible = tools.filter(tool => permits(client.scopes, tool.name));
  if (message.method === "tools/call" && message.id !== undefined &&
      tools.some(tool => tool.name === message.params?.name) && !permits(client.scopes, message.params.name)) {
    return res.status(403).json({ error: "This agent does not have permission to use that tool." });
  }
  const reply = await handleMessage(message, visible, origin, (name, args) => invoke(name, args, client));
  if (!reply) return res.status(202).end();
  return res.status(200).json(reply);
}
