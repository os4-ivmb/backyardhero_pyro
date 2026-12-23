import React from "react";

import { cn } from "@/design";
import { addressRows, typeName } from "@/util/dmx";

const TINTS = ["#6b8fd6", "#5fbf8f", "#c98f45", "#b07ad1", "#d06a7b", "#4fb3bf"];

/** A receiver's lights in address order, with the gaps between them. */
export default function FixtureRows({ fixtures, onEdit, onAddAt, actions }) {
  const types = [...new Set(fixtures.map((f) => f.type?.id ?? f.typeId))];
  return (
    <div className="flex flex-col rounded-md border-2 border-dashed border-accent/60 p-1.5">
      {addressRows(fixtures).map(({ free, fixture, from, to }) => {
        const count = to - from + 1;
        const Row = free ? (onAddAt ? "button" : "div") : "div";
        return (
          <div key={free ? `free-${from}` : fixture.id}
            className={cn("flex items-center rounded-sm", (free ? onAddAt : onEdit) && "hover:bg-surface-3/60")}>
            <Row
              {...(free && onAddAt ? { type: "button", onClick: () => onAddAt(from), title: `Add a light at ${from}` } : {})}
              {...(!free && onEdit ? {
                role: "button", tabIndex: 0, title: "Edit this light", onClick: () => onEdit(fixture),
                onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onEdit(fixture); } },
              } : {})}
              className={cn(
                "grid min-w-0 flex-1 grid-cols-[0.25rem_2.5rem_4rem_minmax(0,1fr)_minmax(0,1.3fr)_6rem] items-center gap-2 px-2 py-1 text-left text-sm",
                free ? "text-fg-disabled" : "text-fg-secondary", (free ? onAddAt : onEdit) && "cursor-pointer",
              )}
            >
              <span className="h-4 rounded-full"
                style={free ? undefined : { backgroundColor: TINTS[types.indexOf(fixture.type?.id ?? fixture.typeId) % TINTS.length] }} />
              <span className={cn("num", !free && "font-semibold text-fg-primary")}>{from}</span>
              <span className="num">{to > from ? `to ${to}` : ""}</span>
              <span className={cn("truncate", !free && "font-semibold text-fg-primary")}>{free ? "free" : fixture.name}</span>
              <span className={cn("truncate", !free && !fixture.type && "text-warn-fg")}>
                {free ? "" : fixture.type ? typeName(fixture.type) : "Device type is missing"}
              </span>
              <span className="num text-right">{count} channel{count === 1 ? "" : "s"}</span>
            </Row>
            {!free && actions ? <span className="flex shrink-0 items-center gap-1 pr-1">{actions(fixture)}</span> : null}
          </div>
        );
      })}
    </div>
  );
}
