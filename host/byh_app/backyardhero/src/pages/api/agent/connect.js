import { ensureLocalDb } from "@/util/apiGuards";
import { localOrigin } from "@/util/agent/local";
import { connectInfo } from "@/util/agent/connect";

// GET -> how to connect an agent to this install, for Settings.
export default function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  if (req.method !== "GET") {
    res.setHeader("Allow", ["GET"]);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
  }
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json(connectInfo({ origin: localOrigin(req) }));
}
