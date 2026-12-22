"""ADSB.lol live feed (https://api.adsb.lol), converted to OpenSky-style state vectors.

adsb.fi and FlyItalyADSB answer in the same ADSBexchange v2 shape, so `to_states` reads
all three (adsb.fi names the list `aircraft` and, like FlyItalyADSB, gives `now` in seconds).

OpenSky drops connections from cloud providers (AWS, GCP, Render, ...), so hosted
deployments need a second source. ADSB.lol is community-run, ODbL-licensed, and
also reports the aircraft type and registration, which picks a better 3D model.
"""
from __future__ import annotations

import asyncio
import time
from urllib.parse import urlsplit

from .geo import AP, ARP, BBOX

FT = 0.3048
KT = 0.514444
FPM = 0.00508

# A 38 NM circle around the ARP covers the corners of the OpenSky bounding box
# (about 0.9 x 0.9 degrees); results are clipped back to the same box.
RADIUS_NM = AP.feed["radius_nm"]
URL = f"https://api.adsb.lol/v2/point/{ARP[1]}/{ARP[0]}/{RADIUS_NM}"
ADSBFI_URL = f"https://opendata.adsb.fi/api/v2/lat/{ARP[1]}/lon/{ARP[0]}/dist/{RADIUS_NM}"
FLYITALY_URL = f"https://api.flyitalyadsb.com/v2/lat/{ARP[1]}/lon/{ARP[0]}/dist/{round(RADIUS_NM * 1.852)}"  # km


def point_urls(lon: float, lat: float, radius_nm: float) -> dict[str, str]:
    """The point query for an airport on each feed that has one (same answer shape as ADSB.lol)."""
    return {
        "adsbfi": f"https://opendata.adsb.fi/api/v2/lat/{lat}/lon/{lon}/dist/{radius_nm}",
        "airplaneslive": f"https://api.airplanes.live/v2/point/{lat}/{lon}/{radius_nm}",
        "adsblol": f"https://api.adsb.lol/v2/point/{lat}/{lon}/{radius_nm}",
    }


# adsb.fi and airplanes.live allow about one request a second per IP, for all airports together: every request
# to a host waits its turn behind the last one.
MIN_GAP_S = {"opendata.adsb.fi": 1.1, "api.airplanes.live": 1.1}
_gates: dict[tuple, tuple[asyncio.Lock, list]] = {}  # (host, event loop) -> lock, [last request time]


async def gate(url: str) -> None:
    """Wait until `url`'s host may be asked again; returns at once for hosts with no limit."""
    host = urlsplit(url).hostname or ""
    gap = MIN_GAP_S.get(host)
    if not gap:
        return
    lock, last = _gates.setdefault((host, id(asyncio.get_running_loop())), (asyncio.Lock(), [0.0]))
    async with lock:
        wait = last[0] + gap - time.monotonic()
        if wait > 0:
            await asyncio.sleep(wait)
        last[0] = time.monotonic()


def _num(v):
    return float(v) if isinstance(v, (int, float)) else None


def to_states(body: dict, bbox: dict = BBOX) -> list[list]:
    """ADSB.lol `ac` records -> OpenSky state vectors, with extras at index 18."""
    now = float(body.get("now") or 0)
    if now > 1e11:  # ADSB.lol: milliseconds; adsb.fi and FlyItalyADSB: seconds
        now /= 1000.0
    states = []
    for a in body.get("ac") or body.get("aircraft") or []:
        lat, lon = _num(a.get("lat")), _num(a.get("lon"))
        if lat is None or lon is None:
            continue
        if not (bbox["lamin"] <= lat <= bbox["lamax"] and bbox["lomin"] <= lon <= bbox["lomax"]):
            continue
        if str(a.get("category") or "").startswith("C"):
            continue  # surface vehicles and obstacles, not aircraft
        on_ground = a.get("alt_baro") == "ground"
        baro = None if on_ground else _num(a.get("alt_baro"))
        geom = _num(a.get("alt_geom"))
        gs = _num(a.get("gs"))
        rate = _num(a.get("baro_rate"))
        if rate is None:
            rate = _num(a.get("geom_rate"))
        seen_pos = _num(a.get("seen_pos")) or 0.0
        seen = _num(a.get("seen")) or 0.0
        states.append([
            str(a.get("hex") or "").lower().lstrip("~"),  # 0 icao24
            a.get("flight") or "",                         # 1 callsign
            "",                                            # 2 origin country (not provided)
            now - seen_pos,                                # 3 time_position
            now - seen,                                    # 4 last_contact
            lon, lat,                                      # 5, 6
            None if baro is None else baro * FT,           # 7 baro altitude, m
            on_ground,                                     # 8
            None if gs is None else gs * KT,               # 9 ground speed, m/s
            _num(a.get("track")),                          # 10 true track
            None if rate is None else rate * FPM,          # 11 vertical rate, m/s
            None,                                          # 12 sensors
            None if geom is None else geom * FT,           # 13 GNSS altitude (ellipsoid), m
            a.get("squawk"),                               # 14
            False, 0, 0,                                   # 15 spi, 16 position source, 17 category
            {"type": a.get("t"), "reg": a.get("r"), "roll": _num(a.get("roll"))},  # 18 extras
        ])
    return states
