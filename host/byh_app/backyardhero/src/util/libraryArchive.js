import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pack } from 'tar-stream';
import { getBlobStore } from '@/data/blobStore';

// Work only on the exported copy. Account sessions are machine-local.
export function prepareExport(file) {
  const Database = require('better-sqlite3');
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma('journal_mode = DELETE');
    db.exec('DROP TABLE IF EXISTS cloud_sync_account; DROP TABLE IF EXISTS sync_state; VACUUM');
    const media = new Map();
    const missing = [];
    function add(kind, url) {
      if (typeof url !== 'string' || !url.startsWith('/')) return;
      const raw = url.split(/[?#]/)[0].split('/').pop();
      let key;
      try { key = decodeURIComponent(raw); } catch { missing.push(url); return; }
      if (!key || /[\\\\/]/.test(key) || key === '.' || key === '..' || path.basename(key) !== key) {
        missing.push(url);
        return;
      }
      const source = getBlobStore(kind).openForServe(key);
      if (!source || !fs.lstatSync(source.path).isFile()) { missing.push(url); return; }
      media.set('uploads/' + (kind === 'audio' ? 'audio/' : 'images/') + key, source);
    }
    for (const { id, audio_file } of db.prepare('SELECT id,audio_file FROM Show WHERE audio_file IS NOT NULL').iterate()) {
      let raw;
      try { raw = JSON.parse(audio_file); } catch { missing.push('Invalid audio metadata for show ' + id); continue; }
      const tracks = Array.isArray(raw) ? raw : Array.isArray(raw?.tracks) ? raw.tracks : [raw];
      for (const track of tracks) add('audio', track?.url);
    }
    for (const row of db.prepare('SELECT image FROM inventory WHERE image IS NOT NULL').iterate()) {
      add('image', row.image);
    }
    return { media, missing };
  } finally { db.close(); }
}

export async function writeLibraryArchive(file, { media, missing }, response) {
  const archive = pack();
  const finished = pipeline(archive, response);
  // A cancelled download can close the output before the current file drains.
  finished.catch(() => {});
  try {
    async function append(name, source) {
      await pipeline(fs.createReadStream(source.path), archive.entry({ name, size: source.size }));
    }
    await append('backyardhero.db', { path: file, size: fs.statSync(file).size });
    for (const [name, source] of media) await append(name, source);
    archive.entry({ name: 'missing-media.json' }, JSON.stringify(missing, null, 2));
    archive.finalize();
    await finished;
  } catch (error) {
    archive.destroy(error);
    throw error;
  }
}
