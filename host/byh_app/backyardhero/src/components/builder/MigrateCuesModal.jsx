import React, { useEffect, useMemo, useState } from "react";
import { Modal, Button, Field, inputClass, selectClass, cn } from "@/design";
import {
  RECEIVER_KIND_NATIVE,
  SHOW_RECEIVER_CUE_OPTIONS,
  highestUsedCueForReceiver,
  isBilusocnEntry,
  isDmxEntry,
} from "@/util/showReceivers";
import { controlItems } from "@/util/control";
import useAppStore from "@/store/useAppStore";
import { NewReceiverCard, createNativeReceiver } from "./ShowReceiverModal";

// Move every cue on one show receiver ("source") to another receiver.
//
// Two actions:
//   * Migrate -- cues move, the source stays in the show (now empty).
//   * Swap    -- cues move and the source is removed from the show. When the
//                destination is newly added it takes the source's slot in the
//                receiver order, so the grid reads as "this receiver was
//                replaced by that one".
//
// Two kinds of destination:
//   * A receiver already in the show that has no cues assigned and enough
//     cue slots for the source's highest used cue.
//   * A receiver added to the show as part of this action -- either an
//     existing system receiver (enabled, not in the show) or a brand-new one
//     created inline, same as the Add Receiver dialog. Added receivers get the
//     same cue count as the source.
//
// onConfirm({ mode, dest, addToShow }) -- `dest` is the full show-receiver
// entry; the parent applies the item remap and showReceivers change together.

// The added receiver's show cue count matches the source. Native entries must
// use a multiple of 8, so a non-multiple source (a 12-cue Bilusocn zone)
// rounds up to the next option.
function matchingCueCount(sourceCues) {
  const n = Number(sourceCues) || 0;
  return (
    SHOW_RECEIVER_CUE_OPTIONS.find((opt) => opt >= n) ||
    SHOW_RECEIVER_CUE_OPTIONS[SHOW_RECEIVER_CUE_OPTIONS.length - 1]
  );
}

