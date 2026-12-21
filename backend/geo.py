"""Airport geometry and small geodesy helpers. The numbers come from the active airport record (backend/airport.py)."""
import math

from . import airport as _airport

AP = _airport.active()
ARP = AP.arp_t  # lon, lat (aerodrome reference point used for the map centre)
FIELD_ELEV_M = float(AP.elevation_m)
BBOX = AP.bbox

# Runways by name. Each: threshold of the first end `a` and of the second end `b` (lon, lat), and the end ids.
RUNWAYS = {
    r["name"]: {"a": (r["ends"][0]["lon"], r["ends"][0]["lat"]), "b": (r["ends"][1]["lon"], r["ends"][1]["lat"]),
                "ends": (r["ends"][0]["id"], r["ends"][1]["id"])}
    for r in AP.runways
}

EARTH_R = 6371008.8
G = 9.80665


def to_enu(lon: float, lat: float, ref=ARP) -> tuple[float, float]:
    """Metres east/north of ref (equirectangular, fine within ~100 km)."""
    k = math.cos(math.radians(ref[1]))
    return (math.radians(lon - ref[0]) * EARTH_R * k, math.radians(lat - ref[1]) * EARTH_R)


def from_enu(e: float, n: float, ref=ARP) -> tuple[float, float]:
    k = math.cos(math.radians(ref[1]))
    return (ref[0] + math.degrees(e / (EARTH_R * k)), ref[1] + math.degrees(n / EARTH_R))


def distance_m(lon1, lat1, lon2, lat2) -> float:
    e1, n1 = to_enu(lon1, lat1)
    e2, n2 = to_enu(lon2, lat2)
    return math.hypot(e2 - e1, n2 - n1)


def bearing_deg(lon1, lat1, lon2, lat2) -> float:
    e1, n1 = to_enu(lon1, lat1)
    e2, n2 = to_enu(lon2, lat2)
    return (math.degrees(math.atan2(e2 - e1, n2 - n1)) + 360) % 360


def angle_diff(a: float, b: float) -> float:
    """Signed smallest difference b - a in degrees, range (-180, 180]."""
    d = (b - a + 180) % 360 - 180
    return 180.0 if d == -180 else d


def runway_axis(rwy: str):
    """Return (threshold a in ENU, unit vector a->b, heading a->b, length) for the runway called `rwy`."""
    r = RUNWAYS[rwy]
    w = to_enu(*r["a"])
    e = to_enu(*r["b"])
    dx, dy = e[0] - w[0], e[1] - w[1]
    ln = math.hypot(dx, dy)
    return w, (dx / ln, dy / ln), (math.degrees(math.atan2(dx, dy)) + 360) % 360, ln
