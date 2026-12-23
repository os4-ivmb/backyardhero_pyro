'use strict';

/**
 * Environment for the embedded Python.
 *
 * A PYTHONHOME or PYTHONPATH set on the user's machine (another Python
 * install, a CAD or audio tool) also applies to our bundled interpreter and
 * makes it load someone else's standard library. Drop every inherited
 * PYTHON* variable, and ignore per-user site-packages. Windows variable names
 * are case-insensitive but keep their case once the env is copied, so match
 * them that way.
 */
function cleanPythonEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!/^python/i.test(k)) out[k] = v;
  }
  out.PYTHONNOUSERSITE = '1';
  out.PYTHONDONTWRITEBYTECODE = '1';
  out.PYTHONUTF8 = '1';
  return out;
}

module.exports = { cleanPythonEnv };