export default function MigrateCuesModal({
  isOpen,
  onClose,
  onConfirm,
  sourceEntry,
  items = [],
  showReceivers = [],
  receiverLabels = {},
  dbReceivers = {},
}) {
  const createReceiver = useAppStore((s) => s.createReceiver);
  const fetchReceivers = useAppStore((s) => s.fetchReceivers);

  const sourceId = sourceEntry?.id;
  const sourceName = sourceId
    ? receiverLabels[sourceId] || sourceEntry?.label || sourceId
    : "";
  const neededCues = useMemo(
    () => (sourceId ? highestUsedCueForReceiver(items, sourceId) : 0),
    [items, sourceId]
  );
  const cueCount = matchingCueCount(sourceEntry?.cues);

  // In-show destinations: every other receiver with no cues on it. Ones too
  // small for the source's highest used cue are listed but disabled.
  const inShowOptions = useMemo(
    () =>
      showReceivers
        .filter((e) => e?.id && e.id !== sourceId && !isDmxEntry(e))
        // A control action cannot move to a receiver that can only fire.
        .filter((e) => !(isBilusocnEntry(e) && controlItems(items).some((it) => it.zone === sourceId)))
        .filter((e) => !items.some((it) => it.zone === e.id))
        .map((e) => ({ entry: e, tooSmall: (Number(e.cues) || 0) < neededCues })),
    [showReceivers, items, sourceId, neededCues]
  );
  const hasInShowChoice = inShowOptions.some((o) => !o.tooSmall);

  // System receivers that can be added: enabled and not already in the show.
  const addableReceivers = useMemo(() => {
    const used = new Set(showReceivers.map((e) => e?.id));
    return Object.entries(dbReceivers || {})
      .filter(([id, def]) => def && def.enabled !== false && !used.has(id) && !Array.isArray(def.fixtures))
      .sort(([a], [b]) => a.localeCompare(b));
  }, [dbReceivers, showReceivers]);

  const [mode, setMode] = useState("migrate");
  const [destKind, setDestKind] = useState("show");
  const [destShowId, setDestShowId] = useState("");
  const [addReceiverId, setAddReceiverId] = useState("");
  const [label, setLabel] = useState("");
  const [error, setError] = useState(null);

  const [creatingNew, setCreatingNew] = useState(false);
  const [newIdent, setNewIdent] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState(null);

  // Reset on every open so a previous attempt doesn't leak into the next.
  useEffect(() => {
    if (!isOpen) return;
    setMode("migrate");
    setDestKind(hasInShowChoice ? "show" : "add");
    setDestShowId(inShowOptions.find((o) => !o.tooSmall)?.entry.id || "");
    setAddReceiverId("");
    setLabel("");
    setError(null);
    setCreatingNew(false);
    setNewIdent("");
    setNewLabel("");
    setCreateBusy(false);
    setCreateError(null);
    // Only on open / source change; the option lists are read as of then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, sourceId]);

  // Default-select the first addable receiver once the list resolves.
  useEffect(() => {
    if (!isOpen || destKind !== "add") return;
    if (!addReceiverId && addableReceivers.length > 0) {
      setAddReceiverId(addableReceivers[0][0]);
    }
  }, [isOpen, destKind, addReceiverId, addableReceivers]);

  // A swap is usually a hardware replacement, so carry the source's label to
  // the receiver that takes its place (still editable).
  useEffect(() => {
    if (!isOpen) return;
    setLabel(mode === "swap" ? sourceEntry?.label || "" : "");
  }, [isOpen, mode, sourceEntry?.label]);

  if (!sourceEntry) return null;

  const handleCreate = async () => {
    setCreateError(null);
    setCreateBusy(true);
    try {
      const id = await createNativeReceiver({
        createReceiver,
        fetchReceivers,
        digits: newIdent,
        label: newLabel,
        cues: cueCount,
        dbReceivers,
      });
      setAddReceiverId(id);
      setCreatingNew(false);
    } catch (err) {
      setCreateError(err.message);
    } finally {
      setCreateBusy(false);
    }
  };

  const handleConfirm = () => {
    setError(null);
    if (destKind === "show") {
      const opt = inShowOptions.find((o) => o.entry.id === destShowId);
      if (!opt) return setError("Pick a receiver to move the cues to.");
      if (opt.tooSmall) {
        return setError(`That receiver only has ${opt.entry.cues} cues; cue ${neededCues} is in use.`);
      }
      onConfirm({ mode, dest: opt.entry, addToShow: false });
      return;
    }
    if (!addReceiverId) return setError("Pick or create a receiver to add.");
    const dest = { id: addReceiverId, kind: RECEIVER_KIND_NATIVE, cues: cueCount };
    const trimmed = (label || "").trim();
    if (trimmed) dest.label = trimmed;
    onConfirm({ mode, dest, addToShow: true });
  };

  const confirmDisabled =
    creatingNew ||
    (destKind === "show" ? !destShowId : !addReceiverId);

  const cueHint = isBilusocnEntry(sourceEntry)
    ? `${sourceName} is a ${sourceEntry.cues}-cue zone; native receivers use multiples of 8, so this rounds up to ${cueCount}.`
    : `Matches ${sourceName} (${sourceEntry.cues} cues).`;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={`${mode === "swap" ? "Swap" : "Migrate"} cues from ${sourceName}`}
      size="md"
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={handleConfirm} disabled={confirmDisabled}>
            {mode === "swap" ? "Swap receiver" : "Migrate cues"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-2">
          <ChoiceButton
            active={mode === "migrate"}
            onClick={() => setMode("migrate")}
            title="Migrate"
            body={`Move the cues. ${sourceName} stays in the show.`}
          />
          <ChoiceButton
            active={mode === "swap"}
            onClick={() => setMode("swap")}
            title="Swap"
            body={`Move the cues and remove ${sourceName} from the show.`}
          />
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex border-b border-gray-700">
            <TabButton active={destKind === "show"} onClick={() => { setDestKind("show"); setError(null); }}>
              Receiver in this show
            </TabButton>
            <TabButton active={destKind === "add"} onClick={() => { setDestKind("add"); setError(null); }}>
              Add a receiver
            </TabButton>
          </div>

          {destKind === "show" ? (
            inShowOptions.length === 0 ? (
              <p className="text-sm text-fg-muted">
                No empty receivers in this show. Use <b>Add a receiver</b> to bring one in.
              </p>
            ) : (
              <div className="flex flex-col gap-2 max-h-64 overflow-y-auto">
                {inShowOptions.map(({ entry, tooSmall }) => {
                  const name = receiverLabels[entry.id] || entry.label || entry.id;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      disabled={tooSmall}
                      onClick={() => setDestShowId(entry.id)}
                      className={cn(
                        "w-full text-left px-4 py-3 rounded border transition-colors",
                        tooSmall
                          ? "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                          : destShowId === entry.id
                          ? "bg-gray-600 border-blue-500"
                          : "bg-gray-700 border-gray-600 hover:bg-gray-600"
                      )}
                    >
                      <div className="font-medium text-white">{name}</div>
                      <div className="text-sm text-gray-400">
                        {name !== entry.id ? `${entry.id} · ` : ""}
                        {entry.cues} cues
                        {tooSmall ? ` · too small (cue ${neededCues} in use)` : ""}
                      </div>
                    </button>
                  );
                })}
              </div>
            )
          ) : (
            <>
              <Field label="Receiver" hint={`Added to the show with ${cueCount} cues. ${cueHint}`}>
                <select
                  value={addReceiverId}
                  onChange={(e) => setAddReceiverId(e.target.value)}
                  className={selectClass}
                  disabled={addableReceivers.length === 0}
                >
                  {addableReceivers.length === 0 ? (
                    <option value="">(none available)</option>
                  ) : (
                    addableReceivers.map(([id, def]) => (
                      <option key={id} value={id}>
                        {def.label && def.label !== id ? `${def.label} (${id})` : id}
                      </option>
                    ))
                  )}
                </select>
              </Field>

              <Field label="Label (optional)">
                <input
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  className={inputClass}
                  placeholder={addReceiverId ? `defaults to ${addReceiverId}` : ""}
                />
              </Field>

              {creatingNew ? (
                <NewReceiverCard
                  ident={newIdent}
                  onIdentChange={setNewIdent}
                  label={newLabel}
                  onLabelChange={setNewLabel}
                  cues={cueCount}
                  onCuesChange={() => {}}
                  cuesLockedHint={cueHint}
                  busy={createBusy}
                  error={createError}
                  onCreate={handleCreate}
                  onCancel={() => {
                    setCreatingNew(false);
                    setCreateError(null);
                  }}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setCreatingNew(true);
                    setError(null);
                  }}
                  className="self-start text-xs font-medium text-blue-400 hover:text-blue-300"
                >
                  + New receiver
                </button>
              )}
            </>
          )}
        </div>

        {error ? (
          <div className="rounded-sm border border-danger/40 bg-danger-bg/60 px-3 py-2 text-xs text-danger-fg">
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

function ChoiceButton({ active, onClick, title, body }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "text-left rounded border px-3 py-2 transition-colors",
        active
          ? "border-blue-500 bg-blue-500/10"
          : "border-gray-700 hover:border-gray-500"
      )}
    >
      <div className={cn("text-sm font-semibold", active ? "text-blue-300" : "text-gray-200")}>
        {title}
      </div>
      <div className="text-xs text-gray-400 mt-0.5">{body}</div>
    </button>
  );
}

function TabButton({ active, onClick, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "px-4 py-2 font-medium text-sm",
        active ? "text-blue-400 border-b-2 border-blue-400" : "text-gray-400 hover:text-gray-300"
      )}
    >
      {children}
    </button>
  );
}
