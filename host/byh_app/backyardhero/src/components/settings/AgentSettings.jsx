import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { MdCheck, MdContentCopy } from "react-icons/md";

import useAppStore from "@/store/useAppStore";
import { Button, SegmentedControl, Toggle, cn } from "@/design";
import { agentAccess, withAgentAccess } from "@/util/agent/access";

const CLIENTS = [
  { value: "claudeCode", label: "Claude Code" },
  { value: "codex", label: "Codex" },
];

export default function AgentSettings() {
  const systemConfig = useAppStore((s) => s.systemConfig);
  const saveSystemConfig = useAppStore((s) => s.saveSystemConfig);
  const enabled = agentAccess(systemConfig);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const onToggle = async (on) => {
    setSaving(true);
    setError(null);
    try {
      await saveSystemConfig(withAgentAccess(systemConfig, on));
    } catch (e) {
      setError(e?.response?.data?.error || "The setting could not be saved. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Toggle
        id="agent-access"
        checked={enabled}
        onChange={onToggle}
        disabled={saving || !systemConfig?.caps}
        label="Allow agents to connect (MCP)"
        description="Local agents can read inventory and receiver details and may share them with their AI provider. You review proposed changes in Backyard Hero before saving."
      />
      {error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      {enabled ? <Connect /> : null}
    </div>
  );
}

function CopyValue({ value, label, name, prominent = false }) {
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

function Connect() {
  const [info, setInfo] = useState(null);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [client, setClient] = useState(CLIENTS[0].value);

  useEffect(() => {
    const controller = new AbortController();
    axios.get("/api/agent/connect", { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setInfo(data ?? {}); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);

  // Check that the local server really accepts MCP after the setting saves.
  // Docker's LAN UI shows a different, host-only URL. Never probe that from
  // a browser on another device or send a cross-origin request.
  useEffect(() => {
    if (info?.url !== window.location.origin + "/api/mcp") return;
    const controller = new AbortController();
    setReady(null);
    axios.post("/api/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, {
      headers: { Accept: "application/json, text/event-stream" },
      signal: controller.signal, timeout: 15000,
    })
      .then(({ data }) => {
        if (!controller.signal.aborted) setReady(data?.jsonrpc === "2.0" && data.id === 1 && !!data.result);
      })
      .catch(() => { if (!controller.signal.aborted) setReady(false); });
    return () => controller.abort();
  }, [info?.url, attempt]);

  if (failed) return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-danger-fg">Couldn’t load connection details.</p>
      <Button type="button" size="sm" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>Retry</Button>
    </div>
  );
  if (!info) return <p role="status" className="text-sm text-fg-secondary">Loading connection details…</p>;
  if (!info.url) return (
    <p className="text-sm text-fg-secondary">
      MCP is only available on the computer running Backyard Hero. Open Settings there using the local address.
    </p>
  );

  return (
    <div className="min-w-0 space-y-4 border-t border-border-subtle pt-4">
      <div className="space-y-2">
        <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-fg-primary">
          Local MCP URL <span className="text-xs font-normal text-fg-secondary">Streamable HTTP</span>
          {ready && <span role="status" className="text-xs text-ok-fg">Server ready</span>}
        </h3>
        <CopyValue name="Local MCP URL" label="URL" value={info.url} prominent />
        {ready === false ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-warn-fg">
            The MCP server didn’t respond.
            <Button type="button" size="sm" onClick={() => setAttempt(n => n + 1)}>Check again</Button>
          </div>
        ) : (
          <p className="text-sm text-fg-secondary">Paste this URL into your agent’s MCP settings or use the command below.</p>
        )}
      </div>
      <div className="space-y-2">
        <SegmentedControl label="Terminal client" value={client} options={CLIENTS} onChange={setClient}
          className="max-w-full [&>button]:px-3" />
        <CopyValue key={client} name={`${CLIENTS.find(c => c.value === client).label} command`}
          label="command" value={info[client]} />
        <p className="text-sm text-fg-secondary">Run once in a terminal, then start a new session. Keep Backyard Hero open while using your agent.</p>
      </div>
      {info.bundled && !info.temporary && info.json && (
        <details className="space-y-2 border-t border-border-subtle pt-3">
          <summary className="cursor-pointer text-sm font-medium text-fg-secondary hover:text-fg-primary">Claude Desktop setup</summary>
          <p className="text-sm text-fg-secondary">
            In Claude Desktop, open Settings → Developer → Edit Config. If you already have an <code>mcpServers</code> section,
            add just the <code>backyard-hero</code> entry. Otherwise paste the full JSON. Save and restart Claude Desktop.
          </p>
          <CopyValue name="Claude Desktop configuration" label="JSON" value={info.json} />
        </details>
      )}
    </div>
  );
}
