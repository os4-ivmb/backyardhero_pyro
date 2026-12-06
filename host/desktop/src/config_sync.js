'use strict';

/**
 * Keep <configDir>/systemcfg.json equal to the bundled default (T13).
 *
 * The base file belongs to the app (protocols, types, caps); the operator's
 * settings live in systemcfg.user.json, which the Next app writes. Older
 * installs predate that split and may still hold operator settings only in
 * the base file, so before replacing a differing base we copy the user-owned
 * subset into systemcfg.user.json when that file does not exist yet.
 *
 * The rules mirror extractUserOverrides() in
 * byh_app/backyardhero/src/util/systemcfg.js (kept separate on purpose: the
 * desktop main process does not import from the Next app).
 */

const fs = require('fs');
const path = require('path');

const USER_OVERRIDE_KEYS = ['system', 'default_location'];
const KEEP_BACKUPS = 3;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function extractUserOverrides(cfg) {
  const out = {};
  if (!isPlainObject(cfg)) return out;
  for (const key of USER_OVERRIDE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(cfg, key) && cfg[key] !== undefined) out[key] = cfg[key];
  }
  if (isPlainObject(cfg.protocols)) {
    const protocols = {};
    for (const [name, def] of Object.entries(cfg.protocols)) {
      if (isPlainObject(def) && def.config !== undefined) protocols[name] = { config: def.config };
    }
    if (Object.keys(protocols).length > 0) out.protocols = protocols;
  }
  return out;
}

function atomicWrite(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function pruneBackups(configDir, keep = KEEP_BACKUPS) {
  const backups = fs
    .readdirSync(configDir)
    .filter((f) => f.startsWith('systemcfg.json.bak-'))
    .map((f) => ({ f, t: fs.statSync(path.join(configDir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { f } of backups.slice(keep)) {
    try { fs.unlinkSync(path.join(configDir, f)); } catch { /* ignore */ }
  }
}

/**
 * @returns {{action: 'seeded'|'unchanged'|'refreshed'|'error', migrated?: boolean, backup?: string, error?: string}}
 */
function syncBaseConfig(configDir, bundledPath, { tag = null, log = () => {} } = {}) {
  const target = path.join(configDir, 'systemcfg.json');
  const userFile = path.join(configDir, 'systemcfg.user.json');
  let bundled;
  try {
    bundled = fs.readFileSync(bundledPath);
  } catch (err) {
    log(`config: bundled systemcfg.json unreadable: ${err.message}`);
    return { action: 'error', error: err.message };
  }
  try {
    if (!fs.existsSync(target)) {
      atomicWrite(target, bundled);
      log(`config: seeded ${target}`);
      return { action: 'seeded' };
    }
    const current = fs.readFileSync(target);
    if (current.equals(bundled)) return { action: 'unchanged' };

    let migrated = false;
    if (!fs.existsSync(userFile)) {
      let old = null;
      try {
        old = JSON.parse(current.toString('utf8'));
      } catch {
        log('config: old systemcfg.json is not valid JSON; nothing to migrate');
      }
      const overrides = extractUserOverrides(old);
      if (Object.keys(overrides).length) {
        atomicWrite(userFile, JSON.stringify(overrides, null, 2));
        migrated = true;
        log(`config: moved operator settings from the old base file into ${path.basename(userFile)}`);
      }
    }
    const stamp = (tag || new Date().toISOString().slice(0, 10)).replace(/[^\w.-]/g, '_');
    let backup = path.join(configDir, `systemcfg.json.bak-${stamp}`);
    if (fs.existsSync(backup)) backup = `${backup}-${Date.now()}`;
    fs.copyFileSync(target, backup);
    pruneBackups(configDir);
    atomicWrite(target, bundled);
    log(`config: refreshed systemcfg.json from the bundled default (backup ${path.basename(backup)})`);
    return { action: 'refreshed', migrated, backup };
  } catch (err) {
    log(`config: could not sync systemcfg.json: ${err.message}`);
    return { action: 'error', error: err.message };
  }
}

module.exports = { syncBaseConfig, extractUserOverrides };
