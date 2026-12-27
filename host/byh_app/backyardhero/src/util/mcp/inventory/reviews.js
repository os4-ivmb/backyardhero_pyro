import { z } from "zod";
import { inventoryStore } from "../../../data/sqlite/mcpInventory.js";
import { notifyChanges } from "../../agent/notifications.js";
import { getSegments } from "../../segments.js";
import { videoReference } from "../../simulation/video.js";
import { cakeTypesWithFiringProfiles } from "../../timelineShots.js";
import { guessedParts, movementGaps, proposeDmx } from "./dmx.js";
import { proposePiece } from "./piece.js";
import { proposeShellPack } from "./shellPack.js";
import { proposeStock } from "./stock.js";
import { proposeVisual } from "./visual.js";
import { describeItem, revision } from "./read.js";
import { editSummary, proposeShowEdit } from "../shows/edit.js";

const target = ({ shell_number, segment_id, block_index }) => ({ shell_number, segment_id, block_index });
const stale = "The original record changed. Request a new proposal.";
const equal = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

function plan(store, kind, requests) {
  const [first] = requests;
  if (kind === "dmx_propose") return proposeDmx(store.types(), first);
  if (kind === "show_edit_propose") return proposeShowEdit(store, first);
  const before = first.id ? store.item(first.id) : null;
  if (first.id && !before) throw new Error("Inventory item not found.");
  if (kind === "shell_pack_propose" || kind === "piece_propose") {
    const pack = kind === "shell_pack_propose";
    const checkProfile = !pack && before && cakeTypesWithFiringProfiles(before.type);
    const profile = checkProfile ? store.profile(before.id) : null;
    const result = pack ? proposeShellPack(before, first) : proposePiece(before, first, profile);
    if (checkProfile) result.profile_base = revision(profile);
    const { name, type, metadata } = result.after;
    if (name && (!before || !equal(before.name, name))) {
      for (const row of store.list()) {
        if (row.type !== type || row.id === before?.id || !equal(name, row.name)) continue;
        const maker = describeItem(row).manufacturer;
        if (!maker || !metadata.manufacturer || equal(maker, metadata.manufacturer)) {
          result.blockers.push(`${pack ? "Pack" : "Piece"} #${row.id} already uses this name. Check the manufacturer or propose an update by ID.`);
        }
      }
    }
    return result;
  }
  if (kind === "stock_propose") return proposeStock(before, requests);
  if (!["visual_propose", "visual_preview"].includes(kind)) throw new Error("Unsupported inventory proposal.");
  const draft = { before, after: before, warnings: [], blockers: [], targets: requests.map(target) };
  for (const request of requests) {
    const preview = kind === "visual_preview";
    const alternative = request.description != null || request.effect != null;
    const proposal = proposeVisual(draft.after, preview ? { ...request, replace_existing: alternative } : request);
    const showSaved = preview && !alternative && proposal.effect && proposal.blockers.length;
    if (!showSaved) draft.blockers.push(...proposal.blockers);
    draft.warnings.push(...proposal.warnings);
    draft.after = proposal.after;
    if (preview) draft.effect = proposal.effect;
  }
  return draft;
}

// The queue stores just the validated request and revision, never a serialized
// copy of private item metadata. Rebuild the candidate from the same source
// on review and inside the decision transaction.
export function enqueue(store, client, kind, requests) {
  const grouped = new Map();
  for (const request of requests) {
    if (!grouped.has(request.id)) grouped.set(request.id, []);
    grouped.get(request.id).push(request);
  }
  const entries = Array.from(grouped.values(), group => {
    const { before, after, profile_base } = plan(store, kind, group);
    const base = revision(before);
    if (group.some(r => r.expected_revision != null && r.expected_revision !== base)) throw new Error(stale);
    return { requests: group, base, profile_base, status: kind === "visual_preview" ? "preview" : "pending",
      label: after.name || [after.manufacturer, after.model].filter(Boolean).join(" ") || "New pack" };
  });
  return store.enqueue(client, kind, entries);
}

function deviceView(type) {
  if (!type) return null;
  const { id, manufacturer, model, kind, modes } = type;
  return { id, manufacturer, model, kind, modes };
}

