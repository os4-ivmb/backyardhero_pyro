import React, { useCallback, useEffect, useMemo, useState } from "react";
import { FiRefreshCw } from "react-icons/fi";

import { Badge, Button, Modal, cn, inputClass, selectClass } from "@/design";
import { LibraryCounts, useLibraryStats } from "@/components/inventory/LibraryFeedback";
import { DEVICE_KINDS, kindLabel } from "@/util/dmx";
import { searchDmxLibrary } from "@/util/dmxLibrary";
import { dmxFeedback, fetchDmxLibrary, fetchDmxLight } from "@/util/dmxLibraryClient";

const PAGE = 50;

/** Search the shared DMX Library. `onPick` gets the chosen light's
 *  { type, tested }, which is not saved until it has been checked. */
export default function LightLibrary({ onClose, onPick, layer = 0 }) {
  const [library, setLibrary] = useState({ rows: [] });
  const [loading, setLoading] = useState(true);
  const [picking, setPicking] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState({ q: "", manufacturer: "", kind: "" });
  const [page, setPage] = useState(0);

  const load = useCallback(async (refresh = false) => {
    setLoading(true);
    setError(null);
    try { setLibrary(await fetchDmxLibrary(refresh)); }
    catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const manufacturers = useMemo(() => [...new Set(library.rows.map((r) => r.manufacturer))]
    .sort((a, b) => a.localeCompare(b)), [library]);
  const results = useMemo(() => searchDmxLibrary(library.rows, query)
    .sort((a, b) => a.manufacturer.localeCompare(b.manufacturer) || a.model.localeCompare(b.model)), [library, query]);
  const pages = Math.max(1, Math.ceil(results.length / PAGE));
  const visible = results.slice(page * PAGE, (page + 1) * PAGE);
  const stats = useLibraryStats(loading ? [] : visible, null, dmxFeedback);
  const search = (change) => { setQuery({ ...query, ...change }); setPage(0); };

  const pick = async (row) => {
    setPicking(row.id);
    setError(null);
    try { onPick(await fetchDmxLight(row.id)); }
    catch (err) { setError(err.message); setPicking(null); }
  };

  return (
    <Modal isOpen onClose={onClose} layer={layer} size="2xl" title="DMX Library"
      footerStart={error ? <p role="alert" className="text-sm text-danger-fg">{error}</p> : null}
      footer={<>
        <Button leading={<FiRefreshCw />} disabled={loading} onClick={() => load(true)}>Refresh</Button>
        <Button onClick={onClose}>Close</Button>
      </>}>
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[2fr_1fr_1fr]">
          <input autoFocus type="search" aria-label="Search the DMX Library" placeholder="Maker, model or mode"
            className={cn(inputClass, "max-sm:col-span-2")} value={query.q} onChange={(e) => search({ q: e.target.value })} />
          <select aria-label="Manufacturer" className={selectClass} value={query.manufacturer}
            onChange={(e) => search({ manufacturer: e.target.value })}>
            <option value="">All manufacturers</option>
            {manufacturers.map((m) => <option key={m}>{m}</option>)}
          </select>
          <select aria-label="Kind" className={selectClass} value={query.kind} onChange={(e) => search({ kind: e.target.value })}>
            <option value="">All kinds</option>
            {DEVICE_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
          </select>
        </div>
        {library.stale ? (
          <p role="status" className="text-sm text-warn-fg">
            Refresh failed. Searching the copy from {new Date(library.downloaded).toLocaleString()}.
          </p>
        ) : null}
        <p className="text-xs text-fg-muted">
          {loading ? "Loading…" : `${results.length.toLocaleString()} ${results.length === 1 ? "light" : "lights"}. Choose one to check it before it is saved.`}
        </p>
        <div className="divide-y divide-border-subtle rounded border border-border-subtle">
          {!loading && !visible.length ? (
            <p className="p-6 text-center text-sm text-fg-muted">
              {library.rows.length ? "No light matches. You can type it in from its manual instead." : "The library has no lights yet."}
            </p>
          ) : null}
          {visible.map((row) => (
            <button key={row.id} type="button" disabled={!!picking} onClick={() => pick(row)}
              className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-surface-2 disabled:opacity-60">
              <span className="min-w-0 flex-1 break-words text-sm font-medium text-fg-primary">
                {row.manufacturer} {row.model}
                <span className="block text-xs font-normal text-fg-muted">{kindLabel(row.kind)}, {row.modes}</span>
                <LibraryCounts stats={stats[row.id]} />
              </span>
              {row.tested ? <Badge tone="ok" size="sm">Tested</Badge> : null}
              {picking === row.id ? <span className="text-xs text-fg-muted">Loading…</span> : null}
            </button>
          ))}
        </div>
        {pages > 1 ? (
          <div className="flex items-center justify-between text-xs text-fg-secondary">
            <Button size="xs" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
            {page + 1} / {pages}
            <Button size="xs" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
