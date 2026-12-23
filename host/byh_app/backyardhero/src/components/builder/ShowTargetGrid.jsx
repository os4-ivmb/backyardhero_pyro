import React, { useMemo, useState } from "react";
import {
  DndContext,
  useDraggable,
  useDroppable,
  closestCenter,
  DragOverlay,
} from "@dnd-kit/core";
import { MdEdit, MdSwapHoriz, MdAdd, MdDeleteOutline } from "react-icons/md";
import { FaTriangleExclamation, FaCircleQuestion } from "react-icons/fa6";
import { itemColorOf } from "@/constants";
import { controlItems, cueNumber } from "@/util/control";
import { SHOW_RECEIVER_STATUS, isBilusocnEntry, isDmxEntry } from "@/util/showReceivers";
import FixtureRows from "@/components/dmx/FixtureRows";
import FixtureCheck from "@/components/dmx/FixtureCheck";
import { asyncAlert } from "@/components/common/AsyncPrompt";
import MigrateCuesModal from "./MigrateCuesModal";

// Target Grid surface.
//
// Each show owns its receivers list. The grid renders one row per
// receiver/zone in `showReceivers`, in the order they were added. The
// header strip carries an "Add Receiver/Zone" button (top of the
// surface, always visible) and per-row edit/migrate/remove affordances.
//
// Verification is consumed for the *staged* show, but only HARD errors
// (missing/disabled receiver) get the red error treatment here -- those
// genuinely block authoring (you can't drop items onto a non-existent
// receiver in any meaningful way). "Insufficient cue count" is treated
// as a soft warning and surfaced only on the Receivers page card --
// operators routinely build shows ahead of hardware install or against
// a soft-capped (force_cues_available) receiver, and the editor
// shouldn't get in their way.
export default function ShowTargetGrid({
  items,
  setItems,
  availableDevices,
  showReceivers = [],
  receiverLabels = {},
  verification, // { results: [...], hasError } or undefined
  dbReceivers = {},
  onMigrateCues, // ({ sourceId, mode, dest, addToShow }) -> parent applies
  onAddReceiver,
  onEditReceiver,
  onRemoveReceiver,
  onAddToTarget,
  onEditItem, // (item) -> opens it
  onAddFixture, // (receiverId, address | null)
  onEditFixture, // (receiverId, fixture)
  onChangeFixtures, // (receiverId, fixtures) -> parent applies
}) {
  const [activeItem, setActiveItem] = useState(null);
  const [migrateSourceZone, setMigrateSourceZone] = useState(null);
  const [showMigrateModal, setShowMigrateModal] = useState(false);

  // Quick lookup: receiverId -> verification result. Lets us tag rows
  // with their status without re-walking the array per render.
  const statusByReceiver = useMemo(() => {
    const out = {};
    if (verification && Array.isArray(verification.results)) {
      for (const r of verification.results) {
        if (r && r.entry && r.entry.id) out[r.entry.id] = r;
      }
    }
    return out;
  }, [verification]);

  const handleMigrateClick = (sourceZone) => {
    setMigrateSourceZone(sourceZone);
    setShowMigrateModal(true);
  };

  const handleMigrateCancel = () => {
    setShowMigrateModal(false);
    setMigrateSourceZone(null);
  };

  const handleMigrateConfirm = ({ mode, dest, addToShow }) => {
    if (!migrateSourceZone || !dest?.id) return;
    onMigrateCues?.({ sourceId: migrateSourceZone, mode, dest, addToShow });
    handleMigrateCancel();
  };

  const handleDragStart = (event) => {
    const item = items.find((i) => i.id === event.active.id);
    setActiveItem(item);
  };

  const handleDragEnd = (event) => {
    const { over } = event;
    if (!over) return;

    const [newZone, newTarget] = over.id.split("-");

    const isOccupato = items.some(
      (item) => item.id !== activeItem?.id && item.zone === newZone && cueNumber(item) === parseInt(newTarget, 10)
    );

    if (isOccupato) {
      asyncAlert("Seat's Taken!");
      setActiveItem(null);
      return;
    }

    const updatedItems = items.map((item) =>
      item.id === activeItem.id
        ? { ...item, zone: newZone, target: parseInt(newTarget) }
        : item
    );

    setItems(updatedItems);
    setActiveItem(null);
  };

  const hasAnyReceivers = showReceivers && showReceivers.length > 0;

  return (
    <>
      {/* Top strip: the single "+ Add Receiver/Zone" entry point. Always
          visible so an empty show has an obvious next step. */}
      <div className="flex items-center justify-between mb-3">
        <div className="text-sm text-gray-400">
          {hasAnyReceivers ? (
            <>
              <span className="text-gray-200 font-medium">
                {showReceivers.length}
              </span>{" "}
              receiver{showReceivers.length === 1 ? "" : "s"} in this show
            </>
          ) : (
            <span>No receivers in this show yet.</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => onAddReceiver?.()}
          className="flex items-center gap-2 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-700 text-white text-sm"
          title="Add a receiver / zone to this show"
        >
          <MdAdd className="text-base" />
          <span>Add Receiver / Zone</span>
        </button>
      </div>

      <FixtureCheck
        className="mb-3"
        results={verification?.results}
        onChangeShow={onChangeFixtures}
      />

      <DndContext
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        collisionDetection={closestCenter}
      >
        <div className="flex flex-col gap-4 mb-12">
          {showReceivers.map((entry, zoneIndex) => {
            if (!entry || !entry.id) return null;
            const zoneName = entry.id;
            const targets = availableDevices[zoneName] || [];
            const status = statusByReceiver[zoneName];
            // Insufficient cue count is intentionally NOT surfaced as an
            // editor error -- operators routinely build shows ahead of
            // hardware install, or against a receiver that's been
            // soft-capped via the Force zones override on the Receivers
            // page. The under-cued state is shown on the Receivers
            // page card instead, where the operator can resolve it.
            // Bilusocn zones never error here -- the verifier marks
            // them OK unconditionally (no DB row to be missing or
            // disabled), so the red treatment is implicitly skipped.
            const isMissing = status?.status === SHOW_RECEIVER_STATUS.MISSING;
            const isDisabled = status?.status === SHOW_RECEIVER_STATUS.DISABLED;
            const hasError = isMissing || isDisabled;
            const isBilusocn = isBilusocnEntry(entry);
            const isDmx = isDmxEntry(entry);
            const lights = entry.fixtures || [];
            const displayLabel = isBilusocn
              ? entry.label || `Bilusocn zone ${zoneName}`
              : receiverLabels[zoneName] || entry.label || zoneName;
            // Bilusocn zones display as "Zone <n>" instead of just the
            // raw id so they read as zones rather than receiver idents.
            // The bracketed locator under the name shows the zone
            // number for native receivers (the ident) and "433 MHz" for
            // Bilusocn so the operator can tell at a glance which
            // protocol pipeline a row is on.
            const locator = isBilusocn
              ? "433 MHz"
              : zoneName;

            return (
              <div
                key={`${zoneName}-${zoneIndex}`}
                className={`flex flex-col rounded-md ${
                  hasError ? "border border-red-500/70 p-2 bg-red-950/20" : ""
                }`}
              >
                <div className="flex items-center gap-2 mb-2">
                  <h3 className="text-lg font-semibold flex items-center gap-2">
                    <span>{displayLabel}</span>
                    {locator && locator !== displayLabel ? (
                      <span className="text-gray-500 text-sm font-normal">
                        ({locator})
                      </span>
                    ) : null}
                    <span className="text-xs text-gray-500 font-normal">
                      · {isDmx
                        ? `DMX · ${lights.length} fixture${lights.length === 1 ? "" : "s"}`
                        : isBilusocn ? `${targets.length} cues · zone ${zoneName}` : `${entry.cues} cues`}
                    </span>
                  </h3>
                  <button
                    onClick={() => onEditReceiver?.(zoneName)}
                    className="text-gray-400 hover:text-white transition-colors"
                    title="Edit receiver / zone"
                  >
                    <MdEdit size={18} />
                  </button>
                  {isDmx ? (
                    <button
                      type="button"
                      onClick={() => onAddFixture?.(zoneName, null)}
                      className="rounded border border-gray-600 px-2.5 py-1 text-xs text-gray-200 hover:border-gray-400"
                    >
                      + Add fixture
                    </button>
                  ) : null}
                  {!isDmx && items.some((item) => item.zone === zoneName) && (
                    <button
                      onClick={() => handleMigrateClick(zoneName)}
                      className="text-blue-400 hover:text-blue-300 transition-colors"
                      title="Migrate or swap all cues to another receiver"
                    >
                      <MdSwapHoriz size={18} />
                    </button>
                  )}
                  <button
                    onClick={() => onRemoveReceiver?.(zoneName)}
                    className="text-gray-400 hover:text-red-400 transition-colors ml-auto"
                    title={
                      items.some((it) => it.zone === zoneName)
                        ? "Remove receiver (blocked while items use it)"
                        : "Remove receiver from this show"
                    }
                  >
                    <MdDeleteOutline size={18} />
                  </button>
                </div>

                {hasError ? (
                  <div className="flex items-start gap-2 text-sm text-red-300 mb-2">
                    {isMissing && (
                      <>
                        <FaCircleQuestion className="mt-0.5 shrink-0" />
                        <span>
                          Receiver <b>{zoneName}</b> does not exist on this
                          system. Add it on the Receivers page or remove it
                          from the show.
                        </span>
                      </>
                    )}
                    {isDisabled && (
                      <>
                        <FaTriangleExclamation className="mt-0.5 shrink-0" />
                        <span>
                          Receiver <b>{zoneName}</b> is disabled. Enable it on
                          the Receivers page before loading this show.
                        </span>
                      </>
                    )}
                  </div>
                ) : null}

                {isDmx ? (
                  <FixtureRows
                    fixtures={lights}
                    onEdit={(fixture) => onEditFixture?.(zoneName, fixture)}
                    onAddAt={(address) => onAddFixture?.(zoneName, address)}
                  />
                ) : <div
                  className="grid grid-cols-12 gap-4"
                  style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}
                >
                  {targets.map((target) => {
                    const item = items.find(
                      (it) => it.zone === zoneName && it.target === target
                    );
                    const controls = item ? [] : controlItems(items)
                      .filter((it) => it.zone === zoneName && cueNumber(it) === target);
                    return (
                      <DroppableCell
                        key={`droppable-${zoneName}-${target}`}
                        id={`${zoneName}-${target}`}
                      >
                        {item ? (
                          <DraggableItem
                            id={item.id}
                            color={itemColorOf(item)}
                          >
                            {item.image && (
                              <div
                                className="absolute top-0 right-0 h-full w-1/3 bg-cover bg-center opacity-100"
                                style={{
                                  backgroundImage: `url(${item.image})`,
                                  mixBlendMode: "multiply",
                                }}
                              />
                            )}
                            <div className="relative z-10">{item.name}</div>
                          </DraggableItem>
                        ) : controls.length ? (
                          <button
                            type="button"
                            onClick={() => onEditItem?.(controls[0])}
                            title={`Cue ${target} is a control cue: ${controls.map((it) => it.name).join(", ")}`}
                            className="flex h-full w-full flex-col items-start justify-center overflow-hidden rounded border border-purple-500 bg-purple-950/60 px-2 text-left text-xs font-semibold text-white hover:bg-purple-900/70"
                          >
                            <span className="w-full truncate">{controls[0].name}</span>
                            <span className="w-full truncate text-[10px] font-normal text-purple-200">
                              Control action{controls.length > 1 ? ` ×${controls.length}` : ""}
                            </span>
                          </button>
                        ) : (
                          // Empty cue -- "+" to add an inventory item routed to
                          // this exact receiver:cue.
                          <button
                            type="button"
                            onClick={() => onAddToTarget?.(zoneName, target)}
                            title={`Add an item to ${displayLabel} cue ${target}`}
                            className="group flex h-full w-full items-center justify-center gap-1 rounded text-gray-600 hover:text-emerald-400 hover:bg-emerald-500/10 transition-colors"
                          >
                            <MdAdd className="text-lg opacity-60 group-hover:opacity-100" />
                            <span className="text-[10px] text-gray-600 group-hover:text-emerald-400">
                              {target}
                            </span>
                          </button>
                        )}
                      </DroppableCell>
                    );
                  })}
                </div>}
              </div>
            );
          })}

          {!hasAnyReceivers && (
            <div className="text-center py-10 px-4 border border-dashed border-gray-700 rounded-md text-gray-400 text-sm">
              Click <span className="text-gray-200 font-semibold">Add Receiver / Zone</span>{" "}
              above to wire a receiver into this show. Pick the
              <span className="text-gray-200"> Native</span> tab for a
              DB-registered receiver (multiples of 8 cues), or the
              <span className="text-gray-200"> Bilusocn / 433 MHz</span> tab
              for a 12-cue dipswitch zone.
            </div>
          )}
        </div>

        <DragOverlay>
          {activeItem ? (
            <div
              className="p-2 text-white font-bold rounded-md"
              style={{
                backgroundColor: itemColorOf(activeItem),
              }}
            >
              {activeItem.image && (
                <div
                  className="absolute top-0 right-0 h-full w-1/3 bg-cover bg-center opacity-40"
                  style={{
                    backgroundImage: `url(${activeItem.image})`,
                  }}
                />
              )}
              <div className="relative z-10">{activeItem.name}</div>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>

      <MigrateCuesModal
        isOpen={showMigrateModal && !!migrateSourceZone}
        onClose={handleMigrateCancel}
        onConfirm={handleMigrateConfirm}
        sourceEntry={showReceivers.find((e) => e?.id === migrateSourceZone) || null}
        items={items}
        showReceivers={showReceivers}
        receiverLabels={receiverLabels}
        dbReceivers={dbReceivers}
      />
    </>
  );
}

function DraggableItem({ id, children }) {
  const { attributes, listeners, setNodeRef, transform } = useDraggable({ id });

  const style = {
    transform: transform
      ? `translate(${transform.x}px, ${transform.y}px)`
      : undefined,
    backgroundColor: "#FFF6",
    color: "#FFF",
  };

  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      className="flex h-full w-full items-center p-2 text-white text-xs font-bold rounded-md cursor-grab overflow-hidden"
      style={style}
    >
      {children}
    </div>
  );
}

function DroppableCell({ id, children }) {
  const { isOver, setNodeRef } = useDroppable({ id });

  return (
    <div
      ref={setNodeRef}
      className={`relative p-2 border border-gray-800 rounded-md col-span-1 h-16 ${
        isOver ? "bg-blue-100" : "bg-gray-900"
      }`}
    >
      {children}
    </div>
  );
}
