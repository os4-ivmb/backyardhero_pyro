import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useDraggable } from "@dnd-kit/core";
import { FiCrosshair, FiEdit2, FiTrash2, FiX } from "react-icons/fi";
import { cn } from "@/design";
import { controlText, cueNumber, isControlItem } from "@/util/control";

export default function TargetCue({
  placements, selectedIds, isSequence, placementTime, onSelect, onReveal, onEdit, onDelete,
}) {
  const [menu, setMenu] = useState(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const selected = placements.find((it) => selectedIds.has(it.id));
  const item = selected || placements[0];
  const shared = placements.length > 1;
  const control = isControlItem(item);
  const draggable = !control && !shared;
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: item.id, disabled: !draggable,
  });
  const cue = cueNumber(item);
  const address = `${item.zone} · Cue ${cue}`;
  const detail = shared ? `${placements.length} items` : `${item.name} · ${placementTime(item)}`;
  const openMenu = (e) => {
    e.preventDefault();
    const anchor = e.currentTarget;
    const rect = anchor.getBoundingClientRect();
    setMenu({
      anchor,
      x: e.clientX || rect.left,
      y: e.clientY || rect.bottom,
    });
  };

  return (
    <div className="group relative h-full">
      <button
        ref={setNodeRef}
        {...(draggable ? attributes : {})}
        {...listeners}
        type="button"
        aria-label={`${address} · ${detail}`}
        aria-pressed={!!selected}
        aria-expanded={!!menu}
        title={`${address} · ${detail}\n${shared ? "Choose an item" : "Double-click to edit · Right-click for actions"}`}
        onClick={shared ? openMenu : () => onSelect(item)}
        onDoubleClick={shared ? undefined : () => onEdit(item)}
        onContextMenu={openMenu}
        className={cn(
          "relative flex h-full w-full select-none flex-col justify-center gap-1 overflow-hidden rounded border px-2 text-left text-xs text-white",
          control
            ? "border-purple-500/70 bg-purple-950/60 hover:bg-purple-900/70"
            : "border-gray-600 bg-gray-700 hover:bg-gray-600",
          draggable && "touch-none cursor-grab",
          selected && "ring-2 ring-accent",
          isDragging && "opacity-40"
        )}
      >
        {item.image && (
          <span
            className="pointer-events-none absolute inset-y-0 right-0 w-1/3 bg-cover bg-center opacity-30"
            style={{ backgroundImage: `url(${item.image})` }}
          />
        )}
        <span className="relative w-full truncate pr-4 font-semibold">{item.name}</span>
        <span className={cn("relative w-full truncate text-[11px] tabular-nums", control ? "text-purple-200" : "text-gray-300")}>
          Cue {cue} · {shared && !selected ? detail : placementTime(item)}
          {shared && selected ? ` · ×${placements.length}` : ""}
        </span>
      </button>
      {/* Sibling of the drag handle so the delete gesture can't move a cue. */}
      {!shared && !isDragging && (
        <button
          type="button"
          title="Delete from show"
          aria-label={`Delete ${item.name} from show · ${address} · ${placementTime(item)}`}
          className="absolute right-0.5 top-0.5 grid h-5 w-5 place-items-center rounded bg-gray-950/70 text-red-400 opacity-0 hover:bg-red-600 hover:text-white group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
          onClick={() => onDelete(item)}
        >
          <FiX aria-hidden />
        </button>
      )}
      {menu && (
        <CueActions
          menu={menu}
          address={address}
          placements={placements}
          placementTime={placementTime}
          isSequence={isSequence}
          onClose={closeMenu}
          onSelect={onSelect}
          onReveal={onReveal}
          onEdit={onEdit}
          onDelete={onDelete}
        />
      )}
    </div>
  );
}

// Show the actions for each placement separately. A shared cue never silently
// defaults to its first control action or deletes every action at once.
function CueActions({ menu, address, placements, placementTime, isSequence, onClose, onSelect, onReveal, onEdit, onDelete }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    el.style.left = Math.max(8, Math.min(menu.x, window.innerWidth - el.offsetWidth - 8)) + "px";
    el.style.top = Math.max(8, Math.min(menu.y, window.innerHeight - el.offsetHeight - 8)) + "px";
    el.querySelector("button")?.focus({ preventScroll: true });
    const closeOutside = (e) => {
      if (!el.contains(e.target)) onClose();
    };
    window.addEventListener("pointerdown", closeOutside);
    window.addEventListener("focusin", closeOutside);
    window.addEventListener("scroll", closeOutside, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", closeOutside);
      window.removeEventListener("focusin", closeOutside);
      window.removeEventListener("scroll", closeOutside, true);
      window.removeEventListener("resize", onClose);
    };
  }, [menu, onClose]);

  const run = (action, it) => {
    onClose();
    menu.anchor.focus({ preventScroll: true });
    action(it);
  };
  const button = "flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-3 focus-visible:bg-surface-3";

  return (
    <div
      ref={ref}
      role="group"
      aria-label={`Actions for ${address}`}
      className="fixed z-[90] max-h-[min(70vh,26rem)] w-60 max-w-[95vw] overflow-y-auto overscroll-contain rounded-md border border-border bg-surface-2 text-sm text-fg-primary shadow-e3"
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
          menu.anchor.focus({ preventScroll: true });
        }
      }}
    >
      <div className="px-3 py-2 text-xs font-medium text-fg-secondary">{address}</div>
      {placements.map((it) => (
        <div key={it.id} className="border-t border-border py-1">
          <button type="button" className={cn(button, "text-xs font-semibold text-accent")} onClick={() => run(onSelect, it)}>
            <span className="shrink-0 tabular-nums">{placementTime(it)}</span>
            <span className="truncate">{it.name}{isControlItem(it) ? ` · ${controlText(it.control)}` : ""}</span>
          </button>
          <button type="button" className={button} onClick={() => run(onReveal, it)}>
            <FiCrosshair aria-hidden /> {isSequence ? "Go to step" : "Go to cue in timeline"}
          </button>
          <button type="button" className={button} onClick={() => run(onEdit, it)}>
            <FiEdit2 aria-hidden /> Edit
          </button>
          <button type="button" className={cn(button, "text-danger-fg hover:bg-danger/10")} onClick={() => run(onDelete, it)}>
            <FiTrash2 aria-hidden /> Delete from show
          </button>
        </div>
      ))}
    </div>
  );
}
