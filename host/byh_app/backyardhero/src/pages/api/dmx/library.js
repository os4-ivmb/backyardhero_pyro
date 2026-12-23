import { ensureLocalDb } from "@/util/apiGuards";
import { dmxLibraryId } from "@/util/dmxLibrary";
import { forwardToLibrary } from "@/util/libraryProxy";
import { DATA_DIR } from "@/util/paths";
import { localDmxIndex } from "@/util/pyroCache";

export const config = { api: { bodyParser: { sizeLimit: "700kb" }, responseLimit: "5mb" } };

/**
 * The shared DMX Library. The list is a downloaded copy, so searching works
 * offline. Everything else goes to the cloud site.
 *
 * GET  /api/dmx/library?index=1[&refresh=1]  → every light, one short row each
 * GET  /api/dmx/library?id=...               → one light
 * POST /api/dmx/library                      → share { type, tested }
 * POST /api/dmx/library?feedback=1           → counts, pulls and votes
 */
export default async function handler(req, res) {
  if (req.method === "GET" && req.query.index === "1") {
    if (!ensureLocalDb(res)) return;
    res.setHeader("Cache-Control", "no-store");
    try {
      return res.status(200).json(await localDmxIndex(DATA_DIR, req.query.refresh === "1"));
    } catch {
      return res.status(503).json({ error: "No saved copy of the DMX Library. Connect to the internet and refresh." });
    }
  }
  return forwardToLibrary(req, res, { path: "/api/dmx", name: "DMX Library", validId: dmxLibraryId });
}
