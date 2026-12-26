import React, { useState } from "react";
import { Badge, Button, Table, THead, TH, TBody, TR, TD, cn } from "@/design";

const PAGE = 100;
const clock = s => {
  const total = Math.round(Math.abs(s) * 100) / 100;
  const minutes = Math.floor(total / 60);
  return (s < 0 ? "-" : "") + minutes + ":" + (total - minutes * 60).toFixed(2).padStart(5, "0");
};
const length = s => s.toFixed(1) + " s";
const output = cue => cue.receiver + (cue.cue ? ":" + cue.cue : "");

function Value({ before, after, get, format = String }) {
  const from = before && format(get(before));
  const to = after && format(get(after));
  if (!before || !after || from === to) return <span className={cn(before && after && "text-fg-secondary", !after && "line-through")}>{to ?? from}</span>;
  return <><span className="block text-xs text-fg-secondary line-through">{from}</span><span className="font-semibold">{to}</span></>;
}

const outcome = ({ before, after }) => !before ? ["ok", "Added"] : !after ? ["warn", "Removed"] : null;

function Cues({ changes }) {
  const [shown, setShown] = useState(PAGE);
  if (!changes.length) return null;
  return (
    <section aria-label="Cue changes" className="space-y-2">
      <h3 className="font-semibold">Cues ({changes.length})</h3>
      <Table className="[&_td]:py-1.5 [&_td]:align-top">
        <THead><TH>Cue</TH><TH align="right">Time</TH><TH align="right">Fires at</TH><TH align="right">Length</TH><TH>Output</TH></THead>
        <TBody>
          {changes.slice(0, shown).map(({ before, after }) => {
            const badge = outcome({ before, after });
            const pair = { before, after };
            return (
              <TR key={(after ?? before).cue_id}>
                <TD className="min-w-40 break-words">
                  <Value {...pair} get={c => (c.name || c.type) + (c.multiple ? " × " + c.multiple : "")} />
                  {badge && <Badge size="xs" tone={badge[0]} className="ml-2">{badge[1]}</Badge>}
                </TD>
                <TD numeric><Value {...pair} get={c => c.start_s} format={clock} /></TD>
                <TD numeric><Value {...pair} get={c => c.fires_s} format={clock} /></TD>
                <TD numeric><Value {...pair} get={c => c.duration_s} format={length} /></TD>
                <TD className="whitespace-nowrap"><Value {...pair} get={output} /></TD>
              </TR>
            );
          })}
        </TBody>
      </Table>
      {shown < changes.length &&
        <Button size="sm" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, changes.length - shown)} more</Button>}
    </section>
  );
}

const SIZE = 60;
const center = key => key.split("_").map(n => Number(n) * SIZE + SIZE / 2);

function Rack({ before, after, shells }) {
  const rack = after ?? before;
  const old = new Map((before?.cells ?? []).map(c => [c.cell, c.item_id + ":" + (c.shell_number ?? null)]));
  const cells = new Map(rack.cells.map(c => [c.cell, c]));
  const badge = outcome({ before, after });
  return (
    <div className="space-y-2">
      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-semibold">{rack.name}</span>
        <span className="text-fg-secondary">{rack.columns} × {rack.rows}, {rack.x_spacing_in} × {rack.y_spacing_in} in apart</span>
        {badge && <Badge size="xs" tone={badge[0]}>{badge[1]}</Badge>}
      </p>
      <div className="overflow-auto">
        <svg role="img" aria-label={rack.name + " layout"} width={rack.columns * SIZE} height={rack.rows * SIZE} className="text-fg-primary">
          {Array.from({ length: rack.columns * rack.rows }, (_, i) => {
            const x = i % rack.columns, y = Math.floor(i / rack.columns), key = x + "_" + y;
            const cell = cells.get(key);
            const id = cell && cell.item_id + ":" + (cell.shell_number ?? null);
            const shell = shells[id];
            const changed = after && (old.get(key) ?? null) !== (id ?? null);
            return (
              <g key={key} transform={`translate(${x * SIZE + 2} ${y * SIZE + 2})`}>
                <title>{shell ? shell.name + (shell.number ? " #" + shell.number : "") + (shell.description ? ": " + shell.description : "") + (cell.direct ? " (direct)" : "") : "Empty"}</title>
                <rect width={SIZE - 4} height={SIZE - 4} rx="4" fill="currentColor" fillOpacity={cell ? 0.12 : 0.03}
                  stroke="currentColor" strokeOpacity={changed ? 0.9 : 0.2} strokeWidth={changed ? 2 : 1} />
                {shell && <>
                  <text x="28" y="17" textAnchor="middle" fontSize="10" fill="currentColor">{shell.name.slice(0, 8)}</text>
                  <text x="28" y="42" textAnchor="middle" fontSize="11" fontWeight="600" fill="currentColor">{shell.number ? "#" + shell.number : "Any"}</text>
                  {shell.colors.map((color, n) => <rect key={n} x={3 + n * 50 / shell.colors.length} y="46" width={50 / shell.colors.length} height="7" fill={color} />)}
                </>}
              </g>
            );
          })}
          {rack.fuse_lines.map((line, i) => (
            <g key={i} pointerEvents="none">
              <polyline points={line.cells.map(c => center(c).join(",")).join(" ")} fill="none" stroke="#f59e0b" strokeWidth="3" strokeOpacity="0.75" strokeLinejoin="round" />
              <circle cx={center(line.cells[0])[0]} cy={center(line.cells[0])[1]} r="5" fill="#f59e0b" />
            </g>
          ))}
        </svg>
      </div>
      {rack.fuse_lines.length > 0 && <ul className="text-xs text-fg-secondary">
        {rack.fuse_lines.map((line, i) => (
          <li key={i}>{line.fuse || "Unknown fuse"}: {line.cells.length} shells over {line.burn_s} s, {line.lead_in_in} in lead-in</li>
        ))}
      </ul>}
    </div>
  );
}

export default function McpShowEditReview({ show_edit: { summary, steps, cues_before, cues_after, cue_changes, rack_changes, shells } }) {
  return (
    <div className="space-y-5">
      {summary && <p className="break-words">{summary}</p>}
      <ol className="list-inside list-decimal text-sm">{steps.map((step, i) => <li key={i} className="break-words">{step}</li>)}</ol>
      {cues_before !== cues_after && <p className="text-sm text-fg-secondary">The show goes from {cues_before} to {cues_after} cues.</p>}
      {rack_changes.length > 0 && <section aria-label="Rack changes" className="space-y-4">
        <h3 className="font-semibold">Racks ({rack_changes.length})</h3>
        {rack_changes.map((change, i) => <Rack key={i} {...change} shells={shells} />)}
      </section>}
      <Cues changes={cue_changes} />
    </div>
  );
}
