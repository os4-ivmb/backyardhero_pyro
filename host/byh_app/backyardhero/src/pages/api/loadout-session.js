import { caps } from "@/util/profile";
import { createSessionService, ownerActions, readCloudReply, SessionError } from "@/util/loadoutSession/server";

export const config = { api: { bodyParser: { sizeLimit: "2mb" } } };

function cloudOrigin() {
  const url = new URL(process.env.BYH_HELPER_ORIGIN || "https://cloud.backyard-hero.com");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new Error("Expected an HTTPS cloud origin.");
  }
  return url.origin;
}

// The local host holds the user's cloud credentials. Never expose those
// to the renderer, accept helper requests here, or follow HTTP redirects.
async function forward(req, res) {
  if (!ownerActions.includes(req.body.action)) return res.status(404).end();
  const { withCloudAccess } = await import("@/util/cloudSync/client");
  const response = await withCloudAccess(access => fetch(cloudOrigin() + "/builder/api/loadout-session", {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(20000),
    headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" },
    body: JSON.stringify(req.body),
  }));
  const reply = await readCloudReply(response);
  return res.status(response.status).json(reply);
}

async function authenticatedOwner(req, res) {
  const { createServerSupabase } = await import("@/util/supabase/server");
  const auth = createServerSupabase(req, res).auth;
  const header = req.headers.authorization;
  const token = header?.match(/^Bearer (\S+)$/i)?.[1];
  if (header && !token) return null;
  const { data, error } = await auth.getUser(token);
  return error || data.user?.is_anonymous ? null : data.user?.id;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).end();
  }
  if (req.headers["content-type"]?.split(";")[0] !== "application/json" || !req.body?.action) {
    return res.status(400).json({ error: "Expected a JSON session request." });
  }
  try {
    if (!caps.multiUser) return await forward(req, res);
    const owner = ownerActions.includes(req.body.action) ? await authenticatedOwner(req, res) : null;
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const handle = globalThis.byhLoadoutSessions ??= createSessionService();
    const result = await handle(req.body, { owner, origin: cloudOrigin(), signal: controller.signal });
    if (!res.destroyed) res.status(200).json(result);
  } catch (err) {
    if (res.destroyed) return;
    if (err instanceof SessionError) return res.status(err.status).json({ error: err.message });
    if (err.status === 401) return res.status(401).json({ error: "Sign in under Settings → Cloud." });
    res.status(503).json({ error: "Could not reach the helper session. Check your connection." });
  }
}
