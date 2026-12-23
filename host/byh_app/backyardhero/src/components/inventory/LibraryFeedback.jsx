import { useEffect, useState } from "react";
import { FiThumbsDown, FiThumbsUp } from "react-icons/fi";
import { cn } from "@/design";
import { libraryId } from "@/util/pyroLibrary";
import { parseMetadata } from "@/util/segments";
import { sendFeedback } from "@/util/showImport/catalog";
import { dmxLibraryId } from "@/util/dmxLibrary";
import { dmxFeedback } from "@/util/dmxLibraryClient";

// Fetch just the visible page, never all 13k products. Offline browsing still
// works from the cached index when the optional live request is unavailable.
export function useLibraryStats(rows, refresh, send = sendFeedback) {
  const key = rows.map(row => row.id).join(",");
  const [stats, setStats] = useState({});
  useEffect(() => {
    setStats({});
    if (!key) return;
    const ids = key.split(",");
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const data = {};
        for (let i = 0; i < ids.length; i += 50) {
          Object.assign(data, await send({ action: "stats", ids: ids.slice(i, i + 50) }, controller.signal));
        }
        if (!controller.signal.aborted) setStats(data);
      } catch { /* Keep the results usable offline or while signed out. */ }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key, refresh, send]);
  return stats;
}

const pullLabel = n => n.toLocaleString() + (n === 1 ? " pull" : " pulls");

export function LibraryCounts({ stats }) {
  return stats ? (
    <span className="flex flex-wrap items-center gap-x-2 text-xs font-normal tabular-nums text-fg-secondary">
      {pullLabel(stats.pulls)}
      <span className="inline-flex items-center gap-1"><FiThumbsUp aria-hidden /><span className="sr-only">Thumbs up </span>{stats.up}</span>
      <span className="inline-flex items-center gap-1"><FiThumbsDown aria-hidden /><span className="sr-only">Thumbs down </span>{stats.down}</span>
    </span>
  ) : null;
}

export function LibraryRating({ item }) {
  const { pyroLibraryId: id, pyroPullReceipt: receipt } = parseMetadata(item?.metadata);
  return typeof id === "string" && libraryId.test(id)
    ? <Rating key={id} id={id} receipt={receipt} send={sendFeedback} title="Original library effect" library="Pyro Library" /> : null;
}

/** For a DMX device type that came from the shared library. */
export function LightRating({ type }) {
  const { id, receipt } = type?.library || {};
  return typeof id === "string" && dmxLibraryId.test(id)
    ? <Rating key={id} id={id} receipt={receipt} send={dmxFeedback} title="Original library entry" library="DMX Library" /> : null;
}

function Rating({ id, receipt, send, title, library }) {
  const [stats, setStats] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    const request = receipt ? send({ action: "pull", id, receipt })
      : send({ action: "stats", ids: [id] }).then(data => data[id]);
    request.then(data => { if (active) setStats(data); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [id, receipt, retry, send]);

  async function rate(value) {
    setSaving(true);
    setError("");
    try {
      setStats(await send({ action: "vote", id, vote: stats.vote === value ? 0 : value }));
    } catch (e) { setError(e.message); }
    finally { setSaving(false); }
  }

  return (
    <section className="rounded-md border border-border-subtle bg-surface-2 px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="font-semibold">{title}</div>
          <div className="text-xs text-fg-secondary">{stats ? pullLabel(stats.pulls) : library}</div>
        </div>
        {stats && <div className="flex gap-2" role="group" aria-label={"Rate the " + title.toLowerCase()}>
          {[1, -1].map(value => {
            const up = value === 1;
            const label = up ? "Thumbs up" : "Thumbs down";
            const active = stats.vote === value;
            return <button type="button" key={value} aria-pressed={active} aria-label={label}
              title={active ? "Remove vote" : label} disabled={!stats.pulled || saving} onClick={() => rate(value)}
              className={cn("inline-flex min-h-10 items-center gap-2 rounded-md border px-3 tabular-nums disabled:opacity-60",
                active ? "border-accent bg-accent-muted text-accent" : "border-border hover:bg-surface-3")}>
              {up ? <FiThumbsUp /> : <FiThumbsDown />}{up ? stats.up : stats.down}
            </button>;
          })}
        </div>}
      </div>
      {stats && !stats.pulled && <p className="mt-1 text-xs text-fg-muted">No pull recorded for this account. Import from the library to vote.</p>}
      {error && <p role="alert" className="mt-1 text-xs text-danger">{error}{" "}
        <button type="button" className="underline" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}
    </section>
  );
}
