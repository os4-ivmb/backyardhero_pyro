import { useEffect, useRef, useState } from "react";
import { MdContentCopy, MdGroupAdd, MdPerson, MdQrCode, MdRefresh, MdTimer } from "react-icons/md";
import { Button, Field, Modal } from "@/design";
import CloudSignInForm from "@/components/settings/CloudSignInForm";
import useCloudSyncStore from "@/store/useCloudSyncStore";
import useCloudSession, { SIGN_IN_URL } from "@/util/useCloudSession";
import { HARDWARE } from "@/util/clientEnv";
import { remaining, sessionRequest } from "@/util/loadoutSession/client";
import { asyncConfirm } from "@/components/common/AsyncPrompt";

const field = "h-11 w-full rounded border border-border bg-surface-inset px-3 text-base";

function Invite({ room }) {
  const [message, setMessage] = useState("");
  const link = useRef(null);
  async function copy() {
    try {
      await navigator.clipboard.writeText(room.link);
      setMessage("Link copied");
    } catch {
      link.current.select();
      setMessage("Select Copy to copy the link.");
    }
  }
  return <div className="space-y-4 text-center">
    <p>Scan to join the loadout. Give helpers the session password separately.</p>
    <img className="mx-auto w-56 max-w-full rounded" alt="QR code for helper link" src={room.qr} />
    <input ref={link} readOnly aria-label="Helper link" value={room.link} className={field} onFocus={e => e.target.select()} />
    <Button variant="primary" size="lg" className="w-full" onClick={copy} leading={<MdContentCopy />}>Copy link</Button>
    {message && <p role="status" className="text-ok-fg">{message}</p>}
  </div>;
}

export default function HelperSession(props) {
  const [open, setOpen] = useState(false);
  const { status, refreshStatus } = useCloudSyncStore();
  const cloud = useCloudSession(!HARDWARE);
  useEffect(() => { if (HARDWARE) refreshStatus(); }, [refreshStatus]);
  // Preserve the room and form through a network outage. Only a confirmed
  // rejection should switch the organizer to the sign-in form.
  const connected = HARDWARE ? status?.connected || status?.unavailable : cloud.status === "signed_in";
  const account = HARDWARE ? status?.email : cloud.email;
  return <Controls key={connected ? account : "offline"} {...props} connected={connected} open={open} setOpen={setOpen}
    storage={"byh.loadout.session." + account + "/" + props.showId} />;
}

