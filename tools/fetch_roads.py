"""Bake the drivable roads around Kempegowda (VOBL) from OpenStreetMap into static/roads.json.

Run once (output is committed):  uv run python tools/fetch_roads.py [--from-file raw_overpass.json]
Data (c) OpenStreetMap contributors, ODbL 1.0. Credit it wherever the file is shown.

Output: {"bbox": [W, S, E, N], "roads": [{id, kind, oneway, path: [[lon, lat], ...]}]}, coordinates rounded to
6 dp, each way simplified (Douglas-Peucker, SIMPLIFY_M). Box: the same as the BMTC buses (backend/buses.py).
"""
import json
import math
import pathlib
import subprocess
import sys
import time

S, W, N, E = 13.15, 77.66, 13.25, 77.76
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
            "https://overpass.private.coffee/api/interpreter"]
OUT = pathlib.Path(__file__).resolve().parent.parent / "static" / "roads.json"
KINDS = ("motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|"
         "tertiary_link|unclassified|residential|living_street|service")
# service ways nobody drives through: private driveways, car-park aisles, drive-throughs
SKIP_SERVICE = {"driveway", "parking_aisle", "drive-through", "emergency_access"}
SIMPLIFY_M = 3.0

QUERY = f"""
[out:json][timeout:90];
way["highway"~"^({KINDS})$"]["area"!="yes"]({S},{W},{N},{E});
out geom;
"""


def fetch() -> dict:
    # urllib gets 502s from Overpass where curl does not; overpass-api.de answers 406 without a User-Agent
    for attempt in range(4):
        for url in OVERPASS:
            body = _ask(url)
            if body:
                return body
        time.sleep(30 * (attempt + 1))  # the servers ask for backoff when at capacity
    raise SystemExit("all Overpass mirrors failed")


def _ask(url: str) -> dict | None:
    r = subprocess.run(["curl", "-sS", "-m", "120", "-A", "blr-3d-radar/1.3 (tools/fetch_roads.py)",
                        "--data-urlencode", f"data={QUERY}", url], capture_output=True, text=True)
    if r.returncode == 0 and r.stdout.lstrip().startswith("{"):
        return json.loads(r.stdout)
    print(f"{url}: failed ({r.returncode}) {(r.stderr or r.stdout)[:120]!r}", file=sys.stderr)
    return None


def _xy(lon, lat):
    k = math.cos(math.radians((S + N) / 2))
    return (math.radians(lon) * 6371008.8 * k, math.radians(lat) * 6371008.8)


def simplify(pts: list, tol: float) -> list:
    if len(pts) < 3:
        return pts
    xy = [_xy(*p) for p in pts]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay), (bx, by) = xy[a], xy[b]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy)
        best, idx = 0.0, None
        for i in range(a + 1, b):
            px, py = xy[i]
            d = abs(dy * (px - ax) - dx * (py - ay)) / L if L else math.hypot(px - ax, py - ay)
            if d > best:
                best, idx = d, i
        if idx is not None and best > tol:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(pts, keep) if k]


def build(raw: dict) -> dict:
    roads = []
    for el in raw.get("elements", []):
        tags = el.get("tags", {})
        if el.get("type") != "way" or not el.get("geometry"):
            continue
        if tags.get("highway") == "service" and tags.get("service") in SKIP_SERVICE:
            continue
        if tags.get("access") in ("no",) and tags.get("psv") not in ("yes", "designated") and tags.get("bus") != "yes":
            continue
        pts = [[round(g["lon"], 6), round(g["lat"], 6)] for g in el["geometry"]]
        pts = [p for i, p in enumerate(pts) if i == 0 or p != pts[i - 1]]
        if len(pts) < 2:
            continue
        ow = tags.get("oneway")
        oneway = ow in ("yes", "1", "true", "-1") or (ow is None and (tags.get("junction") == "roundabout"
                                                                      or tags["highway"] in ("motorway", "motorway_link")))
        if ow == "-1":
            pts.reverse()  # drawn the way traffic flows
        roads.append({"id": el["id"], "kind": tags["highway"], "oneway": oneway, "path": simplify(pts, SIMPLIFY_M)})
    roads.sort(key=lambda r: r["id"])
    return {"bbox": [W, S, E, N], "source": "OpenStreetMap contributors, ODbL 1.0", "roads": roads}


def main():
    if "--from-file" in sys.argv:
        raw = json.loads(pathlib.Path(sys.argv[sys.argv.index("--from-file") + 1]).read_text())
    else:
        raw = fetch()
    out = build(raw)
    OUT.write_text(json.dumps(out, separators=(",", ":")))
    kinds = {}
    for r in out["roads"]:
        kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
    print(f"{len(out['roads'])} roads, {sum(len(r['path']) for r in out['roads'])} points, "
          f"{OUT.stat().st_size / 1024:.0f} KB -> {OUT}")
    print(", ".join(f"{k} {v}" for k, v in sorted(kinds.items(), key=lambda kv: -kv[1])))


if __name__ == "__main__":
    main()
