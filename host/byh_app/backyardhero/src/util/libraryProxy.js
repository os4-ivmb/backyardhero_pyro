// Forward a library request to the cloud site as the signed-in cloud account.
import { ensureLocalDb } from "@/util/apiGuards";

export async function forwardToLibrary(req, res, { path, name, validId }) {
  if (!ensureLocalDb(res)) return undefined;
  res.setHeader("Cache-Control", "private, no-store");
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", ["GET", "POST"]);
    return res.status(405).end();
  }
  const post = req.method === "POST";
  if (post && req.headers["content-type"]?.split(";")[0] !== "application/json") {
    return res.status(415).json({ error: "Expected JSON." });
  }
  if (!post && (typeof req.query.id !== "string" || !validId.test(req.query.id))) {
    return res.status(400).json({ error: `Invalid ${name} ID.` });
  }
  try {
    const url = new URL(path, process.env.BYH_PYRO_GATEWAY || "https://cloud.backyard-hero.com");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
      throw new Error("Expected an HTTPS gateway.");
    }
    if (post && req.query.feedback === "1") url.searchParams.set("feedback", "1");
    if (!post) url.searchParams.set("id", req.query.id);
    const { withCloudAccess } = await import("@/util/cloudSync/client");
    const response = await withCloudAccess(token => fetch(url, {
      method: req.method, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: post ? JSON.stringify(req.body) : undefined,
    }));
    return res.status(response.status).json(await response.json());
  } catch (err) {
    if (err.status === 401) return res.status(401).json({ error: "Sign in under Settings → Cloud." });
    return res.status(503).json({ error: `Could not reach the ${name}. Check your connection.` });
  }
}
