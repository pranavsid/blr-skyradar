"""Airport geometry and small geodesy helpers for VOBL."""
import math

ARP = (77.706, 13.198)  # lon, lat (aerodrome reference point used for the map centre)
FIELD_ELEV_M = 915.0  # 3,002 ft
BBOX = {"lamin": 12.75, "lomin": 77.25, "lamax": 13.65, "lomax": 78.15}

# Runway thresholds (lon, lat). Each runway: west threshold (09x) -> east threshold (27x)
RUNWAYS = {
    "09L/27R": {"west": (77.6861, 13.2072), "east": (77.7230, 13.2068), "ends": ("09L", "27R")},
    "09R/27L": {"west": (77.6900, 13.1897), "east": (77.7269, 13.1894), "ends": ("09R", "27L")},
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
    """Return (west threshold ENU, unit vector west->east, heading of 09 direction)."""
    r = RUNWAYS[rwy]
    w = to_enu(*r["west"])
    e = to_enu(*r["east"])
    dx, dy = e[0] - w[0], e[1] - w[1]
    ln = math.hypot(dx, dy)
    return w, (dx / ln, dy / ln), (math.degrees(math.atan2(dx, dy)) + 360) % 360, ln
