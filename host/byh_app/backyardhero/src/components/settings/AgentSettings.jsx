import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { MdAdd, MdChevronRight } from "react-icons/md";
import useAppStore from "@/store/useAppStore";
import { Button, Field, Modal, Toggle, inputClass } from "@/design";
import { withAgentAccess } from "@/util/agent/access";
import { clients, needsInventory, permissions } from "@/util/agent/permissions";
import { AgentIcon } from "./AgentIcon";
import { AgentSetup, CopyValue, OpenSetup } from "./AgentSetup";

// Keep the host unlock in memory while navigating between local tabs. Never
// persist management credentials with the app store, browser storage or URL.
let unlocked = "";

const risk = "Any program on this computer can use all MCP tools without a key, even if a connection is paused or revoked. You still review proposals before saving.";
const confirmations = {
  open: ["Turn off authentication?", risk, "Turn off authentication"],
  revoke: ["Revoke access?", "The key stops working immediately. Remove the server from the client’s settings if you no longer need it.", "Revoke access"],
  rotate: ["Replace the access key?", "The old key stops working immediately. Manually configured clients will need the new key.", "Replace key"],
};

function Editor({ row, onSave, saving, desktop, back }) {
  const [name, setName] = useState(row.name);
  const [scopes, setScopes] = useState(row.scopes);
  function select(scope, checked) {
    const next = new Set(scopes);
    if (checked) {
      next.add(scope);
      if (needsInventory.includes(scope)) next.add("inventory");
    } else {
      next.delete(scope);
      if (scope === "inventory") needsInventory.forEach(key => next.delete(key));
    }
    setScopes([...next]);
  }
  return (
    <form className="space-y-4" onSubmit={e => {
      e.preventDefault();
      if (!saving && name.trim() && scopes.length) onSave({ name: name.trim(), scopes });
    }}>
      <Field label="Connection name" htmlFor="agent-name">
        <input id="agent-name" className={inputClass} value={name} required maxLength={60} autoFocus
          onChange={e => setName(e.target.value)} />
      </Field>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-semibold text-fg-primary">Permissions</legend>
        {Object.entries(permissions).map(([key, label]) => (
          <label key={key} className="flex cursor-pointer items-center gap-2 text-sm text-fg-secondary">
            <input type="checkbox" className="size-4 accent-accent" checked={scopes.includes(key)}
              onChange={e => select(key, e.target.checked)} />{label}
          </label>
        ))}
        <p className="text-xs text-fg-muted">Proposals require inventory access. You review changes in Backyard Hero. MCP cannot arm or fire devices.</p>
      </fieldset>
      {!row.id && desktop && row.client !== "other" && <p className="text-xs text-fg-secondary">
        {row.client === "claudeDesktop" ? "Backyard Hero will add itself to Claude Desktop’s settings on this computer. Claude can then start a small Backyard Hero helper, which only has the permissions above." :
          row.client === "codex" ? "Backyard Hero will add a local server to your Codex settings. Your access key stays in Backyard Hero." :
          "Backyard Hero will run the client’s MCP setup command for your user account."}
      </p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={saving} onClick={back}>{row.id ? "Cancel" : "Back"}</Button>
        <Button type="submit" variant="primary" loading={saving} disabled={!name.trim() || !scopes.length}>
          {row.id ? "Save changes" : "Connect"}
        </Button>
      </div>
    </form>
  );
}

function status(row) {
  if (row.paused) return "Paused";
  if (!row.last_used) return "Waiting for first use";
  const minutes = Math.floor((Date.now() - row.last_used) / 60000);
  if (minutes < 1) return "Last used just now";
  if (minutes < 60) return "Last used " + minutes + " min ago";
  return "Last used " + new Date(row.last_used).toLocaleString();
}

export default function AgentSettings() {
  const [info, setInfo] = useState(null);
  const [state, setState] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const managerKey = useRef(unlocked);
  const sequence = useRef(0);
  const desktop = typeof window !== "undefined" && Boolean(window.byhDesktop?.agents);

  const request = useCallback(async (op, quiet = false) => {
    const seq = ++sequence.current;
    if (!quiet) { setBusy(true); setError(""); }
    try {
      const result = desktop ? await window.byhDesktop.agents(op) :
        (await axios.post("/api/agent/connections", op, {
          headers: { Authorization: "Bearer " + managerKey.current },
        })).data;
      if (seq !== sequence.current) return;
      if (result.error) { setError(result.error); return; }
      const { connections, enabled, required } = result;
      setState({ connections, enabled, required });
      if (!desktop) unlocked = managerKey.current;
      if (op.action === "access") {
        useAppStore.setState(s => ({ systemConfig: withAgentAccess(s.systemConfig, enabled) }));
      }
      return result;
    } catch (e) {
      if (!desktop && e.response?.status === 403) { unlocked = ""; setState(null); }
      if (seq === sequence.current) setError(e.response?.data?.error || "Couldn’t update agent access. Check that Backyard Hero is running.");
    } finally {
      if (!quiet && seq === sequence.current) setBusy(false);
    }
  }, [desktop]);

  useEffect(() => {
    const controller = new AbortController();
    axios.get("/api/agent/connect", { signal: controller.signal })
      .then(({ data }) => { setInfo(data); if (desktop || (data.canManage && unlocked)) request({ action: "list" }); })
      .catch(() => { if (!controller.signal.aborted) setError("Couldn’t load connection details."); });
    return () => controller.abort();
  }, [desktop, request]);

  const step = dialog?.step;
  const row = state?.connections.find(c => c.id === dialog?.id) || dialog?.draft;
  // A repaired registration needs a fresh request to verify it.
  const verified = step === "setup" && row?.last_used && row.last_used !== dialog.previousUse;
  const waiting = step === "setup" && row && !verified;
  useEffect(() => {
    if (!state || busy || (step && !waiting)) return;
    const timer = setInterval(() => request({ action: "list" }, true), waiting ? 2000 : 30000);
    return () => clearInterval(timer);
  }, [Boolean(state), step, busy, waiting, request]);

  const alert = error && <p role="alert" className="text-sm text-danger-fg">{error}</p>;
  if (!info) return alert || <p role="status">Loading agent settings…</p>;
  if (!desktop && (info.desktop || !info.canManage)) {
    const onHost = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
    return <p className="text-sm text-fg-secondary">
      {info.desktop ? "Manage agents in the main Backyard Hero desktop window." :
        info.relay && onHost ? <>Open <a className="text-accent underline" href="http://127.0.0.1:1777/">the local Docker UI</a> and go to Settings → AI agents.</> :
          "Open Settings on the computer running Backyard Hero using its local address."}
    </p>;
  }
  if (!state) return (
    <form className="flex max-w-md flex-col gap-3" onSubmit={e => {
      e.preventDefault();
      if (!desktop) managerKey.current = e.target.elements.secret.value.trim();
      request({ action: "list" });
    }}>
      {info.managerFile && <div className="space-y-2 text-sm text-fg-secondary">
        <p>Unlock agent settings for this page. This key stays on the host. Give agents their own keys after connecting.</p>
        {info.relay ? <>
          <p>Run this in a terminal on the Docker host and paste its output below.</p>
          <CopyValue name="Read host management key" label="command" value="docker exec firework-system cat /config/agent-manager.key" />
          <p className="text-xs text-fg-muted">Inside a dev container, use <code>cat /config/agent-manager.key</code> instead.</p>
        </> : <p className="break-all">Copy the key from <code>{info.managerFile}</code>.</p>}
      </div>}
      {!desktop && <Field label="Host management key" htmlFor="agent-manager" hint={!info.managerFile && "Use the BYH_MCP_ADMIN_TOKEN set on this host."}>
        <input type="password" id="agent-manager" name="secret" autoComplete="off" required className={inputClass} />
      </Field>}
      {alert}
      <Button type="submit" loading={busy} className="self-start">{desktop ? "Load settings" : "Unlock settings"}</Button>
    </form>
  );

  const show = (step, id, extra) => { setError(""); setDialog(step ? { step, id, ...extra } : null); };
  const close = () => { if (!busy) show(null); };
  const run = async op => {
    const result = await request(op);
    if (result) show(result.id ? "setup" : null, result.id, {
      result, previousUse: result.connections.find(c => c.id === result.id)?.last_used,
    });
  };
  const setUp = () => run({ action: "register", id: row.id });
  // Add the replacement first, so a failure leaves the current connection.
  const useClaudeDesktop = async () => {
    const taken = new Set(state.connections.map(c => c.name.toLowerCase()));
    let name = clients.claudeDesktop;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = clients.claudeDesktop + " " + n;
    const result = await request({ action: "create", client: "claudeDesktop", name, scopes: row.scopes });
    if (!result) return;
    show("setup", result.id, { result });
    await request({ action: "revoke", id: row.id });
  };
  const confirm = confirmations[step];
  const titles = { choose: "Connect an agent", edit: row?.id ? "Edit permissions" : row?.client === "other" ? "Connect an MCP client" : "Connect " + clients[row?.client],
    manage: row?.name, setup: verified ? "Connection verified" : "Set up " + row?.name };
  const { enabled, required, connections } = state;
  return (
    <div className="min-w-0 space-y-4 text-sm text-fg-secondary">
      <Toggle id="agent-access" checked={enabled} disabled={busy}
        label="Allow agents to connect (MCP)" onChange={enabled => run({ action: "access", enabled })}
        description="Allow local agents to read inventory, receiver details and saved shows, including archived shows. They may share names, cue timing, relative layouts and item usage with their AI provider. You review proposed changes in Backyard Hero before saving." />
      <Toggle id="agent-auth" checked={required} disabled={busy} label="Require authentication"
        description="Only allow clients with a valid key. Each connection has its own permissions."
        onChange={required => required ? run({ action: "authentication", required }) : show("open")} />
      {!required && <div className="space-y-3 rounded-md border border-warn/50 bg-warn/10 p-3">
        <p className="text-warn-fg"><strong>Authentication is off. </strong>{enabled ? risk : "Any local program can use all tools when you turn access on."}</p>
        {enabled && <OpenSetup info={info} />}
      </div>}
      {!dialog && alert}
      <div className="space-y-3 border-t border-border-subtle pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold text-fg-primary">Authorized agents</h3>
          <Button size="sm" variant="primary" leading={<MdAdd />} disabled={!enabled || busy} onClick={() => show("choose")}>Connect an agent</Button>
        </div>
        {!enabled && <p className="text-xs text-fg-muted">Access is off for all agents. Existing keys are saved.</p>}
        {enabled && !connections.length && <p className="text-sm text-fg-muted">No agents paired yet. Connect one to choose what it can read and propose.</p>}
        {connections.map(c => (
          <div className="flex items-center gap-3 rounded-md border border-border p-3" key={c.id}>
            <AgentIcon client={c.client} />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-fg-primary">{c.name}</p>
              <p className="text-xs text-fg-muted">{status(c)} · {c.scopes.length} {c.scopes.length === 1 ? "permission" : "permissions"}</p>
            </div>
            <Button size="sm" disabled={busy} onClick={() => show("manage", c.id)}>Manage</Button>
          </div>
        ))}
      </div>
      <Modal isOpen={!!dialog} title={confirm?.[0] || titles[step]} size="lg" layer={1} onClose={close}
        dismissOnBackdrop={!busy && step !== "setup"} dismissOnEscape={!busy}>
        {step === "choose" && <div className="space-y-2">{Object.entries(clients).map(([client, label]) => (
          <button key={client} type="button" className="flex w-full items-center gap-3 rounded-md border border-border p-3 text-left text-fg-primary hover:bg-surface-3"
            onClick={() => show("edit", null, { draft: { client, name: label, scopes: ["inventory", "shows", "drafts", "showEdits", "changes", "dmx"] } })}>
            <AgentIcon client={client} /><span className="min-w-0 flex-1">{label}</span><MdChevronRight aria-hidden className="size-5 shrink-0" />
          </button>
        ))}</div>}
        {step === "edit" && row && <Editor row={row} saving={busy} desktop={desktop}
          back={() => row.id ? show("manage", row.id) : show("choose")}
          onSave={values => run(row.id ? { action: "edit", id: row.id, ...values } : { action: "create", client: row.client, ...values })} />}
        {step === "manage" && row && <div className="space-y-4">
          <p>{clients[row.client]} · {status(row)}</p>
          <ul className="list-disc space-y-1 pl-5">{row.scopes.map(scope => <li key={scope}>{permissions[scope]}</li>)}</ul>
          <div className="flex flex-wrap gap-2">
            {desktop && row.client !== "other" && (!row.last_used || info.windows) &&
              <Button size="sm" variant="primary" disabled={busy || row.paused || !enabled} onClick={setUp}>Set up again</Button>}
            <Button size="sm" disabled={busy} onClick={() => show("edit", row.id)}>Edit permissions</Button>
            <Button size="sm" disabled={busy} onClick={() => run({ action: "pause", id: row.id, paused: !row.paused })}>{row.paused ? "Resume" : "Pause"}</Button>
            <Button size="sm" disabled={busy || row.paused || !enabled} onClick={() => show("rotate", row.id)}>Replace key</Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => show("revoke", row.id)}>Revoke</Button>
          </div>
        </div>}
        {confirm && <div className="space-y-4">
          <p>{row && <strong>{row.name}. </strong>}{confirm[1]}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button disabled={busy} variant="ghost" onClick={close}>Cancel</Button>
            <Button loading={busy} variant="danger" onClick={() => run(step === "open" ?
              { action: "authentication", required: false } : { action: step, id: row.id })}>{confirm[2]}</Button>
          </div>
        </div>}
        {step === "setup" && !row && <p role="status">This connection was revoked.</p>}
        {step === "setup" && row && <>
          <AgentSetup connection={row} verified={verified} result={dialog.result} info={info} busy={busy} onRetry={setUp}
            onClaudeDesktop={useClaudeDesktop} />
          <div className="mt-4 flex justify-end"><Button variant="primary" onClick={close}>Done</Button></div>
        </>}
        {dialog && alert}
      </Modal>
    </div>
  );
}
