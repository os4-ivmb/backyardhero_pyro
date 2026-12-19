import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FiBox, FiRefreshCw, FiYoutube } from "react-icons/fi";
import { getTypeLabel } from "@/constants";
import { isSingleShot } from "@/util/singleShot";
import { Button, inputClass, selectClass, cn } from "@/design";
import useAppStore from "@/store/useAppStore";
import { LibraryCounts, useLibraryStats } from "./LibraryFeedback";
import { fetchLibrary, importLibraryItem } from "@/util/showImport/catalog";

const pageSize = 50;

export default function ImportCatalogModal({ isOpen, ...props }) {
  return isOpen ? <LibraryBrowser {...props} /> : null;
}

function LibraryBrowser({ onClose, onImportComplete }) {
  const create = useAppStore(s => s.createInventoryItem);
  const [library, setLibrary] = useState({ records: [] });
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [selected, setSelected] = useState(new Set());
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const [brand, setBrand] = useState("");
  const [visual, setVisual] = useState(false);
  const [video, setVideo] = useState(false);
  const [sort, setSort] = useState("fw_name");
  const [page, setPage] = useState(0);
  const [added, setAdded] = useState(0);
  const dialog = useRef(null);
  const busy = loading || importing;

  const load = useCallback(async (force = false) => {
    setLoading(true);
    setError("");
    try {
      const index = await fetchLibrary(force);
      const available = new Set(index.records.map(r => r.id));
      setSelected(old => new Set([...old].filter(id => available.has(id))));
      setLibrary(index);
      setPage(0);
    } catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    load();
    return () => node.close();
  }, [load]);

  const { records } = library;
  const types = useMemo(() => [...new Set(records.map(r => r.type))].sort(), [records]);
  const brands = useMemo(() => [...new Set(records.map(r => r.brand).filter(Boolean))].sort(), [records]);
  const results = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/);
    return records.filter(r => {
      if (type && type !== r.type || brand && brand !== r.brand || visual && !r.has3d || video && !r.hasVideo) return false;
      const text = [r.fw_name, r.brand, getTypeLabel(r.type), r.type,
        isSingleShot(r.type) ? "single shot" : ""].join(" ").toLowerCase();
      return words.every(word => text.includes(word));
    }).sort((a, b) => a[sort].localeCompare(b[sort]) || a.fw_name.localeCompare(b.fw_name));
  }, [records, query, brand, type, visual, video, sort]);
  const pages = Math.max(1, Math.ceil(results.length / pageSize));
  const visible = results.slice(page * pageSize, (page + 1) * pageSize);
  const stats = useLibraryStats(busy ? [] : visible);
  const all = visible.length > 0 && visible.every(r => selected.has(r.id));
  function toggle(rows, checked) {
    setSelected(old => {
      const next = new Set(old);
      for (const row of rows) {
        if (checked) next.add(row.id);
        else next.delete(row.id);
      }
      return next;
    });
  }

  async function importItems() {
    setImporting(true);
    setError("");
    let count = 0;
    try {
      for (const record of records.filter(r => selected.has(r.id))) {
        await importLibraryItem(record, create);
        toggle([record], false);
        count++;
        setAdded(n => n + 1);
      }
    } catch (err) {
      setError(err.response?.data?.error || err.message || "Import stopped. Retry the remaining selection.");
    } finally {
      setImporting(false);
      if (count) onImportComplete?.();
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="library-title"
      onCancel={e => { e.preventDefault(); if (!importing) onClose(); }}
      className="m-auto w-[96vw] max-w-4xl rounded-md bg-surface-1 p-0 text-fg-primary shadow-e3 backdrop:bg-black/60">
      <div className="flex h-[86dvh] flex-col gap-3 p-4 sm:p-6">
        <header className="flex items-center justify-between gap-2">
          <h2 id="library-title" className="text-lg font-semibold">Pyro Library</h2>
          <Button size="sm" disabled={busy} leading={<FiRefreshCw />} onClick={() => load(true)}>Refresh</Button>
        </header>
        <fieldset disabled={busy} className="grid grid-cols-2 gap-2 sm:grid-cols-4" onChange={() => setPage(0)}>
          <input autoFocus type="search" aria-label="Search the Pyro Library" placeholder="Name, type or manufacturer"
            className={cn(inputClass, "col-span-2")} value={query} onChange={e => setQuery(e.target.value)} />
          <select aria-label="Type" className={selectClass} value={type} onChange={e => setType(e.target.value)}>
            <option value="">All types</option>
            {types.map(t => <option key={t} value={t}>{getTypeLabel(t)}</option>)}
          </select>
          <select aria-label="Manufacturer" className={selectClass} value={brand} onChange={e => setBrand(e.target.value)}>
            <option value="">All manufacturers</option>
            {brands.map(b => <option key={b}>{b}</option>)}
          </select>
          <div className="col-span-full flex flex-wrap items-center gap-3 text-sm">
            <label><input type="checkbox" checked={visual} onChange={e => setVisual(e.target.checked)} /> 3D</label>
            <label><input type="checkbox" checked={video} onChange={e => setVideo(e.target.checked)} /> YouTube</label>
            <select aria-label="Sort by" className={cn(selectClass, "ml-auto w-auto max-w-40")} value={sort} onChange={e => setSort(e.target.value)}>
              <option value="fw_name">By name</option><option value="brand">By manufacturer</option>
            </select>
          </div>
        </fieldset>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {library.stale && <p role="status" className="text-sm text-warn">Refresh failed. Searching the copy from {new Date(library.downloaded).toLocaleString()}.</p>}
        <div className="flex items-center justify-between text-xs text-fg-secondary">
          <label><input type="checkbox" checked={all} disabled={busy || !visible.length} onChange={e => toggle(visible, e.target.checked)} /> Select page</label>
          <span>{loading ? "Loading…" : results.length.toLocaleString() + (results.length === 1 ? " match" : " matches")}</span>
        </div>
        <div key={JSON.stringify([page, query, type, brand, sort, visual, video])} className="min-h-0 flex-1 divide-y divide-border-subtle overflow-y-auto rounded border border-border-subtle">
          {!loading && !visible.length && !error && <p className="p-6 text-center text-fg-muted">No matching items.</p>}
          {visible.map(row => (
            <label key={row.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-surface-2">
              <input type="checkbox" checked={selected.has(row.id)} disabled={busy} onChange={e => toggle([row], e.target.checked)} />
              <span className="min-w-0 flex-1 text-sm font-medium break-words">
                {row.fw_name}
                <span className="block text-xs font-normal text-fg-muted">{[getTypeLabel(row.type), row.brand].filter(Boolean).join(" · ")}</span>
                <LibraryCounts stats={stats[row.id]} />
              </span>
              {row.has3d && <span className="flex items-center gap-1 text-xs text-accent"><FiBox /> 3D</span>}
              {row.hasVideo && <span className="flex items-center gap-1 text-xs"><FiYoutube /> YouTube</span>}
            </label>
          ))}
        </div>
        <div className="flex items-center justify-between text-xs text-fg-secondary">
          <Button size="xs" disabled={page === 0 || busy} onClick={() => setPage(page - 1)}>Previous</Button>
          {page + 1} / {pages}
          <Button size="xs" disabled={page + 1 === pages || busy} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
        <footer className="flex flex-wrap items-center justify-end gap-2">
          <span role="status" className="mr-auto text-xs text-fg-secondary">{added ? added + " added with zero stock" : "New items start with zero stock."}</span>
          {!!selected.size && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSelected(new Set())}>Clear</Button>}
          <Button size="sm" disabled={importing} onClick={onClose}>Close</Button>
          <Button size="sm" variant="primary" loading={importing} disabled={busy || !selected.size} onClick={importItems}>Import {selected.size || ""}</Button>
        </footer>
      </div>
    </dialog>
  );
}
