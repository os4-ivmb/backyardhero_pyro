// Never trust proxy headers or an agent-supplied address for setup commands,
// review links, or the local-only boundary. The desktop server binds to loopback.
const peers = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function localOrigin(req) {
  const { host, origin } = req.headers;
  if (!peers.has(req.socket?.remoteAddress) || typeof host !== "string") return null;
  const match = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i.exec(host);
  if (!match || (match[1] && (+match[1] < 1 || +match[1] > 65535))) return null;
  const protocol = req.socket.encrypted ? "https:" : "http:";
  const local = new URL(protocol + "//" + host).origin;
  return origin === undefined || origin === local ? local : null;
}

export const isJson = (req) => /^application\/json\s*(?:;|$)/i.test(req.headers["content-type"] || "");
