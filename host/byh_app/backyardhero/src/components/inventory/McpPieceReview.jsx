import React, { useState } from "react";
import { FiExternalLink } from "react-icons/fi";
import { getTypeLabel } from "@/constants";
import { Table, THead, TH, TBody, TR, TD } from "@/design";
import McpVisualReview from "./McpVisualReview";

export function pieceSaveLabel({ before, shot_profile: profile }) {
  if (!before) return profile ? "Save piece and shot profile" : "Save piece";
  if (profile?.action === "replace") return "Save visual and replace shot profile";
  return profile ? "Save visual and shot profile" : "Save visual";
}

export function PieceVideo({ video, isNew }) {
  if (!video) return null;
  const { youtube_id, source, start_s } = video;
  const youtube = typeof youtube_id === "string" && /^[\w-]{11}$/.test(youtube_id);
  if (!youtube && !source) return null;
  const start = Number.isFinite(start_s) && start_s >= 0 ? start_s : null;
  return (
    <div className="space-y-1 text-sm text-fg-secondary [overflow-wrap:anywhere]">
      <p className="font-medium text-fg-primary">{youtube && isNew ? "Product video" : "Product video · Review only"}</p>
      {source && <p>{source}</p>}
      {youtube && (
        <a className="inline-flex items-center gap-1 text-accent hover:underline"
          href={`https://www.youtube.com/watch?v=${youtube_id}${start ? "&t=" + Math.floor(start) + "s" : ""}`}
          target="_blank" rel="noopener noreferrer">
          Open on YouTube <FiExternalLink aria-hidden />
        </a>
      )}
      {start != null && <p className="text-xs tabular-nums">Video start {start} s</p>}
      {youtube && isNew && <p className="text-xs">The YouTube link will be saved with this item.</p>}
    </div>
  );
}

function ShotProfile({ profile }) {
  const [open, setOpen] = useState(false);
  const { action, count, end_ms, windows_ms } = profile;
  return (
    <section aria-label="Shot timing profile" className="space-y-2 text-sm">
      {action === "replace" && (
        <p className="rounded border border-warn/40 bg-warn-bg px-3 py-2 text-warn-fg">
          Saving replaces all existing shot timings and colors, including manual edits.
        </p>
      )}
      <h3 className="font-semibold text-fg-primary">{action === "replace" ? "Replacement" : "New"} shot timing profile</h3>
      <p className="tabular-nums text-fg-secondary">
        {count} {count === 1 ? "shot" : "shots"} · Last effect ends at {end_ms / 1000} s
      </p>
      <details onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-accent">Inspect shot times and colors</summary>
        {open && (
          <div className="mt-2 max-h-72 overflow-auto" tabIndex={0} role="region" aria-label="Shot times and colors">
            <Table stickyHeader className="[&_td]:h-8 [&_td]:text-xs">
              <THead>
                <TH align="right">Shot</TH><TH align="right">Start (s)</TH><TH align="right">End (s)</TH><TH>Main color</TH>
              </THead>
              <TBody>
                {windows_ms.map(([start, end, color], index) => (
                  <TR key={index}>
                    <TD numeric>{index + 1}</TD>
                    <TD numeric>{(start / 1000).toFixed(3)}</TD>
                    <TD numeric>{(end / 1000).toFixed(3)}</TD>
                    <TD>
                      <span className="flex items-center gap-2 font-mono">
                        <span aria-hidden className="size-3 rounded-full border border-border" style={{ backgroundColor: color }} />
                        {color}
                      </span>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
      </details>
    </section>
  );
}

export default function McpPieceReview({ before, after, shot_profile: profile, video }) {
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <div className="min-w-0 space-y-4">
        <div className="space-y-1 text-sm text-fg-secondary">
          <p className="font-medium text-fg-primary [overflow-wrap:anywhere]">
            {[after.manufacturer, getTypeLabel(after.type)].filter(Boolean).join(" · ")}
          </p>
          {after.duration != null && <p>Duration {after.duration} s</p>}
          {after.lift_delay != null && <p>Lift delay {after.lift_delay} s</p>}
          <p>{before ? "Stock and product details stay unchanged." : "This piece starts with zero in stock."}</p>
        </div>
        <PieceVideo video={video} isNew={!before} />
        {profile && <ShotProfile profile={profile} />}
      </div>
      <McpVisualReview before={before} after={after} />
    </div>
  );
}