function Controls({ name, plan, revision, checks, save, connected, storage, open, setOpen }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusError, setStatusError] = useState("");
  const latest = useRef(checks);
  latest.current = checks;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [notice, setNotice] = useState("");
  const [room, setRoom] = useState(() => {
    if (!connected) return null;
    try { return JSON.parse(localStorage.getItem(storage)); } catch { return null; }
  });
  const id = room?.id;
  const changed = id && room.revision !== revision;

  function clear(message) {
    try { localStorage.removeItem(storage); } catch { /* Temporary storage. */ }
    setRoom(null);
    setStatusError("");
    setOpen(false);
    setNotice(message);
    setError("");
  }

  function failure(err) {
    if (err.status === 410 || err.status === 403) clear(err.message);
    else setError(err.message);
  }

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let timer;
    let invite = !room.link;
    async function poll() {
      try {
        const data = await sessionRequest("status", { id, invite }, controller.signal);
        if (controller.signal.aborted) return;
        setRoom(old => old?.id === id ? { ...old, ...data } : old);
        invite = false;
        setStatusError("");
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err.status === 410 || err.status === 403) return clear(err.message);
        setStatusError(err.message);
      }
      timer = setTimeout(poll, 10000);
    }
    poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [id]);

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { inventory, kits, racks, receivers, warnings } = plan;
      const data = await sessionRequest("create", {
        name, plan: { inventory, kits, racks, receivers, warnings }, checked: [...checks],
        password: form.get("password"), maxHelpers: Number(form.get("maxHelpers")), hours: Number(form.get("hours")),
      });
      setRoom({ ...data, revision });
      try {
        localStorage.setItem(storage, JSON.stringify({ id: data.id, revision }));
      } catch { setNotice("Storage unavailable. Stay on this page to manage the session."); }
    } catch (err) {
      failure(err);
    } finally {
      setBusy(false);
    }
  }

  async function update(close) {
    if (close && !await asyncConfirm({ title: "Close helper session?", destructive: true, okLabel: "Close session",
      message: "Helpers will lose access. Refresh first if you want to keep their latest checks." })) return;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const result = await sessionRequest(close ? "close" : "refresh", { id });
      if (!mounted.current) return;
      if (close) return clear("Helper session closed.");
      const next = new Set(result.checked);
      if ((latest.current !== checks || [...checks].some(key => !next.has(key))) && !await asyncConfirm({
        title: "Replace local checks?", message: "This will replace checks made on this device with the session’s checks. Continue?",
        okLabel: "Replace checks",
      })) return;
      if (!mounted.current) return;
      save(next);
      setNotice("Checks refreshed.");
    } catch (err) {
      failure(err);
    } finally {
      setBusy(false);
    }
  }

  const feedback = error && <p role="alert" className="text-danger-fg">{error}</p>;
  return <section className="space-y-2 pb-2">
    {!id ? <Button leading={<MdGroupAdd className="text-lg" />} onClick={() => setOpen(true)}>Create helper session</Button> :
      <div className="rounded-md border border-border-subtle bg-surface-1 p-3 space-y-2">
        <div className="flex flex-wrap justify-between gap-2 items-center">
          <div className="flex items-center gap-3 flex-wrap">
            {statusError ? <strong className="text-warn-fg">Reconnecting…</strong> :
              <strong className="text-ok-fg">{room.now ? "Session active" : "Checking session…"}</strong>}
            {!statusError && room.now && <>
              <span className="inline-flex items-center gap-1"><MdPerson aria-label="Helpers" />{room.helpers}/{room.maxHelpers}</span>
              <span className="inline-flex items-center gap-1"><MdTimer />{remaining(room.expiresAt - room.now)}</span>
            </>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button disabled={!room.link || busy} onClick={() => setOpen(true)} leading={<MdQrCode />}>Share</Button>
            <Button disabled={changed || busy || !room.now} onClick={() => update(false)} leading={<MdRefresh />}>Refresh</Button>
            <Button variant="danger" disabled={busy} onClick={() => update(true)}>Close session</Button>
          </div>
        </div>
        <p className={changed ? "text-warn-fg" : "text-xs text-fg-secondary"}>{changed ?
          "The plan has changed. Close this session and create a new one to share this version." :
          "Refresh to pull helper checks. Changes on this device stay local."}</p>
      </div>}
    {notice && <p role="status" className="text-fg-secondary">{notice}</p>}
    {statusError && !error && <p role="alert" className="text-warn-fg">{statusError}</p>}
    {!open && feedback}
    <Modal isOpen={open} onClose={busy ? undefined : () => { setOpen(false); setError(""); }}
      title={id ? "Share helper session" : connected ? "Create helper session" : "Sign in to the Contributor Hub"}>
      {id ? (room.link ? <Invite room={room} /> : <p>Checking session…</p>) : !connected && !HARDWARE ?
        <Button as="a" href={SIGN_IN_URL} variant="primary">Sign in to the Contributor Hub</Button> :
        !connected ? <CloudSignInForm /> :
        <form onSubmit={submit} className="space-y-4">
          <p>Share the loadout for <strong>{name}</strong> with its current checks. Helpers can check and undo items together.</p>
          <Field label="Session password" htmlFor="helper-password" hint="Use at least 6 characters. Share it separately from the link.">
            <input id="helper-password" name="password" required type="password" autoComplete="new-password" className={field}
              minLength={6} maxLength={128} />
          </Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Max helpers" htmlFor="maxHelpers" hint="1–50 at a time">
              <input id="maxHelpers" name="maxHelpers" className={field} type="number" required min={1} max={50} defaultValue={8} />
            </Field>
            <Field label="Timeout (hours)" htmlFor="hours" hint="1–24 hours">
              <input id="hours" name="hours" className={field} type="number" required min={1} max={24} defaultValue={4} />
            </Field>
          </div>
          {feedback}
          <Button type="submit" size="lg" variant="primary" className="w-full" loading={busy}>
            Start session
          </Button>
        </form>}
    </Modal>
  </section>;
}
