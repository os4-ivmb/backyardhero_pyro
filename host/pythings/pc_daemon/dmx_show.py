"""Collects a show's DMX receivers, fixtures and looks from what is stored."""

import json
import sqlite3


def _parse(raw, fallback):
    if not raw:
        return fallback
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return fallback
    return value if isinstance(value, type(fallback)) else fallback


def _saved_fixtures(cursor, idents):
    """{ident: fixtures saved on the receiver}, each with its device type cut
    down to its mode, in the form a show carries. A database from before DMX
    has neither the column nor the table."""
    try:
        cursor.execute("SELECT id, fixtures FROM Receivers WHERE fixtures IS NOT NULL")
        rows = {row[0]: _parse(row[1], []) for row in cursor.fetchall() if row[0] in idents}
        cursor.execute("SELECT id, data FROM DmxDeviceTypes")
        types = {row[0]: _parse(row[1], {}) for row in cursor.fetchall()}
    except sqlite3.Error as e:
        print(f"DMX: no saved fixtures: {e}")
        return {}
    out = {}
    for ident, fixtures in rows.items():
        for fixture in fixtures:
            if not isinstance(fixture, dict):
                continue
            modes = types.get(fixture.get("type"), {}).get("modes") or []
            mode = next((m for m in modes if m.get("name") == fixture.get("mode")), None)
            if mode:
                out.setdefault(ident, []).append(
                    {**fixture, "type": {"id": fixture["type"], "mode": mode}})
    return out


def show_dmx(display_payload, show_receivers, cursor):
    """Returns ({ident: {"fixtures", "looks", "extra"}}, warnings). The dict
    is empty for a show without DMX receivers."""
    out = {}
    for entry in show_receivers if isinstance(show_receivers, list) else []:
        if isinstance(entry, dict) and entry.get("kind") == "dmx" and entry.get("id"):
            out[str(entry["id"])] = {"fixtures": entry.get("fixtures") or [], "looks": [], "extra": []}
    warnings = []
    for item in display_payload:
        if not isinstance(item, dict) or item.get("type") != "DMX":
            continue
        name = item.get("name") or f"look {item.get('id')}"
        receiver = out.get(str(item.get("zone")))
        if receiver is None:
            warnings.append(f"{name} is not on a DMX receiver of this show")
            continue
        try:
            start = float(item["startTime"]) * 1000
        except (KeyError, TypeError, ValueError):
            warnings.append(f"{name} has no start time")
            continue
        receiver["looks"].append((start, item.get("dmx")))
    if out:
        for ident, fixtures in _saved_fixtures(cursor, set(out)).items():
            known = {f.get("id") for f in out[ident]["fixtures"] if isinstance(f, dict)}
            out[ident]["extra"] = [f for f in fixtures if f.get("id") not in known]
    return out, warnings
