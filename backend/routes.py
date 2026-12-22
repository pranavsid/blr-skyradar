"""Origin / destination for the follow card.

Routes come from Virtual Radar Server's standing data (CC0, served by adsb.lol), keyed by
callsign. It lists every stop of a multi-leg flight, so the leg that touches BLR is picked by
what the radar sees (`pick_leg`). adsbdb.com is a second source only when ROUTES_ADSBDB=1:
its route data may not be republished without its owner's permission, so it is off by default.

To keep the endpoint from being used to hammer the databases, only callsigns currently on the
radar are looked up, answers are cached (hits 12 h, misses 1 h, errors 2 min), concurrent
requests for the same callsign share one upstream call, and upstream calls are capped per minute.

Airlines reuse flight numbers, so a callsign route can be stale. Each answer is checked
against what the radar sees: an arrival has to end at BLR and a departure has to start there.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from collections import deque

import httpx

from .geo import AP

log = logging.getLogger("blr-radar.routes")

URL = "https://api.adsbdb.com/v0/callsign/{}"
VRS_URL = "https://vrs-standing-data.adsb.lol/routes/{}/{}.json"
USE_ADSBDB = os.getenv("ROUTES_ADSBDB", "0") == "1"
CALLSIGN_RE = re.compile(r"^[A-Z0-9]{3,8}$")
HIT_TTL_S, MISS_TTL_S, ERROR_TTL_S = 12 * 3600, 3600, 120
MAX_UPSTREAM_PER_MIN = 30
MAX_CACHE = 2000
HOME = AP.icao

# Airports used by the demo simulation (lat, lon), so demo mode needs no network.
DEMO_AIRPORTS = {
    HOME: (AP.iata, AP.name, AP.city, AP.country, AP.demo["route_ref"][0], AP.demo["route_ref"][1]),
    "VECC": ("CCU", "Netaji Subhas Chandra Bose International Airport", "Kolkata", "India", 22.6547, 88.4467),
    "OMDB": ("DXB", "Dubai International Airport", "Dubai", "United Arab Emirates", 25.2528, 55.3644),
    "VOHS": ("HYD", "Rajiv Gandhi International Airport", "Hyderabad", "India", 17.2313, 78.4299),
    "VIDP": ("DEL", "Indira Gandhi International Airport", "New Delhi", "India", 28.5665, 77.1031),
    "VOCI": ("COK", "Cochin International Airport", "Kochi", "India", 10.1520, 76.4019),
    "WSSS": ("SIN", "Singapore Changi Airport", "Singapore", "Singapore", 1.3502, 103.9940),
    "EDDF": ("FRA", "Frankfurt am Main Airport", "Frankfurt", "Germany", 50.0333, 8.5706),
    "VOMM": ("MAA", "Chennai International Airport", "Chennai", "India", 12.9941, 80.1709),
    "VOTV": ("TRV", "Thiruvananthapuram International Airport", "Thiruvananthapuram", "India", 8.4821, 76.9201),
    "VOGA": ("GOX", "Manohar International Airport", "Goa (Mopa)", "India", 15.7300, 73.8600),
    "VABB": ("BOM", "Chhatrapati Shivaji Maharaj International Airport", "Mumbai", "India", 19.0887, 72.8679),
}


def demo_airport(icao: str) -> dict:
    iata, name, city, country, lat, lon = DEMO_AIRPORTS[icao]
    return {"iata": iata, "icao": icao, "name": name, "city": city, "country": country, "lat": lat, "lon": lon}


def parse_adsbdb(payload: dict) -> dict | None:
    """adsbdb answer -> {"origin": airport, "destination": airport}, or None if unknown."""
    fr = payload.get("response") if isinstance(payload, dict) else None
    fr = fr.get("flightroute") if isinstance(fr, dict) else None
    if not isinstance(fr, dict):
        return None

    def num(v) -> float | None:
        try:
            return float(v)
        except (TypeError, ValueError):
            return None

    def text(v) -> str:
        return v if isinstance(v, str) else ""

    def ap(a) -> dict | None:
        if not isinstance(a, dict) or not text(a.get("icao_code")):
            return None
        return {"iata": text(a.get("iata_code")), "icao": a["icao_code"], "name": text(a.get("name")),
                "city": text(a.get("municipality")), "country": text(a.get("country_name")),
                "lat": num(a.get("latitude")), "lon": num(a.get("longitude"))}

    o, d = ap(fr.get("origin")), ap(fr.get("destination"))
    if not o or not d:
        return None
    return {"origin": o, "destination": d}


def parse_vrs(payload: dict) -> dict | None:
    """VRS standing-data route -> {"stops": [airport, ...]} (two or more), or None."""
    aps = payload.get("_airports") if isinstance(payload, dict) else None
    if not isinstance(aps, list):
        return None

    def num(v):
        return float(v) if isinstance(v, (int, float)) else None

    stops = []
    for a in aps:
        if not isinstance(a, dict) or not isinstance(a.get("icao"), str) or not a["icao"]:
            return None
        country = a.get("countryiso2") if isinstance(a.get("countryiso2"), str) else ""
        stops.append({"iata": a.get("iata") if isinstance(a.get("iata"), str) else "", "icao": a["icao"],
                      "name": a.get("name") if isinstance(a.get("name"), str) else "",
                      "city": a.get("location") if isinstance(a.get("location"), str) else "",
                      "country": "India" if country == "IN" else country,
                      "lat": num(a.get("lat")), "lon": num(a.get("lon"))})
    return {"stops": stops} if len(stops) >= 2 else None


def pick_leg(route: dict, category: str | None, home: str = HOME) -> dict:
    """{"stops"} -> the leg the radar is watching: {"origin", "destination", "via"}.

    An arrival flies the leg that ends at `home` (the radar's airport), a departure the one that starts there.
    A route that does not touch it keeps its first and last stop (and fails `plausible` for its traffic).
    """
    stops = route["stops"]
    codes = [s["icao"] for s in stops]
    if home in codes:
        i = codes.index(home)
        if category == "departure" and i < len(stops) - 1 or (category != "arrival" and i == 0):
            o, d = i, i + 1
        elif i > 0:
            o, d = i - 1, i
        else:
            o, d = i, i + 1
    else:
        o, d = 0, len(stops) - 1
    return {"origin": stops[o], "destination": stops[d],
            "via": [s["iata"] or s["icao"] for s in stops[o + 1:d]]}


def plausible(route: dict, category: str | None, home: str = HOME) -> bool | None:
    """Does the database route agree with what the radar sees? None = cannot tell."""
    o, d = route["origin"]["icao"], route["destination"]["icao"]
    if category == "arrival":
        return d == home
    if category == "departure":
        return o == home
    return None


class RouteCache:
    def __init__(self):
        # callsign -> (expiry, route or None, error or None); errors are cached briefly too,
        # so a repeat request inside the window still reports the error, not "no route"
        self._cache: dict[str, tuple[float, dict | None, str | None]] = {}
        self._inflight: dict[str, asyncio.Future] = {}
        self._calls: deque[float] = deque()
        self._client: httpx.AsyncClient | None = None

    def _client_get(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(timeout=httpx.Timeout(8.0, connect=4.0),
                                             headers={"User-Agent": "blr-3d-radar/1.2"})
        return self._client

    def cached(self, cs: str) -> tuple[bool, dict | None, str | None]:
        hit = self._cache.get(cs)
        if hit and hit[0] > time.time():
            return True, hit[1], hit[2]
        return False, None, None

    def _budget_ok(self) -> bool:
        now = time.time()
        while self._calls and self._calls[0] < now - 60:
            self._calls.popleft()
        return len(self._calls) < MAX_UPSTREAM_PER_MIN

    def _store(self, cs: str, value: dict | None, ttl: float, err: str | None = None):
        if len(self._cache) >= MAX_CACHE:
            now = time.time()
            for k in [k for k, (exp, *_) in self._cache.items() if exp <= now] or list(self._cache)[:MAX_CACHE // 4]:
                self._cache.pop(k, None)
        self._cache[cs] = (time.time() + ttl, value, err)

    async def lookup(self, cs: str) -> tuple[dict | None, str | None]:
        """(route or None, error or None). Errors are short-cached so they retry soon."""
        ok, value, err = self.cached(cs)
        if ok:
            return value, err
        if cs in self._inflight:
            return await asyncio.shield(self._inflight[cs])
        if not self._budget_ok():
            return None, "Route lookups are busy, try again in a minute"
        fut = asyncio.get_running_loop().create_future()
        self._inflight[cs] = fut
        self._calls.append(time.time())
        result: tuple[dict | None, str | None] = (None, "Route lookup failed")
        try:
            route = await self._fetch(VRS_URL.format(cs[:2], cs), parse_vrs, "vrs")
            if route is None and USE_ADSBDB:
                route = await self._fetch(URL.format(cs), parse_adsbdb, "adsbdb")
            self._store(cs, route, HIT_TTL_S if route else MISS_TTL_S)
            result = (route, None)
        except _RateLimited:
            result = (None, "Route database is rate limiting, try again shortly")
            self._store(cs, None, ERROR_TTL_S, result[1])
        except (httpx.HTTPError, ValueError, TypeError, AttributeError) as e:
            log.warning("route lookup %s failed: %s", cs, e)
            result = (None, "Route database unreachable")
            self._store(cs, None, ERROR_TTL_S, result[1])
        finally:
            self._inflight.pop(cs, None)
            if not fut.done():
                fut.set_result(result)  # waiters must never hang, whatever happened above
        return result


    async def _fetch(self, url: str, parse, src: str) -> dict | None:
        """One database: route ({"stops", "source"}) or None if it does not know the callsign."""
        r = await self._client_get().get(url)
        if r.status_code == 404:
            return None
        if r.status_code == 429:
            raise _RateLimited()
        r.raise_for_status()
        route = parse(r.json())
        if route and "stops" not in route:  # adsbdb: origin and destination only
            route = {"stops": [route["origin"], route["destination"]]}
        return {**route, "source": src} if route else None


class _RateLimited(Exception):
    pass


cache = RouteCache()
