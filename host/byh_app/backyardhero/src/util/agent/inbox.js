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
