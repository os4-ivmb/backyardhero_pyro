import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_WIFI_PASSWORD, rememberLockPassword, syncRememberedPassword, virtualSwitchView } from "@/util/virtualSwitches";
import { sendVirtualSwitchCommand } from "@/util/virtualSwitchCommand";

const NOTICE_MS = 8000;

// State and actions behind the virtual switch group. `view` is null whenever
// the group must not be shown. Values are only ever the daemon's: a click
// marks the switch busy and the display follows the next report.
export default function useVirtualSwitches(fw, live) {
  const view = virtualSwitchView(fw, live);
  const session = view?.session ?? null;
  const locked = view?.locked ?? null;

  const [busy, setBusy] = useState({});
  const [notice, setNotice] = useState(null);
  // "lock" | "unlock" | null
  const [form, setForm] = useState(null);
  const lockButtonRef = useRef(null);

  useEffect(() => { syncRememberedPassword(fw); }, [fw]);

  // Password entry belongs to one session and one lock state. Losing the
  // base, or a change made in another view, dismisses it.
  useEffect(() => {
    setForm(null);
    setNotice(null);
  }, [session, locked]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const toggle = async (input) => {
    if (busy[input.key]) return;
    if (input.reason) {
      // The other reasons are visible in the group. This one needs saying.
      if (input.reason === DEFAULT_WIFI_PASSWORD) setNotice(`${input.reason}.`);
      return;
    }
    setNotice(null);
    setBusy((b) => ({ ...b, [input.key]: true }));
    const { ok, error } = await sendVirtualSwitchCommand({
      type: "set_virtual_switch", session, key: input.key, on: !input.value,
    });
    setBusy((b) => ({ ...b, [input.key]: false }));
    if (!ok) setNotice(`${input.label}: ${error}`);
  };

  const submitPassword = async (password, remember) => {
    const locking = form === "lock";
    const result = await sendVirtualSwitchCommand(
      locking
        ? { type: "lock_virtual_switches", session, password }
        : { type: "unlock_virtual_switches", session, lock_id: view.lockId, password },
    );
    if (result.ok) {
      if (locking) rememberLockPassword(session, remember ? password : null);
      setForm(null);
    }
    return result;
  };

  const closeForm = useCallback(() => setForm(null), []);
  const toggleForm = () => {
    if (locked === null) return;
    setNotice(null);
    setForm((f) => (f ? null : locked ? "unlock" : "lock"));
  };

  return {
    view, busy, notice, toggle,
    form: locked === null ? null : form,
    toggleForm, closeForm, submitPassword, lockButtonRef,
  };
}
