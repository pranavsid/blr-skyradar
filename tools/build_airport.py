"""Build one airport (or many) for the radar: its record and its map.

    python tools/build_airport.py VABB VIDP            # build these
    python tools/build_airport.py --country IN          # every scheduled large/medium airport in India
    python tools/build_airport.py --country IN --record-only
    python tools/build_airport.py VOBL --import-geometry static/airport.json --import-roads static/roads.json

For each ICAO code it writes, under backend/airports/:
  <ICAO>.json         the airport record (see backend/airport.py): from OurAirports, plus the time zone from
                      Open-Meteo. An existing record is kept unless --force (VOBL's is hand-checked).
  An airport that already has a map is skipped unless --force. A hand-made record (one with no "source",
  like VOBL's) is never rewritten, and its map is replaced only by --import-geometry.
  <ICAO>.map.json.gz  the map: {"icao", "grade", "built", "counts", "airport": OSM geometry, "roads": OSM roads}.

Grades: "full" (OSM runways, taxiways, terminals or buildings, and stands), "basic" (OSM runways or aprons),
"minimal" (nothing usable in OSM: runways drawn from OurAirports, a plain terminal block beside them).

Sources: OurAirports (public domain, https://ourairports.com/data/), OpenStreetMap via Overpass (ODbL 1.0),
Open-Meteo (time zone lookup). Downloads and Overpass answers are cached under --cache (default
data/build-cache/, which is git-ignored), so an interrupted run picks up where it stopped.
"""
from __future__ import annotations

import argparse
import csv
import gzip
import io
import json
import math
import pathlib
import subprocess
import sys
import time
from datetime import date

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

import fetch_airport  # noqa: E402
import fetch_roads  # noqa: E402
import overpass  # noqa: E402

OUT_DIR = ROOT / "backend" / "airports"
OURAIRPORTS = "https://davidmegginson.github.io/ourairports-data/{}.csv"
EARTH_R = 6371008.8
M_LAT = 111320.0

# Box sizes from the island radius R (BLR: R 3,900 m gave aeroways +-5 km, buildings +-3.7 km, roads +-5.5 km)
AERO_MARGIN_M = 1100
BUILDINGS_SCALE = 0.95
ROADS_MARGIN_M = 1600
ISLAND_MARGIN_M = 1800  # island radius = farthest runway end from the ARP + this
ISLAND_MIN_M, ISLAND_MAX_M = 2500, 9000
# BLR's camera, as a function of the main runway and the island: bearing 122.6 deg left of the runway heading
# (so the runways run corner to corner), zoom 13.15 for a 3,900 m island, centre 0.002 deg south of the ARP.
CAM_REF_R, CAM_REF_ZOOM, CAM_TURN_DEG, CAM_SOUTH_DEG = 3900.0, 13.15, 122.6, 0.002
FEED_RADIUS_NM, FEED_HALF_DEG = 38, 0.45
SKIP_SURFACES = {"WATER", "water", "WTR"}
# Size: city airports sit in dense towns. Keep buildings near the airfield and minor roads near the ARP only.
BUILDING_NEAR_M = 600  # a building is kept when within this of an apron, taxiway, runway or terminal
MINOR_ROADS = {"residential", "living_street", "unclassified", "service"}
MINOR_ROAD_M = 2500  # minor roads are kept when they come within this of the ARP


# ------------------------------------------------------------------ helpers
def mlon(lat: float) -> float:
    return M_LAT * math.cos(math.radians(lat))


def box_around(lon: float, lat: float, half_m: float) -> tuple:
    """(S, W, N, E) of a square half_m on each side of the point, rounded to 4 dp."""
    dlat, dlon = half_m / M_LAT, half_m / mlon(lat)
    return (round(lat - dlat, 4), round(lon - dlon, 4), round(lat + dlat, 4), round(lon + dlon, 4))


def enu(ref, lon, lat):
    return (lon - ref[0]) * mlon(ref[1]), (lat - ref[1]) * M_LAT


def heading(a, b):
    k = math.cos(math.radians((a[1] + b[1]) / 2))
    return (math.degrees(math.atan2((b[0] - a[0]) * k, b[1] - a[1])) + 360) % 360


def short_name(name: str) -> str:
    s = name.replace("International Airport", "Intl").replace("Airport", "").strip(" ,")
    return " ".join(s.split())


