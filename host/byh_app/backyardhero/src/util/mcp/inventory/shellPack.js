import { z } from "zod";
import { isMissingNonNegative } from "../../requiredNumber.js";
import { normalizeVisualEffect, visualEffectSchema } from "./visual.js";

const maxShells = 24;
const packNumber = z.int().min(1).max(maxShells);
const shellRow = z.strictObject({
  number: packNumber.describe("Printed shell number. Omit unknown rows and keep the other numbers unchanged."),
  description: z.string().trim().max(2000).optional(),
  colors: z.array(z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Use #RRGGBB colors.")).max(32).optional(),
  effects: z.array(z.string().trim().min(1).max(80)).max(64).optional(),
  source: z.string().trim().min(1).max(512).optional().describe("Short evidence label for review only, e.g. box photo 2."),
  simulation3d: visualEffectSchema.optional(),
  replace_existing: z.boolean().optional().describe("Explicitly replace this number's saved 3D preview."),
});

export const shellPackSchema = z.strictObject({
  operation: z.enum(["create", "update"]),
  id: z.int().positive().optional().describe("Existing AERIAL_SHELL inventory ID for updates."),
  expected_revision: z.string().min(1).optional(),
  mode: z.literal("review").optional(),
  type: z.literal("AERIAL_SHELL").optional(),
  name: z.string().trim().max(250).optional(),
  manufacturer: z.string().trim().min(1).max(250).optional(),
  fuse_delay: z.number().nonnegative().optional().describe("Seconds. Omit if unknown."),
  lift_delay: z.number().nonnegative().optional().describe("Seconds. Omit if unknown."),
  pack_size: packNumber.optional().describe("Total numbered positions, required for a new pack. Never reduces an existing pack."),
  shells: z.array(shellRow).max(maxShells).describe("Only the numbered changes. Omitted rows and fields are preserved."),
});

// A malformed stored value must not turn a partial edit into a replacement.
function readMetadata(raw) {
  if (raw == null || raw === "") return {};
  let metadata;
  try {
    metadata = typeof raw === "string" ? JSON.parse(raw) : structuredClone(raw);
  } catch {
    throw new Error("Cannot read the existing inventory metadata. Repair it before editing the pack.");
  }
  const record = value => value && typeof value === "object" && !Array.isArray(value);
  const pack = metadata?.pack_shell_data ?? {};
  if (!record(metadata) || !record(pack) || !Array.isArray(pack.shells ?? [])) {
    throw new Error("Invalid stored pack metadata. Review the existing pack before editing it.");
  }
  return metadata;
}

function byNumber(rows, label) {
  const result = new Map();
  for (const row of rows) {
    if (!packNumber.safeParse(row?.number).success) {
      throw new Error(`${label} needs a printed number from 1 to ${maxShells} for every shell.`);
    }
    if (result.has(row.number)) {
      throw new Error(`Duplicate shell #${row.number} in ${label}. Reconcile the labels and supply one row per number.`);
    }
    result.set(row.number, row);
  }
  return result;
}

// Return a review snapshot only. Pack definitions have no stock movement.
export function proposeShellPack(existing, input) {
  const parsed = shellPackSchema.safeParse(input);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  const request = parsed.data;
  if (request.operation === "create") {
    if (existing || request.id != null) throw new Error("Use update to edit an existing pack by ID.");
  } else if (!existing || request.id !== existing.id || existing.type !== "AERIAL_SHELL") {
    throw new Error("Provide the ID of an existing AERIAL_SHELL item to update.");
  }

  const metadata = readMetadata(existing?.metadata);
  const pack = metadata.pack_shell_data ?? {};
  const stored = byNumber(pack.shells ?? [], "the existing pack");
  const changes = byNumber(request.shells, "the proposed pack");
  const previousSize = Math.max(0, ...stored.keys());
  const size = request.pack_size ?? previousSize;
  if (!size) throw new Error("Declare pack_size for a new pack, including any unidentified positions.");
  if (size < previousSize) throw new Error(`Cannot shrink the existing pack below ${previousSize} positions.`);
  for (const number of changes.keys()) {
    if (number > size) throw new Error(`Shell #${number} is outside this pack's range of 1 to ${size}.`);
  }

  const warnings = [], blockers = [], evidence = [], unresolved = [];
  const shells = Array.from({ length: size }, (_, index) => {
    const number = index + 1;
    const current = stored.get(number) ?? { number, description: "", colors: [], effects: [] };
    const { source, simulation3d, replace_existing, ...fields } = changes.get(number) ?? {};
    const shell = { ...current, ...fields };
    if (source) evidence.push({ number, source });
    if (replace_existing && !simulation3d) {
      throw new Error(`Shell #${number} needs a simulation3d effect to replace its saved preview.`);
    }
    if (simulation3d) {
      try {
        const normalized = normalizeVisualEffect(simulation3d);
        warnings.push(...normalized.warnings.map(message => `Shell #${number} — ${message}`));
        if (current.simulation3d != null && !replace_existing) {
          warnings.push(`Shell #${number} kept its saved preview. Set replace_existing to replace it.`);
        } else {
          shell.simulation3d = normalized.effect;
        }
      } catch (error) {
        throw new Error(`Invalid preview for shell #${number}. ${error.message}`);
      }
    }
    if (!String(shell.description ?? "").trim() && !shell.colors?.length && !shell.effects?.length && !shell.simulation3d) {
      unresolved.push(number);
    }
    return shell;
  });
  metadata.pack_shell_data = { ...pack, shells };
  if (request.manufacturer) metadata.manufacturer = request.manufacturer;

  const after = existing ? { ...existing, metadata } : {
    type: "AERIAL_SHELL", name: "", source: "user_created", available_ct: 0,
    duration: null, fuse_delay: null, lift_delay: null, burn_rate: null, color: null,
    unit_cost: null, image: null, youtube_link: null, youtube_link_start_sec: null, metadata,
  };
  for (const key of ["name", "fuse_delay", "lift_delay"]) {
    if (request[key] !== undefined) after[key] = request[key];
  }
  if (!after.name?.trim()) blockers.push("Enter the pack name.");
  if (isMissingNonNegative(after.fuse_delay)) blockers.push("Enter the fuse delay in seconds.");
  if (isMissingNonNegative(after.lift_delay)) blockers.push("Enter the lift delay in seconds.");
  return { before: existing, after, warnings, blockers, unresolved, evidence };
}
