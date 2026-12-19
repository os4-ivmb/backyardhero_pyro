// Local profile only. Never send a cloud session to the public download host.
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { maxIndexBytes, readLibraryIndex } from "./pyroLibrary.js";

// The main site's release rules only route immutable binaries to R2.
const defaultUrl = "https://download.backyard-hero.com/download/pyro/index-v1.json";
const hour = 60 * 60 * 1000;

function checked(raw) {
  const index = JSON.parse(raw);
  readLibraryIndex(index);
  return { version: 1, rows: index.rows };
}

async function download(fetcher) {
  const response = await fetcher(process.env.BYH_PYRO_INDEX_URL || defaultUrl, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("Library download failed.");
  const chunks = [];
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > maxIndexBytes) throw new Error("Library index is too large.");
    chunks.push(bytes);
  }
  return checked(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function load(directory, force, fetcher) {
  const file = path.join(directory, "pyro-index-v1.json");
  let cached;
  try {
    const stat = await fs.stat(file);
    if (stat.size <= maxIndexBytes) {
      cached = { ...checked(await fs.readFile(file, "utf8")), downloaded: stat.mtimeMs };
      if (!force && Date.now() - cached.downloaded < hour) return cached;
    }
  } catch { /* Missing or corrupt cache. Try to recover online. */ }
  try {
    const index = await download(fetcher);
    await fs.mkdir(directory, { recursive: true });
    const temp = file + "." + randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify(index), { flag: "wx" });
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
    return { ...index, downloaded: Date.now() };
  } catch (err) {
    if (cached) return { ...cached, stale: true };
    throw err;
  }
}

const active = new Map();
export function localIndex(directory, force = false, fetcher = fetch) {
  if (!active.has(directory)) {
    active.set(directory, load(directory, force, fetcher).finally(() => active.delete(directory)));
  }
  return active.get(directory);
}
