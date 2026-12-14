import formidable from 'formidable';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { writeLibraryArchive, prepareExport } from '@/util/libraryArchive';

import { DB_PATH, getDb, prepareImport, restoreImport } from '@/util/sqldb';
import { ensureLocalDb } from '@/util/apiGuards';

export const config = {
  api: {
    responseLimit: false,
    bodyParser: false,
  },
};

const MAX_IMPORT_SIZE = 200 * 1024 * 1024;
let importing = false;

function timestampForFilename() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function parseUpload(req) {
  const form = formidable({
    uploadDir: os.tmpdir(),
    keepExtensions: true,
    maxFileSize: MAX_IMPORT_SIZE,
    multiples: false,
    filter: ({ name }) => name === 'database',
  });

  return new Promise((resolve, reject) => {
    form.parse(req, (err, fields, files) => {
      if (err) reject(err);
      else resolve({ fields, files });
    });
  });
}

function firstFile(fileOrFiles) {
  if (!fileOrFiles) return null;
  return Array.isArray(fileOrFiles) ? fileOrFiles[0] : fileOrFiles;
}

function cleanupFile(filePath) {
  if (!filePath) return;
  fs.promises.unlink(filePath).catch(() => {});
}

function validateBackyardHeroDb(filePath) {
  // Lazy-require the native addon so it's never loaded in the cloud build
  // (this whole route is gated on ensureLocalDb anyway).
  const Database = require('better-sqlite3');
  let importedDb;
  try {
    importedDb = new Database(filePath, { readonly: true, fileMustExist: true });
    const integrity = importedDb.prepare('PRAGMA integrity_check').get();
    if (!integrity || integrity.integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed.');
    }

    const tables = importedDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);

    if (!['Show', 'inventory'].every((name) => tables.includes(name))) {
      throw new Error('Uploaded file does not look like a Backyard Hero database.');
    }
  } finally {
    if (importedDb) importedDb.close();
  }
}

async function handleExport(req, res) {
  const exportPath = path.join(
    os.tmpdir(),
    `backyardhero-export-${randomUUID()}.db`,
  );

  try {
    await getDb().backup(exportPath);
    const media = prepareExport(exportPath);
    if (req.query.media === '1') {
      res.setHeader('Content-Type', 'application/x-tar');
      res.setHeader('Content-Disposition', `attachment; filename="backyardhero-${timestampForFilename()}.tar"`);
      try { await writeLibraryArchive(exportPath, media, res); }
      finally { cleanupFile(exportPath); }
      return;
    }
    const stat = await fs.promises.stat(exportPath);
    const filename = `backyardhero-${timestampForFilename()}.db`;

    res.setHeader('Content-Type', 'application/vnd.sqlite3');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const stream = fs.createReadStream(exportPath);
    stream.on('close', () => cleanupFile(exportPath));
    stream.on('error', (error) => {
      cleanupFile(exportPath);
      console.error('Failed to stream database export:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream database export.' });
      } else {
        res.destroy(error);
      }
    });
    stream.pipe(res);
  } catch (error) {
    cleanupFile(exportPath);
    console.error('Failed to export database:', error);
    res.status(500).json({ error: 'Failed to export database.' });
  }
}

async function handleImport(req, res) {
  let uploadedPath = null;
  let stagedPath = null;
  const backupPath = `${DB_PATH}.backup-${timestampForFilename()}`;
  try {
    const { files } = await parseUpload(req);
    const file = firstFile(files.database);
    if (!file?.filepath) {
      return res.status(400).json({ error: 'No database file uploaded.' });
    }
    uploadedPath = file.filepath;

    validateBackyardHeroDb(uploadedPath);

    stagedPath = backupPath + '.tmp';
    await fs.promises.copyFile(uploadedPath, stagedPath);
    prepareImport(stagedPath);
    const db = getDb();
    await db.backup(backupPath);
    validateBackyardHeroDb(backupPath);
    restoreImport(db, stagedPath);

    // Backup retention is best effort: cleanup failure must not roll back a valid import.
    try {
      const dir = path.dirname(DB_PATH);
      const prefix = `${path.basename(DB_PATH)}.backup-`;
      const backups = (await fs.promises.readdir(dir)).filter((name) => name.startsWith(prefix)).sort().reverse();
      for (const name of backups.slice(5)) await fs.promises.unlink(path.join(dir, name));
    } catch (error) { console.warn('Could not prune database backups:', error.message); }

    res.status(200).json({
      message: 'Database imported. Reloading the library.',
      backupPath,
      restart: false,
    });
  } catch (error) {
    console.error('Failed to import database:', error);

    if (!res.headersSent) {
      res.status(500).json({
        error: error?.message || 'Failed to import database.',
        backupPath: fs.existsSync(backupPath) ? backupPath : undefined,
      });
    }
  } finally {
    cleanupFile(uploadedPath);
    if (stagedPath) cleanupFile(stagedPath);
  }
}

export default async function handler(req, res) {
  // Whole-database export/import only makes sense against the local SQLite
  // file; the cloud profile uses Supabase Postgres (per-user, RLS).
  if (!ensureLocalDb(res)) return;
  if (req.method === 'GET') {
    return handleExport(req, res);
  }

  if (req.method === 'POST') {
    if (importing) return res.status(409).json({ error: 'Import already in progress.' });
    importing = true;
    try { return await handleImport(req, res); }
    finally { importing = false; }
  }

  res.setHeader('Allow', ['GET', 'POST']);
  res.status(405).end(`Method ${req.method} Not Allowed`);
}