function itemView(row) {
  if (!row) return null;
  const item = describeItem(row, true);
  const segments = getSegments(row);
  const video = videoReference(row);
  return {
    ...item, youtube_link: video?.videoId, youtube_link_start_sec: video?.start,
    metadata: { manufacturer: item.manufacturer, simulation3d: item.simulation3d,
      pack_shell_data: { shells: item.shells }, simulationVideo: video,
      segments: item.sections.map((s, i) => ({ ...s, simulationRange: segments[i].simulationRange })) },
  };
}

// A profile can change independently of its inventory row, including being
// created after the review opened. Both must still match at approval.
function current(entry, result) {
  return revision(result.before) === entry.base && result.profile_base === entry.profile_base;
}

// Keep follow-up research prompts with the calling agent. The review page
// already has its own controls for correcting incomplete proposals.
function agentGuidance(kind, result, request) {
  const notes = [];
  if (kind === "shell_pack_propose") {
    if (!result.before && result.after.fuse_delay == null) {
      notes.push("Use the known fuse delay or disclose 5 seconds as the usual BYH assumption for a new pack.");
    }
    if (result.after.lift_delay == null) {
      notes.push("Look for the exact pack video and average clear launch-to-burst intervals. Ask for matching footage if the estimate is unreliable.");
    }
    if (result.unresolved.length) {
      notes.push("Check the numbered Quick Add list, then box photos showing numbers with effects. Leave unmatched numbers unknown.");
    }
    const incomplete = request.shells.filter(row => {
      const shell = result.after.metadata.pack_shell_data.shells[row.number - 1];
      return shell.description && (!shell.colors?.length || !shell.effects?.length || !shell.simulation3d);
    });
    if (incomplete.length) {
      notes.push("Use visual_schema to check missing colors, effects or 3D visuals for shell numbers " +
        incomplete.map(row => row.number).join(", ") + ". Report any unknowns.");
    }
  }
  if (kind === "dmx_propose" && result.blockers.length) {
    notes.push("Resolve unclear channels with the exact manual or ask the user for the missing details. Accept a complete user-defined map.");
  }
  if (kind === "dmx_propose") {
    notes.push(...movementGaps(result.after, request));
    const guessed = guessedParts(result.after, request);
    if (guessed.length) notes.push(...guessed, "Check these against the manual's description of the light and its beam angle. If a part, pattern, angle or movement is wrong, propose again with preview_parts.");
  }
  return notes;
}

function inspect(store, kind, entry, local) {
  const { status, requests, label, record_id, edit_id, saved } = entry;
  if (!requests) {
    // Undo puts back the whole show, so offer it only while nothing else changed.
    const undo = local && edit_id && status === "applied" && revision(store.show(record_id)) === saved;
    return { label, status, record_id, ...(undo && { can_undo: true }) };
  }
  let result;
  try {
    result = plan(store, kind, requests);
    if (!current(entry, result)) return { label, status: "stale" };
  } catch {
    return { label, status: "stale" };
  }
  const { before, after, warnings, blockers, unresolved, evidence, targets, effect, video, shot_profile, stock, show_edit } = result;
  const pack = kind === "shell_pack_propose";
  const project = kind === "dmx_propose" ? deviceView : itemView;
  const guidance = local ? [] : agentGuidance(kind, result, requests[0]);
  return {
    label, status, blockers, warnings: [...new Set(warnings)], unresolved, targets,
    ...(guidance.length && { guidance }),
    ...(pack && before && { references: store.references(before.id) }),
    ...(status === "preview" && { effect }),
    ...(shot_profile && { shot_profile: local ? shot_profile :
      { action: shot_profile.action, count: shot_profile.count, end_ms: shot_profile.end_ms } }),
    ...(stock && { stock }),
    ...(show_edit && (local ? { show_edit } : { show_edit: editSummary(show_edit) })),
    // The stock review shows only counts and costs. Skip up to 50 visuals.
    ...(local && !stock && !show_edit && { before: project(before), after: project(after), evidence, video }),
  };
}

export function reviewSummary(store, review, local = false) {
  if (!review) throw new Error("Review not found or expired.");
  const items = review.entries.map(entry => inspect(store, review.kind, entry, local));
  return { change_id: review.id, kind: review.kind, expires_at: new Date(review.expires).toISOString(), items,
    ...(local && { revision: revision(review.entries) }) };
}

