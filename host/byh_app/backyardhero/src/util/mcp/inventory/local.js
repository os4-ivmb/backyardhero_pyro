import { isJson, localOrigin } from "../../agent/local.js";

// Native helpers send no Origin. Decisions come from the local review page.
export function localInventoryRequest(req, review = false) {
  if (!localOrigin(req) || (req.method === "POST" && !isJson(req))) return false;
  if (!review) return req.headers.origin === undefined;
  if (req.headers["x-byh-inventory-review"] !== "1") return false;
  return req.method === "GET" || Boolean(req.headers.origin);
}
