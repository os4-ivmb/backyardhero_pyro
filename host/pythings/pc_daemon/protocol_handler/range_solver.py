"""Turn pairwise radio ranging distances into a 2D map (docs/SX_RANGING_MAP_PLAN.md 6.2, task RM5).

Pure function, numpy only, no I/O, deterministic (no random starts).

    result = solve(nodes, edges, offset_m=..., trim={...}, base=..., reference=...,
                   mirror=False, previous=None)

``nodes`` is a list of idents (or dicts with an ``ident`` key). ``edges`` is a
list of ``{a, b, cm, p25, p75, ok, n}`` as the ``range`` event reports them
(``cm``, ``p25`` and ``p75`` raw centimetres; ``ok`` valid samples out of ``n``).
An edge with no ``cm`` or ``ok == 0`` is missing. A pair measured in both
directions is merged.

Steps:

1. Calibrate: ``d = max(0, cm/100 - offset_m - trim[a] - trim[b])``.
2. Weight: valid fraction / (floor^2 + spread_sigma^2), spread from the IQR.
3. Start: missing distances filled with shortest paths, classical MDS to 2D,
   plus a few random starts from a fixed seed (a sparse graph can fold); the
   start whose refined map has the lowest robust loss wins.
4. Refine: weighted SMACOF on the measured edges only.
5. Distrust long readings: blocked paths read long, never short. The map is
   re-fitted with an asymmetric robust weight (only readings longer than the
   fit lose weight), then the edge whose measurement exceeds that fit by the
   most (beyond its tolerance) is dropped and the map refined again, one edge
   at a time. Dropped edges are
   returned as ``flagged``. An edge is never dropped if that would leave one of
   its nodes under the rigidity minimum.
6. Rigidity: a node with fewer than ``min(3, N - 1)`` usable edges (N = nodes
   still in play), or whose neighbours all lie on a line it is off while some
   other node is also off that line (so it could flip across it), is
   ``unlocated`` and gets no position. The ``N - 1`` term lets a 2- or 3-board
   fleet still draw (its only ambiguity is the global mirror).
7. Orient: ``base`` at the origin; ``reference`` on +Y. Handedness is made
   canonical (the first further node in ``nodes`` order that is clearly off the
   base-reference line gets x > 0) and then ``mirror`` flips x. With no
   reference, a ``previous`` map (``{ident: [x, y]}`` or a previous result) is
   matched by Procrustes with reflection allowed, pivoting on the base, so the
   picture does not spin between runs; the previous map already carries its
   handedness so ``mirror`` is not applied again. With neither, the first
   located node after the base in ``nodes`` order is used as the reference.

Output::

    {
      "positions": {ident: [x_m, y_m]},          # located nodes only
      "stress": float,                           # normalised weighted stress (0 = perfect)
      "rms_m": float,                            # rms residual over edges used
      "node_error_m": {ident: rms_m},            # rms residual over the node's used edges
      "edges_used": [{a, b, d_m, fit_m, residual_m}],
      "flagged":    [{a, b, d_m, fit_m, residual_m}],   # read long vs the fit, not used
      "unlocated": [ident, ...],                 # in nodes order
    }
"""

import numpy as np

# Spread floor: even a tight burst is not better than about a metre.
FLOOR_M = 1.0
# Long-edge test: residual must exceed all of these to be flagged.
LONG_MIN_M = 3.0
LONG_REL = 0.15
LONG_SIGMAS = 2.5
# Collinearity: neighbours within this perpendicular rms (m, or fraction of
# their extent) count as a line; a node must be this far off it to be ambiguous.
LINE_TOL_M = 1.5
LINE_TOL_REL = 0.05

# Robust pass: Cauchy scale, in units of the edge's sigma.
ROBUST_C = 2.0
_IRLS_ROUNDS = 12

_RANDOM_STARTS = 6
_START_SEED = 20261208

_SMACOF_ITERS = 500
_SMACOF_TOL = 1e-9


def _ident(node):
    if isinstance(node, dict):
        return str(node["ident"])
    return str(node)


