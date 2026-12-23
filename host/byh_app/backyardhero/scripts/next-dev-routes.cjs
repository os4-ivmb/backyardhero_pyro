// Preloaded into `next dev` by host/supervisord.dev.conf.
//
// Next builds its dev route table 5ms after its file watcher's first event.
// On a slow Docker bind mount, nested folders in src/pages can still be unread
// then. Their routes (e.g. /api/shows/audio/[filename]) stay 404 until a page
// file changes. Hold that first event until every folder has been read once.
const Watchpack = require("next/dist/compiled/watchpack");

const RETRY_MS = 20;
const MAX_WAIT_MS = 15000;
const emitAggregated = Watchpack.prototype._onTimeout;

Watchpack.prototype._onTimeout = function () {
  const folders = [...(this.watcherManager?.directoryWatchers?.values() ?? [])];
  this.byhWaitStart ??= Date.now();
  if (folders.some((f) => f.initialScan && !f.closed) && Date.now() - this.byhWaitStart < MAX_WAIT_MS) {
    this.aggregateTimer = setTimeout(this._onTimeout, RETRY_MS);
    return;
  }
  this.byhWaitStart = undefined;
  emitAggregated.call(this);
};
