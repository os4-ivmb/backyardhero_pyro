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

const configSteps = "In Claude Desktop, go to Settings → Desktop app → Extensions and open the configuration file.";
const geminiSteps = "Open .gemini/config/mcp_config.json in your home folder, or create it if it’s missing.";
const codexMenu = "Settings → Plugins → + → Add MCP server";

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
      <p>{configSteps} Merge this entry into mcpServers.
        {!info.json && " Install Node.js 20 or newer and replace the example path with the helper’s absolute path on the host."}
        {authenticated && " Replace <access-key> with your agent key."} Save the file, then quit and reopen Claude Desktop.</p>
      <CopyValue value={JSON.stringify(config, null, 2)} name="Claude Desktop configuration" label="JSON" />
    </div>
  );
}

function GeminiJson({ info, authenticated = false }) {
  const server = { serverUrl: info.url, ...(authenticated && { headers: { Authorization: "Bearer <access-key>" } }) };
  return (
    <div className="space-y-2">
      <p>{geminiSteps} Merge this entry into mcpServers.
        {authenticated && " Replace <access-key> with your agent key."} Save the file, then quit and reopen Antigravity.</p>
      <CopyValue value={JSON.stringify({ mcpServers: { "backyard-hero": server } }, null, 2)} name="Antigravity configuration" label="JSON" />
    </div>
  );
}

function CodexHttpSteps() {
  return (
    <>In Codex, go to <strong>{codexMenu}</strong>. Enter <code>backyard-hero</code> for Name
      and choose Streamable HTTP for Type. Paste the URL below.</>
  );
}

export function OpenSetup({ info }) {
  return (
    <details className="space-y-3 text-sm">
      <summary className="cursor-pointer font-medium text-fg-primary">Connect without a key</summary>
      <p>Keep Backyard Hero open. <CodexHttpSteps /> Click Save and restart Codex.</p>
      <CopyValue name="Local MCP URL" label="URL" value={info.url} />
      <details className="space-y-2"><summary className="cursor-pointer">Codex CLI</summary>
        <CopyValue name="Codex command" label="Codex command" value={info.codex} />
      </details>
      <CopyValue name="Claude Code command" label="Claude Code command" value={info.claudeCode} />
      <details className="space-y-2"><summary className="cursor-pointer">Claude Desktop setup</summary><DesktopJson info={info} /></details>
      <details className="space-y-2"><summary className="cursor-pointer">Gemini (Antigravity) setup</summary><GeminiJson info={info} /></details>
    </details>
  );
}

function CodexFields({ server, launch }) {
  const variables = Object.entries(launch.env || {});
  const heading = "font-medium text-fg-primary";
  return (
    <div className="space-y-3">
      <p>In Codex, go to <strong>{codexMenu}</strong>. If this Backyard Hero server is already listed,
        open its settings to check the fields below.</p>
      <div className="space-y-1">
        <p className={heading}>Name</p>
        <CopyValue name="Name" label="name" value={server} />
      </div>
      <p><span className={heading}>Type</span> — Select <strong>STDIO</strong>.</p>
      <div className="space-y-1">
        <p className={heading}>Command to launch</p>
        <CopyValue name="Command to launch" label="command" value={launch.command} />
      </div>
      <div className="space-y-2">
        <p className={heading}>Arguments</p>
        <p>Paste the first argument into the empty row. Click <strong>+ Add argument</strong> for each remaining line, in order.</p>
        {launch.args.map((arg, i) => (
          <CopyValue key={i} name={"Argument " + (i + 1)} label={"argument " + (i + 1)} value={arg} />
        ))}
      </div>
      <div className="space-y-2">
        <p className={heading}>Environment variables</p>
        {variables.length ? variables.map(([key, value]) => (
          <div key={key} className="grid grid-cols-[minmax(0,1fr)_4rem] gap-2">
            <div className="space-y-1">
              <p>Key</p>
              <CopyValue name="Environment variable key" label="key" value={key} />
            </div>
            <div className="flex flex-col gap-1">
              <p>Value</p>
              <code className="flex flex-1 select-all items-center justify-center rounded-sm border border-border bg-surface-inset text-fg-primary">{value}</code>
            </div>
          </div>
        )) : <p>Leave blank.</p>}
      </div>
      <p>Leave <strong>Environment variable passthrough</strong> and <strong>Working directory</strong> blank.</p>
      <p>Click <strong>Save</strong>. Keep Backyard Hero open, restart Codex and start a new chat.</p>
    </div>
  );
}

