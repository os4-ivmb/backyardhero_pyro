import { ensureLocalDb } from "@/util/apiGuards";
import { libraryId } from "@/util/pyroLibrary";

export const config = { api: { bodyParser: { sizeLimit: "640kb" } } };

export default async function handler(req, res) {
  if (!ensureLocalDb(res)) return;
  res.setHeader("Cache-Control", "private, no-store");
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", ["GET", "POST"]);
    return res.status(405).end();
  }
  const post = req.method === "POST";
  if (post && req.headers["content-type"]?.split(";")[0] !== "application/json") {
    return res.status(415).json({ error: "Expected a JSON product." });
  }
  if (!post && (typeof req.query.id !== "string" || !libraryId.test(req.query.id))) {
    return res.status(400).json({ error: "Invalid Pyro Library ID." });
  }
  try {
    const url = new URL("/api/pyro", process.env.BYH_PYRO_GATEWAY || "https://cloud.backyard-hero.com");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
      throw new Error("Expected an HTTPS gateway.");
    }
    if (post && req.query.feedback === "1") url.searchParams.set("feedback", "1");
    if (!post) url.searchParams.set("id", req.query.id);
    const { libraryAccessToken } = await import("@/util/cloudSync/client");
    const token = await libraryAccessToken();
    const response = await fetch(url, {
      method: req.method, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: post ? JSON.stringify(req.body) : undefined,
    });
    if (response.status === 401) return res.status(401).json({ error: "Sign in under Settings → Cloud." });
    return res.status(response.status).json(await response.json());
  } catch (err) {
    if (err.status === 401) return res.status(401).json({ error: "Sign in under Settings → Cloud." });
    return res.status(503).json({ error: "Could not reach the Pyro Library. Check your connection." });
  }
}
