"""Aircraft stands at the airport from its OpenStreetMap map (backend/airports/<ICAO>.map.json.gz), and which way a parked aircraft faces.

OSM maps the stands as points only. An aircraft is parked nose in, its tail to the taxilane it was pushed back onto,
so each stand's heading points from the nearest taxiway centreline through the stand.
Approach after Tiny BLR (github.com/notacp/tiny-blr, src/world.mjs).
"""
from __future__ import annotations

import json
import math
import pathlib
from dataclasses import dataclass, field

from . import airport
from .geo import HOME



@dataclass(frozen=True)
class Stand:
    ref: str
    e: float
    n: float
    heading: float  # deg true the nose points
    site: object = field(default=None, repr=False, compare=False)  # geo.Site e/n are measured at; None = HOME

    @property
    def lonlat(self) -> tuple[float, float]:
        return (self.site or HOME).from_enu(self.e, self.n)


def _nearest_on_segments(e, n, segs):
    best = (math.inf, e, n)
    for (ax, ay), (bx, by) in segs:
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        t = 0.0 if L2 == 0 else max(0.0, min(1.0, ((e - ax) * dx + (n - ay) * dy) / L2))
        px, py = ax + t * dx, ay + t * dy
        d = math.hypot(e - px, n - py)
        if d < best[0]:
            best = (d, px, py)
    return best


def load(path: pathlib.Path | None = None, site=None) -> list[Stand]:
    """Stands from an airport.json-shaped file at `path`, or from the airport's map (`site`, default HOME)."""
    site = site or HOME
    to_enu = site.to_enu
    try:
        j = json.loads(path.read_text()) if path else airport.map_data(site.icao)["airport"]
    except (OSError, ValueError, KeyError, airport.UnknownAirport):
        return []
    segs = []
    for tw in j.get("taxiways", []):
        pts = [to_enu(*p[:2]) for p in tw.get("path", [])]
        segs += list(zip(pts, pts[1:]))
    out, seen = [], set()
    for s in j.get("stands", []):
        e, n = to_enu(*s["pos"][:2])
        _, px, py = _nearest_on_segments(e, n, segs) if segs else (0, e, n - 1)
        hdg = math.degrees(math.atan2(e - px, n - py)) % 360
        ref = s.get("ref") or f"Stand {len(out) + 1}"
        if ref in seen:
            ref = f"{ref} ({len(out) + 1})"
        seen.add(ref)
        out.append(Stand(ref, e, n, round(hdg, 1), site))
    return out
