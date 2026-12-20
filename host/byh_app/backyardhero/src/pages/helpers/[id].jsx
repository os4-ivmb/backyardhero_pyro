import Head from "next/head";
import { useEffect, useRef, useState } from "react";
import { MdGroup, MdTimer } from "react-icons/md";
import { Button, Field } from "@/design";
import { ChecklistView } from "@/components/loadout/LoadoutChecklist";
import { remaining, sessionRequest } from "@/util/loadoutSession/client";
import { caps } from "@/util/profile";

export function getServerSideProps({ params, res }) {
  if (!caps.multiUser || !/^[\w-]{32}$/.test(params.id)) return { notFound: true };
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  return { props: { id: params.id } };
}

export default function HelperPage({ id }) {
  return <>
    <Head>
      <title>Loadout helpers · Backyard Hero</title>
      <meta name="robots" content="noindex,nofollow" />
      <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    </Head>
    <main className="h-dvh overflow-y-auto bg-surface-base text-sm [overflow-wrap:anywhere]">
      <Session key={id} id={id} />
    </main>
  </>;
}

const field = "h-12 w-full rounded-md border border-border bg-surface-inset px-3 text-base";

function Session({ id }) {
  const [room, setRoom] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const storage = "byh.helper." + id;

  function exit(err) {
    try { sessionStorage.removeItem(storage); } catch { /* Private browsing. */ }
    setRoom(null);
    setEnded(err?.status === 410);
    setError(err?.message || "");
  }

  useEffect(() => {
    let token;
    try { token = sessionStorage.getItem(storage); } catch { /* Join manually. */ }
    if (!token) { setBusy(false); return; }
    const controller = new AbortController();
    sessionRequest("resume", { id, token }, controller.signal)
      .then(data => { if (!controller.signal.aborted) setRoom(data); })
      .catch(err => { if (!controller.signal.aborted) exit(err); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [id]);

  async function join(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const data = await sessionRequest("join", { id, name: form.get("name"), password: form.get("password") });
      try { sessionStorage.setItem(storage, data.token); } catch { /* Session still works until reload. */ }
      setRoom(data);
    } catch (err) {
      exit(err);
    } finally {
      setBusy(false);
    }
  }

  if (room) return <LiveChecklist initial={room} exit={exit} />;
  return <div className="min-h-full grid place-items-center p-5">
    <form onSubmit={join} className="w-full max-w-sm rounded-lg border border-border-subtle bg-surface-1 p-6 space-y-5">
      <div>
        <div className="flex items-center gap-2 text-fg-secondary font-medium"><MdGroup size={21} /> Backyard Hero</div>
        <h1 className="mt-3 text-2xl font-semibold">{ended ? "Session ended" : "Join loadout"}</h1>
        <p className="mt-2 text-fg-secondary">{ended ? "Ask the organizer for a new link." :
          "Other helpers will see your name when you check off an item."}</p>
      </div>
      {!ended && <>
        <Field label="Your name" htmlFor="name">
          <input required name="name" id="name" autoComplete="given-name" maxLength={48} className={field} />
        </Field>
        <Field label="Session password" htmlFor="password">
          <input required type="password" id="password" name="password" autoComplete="off" maxLength={128} className={field} />
        </Field>
        {error && <p role="alert" className="text-danger-fg">{error}</p>}
        <Button type="submit" loading={busy} className="w-full" size="lg" variant="primary">Join session</Button>
      </>}
    </form>
  </div>;
}

function LiveChecklist({ initial, exit }) {
  const { id, token, plan } = initial;
  const [room, setRoom] = useState(initial);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState("");
  const [deadline] = useState(() => Date.now() + initial.expiresAt - initial.now);
  const pending = useRef(new Set());

  function apply(data) {
    // A write and the long poll can arrive in either order.
    setRoom(old => data.version > old.version ? { ...old, ...data } : old);
  }

  useEffect(() => {
    const expiry = setTimeout(() => exit({ status: 410 }), Math.max(0, deadline - Date.now()));
    const controller = new AbortController();
    let retry;
    async function sync(version) {
      try {
        const data = await sessionRequest("sync", { id, token, version }, controller.signal);
        if (controller.signal.aborted) return;
        setOffline(false);
        apply(data);
        sync(data.version);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err.status === 410 || err.status === 401) return exit(err);
        setOffline(true);
        retry = setTimeout(() => sync(version), 2500);
      }
    }
    sync(initial.version);
    return () => {
      controller.abort();
      clearTimeout(expiry);
      clearTimeout(retry);
    };
  }, [id, token]);

  async function toggle(key) {
    if (offline || Date.now() >= deadline || pending.current.has(key)) return;
    pending.current.add(key);
    setError("");
    try {
      apply(await sessionRequest("check", { id, token, key, done: !room.checks[key] }));
    } catch (err) {
      if (err.status === 410 || err.status === 401) return exit(err);
      setError("Could not confirm this change. Check the item again after reconnecting.");
    } finally {
      pending.current.delete(key);
    }
  }

  async function leave() {
    try {
      await sessionRequest("leave", { id, token });
    } catch {
      // A disconnected seat expires automatically.
    } finally {
      exit();
    }
  }

  return <div className="mx-auto max-w-5xl p-3 pb-10">
    <header className="flex justify-between items-center gap-3 py-2">
      <div>
        <div className="eyebrow">Show loadout</div>
        <h1 className="text-xl font-semibold">{initial.name}</h1>
      </div>
      <Button onClick={leave}>Leave</Button>
    </header>
    <div className="flex flex-wrap items-center gap-3 text-fg-secondary">
      <span className="text-ok-fg">{initial.helper}</span>
      <span className="flex gap-1 items-center"><MdGroup size={18} /> {room.helpers}/{room.maxHelpers}</span>
      <span className="flex gap-1 items-center"><MdTimer size={17} /> <TimeLeft deadline={deadline} /></span>
    </div>
    {(error || offline) && <p role="alert" className="sticky top-0 z-20 bg-warn-bg p-3 text-warn-fg">
      {offline ? "Reconnecting… Checks are paused." : error}
    </p>}
    <ChecklistView plan={plan} checks={new Set(Object.keys(room.checks))} toggle={toggle}
      attribution={room.checks} clockOffset={initial.expiresAt - deadline} />
  </div>;
}

function TimeLeft({ deadline }) {
  const [left, setLeft] = useState(() => deadline - Date.now());
  useEffect(() => {
    const timer = setInterval(() => setLeft(deadline - Date.now()), 5000);
    return () => clearInterval(timer);
  }, [deadline]);
  return remaining(left);
}
