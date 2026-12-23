import React, { useState, useMemo } from "react";
import { FaMusic, FaTrashAlt, FaArrowDown } from "react-icons/fa";
import { FiPlay, FiDownload, FiChevronDown, FiRotateCcw } from "react-icons/fi";
import { MdOutlineSmartToy } from "react-icons/md";

import useAppStore from "@/store/useAppStore";
import {
  Section, Card, Button, IconButton, Badge, cn,
  Table, THead, TH, TBody, TR, TD,
} from "@/design";
import { computeShowStats, formatShowCreatedAt } from "@/util/showStats";
import { parseAudioField } from "@/utils/audioTracks";
import { asyncAlert, asyncConfirm } from "@/components/common/AsyncPrompt";
import { isImportedShow } from "@/util/showImport/isImportedShow";
import { isManualSequenceShow } from "@/util/showConfig";
import ImportShowModal from "@/components/console/import/ImportShowModal";
import { applySegmentToCue } from "@/util/segments";
import { HARDWARE } from "@/util/clientEnv";
import { agentAccess } from "@/util/agent/access";
import AgentDrafts from "./AgentDrafts";

const statColumns = [
  { key: "cues", label: "Cues" },
  { key: "shells", label: "Shells" },
  { key: "racks", label: "Racks" },
  { key: "nonShellItems", label: "Other items" },
];

const formatDuration = (s) => {
  if (!s || !Number.isFinite(s)) return "—";
  const m = Math.floor(s / 60);
  const r = Math.round(s) % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
};