const indices = z.array(z.int().nonnegative()).min(1).max(50);
const reviewVersion = z.string().length(64);
const shellEdit = z.strictObject({
  name: z.string().trim().min(1).max(250).optional(),
  fuse_delay: z.number().nonnegative().optional(), lift_delay: z.number().nonnegative().optional(),
  shells: z.array(z.strictObject({ number: z.int().min(1).max(24), description: z.string().trim().max(2000) })).max(24).optional(),
});
const decision = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["apply", "decline"]), revision: reviewVersion, indices }),
  z.strictObject({ action: z.literal("undo"), revision: reviewVersion, indices }),
  z.strictObject({ action: z.literal("edit_pack"), revision: reviewVersion, patch: shellEdit }),
  z.strictObject({ action: z.literal("edit_rest"), revision: reviewVersion, mode: z.string(),
    channel: z.int().min(1).max(512), rest: z.int().min(0).max(255) }),
]);

function revise(kind, entry, edit) {
  const [request] = entry.requests;
  if (kind === "shell_pack_propose" && edit.action === "edit_pack") {
    const { shells, ...fields } = edit.patch;
    Object.assign(request, fields);
    for (const change of shells || []) {
      const existing = request.shells.find(row => row.number === change.number);
      if (existing) existing.description = change.description;
      else request.shells.push(change);
    }
    if (request.name) entry.label = request.name;
  } else if (kind === "dmx_propose" && edit.action === "edit_rest") {
    const mode = request.modes.find(m => equal(m.name, edit.mode));
    const row = mode?.channels?.[edit.channel - 1];
    if (!row || row.rest != null) throw new Error("Only an unknown resting value can be filled here.");
    row.rest = edit.rest;
  } else throw new Error("Invalid review edit.");
}

// Decide one entry and return the views it changed.
function decideEntry(store, review, index, edit, showLoaded) {
  const entry = review.entries[index];
  if (review.kind === "show_edit_propose" && edit.action !== "decline" && showLoaded()) {
    throw new Error("A show is loaded. Unload it before changing a saved show.");
  }
  if (edit.action === "undo") {
    if (!inspect(store, review.kind, entry ?? {}, true).can_undo) throw new Error("The show changed after this edit, so it can't be undone here.");
    store.undoShowEdit(entry.edit_id);
    review.entries[index] = { label: entry.label, status: "undone", record_id: entry.record_id };
    return ["shows"];
  }
  if (entry?.status !== "pending") throw new Error("Select a pending proposal.");
  if (edit.action === "decline") {
    review.entries[index] = { label: entry.label, status: "declined" };
    return [];
  }
  if (edit.action !== "apply") revise(review.kind, entry, edit);
  const result = plan(store, review.kind, entry.requests);
  if (!current(entry, result)) throw new Error(stale);
  if (edit.action !== "apply") return [];
  if (result.blockers.length) throw new Error(result.blockers[0]);
  if (review.kind === "show_edit_propose") {
    const { show_id } = result.show_edit;
    const edit_id = store.saveShowEdit(result.before, result.after);
    review.entries[index] = { label: entry.label, status: "applied", record_id: show_id, edit_id, saved: revision(store.show(show_id)) };
    return ["shows"];
  }
  const record_id = store.apply(review.kind, result);
  review.entries[index] = { label: entry.label, status: "applied", record_id };
  return [review.kind === "dmx_propose" ? "dmx" : "inventory", ...(result.shot_profile ? ["profiles"] : [])];
}

const changedReview = "This review changed. Reload it before continuing.";

// Browser-only. No tool is registered for a decision. No client-provided
// inventory object, SQL, or arbitrary metadata patch is ever accepted.
export function decideReview(db, id, body, { showLoaded = () => false } = {}) {
  const parsed = decision.safeParse(body);
  if (!parsed.success) throw new Error("Invalid review action.");
  const edit = parsed.data;
  const store = inventoryStore(db);
  const changes = new Set(["reviews"]);
  const updated = store.decide(id, review => {
    if (revision(review.entries) !== edit.revision) throw new Error(changedReview);
    for (const index of new Set(edit.indices ?? [0])) {
      for (const view of decideEntry(store, review, index, edit, showLoaded)) changes.add(view);
    }
  });
  notifyChanges(...changes);
  return reviewSummary(store, updated, true);
}