def _num(value, default=None):
    if value is None:
        return default
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    if not np.isfinite(out):
        return default
    return out


def _calibrated_edges(index, edges, offset_m, trim):
    """Return dict (i, j) i<j -> (d_m, weight, sigma_m) with duplicates merged."""
    acc = {}
    for edge in edges or ():
        a = str(edge.get("a"))
        b = str(edge.get("b"))
        if a not in index or b not in index or a == b:
            continue
        cm = _num(edge.get("cm"))
        if cm is None:
            continue
        n = _num(edge.get("n"))
        ok = _num(edge.get("ok"))
        if ok is not None and ok <= 0:
            continue
        frac = 1.0
        if ok is not None and n is not None and n > 0:
            frac = min(1.0, max(0.0, ok / n))
        if frac <= 0:
            continue
        p25 = _num(edge.get("p25"))
        p75 = _num(edge.get("p75"))
        spread = 0.0
        if p25 is not None and p75 is not None and p75 >= p25:
            spread = (p75 - p25) / 100.0 / 1.349
        d = cm / 100.0 - offset_m - trim.get(a, 0.0) - trim.get(b, 0.0)
        d = max(0.0, d)
        var = FLOOR_M ** 2 + spread ** 2
        w = frac / var
        i, j = sorted((index[a], index[b]))
        acc.setdefault((i, j), []).append((d, w, var))
    out = {}
    for key, rows in acc.items():
        ws = np.array([r[1] for r in rows])
        ds = np.array([r[0] for r in rows])
        vs = np.array([r[2] for r in rows])
        d = float(np.sum(ws * ds) / np.sum(ws))
        sigma = float(np.sqrt(np.sum(ws * vs) / np.sum(ws)))
        out[key] = (d, float(np.sum(ws)), sigma)
    return out


def _shortest_paths(D, W):
    n = D.shape[0]
    G = np.where(W > 0, D, np.inf)
    np.fill_diagonal(G, 0.0)
    for k in range(n):
        G = np.minimum(G, G[:, k:k + 1] + G[k:k + 1, :])
    return G


def _classical_mds(G):
    n = G.shape[0]
    if n == 1:
        return np.zeros((1, 2))
    finite = np.isfinite(G)
    if not finite.all():
        G = np.where(finite, G, np.max(G[finite]) * 1.5 if finite.any() else 1.0)
    J = np.eye(n) - np.ones((n, n)) / n
    B = -0.5 * J @ (G ** 2) @ J
    vals, vecs = np.linalg.eigh(B)
    order = np.argsort(vals)[::-1][:2]
    X = vecs[:, order] * np.sqrt(np.maximum(vals[order], 0.0))
    if X.shape[1] < 2:
        X = np.hstack([X, np.zeros((n, 2 - X.shape[1]))])
    # Break exact symmetry (e.g. a perfect line) so SMACOF can move off-axis.
    span = float(np.max(np.abs(X))) or 1.0
    X = X + 1e-3 * span * np.column_stack([np.zeros(n), np.linspace(-1, 1, n) ** 2])
    return X


def _dist(X):
    diff = X[:, None, :] - X[None, :, :]
    return np.sqrt(np.sum(diff ** 2, axis=-1))


def _smacof(X, D, W):
    """Weighted SMACOF (Guttman transform), warm-started at X."""
    n = X.shape[0]
    if n < 2:
        return X
    V = -W.copy()
    np.fill_diagonal(V, 0.0)
    np.fill_diagonal(V, -V.sum(axis=1))
    Vp = np.linalg.pinv(V)
    WD = W * D
    prev = None
    for _ in range(_SMACOF_ITERS):
        dist = _dist(X)
        cur = 0.5 * float(np.sum(W * (dist - D) ** 2))
        if prev is not None and prev - cur <= _SMACOF_TOL * max(prev, 1e-12):
            break
        prev = cur
        with np.errstate(divide="ignore", invalid="ignore"):
            B = -np.where(dist > 1e-12, WD / dist, 0.0)
        np.fill_diagonal(B, 0.0)
        np.fill_diagonal(B, -B.sum(axis=1))
        X = Vp @ (B @ X)
    return X


