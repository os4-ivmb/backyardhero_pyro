import React, { useEffect, useRef, useState } from "react";
import { MdCheck, MdContentCopy } from "react-icons/md";
import { Button, cn } from "@/design";

export function CopyValue({ value, label, name, prominent = false }) {
  const text = useRef(null);
  const [status, setStatus] = useState("idle");

  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus("idle"), 2200);
    return () => clearTimeout(timer);
  }, [status]);

  const copy = async () => {
    setStatus("copying");
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
    } catch {
      if (!text.current) return;
      window.getSelection()?.selectAllChildren(text.current);
      setStatus("manual");
    }
  };

  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-2 rounded-sm border bg-surface-inset p-2",
      prominent ? "border-accent/60" : "border-border")}>
      <pre ref={text} tabIndex={0} aria-label={name}
        className={cn("min-w-0 flex-1 basis-56 select-text whitespace-pre-wrap px-1 font-mono [overflow-wrap:anywhere]",
          prominent ? "text-base font-semibold text-fg-primary" : "text-sm text-fg-primary")}>{value}</pre>
      <Button type="button" size="sm" variant={prominent ? "primary" : "outline"} className="ml-auto"
        loading={status === "copying"} onClick={copy}
        leading={status === "copied" ? <MdCheck aria-hidden /> : <MdContentCopy aria-hidden />}>
        {status === "copied" ? "Copied" : `Copy ${label}`}
      </Button>
      <span role="status" className={status === "manual" ? "basis-full text-xs text-warn-fg" : "sr-only"}>
        {status === "manual" ? "Copy the selected text using your device’s Copy action." : status === "copied" ? `${name} copied.` : ""}
      </span>
    </div>
  );
}

function DesktopJson({ info, authenticated = false }) {
  const config = info.json ? JSON.parse(info.json) : {
    mcpServers: { "backyard-hero": {
      command: "node", args: ["/absolute/path/to/host/mcp/byh-mcp.mjs"],
      env: { BYH_URL: new URL(info.url).origin },
    } },
  };
  if (authenticated) config.mcpServers["backyard-hero"].env.BYH_MCP_TOKEN = "<access-key>";
  return (
    <div className="space-y-2">
      <p>In Claude Desktop, open Settings → Developer → Edit Config. Merge this entry into mcpServers.
        {!info.json && " Install Node.js 20 or newer and replace the example path with the helper’s absolute path on the host."}
        {authenticated && " Replace <access-key> with your agent key."} Save and restart Claude Desktop.</p>
      <CopyValue value={JSON.stringify(config, null, 2)} name="Claude Desktop configuration" label="JSON" />
    </div>
  );
}

export function OpenSetup({ info }) {
  return (
    <details className="space-y-3 text-sm">
      <summary className="cursor-pointer font-medium text-fg-primary">Connect without a key</summary>
      <p>Keep Backyard Hero open. Use the local URL or run one command, then start a new conversation.</p>
      <CopyValue name="Local MCP URL" label="URL" value={info.url} />
      <CopyValue name="Codex command" label="Codex command" value={info.codex} />
      <CopyValue name="Claude Code command" label="Claude Code command" value={info.claudeCode} />
      <details className="space-y-2"><summary className="cursor-pointer">Claude Desktop setup</summary><DesktopJson info={info} /></details>
    </details>
  );
}

function Instructions({ setup, info, token, client }) {
  if (setup?.command) return (
    <>
      <p>Run this once in {setup.windows ? "PowerShell" : "a terminal"}, then start a new session.</p>
      <CopyValue name="Setup command" label="command" value={setup.command} />
    </>
  );
  if (setup?.json) return (
    <>
      <p>In Claude Desktop, open Settings → Developer → Edit Config. Merge the server into mcpServers,
        save and restart Claude Desktop.</p>
      <CopyValue name="Claude Desktop configuration" label="JSON" value={setup.json} />
    </>
  );
  if (!token) return null;
  return (
    <>
      <p>Save this key now. It appears only once. Keep it out of agent chats and shared files.</p>
      <CopyValue value={token} name="Access key" label="key" />
      {client === "claudeDesktop" ? <DesktopJson info={info} authenticated /> : (
        <>
          <p>Use Streamable HTTP with this URL and set the bearer token to the key above.</p>
          <CopyValue value={info.url} name="Local MCP URL" label="URL" />
        </>
      )}
      {client === "codex" && (
        <>
          <p>Save the key in BYH_MCP_TOKEN in your Codex environment, then run this once.</p>
          <CopyValue value={info.codex + " --bearer-token-env-var BYH_MCP_TOKEN"} name="Codex command" label="command" />
        </>
      )}
      {client === "claudeCode" && <>
        <p>Save the key in BYH_MCP_TOKEN in your Claude Code environment, then run this in a shell or PowerShell.</p>
        <CopyValue value={info.claudeCode + " --header 'Authorization: Bearer ${BYH_MCP_TOKEN}'"} name="Claude Code command" label="command" />
      </>}
    </>
  );
}

export function AgentSetup({ connection, result, info }) {
  const { setup, warning, installed, rotated } = result;
  if (connection.last_used) return (
    <div role="status" className="flex flex-col items-center gap-3 py-4 text-center">
      <MdCheck className="size-10 rounded-full bg-surface-3 p-2 text-ok-fg" />
      <h4 className="text-base font-semibold text-fg-primary">{connection.name} connected</h4>
      <p>{connection.scopes.includes("inventory") ? "Try asking “What fireworks do I have in stock?”" : "Try asking “What shows have I saved?”"}</p>
    </div>
  );
  const manual = <Instructions {...{ setup, info, client: connection.client, token: result.token }} />;
  return (
    <div className="space-y-3 text-sm text-fg-secondary">
      {warning && <p className="text-warn-fg">{warning}</p>}
      {installed || rotated ? (
        <>
          <p className="font-medium text-ok-fg">{rotated ? "Access key replaced" : "Backyard Hero registered"}</p>
          <p>{connection.client === "claudeDesktop" ? "Quit and reopen Claude Desktop." : "Start a new agent session."} Keep Backyard Hero open and ask the agent to use a Backyard Hero tool.</p>
          <details className="space-y-2"><summary className="cursor-pointer">Manual setup</summary>{manual}</details>
        </>
      ) : manual}
      <p role="status" className="flex items-center gap-2 border-t border-border-subtle pt-3 text-fg-secondary">
        <span className="size-2 rounded-full bg-warn" />Waiting for the first authenticated request…
      </p>
    </div>
  );
}