const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

// One line per proposal, enough to recognize it in the list of everything
// that is waiting. The review page has the full comparison.
function brief(kind, { before, after, targets, shot_profile, stock, show_edit }) {
  if (stock) return { document: stock.document, stock: { count: [stock.count_before, stock.count_after], cost: [stock.unit_cost_before, stock.unit_cost_after] } };
  if (show_edit) {
    const { cues, racks } = editSummary(show_edit);
    const parts = [[cues, "cue"], [racks, "rack"]].flatMap(([tally, word]) =>
      Object.entries(tally).flatMap(([change, n]) => n ? [plural(n, word) + " " + change] : []));
    return { detail: parts.join(", ") };
  }
  if (kind === "visual_propose") {
    const shells = targets.flatMap(t => t.shell_number ?? []);
    return { detail: shells.length ? "Shell " + [...new Set(shells)].join(", ") : "" };
  }
  const size = kind === "dmx_propose" ? plural(after.modes.length, "mode") :
    kind === "shell_pack_propose" ? plural(after.metadata.pack_shell_data.shells.length, "shell") :
    shot_profile ? plural(shot_profile.count, "shot") : "";
  return { detail: [before ? "Update" : "New", size].filter(Boolean).join(" · ") };
}

// Proposals with the same target compete. Saving one makes the others out of
// date, or adds a product twice.
function targetOf(kind, { before, after, show_edit }) {
  if (show_edit) return "show:" + show_edit.show_id;
  if (kind === "dmx_propose") return "dmx:" + after.id;
  return before ? "item:" + before.id : "new:" + after.type + ":" + String(after.name).trim().toLowerCase();
}

export function reviewInbox(store) {
  return store.pending().flatMap(({ id }) => {
    const review = store.read(id);
    if (!review) return [];
    const items = review.entries.flatMap((entry, index) => {
      if (entry.status !== "pending") return [];
      const row = { index, label: entry.label };
      try {
        const result = plan(store, review.kind, entry.requests);
        if (!current(entry, result)) return [{ ...row, status: "stale" }];
        const { blockers, warnings } = result;
        return [{ ...row, status: blockers.length ? "blocked" : "ready", target: targetOf(review.kind, result),
          blockers, warnings: [...new Set(warnings)], ...brief(review.kind, result) }];
      } catch {
        return [{ ...row, status: "stale" }];
      }
    });
    return [{ id, kind: review.kind, expires: review.expires, revision: revision(review.entries), items }];
  });
}

const batchDecision = z.strictObject({
  action: z.enum(["apply", "decline"]),
  reviews: z.array(z.strictObject({ id: z.uuid(), revision: reviewVersion, indices })).min(1).max(2000),
});

// Decide proposals from many reviews. Each one is saved or left pending on
// its own, so a single outdated proposal can't hold up the rest.
export function decideReviews(db, body, { showLoaded = () => false } = {}) {
  const parsed = batchDecision.safeParse(body);
  if (!parsed.success) throw new Error("Invalid review action.");
  const { action, reviews } = parsed.data;
  const store = inventoryStore(db);
  const changes = new Set(["reviews"]);
  const failed = [];
  let done = 0;
  for (const { id, revision: seen, indices: selected } of reviews) {
    const views = new Set();
    const errors = [];
    const picked = [...new Set(selected)];
    let labels = [];
    try {
      store.decide(id, review => {
        labels = review.entries.map(entry => entry.label);
        if (revision(review.entries) !== seen) throw new Error(changedReview);
        for (const index of picked) {
          try {
            for (const view of store.attempt(() => decideEntry(store, review, index, { action }, showLoaded))) views.add(view);
          } catch (error) {
            errors.push({ id, index, label: labels[index], error: message(error) });
          }
        }
      });
      done += picked.length - errors.length;
      for (const view of views) changes.add(view);
      failed.push(...errors);
    } catch (error) {
      // Nothing in this review was saved.
      failed.push(...picked.map(index => ({ id, index, label: labels[index], error: message(error) })));
    }
  }
  if (done) notifyChanges(...changes);
  return { done, failed };
}

// Database and parsing errors can quote private data.
function message(error) {
  return error?.code || error instanceof SyntaxError ? "Could not save this change." : error.message;
}