def _robust_loss(X, D, W, S):
    """Squared error for short readings, Cauchy for long ones (blocked paths)."""
    r = D - _dist(X)
    c = ROBUST_C * S
    rho = np.where(r > 0, c ** 2 * np.log1p((r / c) ** 2), r ** 2)
    return float(np.sum(np.triu(W * rho, 1)))


def _degrees(W, alive):
    return ((W > 0) & alive[None, :] & alive[:, None]).sum(axis=1)


def _min_degree(alive):
    return min(3, max(1, int(alive.sum()) - 1))


def _prune_degree(W, alive):
    alive = alive.copy()
    while True:
        need = _min_degree(alive)
        deg = _degrees(W, alive)
        drop = alive & (deg < need)
        if not drop.any():
            return alive
        # Remove the weakest first; removing one changes the others' counts.
        idx = np.where(drop)[0]
        alive[idx[np.argmin(deg[idx])]] = False


def _ambiguous_nodes(X, W, alive):
    """Nodes whose neighbours are collinear while they (and another node) are off that line."""
    out = []
    live = np.where(alive)[0]
    for i in live:
        nbr = [j for j in live if j != i and W[i, j] > 0]
        if len(nbr) < 2:
            continue
        P = X[nbr]
        c = P.mean(axis=0)
        _, s, vt = np.linalg.svd(P - c, full_matrices=False)
        along = s[0] / np.sqrt(len(nbr))
        perp = (s[1] / np.sqrt(len(nbr))) if len(s) > 1 else 0.0
        tol = max(LINE_TOL_M, LINE_TOL_REL * along)
        if perp > tol:
            continue
        normal = vt[-1] if vt.shape[0] > 1 else np.array([-vt[0, 1], vt[0, 0]])
        off = lambda k: abs(float((X[k] - c) @ normal))  # noqa: E731
        if off(i) <= 2 * tol:
            continue
        others = [k for k in live if k != i and k not in nbr]
        if any(off(k) > 2 * tol for k in others):
            out.append(i)
    return out


def _rotate_onto_y(X, ref_vec):
    ang = np.arctan2(ref_vec[0], ref_vec[1])  # rotate by +ang brings ref to +Y
    c, s = np.cos(ang), np.sin(ang)
    R = np.array([[c, -s], [s, c]])
    return X @ R.T


def _orient(ids, X, alive, base, reference, mirror, previous):
    live = [i for i in range(len(ids)) if alive[i]]
    pos = {ids[i]: X[i].copy() for i in live}
    if not pos:
        return pos
    if base in pos:
        origin = pos[base].copy()
    else:
        origin = np.mean([pos[k] for k in pos], axis=0)
    for k in pos:
        pos[k] = pos[k] - origin

    prev = None
    if previous:
        prev = previous.get("positions", previous) if isinstance(previous, dict) else None
    if reference not in pos and prev:
        common = [k for k in ids if k in pos and k in prev]
        if len(common) >= 2:
            A = np.array([pos[k] for k in common])
            P = np.array([[float(v) for v in prev[k]][:2] for k in common])
            if base in pos and base in prev:
                pa = np.zeros(2)
                pp = P[common.index(base)] if base in common else np.array(prev[base][:2], float)
            else:
                pa = A.mean(axis=0)
                pp = P.mean(axis=0)
            U, _, Vt = np.linalg.svd((A - pa).T @ (P - pp))
            R = U @ Vt
            shift = np.zeros(2) if base in pos else pp
            return {k: (v - pa) @ R + shift for k, v in pos.items()}

    ref = reference if (reference in pos and reference != base) else None
    if ref is None:
        ref = next((k for k in ids if k in pos and k != base), None)
    if ref is not None and np.hypot(*pos[ref]) > 1e-9:
        keys = list(pos)
        M = _rotate_onto_y(np.array([pos[k] for k in keys]), pos[ref])
        pos = {k: M[n] for n, k in enumerate(keys)}
        # Canonical handedness.
        tol = max(LINE_TOL_M, LINE_TOL_REL * float(pos[ref][1]))
        for k in ids:
            if k in pos and k not in (base, ref) and abs(pos[k][0]) > tol:
                if pos[k][0] < 0:
                    pos = {kk: v * np.array([-1.0, 1.0]) for kk, v in pos.items()}
                break
    if mirror:
        pos = {k: v * np.array([-1.0, 1.0]) for k, v in pos.items()}
    return pos


