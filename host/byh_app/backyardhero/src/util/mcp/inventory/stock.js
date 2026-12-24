import { z } from "zod";
import { parseOptionalUnitCost } from "../../inventoryUnitCost.js";
import { onHand } from "../../agent/library.js";

const label = max => z.string().trim().min(1).max(max);
const money = z.number().min(0).max(1_000_000);

const change = z.strictObject({
  id: z.int().positive().describe("item_id from inventory_search. Send every order line for the same product in one call."),
  expected_revision: z.string().min(1).optional().describe("Pass revision from inventory_details to detect other edits."),
  operation: z.enum(["receive", "set"]).describe("receive adds an order line to the count and averages its cost. set replaces a wrong count or cost, for example after the user counts stock. Never use set for an order."),
  quantity_ordered: z.int().min(1).max(100_000).optional()
    .describe("For receive. The ordered quantity as printed, before any case breakdown. Use ordered even if the shipped quantity differs."),
  ordered_as: z.enum(["case", "box", "piece"]).optional()
    .describe("For receive. What one ordered quantity is. box is an inner box or pack of several items sold without the full case. A compound cake is a piece. Ask the user if you cannot tell."),
  pieces_each: z.int().min(1).max(10_000).optional()
    .describe("Individual items in one ordered case or box. 4 for a 1/4 case, 96 for a 4/24 case, 24 for one box from a 4/24 case. Omit for piece."),
  packing: label(60).optional().describe("Packing exactly as printed, such as 1/4, 4/24 or 3/1."),
  packing_source: label(300).optional()
    .describe("Required for case or box. Where pieces_each came from: the order, the product page you found or the user."),
  price: money.optional()
    .describe("For receive. Price paid for ONE ordered quantity after line discounts. For a case line give the price of the whole case. If the document prices each piece, multiply by pieces_each. Leave out shipping, tax and order-wide fees unless the user wants them included. Omit if not shown. Use 0 only for a free item."),
  line_total: money.optional().describe("Printed total for the line. BYH checks it against price × quantity_ordered."),
  count: z.int().min(0).max(1_000_000).optional().describe("For set only. The corrected number of individual items on hand."),
  unit_cost: money.optional().describe("For set only. The corrected cost of one item."),
});

export const stockSchema = z.strictObject({
  document: label(200).optional()
    .describe("Supplier and order or invoice number, shown in the review. Leave out addresses and payment details."),
  changes: z.array(change).min(1).max(50).describe("Up to 50 lines. Split longer orders, keeping lines for the same item together."),
});

const receiveFields = ["quantity_ordered", "ordered_as", "pieces_each", "packing", "packing_source", "price", "line_total"];
const dollars = value => "$" + value.toFixed(2);

function correction(name, before, request) {
  const { count, unit_cost } = request;
  if (receiveFields.some(key => request[key] != null)) throw new Error(`${name}: use receive for order quantities and prices.`);
  if (count == null && unit_cost == null) throw new Error(`${name}: supply count or unit_cost to set.`);
  return { count: count ?? before.count, cost: unit_cost ?? before.cost };
}

