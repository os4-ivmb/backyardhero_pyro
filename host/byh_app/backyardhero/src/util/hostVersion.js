// Dotted-numeric version compare (e.g. "0.26.0"). Returns true only when both
// parse AND running is strictly older than latest, so unknown inputs never
// produce a misleading "update available". A release candidate (0.44.4.rc.1)
// is older than its finished version. Other pre-release suffixes are ignored.
function parseVersion(v) {
  if (v == null) return null;
  const [core, rc] = String(v).trim().replace(/^v/i, '').split(/[.-]rc\./);
  const parts = core.split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  return { parts, candidate: rc !== undefined };
}

export function hostOutOfDate(running, latest) {
  const r = parseVersion(running);
  const l = parseVersion(latest);
  // Candidates are never offered as updates.
  if (!r || !l || l.candidate) return false;
  const len = Math.max(r.parts.length, l.parts.length);
  for (let i = 0; i < len; i++) {
    const a = r.parts[i] ?? 0;
    const b = l.parts[i] ?? 0;
    if (a !== b) return a < b;
  }
  return r.candidate;
}