def fnum(v, default=None):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def curl_json(url: str) -> dict:
    r = subprocess.run(["curl", "-sS", "-m", "60", "-A", overpass.USER_AGENT, url], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f"{url}: {r.stderr.strip()}")
    return json.loads(r.stdout)


# ------------------------------------------------------------------ OurAirports
def load_ourairports(cache: pathlib.Path) -> tuple[dict, dict]:
    """{ident: airport row (with "country_name")}, {ident: [runway rows]}, downloading the CSVs once into `cache`."""
    cache.mkdir(parents=True, exist_ok=True)
    rows = {}
    for name in ("airports", "runways", "countries"):
        f = cache / f"{name}.csv"
        if not f.is_file() or time.time() - f.stat().st_mtime > 7 * 86400:
            print(f"downloading OurAirports {name}.csv", file=sys.stderr)
            subprocess.run(["curl", "-sS", "-m", "300", "-o", str(f), OURAIRPORTS.format(name)], check=True)
        rows[name] = list(csv.DictReader(io.open(f, encoding="utf-8")))
    countries = {r["code"]: r["name"] for r in rows["countries"]}
    airports = {r["ident"]: {**r, "country_name": countries.get(r["iso_country"], r["iso_country"])} for r in rows["airports"]}
    runways: dict[str, list] = {}
    for r in rows["runways"]:
        runways.setdefault(r["airport_ident"], []).append(r)
    return airports, runways


def scheduled(airports: dict, country: str) -> list[str]:
    return sorted(i for i, a in airports.items() if a["iso_country"] == country and a["scheduled_service"] == "yes"
                  and a["type"] in ("large_airport", "medium_airport") and len(i) == 4 and i.isalpha())


def runways_from_ourairports(rows: list) -> list[dict]:
    out = []
    for r in rows:
        if r.get("closed") == "1" or r.get("surface", "") in SKIP_SURFACES or r["le_ident"].upper().startswith("H"):
            continue
        le = (fnum(r["le_longitude_deg"]), fnum(r["le_latitude_deg"]))
        he = (fnum(r["he_longitude_deg"]), fnum(r["he_latitude_deg"]))
        if None in le or None in he or not r["le_ident"] or not r["he_ident"]:
            continue
        width = round(fnum(r["width_ft"], 148) * 0.3048) or 45
        out.append({"name": f"{r['le_ident']}/{r['he_ident']}", "width_m": width,
                    "length_m": fnum(r["length_ft"], 0) * 0.3048,
                    "ends": [{"id": r["le_ident"], "lon": round(le[0], 6), "lat": round(le[1], 6)},
                             {"id": r["he_ident"], "lon": round(he[0], 6), "lat": round(he[1], 6)}]})
    return out


def runways_from_osm(geo: dict) -> list[dict]:
    """Runway records from OSM centrelines, for airports OurAirports has no threshold coordinates for. The ends
    are named from the ref ("09/27"), or from the runway's heading when it has none."""
    out = []
    for r in geo.get("runways", []):
        ref, path = r.get("ref", "") or "", r.get("path", [])
        if len(path) < 2:
            continue
        p0, p1 = path[0], path[-1]
        if "/" not in ref:
            h = heading(p0, p1)
            n0 = round(h / 10) % 36 or 36
            n1 = (n0 + 18) % 36 or 36
            ref = f"{min(n0, n1):02d}/{max(n0, n1):02d}"
        a, b = (s.strip() for s in ref.split("/", 1))
        # the end called "09" is the one aircraft roll away from on a heading near 090
        h = heading(p0, p1)
        num = fnum("".join(c for c in a if c.isdigit()))
        if num is not None and abs((h - num * 10 + 180) % 360 - 180) > 90:
            p0, p1 = p1, p0
        out.append({"name": f"{a}/{b}", "width_m": round(r.get("width") or 45),
                    "length_m": math.hypot(*enu(p0, *p1)),
                    "ends": [{"id": a, "lon": p0[0], "lat": p0[1]}, {"id": b, "lon": p1[0], "lat": p1[1]}]})
    return out


