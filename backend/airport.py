"""Airport records: everything the radar needs to know about one airport, in one JSON file per ICAO code.

Records live in backend/airports/<ICAO>.json, each airport's map (OSM geometry and roads, built by
tools/build_airport.py) beside it in <ICAO>.map.json.gz. `get(icao)` loads and validates a record, `public(icao)`
is what /api/airport serves, `map_gz(icao)` is the map as stored, and `active()` is the airport this process
watches: env AIRPORT_ICAO, else the record marked "home": true. Nothing else in the backend or the frontend should hold an airport's numbers.
"""
from __future__ import annotations

import gzip
import json
import math
import os
import pathlib
from dataclasses import dataclass
from functools import lru_cache

AIRPORTS_DIR = pathlib.Path(__file__).resolve().parent / "airports"
EARTH_R = 6371008.8
ISLAND_MARGIN_M = 1800  # used only when a record gives no island_radius_m: runway reach plus this
FLOW_GROUP_DEG = 20.0  # runway ends whose headings differ by less than this are used together
FLOW_ALIGN_DEG = 25.0  # a track this close to a runway heading votes for that end

_COMPASS = ["northbound", "north-eastbound", "eastbound", "south-eastbound", "southbound", "south-westbound",
            "westbound", "north-westbound"]


class UnknownAirport(KeyError):
    pass


def _enu(ref, lon, lat):
    k = math.cos(math.radians(ref[1]))
    return math.radians(lon - ref[0]) * EARTH_R * k, math.radians(lat - ref[1]) * EARTH_R


def _heading(a, b, ref):
    e1, n1 = _enu(ref, *a)
    e2, n2 = _enu(ref, *b)
    return (math.degrees(math.atan2(e2 - e1, n2 - n1)) + 360) % 360


def _diff(a: float, b: float) -> float:
    return (b - a + 180) % 360 - 180