function orderLine(name, type, request, warnings) {
  const { quantity_ordered, ordered_as, packing, packing_source, price, line_total } = request;
  if (request.count != null || request.unit_cost != null) {
    throw new Error(`${name}: send quantity_ordered and price for an order. BYH works out the new count and cost.`);
  }
  if (!quantity_ordered || !ordered_as) throw new Error(`${name}: supply quantity_ordered and ordered_as. Ask the user if case or piece is unclear.`);
  const single = ordered_as === "piece";
  if (single && request.pieces_each > 1) throw new Error(`${name}: a piece is one item. Use case or box with pieces_each.`);
  if (!single && (!request.pieces_each || !packing_source)) {
    throw new Error(`${name}: supply pieces_each and packing_source. Look up the exact product, then ask the user if the packing is still unknown.`);
  }
  const pieces_each = single ? 1 : request.pieces_each;

  if (type === "COMPOUND_CAKE" && pieces_each > 1) {
    warnings.push(`A compound cake is one item even when its packing reads 3/1. Check that each ${ordered_as} really holds ${pieces_each} separate compounds.`);
  } else if (!single) {
    const [, outer, inner] = packing?.match(/^(\d+)\s*\/\s*(\d+)$/) ?? [];
    const usual = ordered_as === "case" ? outer * inner : Number(inner);
    if (outer && usual !== pieces_each) {
      warnings.push(`Packing ${packing} usually means ${usual} items per ${ordered_as}, but this line uses ${pieces_each}.`);
    }
  }
  if (type === "AERIAL_SHELL" && single) {
    warnings.push("Shells are counted one by one. Check that this line is for single shells and not boxes or cases.");
  }
  // Half a cent of rounding is normal on each ordered quantity.
  if (price != null && line_total != null && Math.abs(price * quantity_ordered - line_total) > quantity_ordered * 0.005 + 0.01) {
    warnings.push(`${quantity_ordered} × ${dollars(price)} doesn't match the line total of ${dollars(line_total)}. Check whether the price is per case or per piece, and whether everything ordered was billed.`);
  }
  return { quantity_ordered, ordered_as, pieces_each, packing, packing_source, price,
    pieces: quantity_ordered * pieces_each };
}

// Count and cost are per individual item, including single shells. The agent
// reports what the order says and never does the breakdown or the average.
export function proposeStock(row, requests) {
  const { name, type } = row;
  if (type === "FUSE") throw new Error(`${name}: fuse has no fixed unit. Ask the user to update it in BYH.`);
  const [first] = requests;
  const before = { count: onHand(row), cost: parseOptionalUnitCost(row.unit_cost) };
  const warnings = [];
  let after = before, order;

  if (requests.some(r => r.operation === "set")) {
    if (requests.length > 1) throw new Error(`${name}: send a set on its own, without other changes to the same item.`);
    after = correction(name, before, first);
  } else {
    const lines = requests.map(request => orderLine(name, type, request, warnings));
    const priced = lines.filter(line => line.price != null);
    const total = list => list.reduce((sum, line) => sum + line.pieces, 0);
    const received = total(lines);
    const pricedCount = total(priced);
    const spent = priced.reduce((sum, line) => sum + line.quantity_ordered * line.price, 0);
    const received_unit_cost = pricedCount ? spent / pricedCount : null;
    let { cost } = before;
    if (pricedCount) {
      // Stock without a saved cost cannot be averaged as if it were free.
      const known = cost == null ? 0 : before.count;
      cost = (known * (cost ?? 0) + spent) / (known + pricedCount);
      if (before.count && before.cost == null) {
        warnings.push(`The ${before.count} already on hand have no saved cost. The new unit cost comes from this order alone.`);
      }
      if (before.cost > 0 && received_unit_cost > 0 &&
          Math.max(before.cost / received_unit_cost, received_unit_cost / before.cost) >= 2) {
        warnings.push(`This order works out to ${dollars(received_unit_cost)} each, but the saved cost is ${dollars(before.cost)}. Check the case quantity.`);
      }
    }
    if (pricedCount < received) {
      warnings.push(pricedCount ? "Some lines have no price and are left out of the average cost." :
        "The order has no price for this item, so its unit cost stays the same.");
    }
    after = { count: before.count + received, cost };
    order = { received, received_unit_cost: received_unit_cost && Math.round(received_unit_cost * 10_000) / 10_000, lines };
  }

  const unit_cost = parseOptionalUnitCost(after.cost);
  return {
    before: row, after: { ...row, available_ct: after.count, unit_cost }, warnings, blockers: [],
    stock: { operation: first.operation, document: first.document, count_before: before.count, count_after: after.count,
      unit_cost_before: before.cost, unit_cost_after: unit_cost, ...order },
  };
}
