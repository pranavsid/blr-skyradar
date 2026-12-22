"""AirLabs (https://airlabs.co) top-up for airports the free feeds see poorly.

AirLabs' free plan allows 1,000 calls a month, so it cannot be polled like adsb.fi. A Field (backend/fields.py)
calls it only while watched and only when adsb.fi shows fewer than THIN_BELOW aircraft, at most every
AIRLABS_EVERY_S, and all airports together at most AIRLABS_PER_DAY times a UTC day (30 x 31 = 930 a month).
One call returns every flight in the airport's box with its position and its route (from and to airports),
so it also fills the route strip at no extra cost.

The key comes from the AIRLABS_KEY environment variable only; it is never logged or sent to the browser.
"""
from __future__ import annotations

import os
import time

from . import airport

URL = "https://airlabs.co/api/v9/flights"
AIRLABS_KEY = os.getenv("AIRLABS_KEY") or None
AIRLABS_PER_DAY = int(os.getenv("AIRLABS_PER_DAY", "30"))
AIRLABS_EVERY_S = float(os.getenv("AIRLABS_EVERY_S", "90"))
THIN_BELOW = int(os.getenv("AIRLABS_THIN_BELOW", "5"))
ROUTE_TTL_S = 12 * 3600
KMH = 1 / 3.6
GROUND_SPEED_KMH = 90  # slower than this and within GROUND_AGL_M of the field: on the ground
GROUND_AGL_M = 60


def _num(v):
    return float(v) if isinstance(v, (int, float)) else None


def params(bbox: dict, key: str) -> dict:
    return {"api_key": key, "bbox": f"{bbox['lamin']},{bbox['lomin']},{bbox['lamax']},{bbox['lomax']}"}


def to_states(body: dict, elev_m: float) -> list[list]:
    """AirLabs /flights answer -> OpenSky-style state vectors (as adsblol.to_states makes)."""
    out = []
    for f in (body or {}).get("response") or []:
        lat, lon = _num(f.get("lat")), _num(f.get("lng"))
        hex_ = str(f.get("hex") or "").lower()
        if lat is None or lon is None or not hex_:
            continue
        alt = _num(f.get("alt"))  # metres
        speed = _num(f.get("speed"))  # km/h
        on_ground = alt is not None and alt <= elev_m + GROUND_AGL_M and (speed is None or speed < GROUND_SPEED_KMH)
        t = _num(f.get("updated")) or time.time()
        vs = _num(f.get("v_speed"))  # km/h
        out.append([
            hex_, f.get("flight_icao") or "", f.get("flag") or "", t, t, lon, lat,
            None if on_ground or alt is None else alt, on_ground,
            None if speed is None else speed * KMH, _num(f.get("dir")),
            None if vs is None or on_ground else vs * KMH,
            None, None, f.get("squawk"), False, 0, 0,
            {"type": f.get("aircraft_icao"), "reg": f.get("reg_number"), "roll": None},
        ])
    return out


def _stop(icao: str | None, iata: str | None) -> dict | None:
    if not icao and not iata:
        return None
    try:
        a = airport.get(icao).raw if icao else None
    except airport.UnknownAirport:
        a = None
    if a:
        return {"iata": a.get("iata") or iata or "", "icao": a["icao"], "name": a.get("name", ""), "city": a.get("city", ""),
                "country": a.get("country", ""), "lat": a["arp"][1], "lon": a["arp"][0]}
    return {"iata": iata or "", "icao": icao or "", "name": "", "city": "", "country": "", "lat": None, "lon": None}


def routes(body: dict) -> dict[str, dict]:
    """Callsign -> {"stops": [from, to], "source": "airlabs"} for every flight that says where it flies."""
    out = {}
    for f in (body or {}).get("response") or []:
        cs = (f.get("flight_icao") or "").strip().upper()
        o, d = _stop(f.get("dep_icao"), f.get("dep_iata")), _stop(f.get("arr_icao"), f.get("arr_iata"))
        if cs and o and d:
            out[cs] = {"stops": [o, d], "source": "airlabs"}
    return out


class Budget:
    """At most `per_day` calls per UTC day, for all airports together."""

    def __init__(self, per_day: int = AIRLABS_PER_DAY):
        self.per_day, self.day, self.used = per_day, "", 0

    def take(self, now: float | None = None) -> bool:
        day = time.strftime("%Y-%m-%d", time.gmtime(now or time.time()))
        if day != self.day:
            self.day, self.used = day, 0
        if self.used >= self.per_day:
            return False
        self.used += 1
        return True

    def status(self) -> dict:
        return {"used_today": self.used if self.day == time.strftime("%Y-%m-%d", time.gmtime()) else 0,
                "per_day": self.per_day}


BUDGET = Budget()
