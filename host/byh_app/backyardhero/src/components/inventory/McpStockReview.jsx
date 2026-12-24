import React from "react";
import { Badge, Table, THead, TH, TBody, TR, TD } from "@/design";

const money = value => value == null ? "Unset" : "$" + value.toFixed(2);

function Change({ from, to, format = String }) {
  if (from === to) return <span className="text-fg-secondary">{format(to)}</span>;
  return <><span className="text-fg-secondary">{format(from)} → </span><span className="font-semibold">{format(to)}</span></>;
}

function lineText({ quantity_ordered, ordered_as, pieces_each, pieces, price }) {
  const unit = { case: "case", box: "box", piece: "piece" }[ordered_as];
  const plural = quantity_ordered === 1 ? unit : unit === "box" ? "boxes" : unit + "s";
  return `${quantity_ordered} ${plural}` + (ordered_as === "piece" ? "" : ` of ${pieces_each}`) + (quantity_ordered > 1 && pieces_each > 1 ? ` = ${pieces}` : "") +
    (price == null ? ", no price" : `, ${money(price)} per ${unit}`);
}

function Order({ stock }) {
  if (stock.operation === "set") return <p>Correction</p>;
  return stock.lines.map((line, i) => (
    <div key={i} className="py-0.5">
      <p>{lineText(line)}</p>
      {(line.packing || line.packing_source) && (
        <p className="text-xs text-fg-secondary [overflow-wrap:anywhere]">
          {[line.packing && "Packing " + line.packing, line.packing_source].filter(Boolean).join(" · ")}
        </p>
      )}
    </div>
  ));
}

const outcomes = {
  applied: ["ok", "Saved"], declined: ["neutral", "Declined"], stale: ["warn", "Item changed"],
};

// An order is checked against one document, so show every line together.
export default function McpStockReview({ items, selected, onSelect, busy }) {
  const document = items.find(item => item.stock?.document)?.stock.document;
  const pending = items.flatMap((item, i) => item.status === "pending" ? [i] : []);
  const all = pending.length > 0 && pending.every(i => selected.includes(i));
  return (
    <section aria-label="Count and cost changes" className="min-w-0 space-y-3">
      {document && <h2 className="break-words text-lg font-semibold">{document}</h2>}
      <Table className="[&_td]:py-2 [&_td]:align-top">
        <THead>
          <TH>
            <input type="checkbox" aria-label="Select all" checked={all} disabled={busy || !pending.length}
              onChange={() => onSelect(all ? [] : pending)} />
          </TH>
          <TH>Item</TH><TH>Order</TH><TH align="right">On hand</TH><TH align="right">New stock cost</TH><TH align="right">Unit cost</TH>
        </THead>
        <TBody>
          {items.map(({ label, status, stock, warnings, record_id }, i) => (
            <TR key={i}>
              <TD>
                <input type="checkbox" aria-label={"Select " + label} disabled={busy || status !== "pending"}
                  checked={selected.includes(i)}
                  onChange={e => onSelect(e.target.checked ? [...selected, i] : selected.filter(n => n !== i))} />
              </TD>
              <TD className="min-w-48">
                <p className="break-words font-medium">{label}</p>
                {outcomes[status] && <Badge size="xs" tone={outcomes[status][0]}>{outcomes[status][1]}</Badge>}
                {record_id && <span className="ml-2 text-xs text-fg-secondary">ID {record_id}</span>}
                {warnings?.map((text, n) => <p key={n} className="mt-1 max-w-md text-xs text-warn-fg">{text}</p>)}
              </TD>
              {stock ? <>
                <TD className="min-w-48"><Order stock={stock} /></TD>
                <TD numeric className="whitespace-nowrap"><Change from={stock.count_before} to={stock.count_after} /></TD>
                <TD numeric>{stock.received_unit_cost == null ? "" : money(stock.received_unit_cost)}</TD>
                <TD numeric className="whitespace-nowrap">
                  <Change from={stock.unit_cost_before} to={stock.unit_cost_after} format={money} />
                </TD>
              </> : <TD colSpan={4} className="text-fg-secondary">
                {status === "stale" ? "This item changed after the proposal. Ask the agent for a new one." : ""}
              </TD>}
            </TR>
          ))}
        </TBody>
      </Table>
    </section>
  );
}