export default function ShowPicker({
  onStaged,
  openSettings,
  title = "Stage a show",
  description = "Pick a saved show to stage. Staging arms the timeline and reveals the load workflow.",
  stageLabel = "Stage",
  emptyHint = "No shows yet. Build one in the Editor.",
} = {}) {
  const { shows, deleteShow, unarchiveShow, setStagedShow, inventoryById, loadedShow } = useAppStore();
  const systemConfig = useAppStore((s) => s.systemConfig);
  const offerAgent = openSettings && systemConfig?.caps?.hardware && !agentAccess(systemConfig);
  const [filter, setFilter] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return shows;
    return shows.filter((s) => (s.name || "").toLowerCase().includes(q));
  }, [shows, filter]);
  const activeShows = useMemo(() => filtered.filter((s) => !s.archived_at), [filtered]);
  const archivedShows = useMemo(() => filtered.filter((s) => s.archived_at), [filtered]);

  const selection = React.useRef(0);
  React.useEffect(() => () => { selection.current++; }, []);
  const handleStage = async (show) => {
    const request = ++selection.current;
    let items;
    try {
      show = await useAppStore.getState().fetchShowDetail(show);
      if (selection.current !== request) return;
      if (!show || show.summary) throw new Error('Missing show');
      items = JSON.parse(show.display_payload || "[]").map((pi) => applySegmentToCue({ ...inventoryById[pi.itemId], ...pi }, inventoryById[pi.itemId]));
    } catch {
      if (selection.current === request) window.alert("Could not open the show. Refresh the library and try again.");
      return;
    }
    let audioTracks = [];
    let audioFile = null;
    let audioOffsetMs = 0;
    if (show.audio_file) {
      try {
        const r = parseAudioField(JSON.parse(show.audio_file));
        audioTracks = r.tracks;
        audioOffsetMs = r.audioOffsetMs;
        audioFile = audioTracks[0] || null;
      } catch { /* tolerated */ }
    }
    setStagedShow({ ...show, items, audioFile, audioTracks, audioOffsetMs });
    if (typeof onStaged === "function") onStaged(show);
  };

  const handleDelete = async (e, show) => {
    e.stopPropagation();
    if (!(await asyncConfirm({ message: `Delete show "${show.name}"?`, destructive: true }))) return;
    deleteShow(show.id);
  };

  const handleUnarchive = async (e, show) => {
    e.stopPropagation();
    const r = await unarchiveShow(show.id);
    if (!r.ok) await asyncAlert({ title: "Un-archive failed", message: r.error });
  };

  const renderRow = (show) => (
    <ShowRow
      key={show.id}
      show={show}
      stats={show.stats ?? computeShowStats(show, inventoryById)}
      isLoaded={loadedShow?.id === show.id}
      stageLabel={stageLabel}
      onStage={() => handleStage(show)}
      onDelete={(e) => handleDelete(e, show)}
      onUnarchive={show.archived_at ? (e) => handleUnarchive(e, show) : null}
    />
  );

  return (
    <div className="w-full max-w-5xl mx-auto px-4 lg:px-6 py-8">
      <Section
        title={title}
        description={description}
        actions={
          <div className="flex items-center gap-2">
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Search shows…"
              className="h-9 w-56 px-3 rounded-sm bg-surface-1 border border-border text-sm text-fg-primary placeholder:text-fg-muted focus:border-accent"
            />
            <Button
              size="md"
              variant="outline"
              leading={<FiDownload />}
              onClick={() => setImportOpen(true)}
            >
              Import Show
            </Button>
            {offerAgent ? (
              <Button size="md" variant="outline" leading={<MdOutlineSmartToy />} onClick={() => openSettings("agents")}>
                Design with AI
              </Button>
            ) : null}
          </div>
        }
      >
        {HARDWARE ? <AgentDrafts /> : null}
        {filtered.length === 0 ? (
          <Card padding="lg" tone="neutral" className="text-center">
            <p className="text-fg-secondary">
              {shows.length === 0
                ? emptyHint
                : "No shows match your search."}
            </p>
          </Card>
        ) : (
          <div className="flex flex-col gap-4">
            {activeShows.length > 0 ? (
              <ShowTable>{activeShows.map(renderRow)}</ShowTable>
            ) : (
              <Card padding="lg" tone="neutral" className="text-center">
                <p className="text-fg-secondary">
                  {filter.trim() ? "No active shows match your search." : "All shows are archived."}
                </p>
              </Card>
            )}

            {archivedShows.length > 0 ? (
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  onClick={() => setArchivedOpen((v) => !v)}
                  className="flex items-center gap-2 text-left text-fg-secondary hover:text-fg-primary transition-colors"
                  aria-expanded={archivedOpen}
                >
                  <FiChevronDown className={cn("transition-transform", !archivedOpen && "-rotate-90")} />
                  <span className="eyebrow">Archived</span>
                  <span className="num text-2xs text-fg-muted">{archivedShows.length}</span>
                </button>
                {archivedOpen ? (
                  <ShowTable archived>{archivedShows.map(renderRow)}</ShowTable>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </Section>

      <ImportShowModal
        isOpen={importOpen}
        onClose={() => setImportOpen(false)}
      />
    </div>
  );
}

function ShowTable({ archived, children }) {
  return (
    <Table className="[&_thead]:bg-surface-2 [&_thead]:text-fg-secondary max-lg:[&_tr>*]:px-2">
      <caption className="sr-only">{archived ? "Archived shows" : "Active shows"}</caption>
      <THead>
        <TH>Show</TH>
        <TH align="right">Duration</TH>
        {statColumns.map(({ key, label }) => (
          <TH key={key} align="right">{label}</TH>
        ))}
        <TH>{archived ? "Archived" : "Created"}</TH>
        <TH align="right">Actions</TH>
      </THead>
      <TBody>{children}</TBody>
    </Table>
  );
}

function ShowRow({ show, stats, isLoaded, stageLabel, onStage, onDelete, onUnarchive }) {
  const name = show.name || "Untitled show";
  return (
    <TR className="hover:bg-surface-2/60 focus-within:bg-surface-2/60">
      <th scope="row" className="min-w-36 px-3 py-2 text-left font-normal">
        <div className="text-base font-semibold text-fg-primary [overflow-wrap:anywhere]">
          {name}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-secondary">
          {isLoaded ? <Badge tone="ok" size="xs">Loaded</Badge> : null}
          {(show.hasAudio || show.audio_file) ? (
            <span className="inline-flex items-center gap-1 text-accent">
              <FaMusic aria-hidden /> Audio
            </span>
          ) : null}
          {(show.imported ?? isImportedShow(show)) ? (
            <span className="inline-flex items-center gap-1" title="Imported show">
              <FaArrowDown aria-hidden /> Imported
            </span>
          ) : null}
        </div>
      </th>
      <TD align="right">
        {(show.manual ?? isManualSequenceShow(show)) ? (
          <span className="text-xs text-accent lg:whitespace-nowrap">Manual sequence</span>
        ) : (
          <span className="num font-mono">{formatDuration(show.duration)}</span>
        )}
      </TD>
      {statColumns.map(({ key }) => (
        <TD key={key} align="right" numeric>{stats[key]}</TD>
      ))}
      <TD className="min-w-24">
        <span className="block text-balance text-xs text-fg-secondary lg:whitespace-nowrap">
          {formatShowCreatedAt(show.archived_at || stats.createdAt)}
        </span>
      </TD>
      <TD align="right">
        <div className={cn(
          "flex items-center justify-end gap-1.5 py-2",
          onUnarchive && "max-lg:grid max-lg:grid-flow-col max-lg:grid-rows-2"
        )}>
          <IconButton
            label="Delete show"
            aria-label={`Delete show ${name}`}
            className="row-span-2"
            variant="danger"
            size="sm"
            onClick={onDelete}
          >
            <FaTrashAlt />
          </IconButton>
          {onUnarchive ? (
            <Button
              size="sm"
              variant="outline"
              leading={<FiRotateCcw />}
              aria-label={`Un-archive ${name}`}
              onClick={onUnarchive}
            >
              Un-archive
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="primary"
            leading={<FiPlay />}
            aria-label={`${stageLabel} ${name}`}
            onClick={onStage}
          >
            {stageLabel}
          </Button>
        </div>
      </TD>
    </TR>
  );
}