def timezone(lat: float, lon: float, cache: pathlib.Path) -> dict:
    f = cache / "tz" / f"{lat:.3f}_{lon:.3f}.json"
    d = json.loads(f.read_text()) if f.is_file() else {}
    for wait in (0, 10, 30, 60, 120):
        if "timezone" in d:
            break
        time.sleep(wait)
        d = curl_json(f"https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}&timezone=auto"
                      "&current=temperature_2m")
    if "timezone" not in d:
        raise RuntimeError(f"no time zone from Open-Meteo: {d.get('reason', d)}")
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(d))
    name, off = d["timezone"], round(d["utc_offset_seconds"] / 60)
    label = d.get("timezone_abbreviation") or ""
    if name == "Asia/Kolkata":
        label = "IST"  # Open-Meteo says "GMT+5:30"
    return {"name": name, "offset_min": off, "label": label or name}


# ------------------------------------------------------------------ record
def make_record(icao: str, a: dict, runways: list[dict], tz: dict, terminal: list | None) -> dict:
    lon, lat = round(fnum(a["longitude_deg"]), 6), round(fnum(a["latitude_deg"]), 6)
    arp = [lon, lat]
    far = max(math.hypot(*enu(arp, e["lon"], e["lat"])) for r in runways for e in r["ends"])
    island = int(min(ISLAND_MAX_M, max(ISLAND_MIN_M, round((far + ISLAND_MARGIN_M) / 100) * 100)))
    main = max(runways, key=lambda r: r.get("length_m") or 0)
    e0, e1 = main["ends"]
    h = heading((e0["lon"], e0["lat"]), (e1["lon"], e1["lat"])) % 180
    bearing = round(((h - CAM_TURN_DEG + 180) % 360) - 180, 1)
    zoom = round(CAM_REF_ZOOM - math.log2(island / CAM_REF_R), 2)
    south = CAM_SOUTH_DEG * island / CAM_REF_R
    dlon = FEED_HALF_DEG / math.cos(math.radians(lat))
    elev_ft = fnum(a["elevation_ft"], 0.0)
    return {
        "icao": icao,
        "iata": a["iata_code"] or icao,
        "name": a["name"],
        "short_name": short_name(a["name"]),
        "city": a["municipality"] or a["name"],
        "country": a["country_name"],
        "arp": arp,
        "elevation_m": round(elev_ft * 0.3048, 1),
        "elevation_ft": round(elev_ft),
        "tz": tz,
        "runways": [{k: v for k, v in r.items() if k != "length_m"} for r in runways],
        "feed": {"radius_nm": FEED_RADIUS_NM,
                 "bbox": {"lamin": round(lat - FEED_HALF_DEG, 3), "lomin": round(lon - dlon, 3),
                          "lamax": round(lat + FEED_HALF_DEG, 3), "lomax": round(lon + dlon, 3)}},
        "scene": {"island_radius_m": island, "ring_km": [10, 20, 30, 40], "ils_length_m": 15000,
                  "camera": {"center": [lon, round(lat - south, 6)], "zoom": zoom, "pitch": 45, "bearing": bearing},
                  "terminal": terminal or arp},
        "weather": {"metar_station": icao, "lat": lat, "lon": lon},
        "demo": {"label": None, "route_ref": [lat, lon]},
        "source": "OurAirports (public domain); time zone: Open-Meteo",
    }


# ------------------------------------------------------------------ map
def grade(geo: dict) -> str:
    if geo["runways"] and geo["taxiways"] and geo["stands"] and (geo["terminals"] or geo["buildings"]):
        return "full"
    if geo["runways"] or geo["aprons"]:
        return "basic"
    return "minimal"


def fill_gaps(geo: dict, runways: list[dict], arp: list) -> None:
    """A minimal map still needs runways to light and snap to, and a terminal to look like an airport."""
    if not geo["runways"]:
        geo["runways"] = [{"ref": r["name"], "path": [[e["lon"], e["lat"]] for e in r["ends"]],
                           "width": float(r["width_m"]), "synthetic": True} for r in runways]
    if not geo["terminals"]:
        # a 160 x 60 m block, parallel to the main runway, 450 m to the side the ARP is on
        r = max(runways, key=lambda r: r.get("length_m") or 0)
        a, b = r["ends"]
        mid = [(a["lon"] + b["lon"]) / 2, (a["lat"] + b["lat"]) / 2]
        ux, uy = enu(mid, b["lon"], b["lat"])
        ln = math.hypot(ux, uy) or 1
        ux, uy = ux / ln, uy / ln
        nx, ny = -uy, ux
        ax, ay = enu(mid, *arp)
        if ax * nx + ay * ny < 0:
            nx, ny = -nx, -ny
        cx, cy = nx * 450, ny * 450
        pts = []
        for sx, sy in ((-80, -30), (80, -30), (80, 30), (-80, 30), (-80, -30)):
            x, y = cx + ux * sx + nx * sy, cy + uy * sx + ny * sy
            pts.append([round(mid[0] + x / mlon(mid[1]), 6), round(mid[1] + y / M_LAT, 6)])
        geo["terminals"] = [{"poly": pts, "h": 18.0, "synthetic": True}]


