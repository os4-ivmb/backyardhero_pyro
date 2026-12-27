const reviewId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const valid = row => typeof row?.id === "string" && reviewId.test(row.id);

export const reviewLabels = {
  shell_pack_propose: "Shell pack",
  piece_propose: "Inventory piece",
  stock_propose: "Counts and costs",
  dmx_propose: "DMX device type",
  visual_propose: "3D visuals",
  show_edit_propose: "Show changes",
};

// An inventory batch has a single link but may require several decisions.
export function pendingReviews(shows, inventory, now = Date.now()) {
  const drafts = shows.filter(valid);
  const reviews = inventory.filter(row => valid(row) && Number.isInteger(row.count) && row.count > 0 &&
    (row.expires == null || row.expires > now));
  return { drafts, reviews, count: reviews.reduce((sum, row) => sum + row.count, drafts.length) };
}

const keyOf = (id, index) => id + ":" + index;

function groups(rows, key) {
  const found = new Map();
  for (const row of rows) found.set(row[key], [...(found.get(row[key]) ?? []), row]);
  return found;
}

// Every pending decision as one flat list. A show draft needs choices only its
// own review offers, so it can be declined from the list but not approved.
export function inboxRows(drafts, reviews) {
  return [
    ...drafts.filter(valid).map(draft => ({ key: "draft:" + draft.id, draft: draft.id, status: "draft" })),
    ...reviews.flatMap(({ id, revision, items }) => items.map(item => ({ ...item, key: keyOf(id, item.index), id, revision }))),
  ];
}

// What the buttons would do: act on the selection, or on everything when
// nothing is selected. Proposals for the same record compete, so none of them
// is approved until the user narrows it down to one.
export function batchPlan(rows, selected) {
  const chosen = rows.filter(row => selected.has(row.key));
  const acting = chosen.length ? chosen : rows;
  const ready = acting.filter(row => row.status === "ready");
  const targets = groups(ready, "target");
  const approve = ready.filter(row => targets.get(row.target).length === 1);
  return { all: !chosen.length, approve, decline: acting, skipped: acting.length - approve.length };
}

export function competing(rows) {
  const targets = groups(rows.filter(row => row.status === "ready"), "target");
  return new Set([...targets.values()].filter(group => group.length > 1).flat().map(row => row.key));
}

export function batchBody(action, rows) {
  const reviews = groups(rows.filter(row => row.id), "id");
  return { action, reviews: [...reviews].map(([id, items]) => ({ id, revision: items[0].revision, indices: items.map(row => row.index) })) };
}
