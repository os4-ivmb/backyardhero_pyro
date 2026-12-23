// Local profile only. Never send a cloud session to the public download host.
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { maxDmxIndexBytes, readDmxIndex } from "./dmxLibrary.js";
import { maxIndexBytes, readLibraryIndex } from "./pyroLibrary.js";

// The main site's release rules only route immutable binaries to R2.
const site = "https://download.backyard-hero.com/download/";
const pyro = {
  file: "pyro-index-v1.json", maxBytes: maxIndexBytes, read: readLibraryIndex,
  url: () => process.env.BYH_PYRO_INDEX_URL || site + "pyro/index-v1.json",
};
const dmx = {
  file: "dmx-index-v1.json", maxBytes: maxDmxIndexBytes, read: readDmxIndex,
  url: () => process.env.BYH_DMX_INDEX_URL || site + "dmx/index-v1.json",
};
const hour = 60 * 60 * 1000;

function checked(library, raw) {
  const index = JSON.parse(raw);
  library.read(index);
  return { version: 1, rows: index.rows };
}

async function download(library, fetcher) {
  const response = await fetcher(library.url(), {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error("Library download failed.");
  const chunks = [];
  let size = 0;
  for await (const bytes of response.body) {
    size += bytes.length;
    if (size > library.maxBytes) throw new Error("Library index is too large.");
    chunks.push(bytes);
  }
  return checked(library, new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

async function load(library, directory, force, fetcher) {
  const file = path.join(directory, library.file);
  let cached;
  try {
    const stat = await fs.stat(file);
    if (stat.size <= library.maxBytes) {
      cached = { ...checked(library, await fs.readFile(file, "utf8")), downloaded: stat.mtimeMs };
      if (!force && Date.now() - cached.downloaded < hour) return cached;
    }
  } catch { /* Missing or corrupt cache. Try to recover online. */ }
  try {
    const index = await download(library, fetcher);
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
function once(library, directory, force, fetcher) {
  const key = path.join(directory, library.file);
  if (!active.has(key)) {
    active.set(key, load(library, directory, force, fetcher).finally(() => active.delete(key)));
  }
  return active.get(key);
}

export const localIndex = (directory, force = false, fetcher = fetch) => once(pyro, directory, force, fetcher);
export const localDmxIndex = (directory, force = false, fetcher = fetch) => once(dmx, directory, force, fetcher);