def trim(geo: dict, roads: dict, arp: list) -> None:
    """Drop town buildings and back streets the diorama never shows close up, to keep maps small."""
    cell = BUILDING_NEAR_M
    grid = set()
    def key(p):
        x, y = enu(arp, *p)
        return int(x // cell), int(y // cell)
    feats = [r for ring in geo["aprons"] + geo["taxiway_areas"] for r in ring] + \
        [p for t in geo["taxiways"] + geo["runways"] for p in t["path"]] + [p for t in geo["terminals"] for p in t["poly"]]
    for p in feats:
        grid.add(key(p))
    def near(p):
        kx, ky = key(p)
        if not any((kx + dx, ky + dy) in grid for dx in (-1, 0, 1) for dy in (-1, 0, 1)):
            return False
        return any(math.hypot(*enu(p, *q)) <= BUILDING_NEAR_M for q in feats_by_cell.get((kx, ky), ()))
    feats_by_cell: dict = {}
    for q in feats:
        k = key(q)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                feats_by_cell.setdefault((k[0] + dx, k[1] + dy), []).append(q)
    def centre(poly):
        pts = poly[:-1] or poly
        return [sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)]
    geo["buildings"] = [b for b in geo["buildings"] if near(centre(b["poly"]))]
    roads["roads"] = [r for r in roads["roads"] if r["kind"] not in MINOR_ROADS
                      or any(math.hypot(*enu(arp, *p)) <= MINOR_ROAD_M for p in r["path"])]


def terminal_point(geo: dict) -> list | None:
    if not geo["terminals"]:
        return None
    t = max(geo["terminals"], key=lambda t: len(t["poly"]))
    pts = t["poly"][:-1]
    return [round(sum(p[0] for p in pts) / len(pts), 6), round(sum(p[1] for p in pts) / len(pts), 6)]


def write_map(icao: str, g: str, geo: dict, roads: dict) -> pathlib.Path:
    counts = {k: len(v) for k, v in geo.items() if isinstance(v, list)}
    counts["roads"] = len(roads["roads"])
    body = {"icao": icao, "grade": g, "built": date.today().isoformat(), "counts": counts,
            "attribution": "© OpenStreetMap contributors (ODbL)", "airport": geo, "roads": roads}
    path = OUT_DIR / f"{icao}.map.json.gz"
    raw = json.dumps(body, separators=(",", ":")).encode()
    with open(path, "wb") as f, gzip.GzipFile(fileobj=f, mode="wb", mtime=0, compresslevel=9) as z:
        z.write(raw)
    return path


