// Makes the embedded Python cheaper to install and to start. Used by
// build-resources.mjs.

import { open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

// Nothing in the app uses these, and each file costs install time: the NSIS
// installer writes every file twice, and an update also moves the old copy
// out one file at a time.
//
// Do not add .pyi: librosa reads its own stubs at import (lazy_loader).
const STDLIB_DIRS = new Set(['ensurepip', 'idlelib', 'tkinter', 'turtledemo']);
const TEST_DIRS = new Set(['test', 'tests']);
const TCL_DIR = /^(tcl|tk|itcl|thread)[\d.]*$/;
const TK_BINARY = /^(_tkinter\.pyd|(tcl|tk)\d+t?\.dll)$/i;
const C_SOURCE = /\.(h|hpp|c|cpp|pxd|pyx|pyx\.tp|f|f90)$/;

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    yield { p, name: e.name, isDir: e.isDirectory() };
    if (e.isDirectory()) yield* walk(p);
  }
}

async function list(dir) {
  try {
    return await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

/** Standard library folder: python/Lib on Windows, python/lib/python3.x elsewhere. */
async function stdlibDir(root) {
  if ((await list(root)).includes('python.exe')) return path.join(root, 'Lib');
  const version = (await list(path.join(root, 'lib'))).find((d) => /^python3\.\d+$/.test(d));
  if (!version) throw new Error(`No Python standard library under ${root}`);
  return path.join(root, 'lib', version);
}

/** Delete what the app never uses from the Python in `root`. Returns the number of files removed. */
export async function prunePython(root) {
  const stdlib = await stdlibDir(root);
  const site = path.join(stdlib, 'site-packages');
  const doomed = [path.join(root, 'include')];
  const add = async (dir, match) => {
    for (const name of await list(dir)) if (match(name)) doomed.push(path.join(dir, name));
  };

  await add(stdlib, (n) => STDLIB_DIRS.has(n));
  await add(site, (n) => n === 'pip' || /^pip-.*\.dist-info$/.test(n));
  await add(path.join(root, 'bin'), (n) => /^pip[\d.]*$/.test(n));
  await add(path.join(root, 'Scripts'), (n) => /^pip[\d.]*\.exe$/i.test(n));
  // Tcl/Tk: python/tcl and python/DLLs on Windows, python/lib elsewhere.
  await add(root, (n) => n === 'tcl');
  await add(path.join(root, 'DLLs'), (n) => TK_BINARY.test(n));
  await add(path.dirname(stdlib), (n) => TCL_DIR.test(n));
  for await (const { p, name, isDir } of walk(site)) {
    if (isDir ? TEST_DIRS.has(name) : C_SOURCE.test(name)) doomed.push(p);
  }

  const count = async () => {
    let n = 0;
    for await (const e of walk(root)) if (!e.isDir) n += 1;
    return n;
  };
  const before = await count();
  for (const p of doomed) await rm(p, { recursive: true, force: true });
  return before - (await count());
}

/**
 * .pyc files under `dirs` that Python would check against the source's
 * modification time. The Windows installer does not keep those times, so on a
 * user's machine such a file is ignored and its module compiled again on
 * every start.
 */
export async function findTimestampBytecode(dirs) {
  const found = [];
  for (const dir of dirs) {
    for await (const { p, name, isDir } of walk(dir)) {
      if (isDir || !name.endsWith('.pyc')) continue;
      const fh = await open(p);
      try {
        const header = Buffer.alloc(8);
        await fh.read(header, 0, 8, 0);
        if ((header.readUInt32LE(4) & 1) === 0) found.push(p); // PEP 552 flags
      } finally {
        await fh.close();
      }
    }
  }
  return found;
}
