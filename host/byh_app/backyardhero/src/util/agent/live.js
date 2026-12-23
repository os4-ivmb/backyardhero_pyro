const lists = ["drafts", "reviews"];
const library = ["inventory", "profiles", "dmx", "shows"];

// Compare with the last snapshot even after reconnect. A different process
// has new counters, so reconcile all the views once in that case.
export function changedViews(previous, next) {
  if (!previous) return lists;
  return [...lists, ...library].filter(key => previous.instance !== next.instance || previous[key] !== next[key]);
}

// Batch a burst of proposals and serialize overlapping reads. A change
// arriving during a request must get a second read after that request ends.
export function liveUpdates(refresh, isLoaded) {
  const pending = new Set();
  const failed = new Set();
  let previous, timer, busy = false, closed = false;
  function schedule() {
    if (busy || timer || closed || !pending.size) return;
    timer = setTimeout(async () => {
      timer = null;
      // Don't cause Console to rebuild a loaded show as a side effect of
      // a library change. Decisions can still appear in the menu.
      const loaded = isLoaded();
      const work = [...pending].filter(key => !loaded || lists.includes(key));
      if (!work.length) return;
      for (const key of work) pending.delete(key);
      busy = true;
      try {
        const results = await Promise.allSettled(work.map(key => refresh[key]()));
        results.forEach((result, index) => {
          const key = work[index];
          if (result.status === "rejected" || result.value === false) failed.add(key);
          else failed.delete(key);
        });
      } finally {
        busy = false;
        schedule();
      }
    }, 100);
  }
  // Retry failed reads on reconnect or focus, without an idle polling loop.
  function request(...keys) {
    for (const key of failed) pending.add(key);
    for (const key of keys) pending.add(key);
    schedule();
  }
  return {
    receive(snapshot) {
      request(...changedViews(previous, snapshot));
      previous = snapshot;
    },
    request,
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
