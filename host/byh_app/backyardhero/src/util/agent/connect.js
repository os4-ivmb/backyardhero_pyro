const SERVER = "backyard-hero";
const DESKTOP_ORIGIN = "http://127.0.0.1:1776";

// The HTTP clients use the app's own server. Only Claude Desktop needs a
// stable path to the bundled stdio helper and Electron runtime.
export function connectInfo({
  origin = DESKTOP_ORIGIN, env = process.env, execPath = process.execPath, platform = process.platform,
} = {}) {
  // The Docker development UI is also reachable over the LAN. Only publish
  // the fixed host-local relay address there, never the install paths.
  if (!origin && env.BYH_DEV_LOOPBACK === "1") {
    return connectInfo({ origin: "http://127.0.0.1:1777", env: {} });
  }
  if (!origin) return { url: null };
  const url = origin + "/api/mcp";
  const address = url.includes("[") ? `"${url}"` : url;
  const bundled = Boolean(env.BYH_MCP_HELPER && !env.APPIMAGE && (platform !== "win32" || env.PYTHON_PATH));
  const temporary = bundled && platform === "darwin" && /^\/Volumes\/Backyard Hero|\/AppTranslocation\//.test(execPath);
  const info = {
    url,
    claudeCode: `claude mcp add --transport http --scope user ${SERVER} ${address}`,
    codex: `codex mcp add ${SERVER} --url ${address}`,
    bundled,
    temporary,
    windows: platform === "win32",
  };
  if (bundled && !temporary) {
    const variables = origin === DESKTOP_ORIGIN ? {} : { BYH_URL: origin };
    const launch = info.windows
      ? { command: env.PYTHON_PATH, args: ["-ISB", env.BYH_MCP_HELPER, "--manual"], env: variables }
      : { command: execPath, args: [env.BYH_MCP_HELPER], env: { ELECTRON_RUN_AS_NODE: "1", ...variables } };
    info.json = JSON.stringify({ mcpServers: { [SERVER]: launch } }, null, 2);
  }
  return info;
}