// Clients set up through a JSON settings file.
const apps = { claudeDesktop: "Claude Desktop", gemini: "Antigravity" };

function Instructions({ setup, info, token, client }) {
  if (setup?.codex) return (
    <>
      <CodexFields {...setup.codex} />
      {setup.command && <details className="space-y-2"><summary className="cursor-pointer">Codex CLI (if installed)</summary>
        <CopyValue name="Codex setup command" label="command" value={setup.command} />
      </details>}
    </>
  );
  if (setup?.command) return (
    <>
      <p>Run this once in {setup.windows ? "PowerShell" : "a terminal"}, then start a new session.</p>
      <CopyValue name="Setup command" label="command" value={setup.command} />
    </>
  );
  if (setup?.json) return (
    <>
      <p>{client === "gemini" ? geminiSteps : configSteps} Merge the server into mcpServers, save the file, then quit and reopen {apps[client]}.</p>
      <CopyValue name={apps[client] + " configuration"} label="JSON" value={setup.json} />
    </>
  );
  if (!token) return null;
  return (
    <>
      <p>Save this key now. It appears only once. Keep it out of agent chats and shared files.</p>
      <CopyValue value={token} name="Access key" label="key" />
      {client === "claudeDesktop" ? <DesktopJson info={info} authenticated /> :
        client === "gemini" ? <GeminiJson info={info} authenticated /> : (
        <>
          <p>{client === "codex" ? <CodexHttpSteps /> :
            "Use Streamable HTTP with this URL and set the bearer token to the key above."}</p>
          <CopyValue value={info.url} name="Local MCP URL" label="URL" />
        </>
      )}
      {client === "codex" && (
        <>
          <p>Save the key in the BYH_MCP_TOKEN environment variable on your computer. Enter BYH_MCP_TOKEN
            as the bearer token environment variable in Codex, then save and restart Codex.</p>
          <details className="space-y-2"><summary className="cursor-pointer">Codex CLI</summary>
            <CopyValue value={info.codex + " --bearer-token-env-var BYH_MCP_TOKEN"} name="Codex command" label="command" />
          </details>
        </>
      )}
      {client === "claudeCode" && <>
        <p>Save the key in BYH_MCP_TOKEN in your Claude Code environment, then run this in a shell or PowerShell.</p>
        <CopyValue value={info.claudeCode + " --header 'Authorization: Bearer ${BYH_MCP_TOKEN}'"} name="Claude Code command" label="command" />
      </>}
    </>
  );
}

const downloads = { claudeDesktop: "https://claude.com/download", gemini: "https://antigravity.google/download" };