@dataclass(frozen=True)
class Airport:
    raw: dict

    def __getattr__(self, k):  # record fields as attributes: ap.icao, ap.arp ...
        try:
            return self.raw[k]
        except KeyError:
            raise AttributeError(k) from None

    @property
    def arp_t(self) -> tuple[float, float]:
        return tuple(self.raw["arp"])

    @property
    def bbox(self) -> dict:
        return self.raw["feed"]["bbox"]

    def runway_ends(self) -> list[dict]:
        """Every runway end: id, lon, lat, heading (degrees true, towards the other end), runway name."""
        out = []
        for r in self.raw["runways"]:
            a, b = r["ends"]
            pa, pb = (a["lon"], a["lat"]), (b["lon"], b["lat"])
            out.append({"id": a["id"], "lon": a["lon"], "lat": a["lat"], "runway": r["name"],
                        "heading": _heading(pa, pb, self.arp_t)})
            out.append({"id": b["id"], "lon": b["lon"], "lat": b["lat"], "runway": r["name"],
                        "heading": _heading(pb, pa, self.arp_t)})
        return out

    def flow_groups(self) -> list[dict]:
        """Runway ends used together (same direction), in record order.

        Each group: {"key": "09", "heading": mean heading, "ends": [ids], "word": "eastbound"}.
        Ends are listed from the north side of the airfield (west side for a north-south runway) to the south.
        """
        groups: list[list[dict]] = []
        for e in self.runway_ends():
            for g in groups:
                if abs(_diff(g[0]["heading"], e["heading"])) < FLOW_GROUP_DEG:
                    g.append(e)
                    break
            else:
                groups.append([e])
        res = []
        for g in groups:
            sx = sum(math.sin(math.radians(e["heading"])) for e in g)
            sy = sum(math.cos(math.radians(e["heading"])) for e in g)
            h = (math.degrees(math.atan2(sx, sy)) + 360) % 360
            # unit normal across the runways, pointing north (west when they run north-south)
            nx, ny = -math.cos(math.radians(h)), math.sin(math.radians(h))  # east, north components
            if ny < -1e-9 or (abs(ny) <= 1e-9 and nx > 0):
                nx, ny = -nx, -ny

            def side(e, nx=nx, ny=ny):
                x, y = _enu(self.arp_t, e["lon"], e["lat"])
                return -(x * nx + y * ny)

            ids = [e["id"] for e in sorted(g, key=side)]
            res.append({"key": "".join(c for c in ids[0] if c.isdigit()), "heading": h, "ends": ids,
                        "word": _COMPASS[int(((h % 360) + 22.5) // 45) % 8]})
        return res

    def island_radius_m(self) -> float:
        r = self.raw.get("scene", {}).get("island_radius_m")
        if r:
            return float(r)
        far = max(math.hypot(*_enu(self.arp_t, e["lon"], e["lat"])) for e in self.runway_ends())
        return far + ISLAND_MARGIN_M


def _validate(d: dict, icao: str) -> None:
    missing = [k for k in ("icao", "arp", "elevation_m", "runways", "feed", "weather", "tz", "scene") if k not in d]
    if missing:
        raise ValueError(f"airport {icao}: missing {missing}")
    if d["icao"] != icao:
        raise ValueError(f"airport file {icao}.json says icao {d['icao']}")
    if not d["runways"] or any(len(r.get("ends", [])) != 2 for r in d["runways"]):
        raise ValueError(f"airport {icao}: every runway needs exactly two ends")


def ids() -> list[str]:
    return sorted(p.stem for p in AIRPORTS_DIR.glob("*.json"))


@lru_cache(maxsize=None)
def get(icao: str) -> Airport:
    icao = icao.upper()
    if not (icao.isalnum() and len(icao) == 4):
        raise UnknownAirport(icao)
    path = AIRPORTS_DIR / f"{icao}.json"
    if not path.is_file():
        raise UnknownAirport(icao)
    d = json.loads(path.read_text(encoding="utf-8"))
    _validate(d, icao)
    return Airport(d)


@lru_cache(maxsize=1)
def _home() -> str:
    homes = [i for i in ids() if json.loads((AIRPORTS_DIR / f"{i}.json").read_text(encoding="utf-8")).get("home")]
    if len(homes) != 1:
        raise ValueError(f"exactly one airport record needs \"home\": true, found {homes or 'none'}")
    return homes[0]


def active() -> Airport:
    return get(os.getenv("AIRPORT_ICAO") or _home())


def map_path(icao: str) -> pathlib.Path:
    return AIRPORTS_DIR / f"{get(icao).icao}.map.json.gz"


@lru_cache(maxsize=8)
def map_gz(icao: str) -> bytes:
    """The airport's map, gzipped as stored. UnknownAirport when it has no map."""
    p = map_path(icao)
    if not p.is_file():
        raise UnknownAirport(icao)
    return p.read_bytes()


def map_data(icao: str) -> dict:
    return json.loads(gzip.decompress(map_gz(icao)))


@lru_cache(maxsize=1)
def index() -> list[dict]:
    """Every airport with a record and a map, for the search box: codes, names, place. Home airport first."""
    home = active().icao
    out = []
    for i in ids():
        a = get(i)
        if not map_path(i).is_file():
            continue
        out.append({"icao": a.icao, "iata": a.raw.get("iata") or a.icao, "name": a.raw.get("name", ""),
                    "short_name": a.raw.get("short_name", ""), "city": a.raw.get("city", ""),
                    "country": a.raw.get("country", ""), "home": a.icao == home})
    out.sort(key=lambda r: (not r["home"], r["city"], r["icao"]))
    return out


def public(icao: str | None = None) -> dict:
    """The /api/airport answer: the record plus what the backend works out from it."""
    ap = get(icao) if icao else active()
    d = json.loads(json.dumps(ap.raw))
    heads = {e["id"]: e["heading"] for e in ap.runway_ends()}
    for r in d["runways"]:
        for e in r["ends"]:
            e["heading"] = round(heads[e["id"]], 1)
    d["scene"]["island_radius_m"] = ap.island_radius_m()
    d["flow_groups"] = [{**g, "heading": round(g["heading"], 1)} for g in ap.flow_groups()]
    # every airport is live while watched; the home one also has the demo simulator and BMTC buses
    d["home"] = ap.icao == active().icao
    d["map_url"] = f"/api/airport/map?ap={ap.icao}" if map_path(ap.icao).is_file() else None
    return d
