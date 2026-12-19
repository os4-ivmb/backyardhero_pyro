import { useEffect, useState } from "react";
import {
  MdCheckCircle,
  MdCloudUpload,
  MdLogout,
  MdWarning,
} from "react-icons/md";

import { Button, Card } from "@/design";
import useCloudSyncStore from "@/store/useCloudSyncStore";

// Cloud Sync (Cloud Builder plan §6). On-device panel that signs the operator
// into their cloud account and pushes local data up to the cloud editor.
// Phase 2A pushes inventory, firing profiles, and receivers. Shows + audio
// follow in Phase 2B.

const COUNT_ENTITIES = [
  ["inventory", "Inventory"],
  ["firingProfiles", "Firing profiles"],
  ["receivers", "Receivers"],
  ["shows", "Shows"],
  ["racks", "Racks"],
];

function EntityResult({ label, stats }) {
  if (!stats) return null;
  const parts = [];
  if (stats.inserted) parts.push(`${stats.inserted} added`);
  if (stats.updated) parts.push(`${stats.updated} updated`);
  if (stats.skipped) parts.push(`${stats.skipped} unchanged`);
  const summary = parts.length ? parts.join(", ") : "no changes";
  const errors = stats.errors || [];
  const hasErrors = errors.length > 0;
  // Distinct error messages so 94 rows failing the same way show one line.
  const uniqueMessages = [...new Set(errors.map((e) => e.error))].slice(0, 5);
  return (
    <div className="flex flex-col gap-1 py-1">
      <div className="flex items-start justify-between gap-3 text-sm">
        <span className="text-fg-secondary">{label}</span>
        <span className={hasErrors ? "text-danger-fg" : "text-fg-primary"}>
          {summary}
          {hasErrors ? ` · ${errors.length} failed` : ""}
        </span>
      </div>
      {hasErrors ? (
        <ul className="text-xs text-danger-fg/90 list-disc pl-5">
          {uniqueMessages.map((m, i) => (
            <li key={i} className="break-words">{m}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export default function CloudSyncPanel() {
  const { status, statusError, pending, refreshStatus, login, logout, push } = useCloudSyncStore();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const [report, setReport] = useState(null);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  // The operator can also log out from the top bar while this panel is open.
  useEffect(() => {
    if (!status?.connected) {
      setMessage(null);
      setError(null);
      setReport(null);
    }
  }, [status?.connected]);

  const handleSignIn = async (e) => {
    e.preventDefault();
    setError(null);
    setMessage(null);
    try {
      const data = await login(email, password);
      setEmail("");
      setPassword("");
      setMessage(`Connected as ${data.email}.`);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleSignOut = async () => {
    setError(null);
    setMessage(null);
    try {
      await logout();
    } catch (err) {
      setError(err.message);
    }
  };

  const handlePush = async () => {
    setError(null);
    setMessage(null);
    setReport(null);
    try {
      const data = await push();
      setReport(data.report);
      setMessage(
        data.ok
          ? "Push complete."
          : "Push finished with some errors — see details below.",
      );
    } catch (err) {
      setError(err.message);
    }
  };

  if (!status && !statusError) {
    return <div className="text-sm text-fg-muted">Loading…</div>;
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-fg-muted leading-snug">
        Push this device&apos;s inventory, firing profiles, receivers, shows, and
        racks (including show audio) up to your cloud editor. Pushing is one-way
        (device → cloud) and safe to repeat — items already pushed are updated in
        place rather than duplicated.
      </p>

      {message ? (
        <div className="flex items-start gap-2 px-3 py-2 bg-ok-bg/60 border border-ok/40 text-ok-fg text-sm rounded-sm">
          <MdCheckCircle className="mt-0.5 shrink-0" />
          <span>{message}</span>
        </div>
      ) : null}

      {error || statusError ? (
        <div className="flex items-start gap-2 px-3 py-2 bg-danger-bg/60 border border-danger/50 text-danger-fg text-sm rounded-sm">
          <MdWarning className="mt-0.5 shrink-0" />
          <span>{error || statusError}</span>
        </div>
      ) : null}

      {status?.connected ? (
        <Card padding="md" tone="inset" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="eyebrow mb-1">Connected</div>
              <div className="text-sm text-fg-primary font-medium">
                {status.email}
              </div>
            </div>
            <Button
              variant="outline"
              leading={<MdLogout />}
              onClick={handleSignOut}
              disabled={!!pending}
              loading={pending === "logout"}
            >
              Disconnect
            </Button>
          </div>

          <Button
            variant="primary"
            leading={<MdCloudUpload />}
            onClick={handlePush}
            disabled={!!pending}
            loading={pending === "push"}
            className="self-start"
          >
            Push to cloud
          </Button>

          {report ? (
            <div className="border-t border-border-subtle pt-2">
              {COUNT_ENTITIES.map(([key, label]) => (
                <EntityResult key={key} label={label} stats={report[key]} />
              ))}
              {report.warnings && report.warnings.length > 0 ? (
                <ul className="mt-2 text-xs text-warn-fg list-disc pl-5">
                  {report.warnings.slice(0, 8).map((w, i) => (
                    <li key={i} className="break-words">{w}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </Card>
      ) : status ? (
        <Card padding="md" tone="inset">
          <form onSubmit={handleSignIn} className="flex flex-col gap-3">
            <div className="eyebrow">Sign in to your cloud account</div>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-fg-secondary">Email</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                required
                className="px-3 h-10 bg-bg-base border border-border-subtle rounded-sm text-fg-primary"
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-fg-secondary">Password</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
                className="px-3 h-10 bg-bg-base border border-border-subtle rounded-sm text-fg-primary"
              />
            </label>
            <Button
              type="submit"
              variant="primary"
              loading={pending === "login"}
              className="self-start"
            >
              Connect
            </Button>
          </form>
        </Card>
      ) : null}
    </div>
  );
}
