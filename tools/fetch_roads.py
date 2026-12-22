"""Drivable roads around an airport from OpenStreetMap: the Overpass query and the parser. Used by
tools/build_airport.py.

Data (c) OpenStreetMap contributors, ODbL 1.0. Credit it wherever the output is shown.

Output of build(): {"bbox": [W, S, E, N], "roads": [{id, kind, oneway, path: [[lon, lat], ...]}]}, coordinates
rounded to 6 dp, each way simplified (Douglas-Peucker, SIMPLIFY_M).
"""
import math

KINDS = ("motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|"
         "tertiary_link|unclassified|residential|living_street|service")
# service ways nobody drives through: private driveways, car-park aisles, drive-throughs
SKIP_SERVICE = {"driveway", "parking_aisle", "drive-through", "emergency_access"}
SIMPLIFY_M = 3.0


def query(box: tuple) -> str:
    """Overpass QL for the roads in `box` (S, W, N, E)."""
    S, W, N, E = box
    return f"""
[out:json][timeout:180];
way["highway"~"^({KINDS})$"]["area"!="yes"]({S},{W},{N},{E});
out geom;
"""


def _xy(lon, lat, lat0=0.0):
    k = math.cos(math.radians(lat0))
    return (math.radians(lon) * 6371008.8 * k, math.radians(lat) * 6371008.8)


def simplify(pts: list, tol: float, lat0: float = 0.0) -> list:
    if len(pts) < 3:
        return pts
    xy = [_xy(*p, lat0) for p in pts]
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


def build(raw: dict, box: tuple) -> dict:
    S, W, N, E = box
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
        roads.append({"id": el["id"], "kind": tags["highway"], "oneway": oneway, "path": simplify(pts, SIMPLIFY_M, (S + N) / 2)})
    roads.sort(key=lambda r: r["id"])
    return {"bbox": [W, S, E, N], "source": "OpenStreetMap contributors, ODbL 1.0", "roads": roads}