def build_one(icao: str, airports: dict, rw_rows: dict, cache: pathlib.Path, force: bool, record_only: bool,
              import_geo: pathlib.Path | None = None, import_roads: pathlib.Path | None = None) -> dict:
    a = airports.get(icao)
    rec_path = OUT_DIR / f"{icao}.json"
    existing = json.loads(rec_path.read_text()) if rec_path.is_file() else None
    if a is None and existing is None:
        raise RuntimeError(f"{icao} is not in OurAirports")
    if existing and not force:
        lon, lat = existing["arp"]
        runways = existing["runways"]
    else:
        lon, lat = fnum(a["longitude_deg"]), fnum(a["latitude_deg"])
        runways = runways_from_ourairports(rw_rows.get(icao, []))

    geo = roads = None
    if import_geo:
        geo = json.loads(import_geo.read_text())
        roads = json.loads(import_roads.read_text()) if import_roads else {"bbox": [], "roads": []}
    elif not record_only or not runways:
        far = max((math.hypot(*enu((lon, lat), e["lon"], e["lat"])) for r in runways for e in r["ends"]), default=3000)
        R = min(ISLAND_MAX_M, max(ISLAND_MIN_M, far + ISLAND_MARGIN_M))
        aero_box, bld_box = box_around(lon, lat, R + AERO_MARGIN_M), box_around(lon, lat, R * BUILDINGS_SCALE)
        road_box = box_around(lon, lat, R + ROADS_MARGIN_M)
        print(f"{icao}: Overpass aeroways and buildings", file=sys.stderr)
        geo = fetch_airport.build(overpass.query(fetch_airport.query(aero_box, bld_box),
                                                 cache / "overpass" / f"{icao}.aero.json")["elements"])
        if not record_only:
            print(f"{icao}: Overpass roads", file=sys.stderr)
            S, W, N, E = road_box
            roads = fetch_roads.build(overpass.query(fetch_roads.query(road_box), cache / "overpass" / f"{icao}.roads.json"),
                                      road_box)
    if not runways and geo:
        runways = runways_from_osm(geo)
    if not runways:
        raise RuntimeError(f"{icao}: no runway with both ends located (OurAirports or OSM)")

    if existing and not force:
        rec = existing
    else:
        tz = timezone(round(lat, 3), round(lon, 3), cache)
        g_terminal = terminal_point(geo) if geo else None
        rec = make_record(icao, a, runways, tz, g_terminal)
        rec_path.write_text(json.dumps(rec, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    out = {"icao": icao, "record": "kept" if existing and not force else "written"}
    if geo is not None and roads is not None:
        g = grade(geo)
        fill_gaps(geo, rec["runways"], rec["arp"])
        if not import_geo:
            trim(geo, roads, rec["arp"])
        p = write_map(icao, g, geo, roads)
        out.update(grade=g, kb=round(p.stat().st_size / 1024), stands=len(geo["stands"]),
                   terminals=len(geo["terminals"]), roads=len(roads["roads"]))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("icao", nargs="*")
    ap.add_argument("--country", help="every scheduled large/medium airport in this ISO country, e.g. IN")
    ap.add_argument("--cache", type=pathlib.Path, default=ROOT / "data" / "build-cache")
    ap.add_argument("--force", action="store_true", help="rewrite records that already exist")
    ap.add_argument("--record-only", action="store_true", help="records only, no map (one Overpass query each)")
    ap.add_argument("--reverse", action="store_true", help="work from the end of the list (a second worker)")
    ap.add_argument("--import-geometry", type=pathlib.Path, help="use this airport.json instead of asking Overpass")
    ap.add_argument("--import-roads", type=pathlib.Path, help="use this roads.json instead of asking Overpass")
    args = ap.parse_args(argv)
    airports, rw_rows = load_ourairports(args.cache / "ourairports")
    todo = [i.upper() for i in args.icao] + (scheduled(airports, args.country) if args.country else [])
    if not todo:
        ap.error("name an ICAO code or --country")
    if args.reverse:
        todo.reverse()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    report, failed = [], []
    for n, icao in enumerate(todo, 1):
        rec_file = OUT_DIR / f"{icao}.json"
        if rec_file.is_file() and "source" not in json.loads(rec_file.read_text()) and not args.import_geometry:
            print(f"[{n}/{len(todo)}] {icao}: hand-made record, kept with its map", flush=True)
            continue  # VOBL: record and map are hand-checked; only --import-geometry replaces its map
        if not (args.force or args.import_geometry) and (OUT_DIR / f"{icao}.map.json.gz").is_file():
            continue  # already built: --force rebuilds
        try:
            r = build_one(icao, airports, rw_rows, args.cache, args.force, args.record_only,
                          args.import_geometry, args.import_roads)
            report.append(r)
            print(f"[{n}/{len(todo)}] {json.dumps(r)}", flush=True)
        except Exception as e:  # noqa: BLE001 - one bad airport must not stop a country build
            failed.append((icao, str(e)))
            print(f"[{n}/{len(todo)}] {icao} FAILED: {e}", flush=True)
    grades = {}
    for r in report:
        grades[r.get("grade", "record")] = grades.get(r.get("grade", "record"), 0) + 1
    print(f"done: {len(report)} built {grades}, {len(failed)} failed", flush=True)
    for icao, e in failed:
        print(f"  {icao}: {e}")
    return 1 if failed and not report else 0


if __name__ == "__main__":
    raise SystemExit(main())