function MissingClient({ client, setup, busy, onRetry, onClaudeDesktop }) {
  const retry = <Button size="sm" loading={busy} onClick={onRetry}>Try again</Button>;
  const app = apps[client];
  if (app) return (
    <>
      <p className="font-medium text-warn-fg">Backyard Hero couldn’t find {app}</p>
      {client === "gemini" && <p>Antigravity is Google’s app for using Gemini with tools on your computer. The Gemini chat app can’t connect to Backyard Hero.</p>}
      <p><a className="text-accent underline" href={downloads[client]} target="_blank" rel="noreferrer">Download {app}</a>, open it once and sign in. Then try again.</p>
      {retry}
      <details className="space-y-2"><summary className="cursor-pointer">Manual setup</summary><Instructions {...{ setup, client }} /></details>
    </>
  );
  const { windows } = setup;
  const install = windows ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash";
  return (
    <>
      <p className="font-medium text-warn-fg">Backyard Hero couldn’t find the Claude Code command</p>
      <div className="space-y-2">
        <p>Claude Desktop is easier to set up and doesn’t need a terminal.</p>
        <Button size="sm" variant="primary" disabled={busy} onClick={onClaudeDesktop}>Use Claude Desktop instead</Button>
      </div>
      <div className="space-y-2">
        <p>To keep using Claude Code, run this in {windows ? "PowerShell" : "a terminal"}. Then open a new window, run <code>claude</code> and sign in.</p>
        <CopyValue name="Claude Code install command" label="command" value={install} />
        {retry}
      </div>
    </>
  );
}

export function AgentSetup({ connection, result, info, busy, onRetry, onClaudeDesktop }) {
  const { setup, warning, installed, rotated, missing } = result;
  const { client } = connection;
  if (connection.last_used) return (
    <div role="status" className="flex flex-col items-center gap-3 py-4 text-center">
      <MdCheck className="size-10 rounded-full bg-surface-3 p-2 text-ok-fg" />
      <h4 className="text-base font-semibold text-fg-primary">{connection.name} connected</h4>
      <p>{connection.scopes.includes("inventory") ? "Try asking “What fireworks do I have in stock?”" : "Try asking “What shows have I saved?”"}</p>
    </div>
  );
  if (missing && !setup.codex) return (
    <div className="space-y-4 text-sm text-fg-secondary">
      <MissingClient {...{ client, setup, busy, onRetry, onClaudeDesktop }} />
    </div>
  );
  const manual = <Instructions {...{ setup, info, client, token: result.token }} />;
  return (
    <div className="space-y-3 text-sm text-fg-secondary">
      {warning && <p className="text-warn-fg [overflow-wrap:anywhere]">{warning}</p>}
      {setup?.codex && (warning || missing) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium text-fg-primary">Finish in the Codex app</p>
          <Button size="sm" loading={busy} onClick={onRetry}>Try again</Button>
        </div>
      )}
      {installed || rotated ? (
        <>
          <p className="font-medium text-ok-fg">{rotated ? "Access key replaced" : apps[client] ? "Added to " + apps[client] : "Backyard Hero registered"}</p>
          {client === "codex" ? (
            <p>Keep Backyard Hero open. Quit and reopen Codex, then start a new chat and ask
              {connection.scopes.includes("inventory") ? " “Use Backyard Hero to list my inventory.”" : " “Use Backyard Hero to list my saved shows.”"}</p>
          ) : client === "claudeDesktop" ? (
            <p>Quit Claude Desktop and open it again. Closing its window isn’t enough, so on Windows right-click the Claude icon near the clock and choose Quit. Keep Backyard Hero open, then start a new chat and ask
              {connection.scopes.includes("inventory") ? " “What fireworks do I have in stock?”" : " “What shows have I saved?”"}</p>
          ) : client === "gemini" ? (
            <p>Quit Antigravity and open it again. Keep Backyard Hero open, then start a new conversation and ask
              {connection.scopes.includes("inventory") ? " “Use Backyard Hero to list my inventory.”" : " “Use Backyard Hero to list my saved shows.”"}</p>
          ) : <p>Start a new agent session. Keep Backyard Hero open and ask the agent to use a Backyard Hero tool.</p>}
          <details className="space-y-2"><summary className="cursor-pointer">Manual setup</summary>{manual}</details>
        </>
      ) : manual}
      <p role="status" className="flex items-center gap-2 border-t border-border-subtle pt-3 text-fg-secondary">
        <span className="size-2 rounded-full bg-warn" />Waiting for the first authenticated request…
      </p>
    </div>
  );
}
