import { ensureLocalDb } from "@/util/apiGuards";
import { listDrafts } from "@/util/agent/draftStore";

// GET -> drafts waiting for review, newest first.
export default function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }
  res.setHeader("Cache-Control", "private, no-store");
  return res.status(200).json(listDrafts().map(({ id, created_at, draft }) => ({
    id, created_at, name: draft.name, cues: draft.cues.length, track: draft.track?.name || null,
  })));
}
