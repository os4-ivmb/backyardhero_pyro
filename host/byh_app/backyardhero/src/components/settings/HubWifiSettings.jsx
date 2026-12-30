import React, { useEffect, useState } from "react";
import axios from "axios";
import { FiEye, FiEyeOff } from "react-icons/fi";
import { Button, Field, IconButton, inputClass } from "@/design";
import { validHubPassword, validNetworkName, wifiChanges } from "@/util/hubWifi";

const endpoint = "/api/system/hub_wifi";

// This draft belongs only to the current connection, never to systemConfig.
export default function HubWifiSettings({ host }) {
  const [config, setConfig] = useState(null);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    axios.get(endpoint, { params: { host }, signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        setConfig(data);
        setName(data.ssid);
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError(e.response?.data?.error || "Could not read Wi-Fi settings.");
        }
      });
    return () => controller.abort();
  }, [host, reload]);

  const nameValid = validNetworkName(name);
  const passwordValid = password === "" || validHubPassword(password);
  const dirty = name !== config?.ssid || password !== "";
  const canSave = config && dirty && nameValid && passwordValid && !saving;

  async function save(event) {
    event.preventDefault();
    if (!canSave) return;
    const changes = wifiChanges(config.ssid, name, password);
    setSaving(true);
    setShowPassword(false);
    setPassword("");
    try {
      const { data } = await axios.post(endpoint, { host, session: config.session, changes });
      setConfig(data);
      setName(data.ssid);
    } catch (e) {
      // A timeout can mean the base saved the edit but the reply was lost.
      // Read back its stored settings before allowing another write.
      setConfig(null);
      setError(e.response?.data?.error || "Could not confirm Wi-Fi settings.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="flex flex-col gap-3 border-t border-border-subtle pt-4" aria-label="Base Wi-Fi">
      <h3 className="text-sm font-semibold text-fg-primary">Base Wi-Fi</h3>
      {error ? (
        <div className="flex items-center justify-between gap-3">
          <p role="alert" className="text-xs text-danger-fg">{error}</p>
          <Button size="sm" onClick={() => setReload((n) => n + 1)}>Reload</Button>
        </div>
      ) : !config ? (
        <p role="status" className="text-xs text-fg-muted">Reading network settings…</p>
      ) : (
        <form onSubmit={save} className="flex flex-col gap-3">
          <p className="text-xs text-fg-secondary break-words">
            Connected to <strong className="whitespace-pre-wrap">{config.active_ssid || config.ssid}</strong>
            {config.ap_channel ? " · Channel " + config.ap_channel : ""}
            {config.pass_default === true ? " · Default password" : ""}
            {config.pass_default === false ? " · Custom password" : ""}
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field
              label="Network name"
              htmlFor="hub-ssid"
              error={!nameValid && "Use 1–32 UTF-8 bytes without control characters."}
            >
              <input
                id="hub-ssid" className={inputClass} value={name} disabled={saving}
                onChange={(e) => setName(e.target.value)} aria-invalid={!nameValid}
                autoComplete="off" autoCapitalize="none" spellCheck={false}
              />
            </Field>
            <Field
              label="New password"
              htmlFor="hub-password"
              hint={password ? "8–63 printable ASCII characters." : "Leave blank to keep the current password."}
              error={!passwordValid && "Use 8–63 printable ASCII characters."}
            >
              <div className="relative">
                <input
                  id="hub-password" className={inputClass + " pr-10"} value={password}
                  type={showPassword ? "text" : "password"} autoComplete="new-password"
                  autoCapitalize="none" spellCheck={false} disabled={saving}
                  onChange={(e) => setPassword(e.target.value)} aria-invalid={!passwordValid}
                />
                <IconButton
                  className="absolute right-0 top-0" disabled={saving}
                  label={showPassword ? "Hide password" : "Show password"}
                  onClick={() => setShowPassword(!showPassword)}
                >
                  {showPassword ? <FiEyeOff /> : <FiEye />}
                </IconButton>
              </div>
            </Field>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="status" className="flex-1 min-w-[10rem] text-xs leading-snug text-fg-muted">
              {config.reboot_required && !dirty && !saving ? (
                <span className="text-warn-fg">Saved. Power-cycle the base, then reconnect to Wi-Fi.</span>
              ) : "Changes take effect the next time the base powers on."}
            </p>
            <Button type="submit" size="sm" variant="primary" disabled={!canSave} loading={saving}>
              Save network
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
