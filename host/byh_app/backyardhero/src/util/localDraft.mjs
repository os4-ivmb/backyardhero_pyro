// Only local, single-operator SQLite rows have numeric IDs. The creation
// timestamp distinguishes projects across library restores on this origin.
function key(show) {
  return Number.isSafeInteger(show?.id) && show.created_at
    ? 'byh:draft:' + show.id + ':' + show.created_at : null;
}

export function rememberDraft(show, fingerprint) {
  const id = key(show);
  if (!id) return;
  try {
    const draft = JSON.parse(fingerprint);
    delete draft.authorization_code;
    draft.version = show.version;
    const value = JSON.stringify(draft);
    sessionStorage.setItem(id, value);
    return { id, value };
  } catch {
    // Private browsing or a full quota must never block a server save.
    return;
  }
}

export function forgetDraft(token) {
  try {
    if (token && sessionStorage.getItem(token.id) === token.value) sessionStorage.removeItem(token.id);
  } catch { /* storage disabled */ }
}

// The saved show was replaced on purpose, so an older draft must not return.
export function discardDraft(show) {
  const id = key(show);
  try { if (id) sessionStorage.removeItem(id); } catch { /* storage disabled */ }
}

export function recoverDraft(show) {
  const id = key(show);
  if (!id) return;
  try {
    const value = sessionStorage.getItem(id);
    if (!value) return;
    const draft = JSON.parse(value);
    if (!Array.isArray(draft.items)) return;
    // The save this draft was waiting for adds one. More means the show was
    // changed somewhere else, such as by an approved agent edit.
    const newer = parseInt(show.version, 10) - parseInt(draft.version, 10) > 1;
    if (!window.confirm('Restore unsaved edits for “' + show.name + '” from this tab? ' +
      (newer ? 'The show was changed after these edits, and restoring them replaces those changes. ' : '') +
      'Cancel discards the draft and opens the saved copy.')) {
      forgetDraft({ id, value });
      return;
    }
    return {
      ...show, name: draft.name, protocol: draft.protocol,
      showConfig: draft.showConfig, audioTracks: draft.audioTracks,
      audioOffsetMs: draft.audioOffsetMs, audioFile: draft.audioTracks?.[0] || null,
      display_payload: JSON.stringify(draft.items), showReceivers: draft.showReceivers,
      receiver_locations: JSON.stringify(draft.receiverLocations),
      receiverLabels: draft.receiverLabels, receiver_labels: JSON.stringify(draft.receiverLabels),
    };
  } catch { return; }
}