def _edge_row(ids, i, j, D, X):
    fit = float(np.hypot(*(X[i] - X[j])))
    return {
        "a": ids[i], "b": ids[j],
        "d_m": round(float(D[i, j]), 3),
        "fit_m": round(fit, 3),
        "residual_m": round(float(D[i, j]) - fit, 3),
    }


def solve(nodes, edges, offset_m=0.0, trim=None, base=None, reference=None,
          mirror=False, previous=None):
    """Solve a 2D map. See the module docstring for inputs and output."""
    ids = []
    for node in nodes or ():
        ident = _ident(node)
        if ident not in ids:
            ids.append(ident)
    n = len(ids)
    index = {k: i for i, k in enumerate(ids)}
    trim = {str(k): float(v or 0.0) for k, v in (trim or {}).items()}
    offset_m = float(offset_m or 0.0)
    base = str(base) if base is not None else None
    reference = str(reference) if reference is not None else None

    D = np.zeros((n, n))
    W = np.zeros((n, n))
    S = np.ones((n, n)) * FLOOR_M
    for (i, j), (d, w, sigma) in _calibrated_edges(index, edges, offset_m, trim).items():
        D[i, j] = D[j, i] = d
        W[i, j] = W[j, i] = w
        S[i, j] = S[j, i] = sigma
    if n and W.max() > 0:
        W = W / W.max()

    alive = np.ones(n, dtype=bool)
    if n:
        alive = _prune_degree(W, alive)
        # Keep only the component holding the base (or the largest one).
        G = _shortest_paths(D, W * alive[:, None] * alive[None, :])
        comps = []
        seen = np.zeros(n, dtype=bool)
        for i in range(n):
            if alive[i] and not seen[i]:
                members = np.isfinite(G[i]) & alive
                seen |= members
                comps.append(members)
        if comps:
            keep = None
            if base in index:
                keep = next((c for c in comps if c[index[base]]), None)
            if keep is None:
                keep = max(comps, key=lambda c: c.sum())
            alive &= keep
            alive = _prune_degree(W, alive)

    flagged = []
    X = np.zeros((n, 2))
    Wl = W.copy()

    def refit(X_start, alive_mask, weights=None):
        Wu = Wl if weights is None else weights
        live = np.where(alive_mask)[0]
        Xs = X_start.copy()
        if len(live) >= 2:
            sub = np.ix_(live, live)
            Xs[live] = _smacof(X_start[live], D[sub], Wu[sub])
        return Xs

    def robust_fit(X_start, alive_mask):
        # Asymmetric IRLS: only readings longer than the fit lose weight
        # (Cauchy), so a blocked path cannot drag the map towards itself.
        X_cur = X_start
        for _ in range(_IRLS_ROUNDS):
            r = D - _dist(X_cur)
            f = np.where(r > 0, 1.0 / (1.0 + (r / (ROBUST_C * S)) ** 2), 1.0)
            X_new = refit(X_cur, alive_mask, Wl * f)
            moved = float(np.max(np.abs(X_new - X_cur)))
            X_cur = X_new
            if moved < 1e-3:
                break
        return X_cur

    if alive.sum() >= 2:
        live = np.where(alive)[0]
        sub = np.ix_(live, live)
        # Step 3: starts. Shortest-path MDS can fold a sparse or noisy graph, so
        # also try a fixed set of seeded random starts and keep the fit with the
        # lowest robust loss. Deterministic: same input, same starts.
        starts = [_classical_mds(_shortest_paths(D[sub], Wl[sub]))]
        scale = float(np.median(D[sub][Wl[sub] > 0])) if (Wl[sub] > 0).any() else 1.0
        rng = np.random.default_rng(_START_SEED)
        for _ in range(_RANDOM_STARTS if len(live) >= 4 else 0):
            starts.append(rng.uniform(-scale, scale, size=(len(live), 2)))
        best = None
        for X0 in starts:
            Xc = np.zeros((n, 2))
            Xc[live] = X0
            Xc = robust_fit(refit(Xc, alive), alive)
            loss = _robust_loss(Xc[live], D[sub], Wl[sub], S[sub])
            if best is None or loss < best[0] - 1e-9:
                best = (loss, Xc)
        X = best[1]

        # Step 5: drop long readings one at a time, judged against the robust fit.
        rounds = max(3, int(np.count_nonzero(np.triu(Wl > 0, 1))) // 4)
        for _ in range(rounds):
            fit = _dist(X)
            resid = D - fit
            tol = np.maximum.reduce([
                np.full_like(D, LONG_MIN_M), LONG_REL * fit, LONG_SIGMAS * S])
            excess = np.where((Wl > 0) & alive[:, None] & alive[None, :],
                              (resid - tol) / S, -np.inf)
            excess = np.triu(excess, 1) + np.tril(np.full_like(D, -np.inf))
            need = _min_degree(alive)
            deg = _degrees(Wl, alive)
            # Never drop an edge that would leave a node under the minimum.
            order = np.argsort(excess, axis=None)[::-1]
            pick = None
            for flat in order:
                i, j = np.unravel_index(flat, excess.shape)
                if not excess[i, j] > 0:
                    break
                if deg[i] > need and deg[j] > need:
                    pick = (i, j)
                    break
            if pick is None:
                break
            i, j = pick
            flagged.append((i, j))
            Wl[i, j] = Wl[j, i] = 0.0
            X = robust_fit(X, alive)
        # Report the plain weighted fit of what is left.
        X = refit(X, alive)

        # Step 6: rigidity, then refit without the removed nodes.
        for _ in range(n):
            changed = False
            pruned = _prune_degree(Wl, alive)
            if (pruned != alive).any():
                alive = pruned
                changed = True
            amb = _ambiguous_nodes(X, Wl, alive)
            if amb:
                alive[amb[0]] = False
                changed = True
            if not changed:
                break
            X = refit(X, alive)
    elif alive.sum() == 1 and n == 1:
        pass  # A lone node is its own map.
    else:
        alive[:] = False

    live = np.where(alive)[0]
    pos = _orient(ids, X, alive, base, reference, bool(mirror), previous)
    Xo = np.zeros((n, 2))
    for k, v in pos.items():
        Xo[index[k]] = v

    used = []
    node_sq = {ids[i]: [] for i in live}
    num = den = 0.0
    for a in range(len(live)):
        for b in range(a + 1, len(live)):
            i, j = live[a], live[b]
            if Wl[i, j] <= 0:
                continue
            row = _edge_row(ids, i, j, D, Xo)
            used.append(row)
            r = D[i, j] - float(np.hypot(*(Xo[i] - Xo[j])))
            node_sq[ids[i]].append(r * r)
            node_sq[ids[j]].append(r * r)
            num += Wl[i, j] * r * r
            den += Wl[i, j] * D[i, j] ** 2
    rms = float(np.sqrt(np.mean([r["residual_m"] ** 2 for r in used]))) if used else 0.0

    return {
        "positions": {k: [round(float(v[0]), 3), round(float(v[1]), 3)]
                      for k, v in ((ids[i], Xo[i]) for i in live)},
        "stress": round(float(np.sqrt(num / den)) if den > 0 else 0.0, 6),
        "rms_m": round(rms, 3),
        "node_error_m": {k: round(float(np.sqrt(np.mean(v))) if v else 0.0, 3)
                         for k, v in node_sq.items()},
        "edges_used": used,
        "flagged": [_edge_row(ids, i, j, D, Xo) for i, j in flagged],
        "unlocated": [ids[i] for i in range(n) if not alive[i]],
    }
