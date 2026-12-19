"""BMTC buses around the airport, from BMTC's live positions as reclaim.city republishes them.

GTFS-Realtime as JSON, city-wide (about 1 MB, 3,000 buses); cut to the airport's box. The feed's routeId is the
static GTFS route_id, so Vayu Vajra (airport service) buses are told apart with backend/bmtc_routes.json
(tools/fetch_bmtc_routes.py). No licence is stated for the feed; it is used as its README offers it, once a minute
(never closer than 30 s) and only while someone has the page open. Registrations are never sent to the page.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import math
import os
import pathlib
import re
import time

import httpx

log = logging.getLogger("blr-radar.buses")

URL = "https://maps.reclaim.city/bengaluru/rt/vehicle_positions.json"
BOX = {"lomin": 77.66, "lomax": 77.76, "lamin": 13.15, "lamax": 13.25}
EVERY_S = 60
FLOOR_S = 30
STALE_S = 10 * 60  # a report older than this is not shown
FEED_OK_S = 5 * 60  # without a good answer for this long, no buses at all
TIMEOUT = httpx.Timeout(20.0, connect=6.0)
ROUTES_FILE = pathlib.Path(__file__).resolve().parent / "bmtc_routes.json"
_ID = re.compile(r"^[A-Za-z0-9]{1,16}$")
_ROUTE = re.compile(r"^[\w:.-]{1,40}$")
# per process: ids stay stable while the server runs, and cannot be turned back into a registration
_SALT = os.urandom(16)


def load_routes(path: pathlib.Path = ROUTES_FILE) -> tuple[set[str], dict[str, str]]:
    try:
        body = json.loads(path.read_text())
        return set(body.get("airport", [])), dict(body.get("names", {}))
    except (OSError, ValueError, AttributeError) as e:
        log.warning("no Vayu Vajra route list (%s); all buses in the box are kept", e)
        return set(), {}


AIRPORT_ROUTES, ROUTE_NAMES = load_routes()


def bus_id(reg: str) -> str:
    return "bus" + hmac.new(_SALT, reg.encode(), hashlib.sha256).hexdigest()[:10]


def _num(v) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def parse(body: dict, now: float, airport_routes: set[str] = AIRPORT_ROUTES, names: dict[str, str] = ROUTE_NAMES,
          everything: bool = False) -> list[dict]:
    """GTFS-rt JSON to the buses in BOX: Vayu Vajra ones only when the feed says routes, else all of them."""
    ents = body.get("entity") if isinstance(body, dict) else None
    out, any_route = [], False
    for e in ents if isinstance(ents, list) else []:
        v = e.get("vehicle") if isinstance(e, dict) else None
        if not isinstance(v, dict):
            continue
        pos = v.get("position") or {}
        lon, lat = _num(pos.get("longitude")), _num(pos.get("latitude"))
        if lon is None or lat is None or not (BOX["lomin"] <= lon <= BOX["lomax"] and BOX["lamin"] <= lat <= BOX["lamax"]):
            continue
        reg = (v.get("vehicle") or {}).get("id") or e.get("id")
        t = _num(v.get("timestamp"))
        if not isinstance(reg, str) or not _ID.match(reg) or t is None or t > now + 60 or now - t > STALE_S:
            continue
        route = (v.get("trip") or {}).get("routeId")
        route = route if isinstance(route, str) and _ROUTE.match(route) else None
        any_route = any_route or route is not None
        out.append({"id": bus_id(reg), "lon": round(lon, 6), "lat": round(lat, 6),
                    "bearing": _num(pos.get("bearing")), "speed_ms": _num(pos.get("speed")), "t": int(t),
                    "route": names.get(route, route), "route_id": route, "airport": route in airport_routes})
    if any_route and airport_routes and not everything:
        out = [b for b in out if b["airport"]]
    out.sort(key=lambda b: b["id"])
    return out


class BusFeed:
    def __init__(self, active=lambda: True):
        self.active = active
        self.body_buses: list[dict] = []  # everything in the box, last good answer
        self.feed_time: float | None = None
        self.last_try = 0.0
        self.last_success = 0.0
        self.error: str | None = None
        self._lock = asyncio.Lock()

    def _failed(self, msg: str):
        if self.error is None:
            log.warning("bus feed: %s", msg)  # once, until it works again
        self.error = msg

    async def poll(self, client: httpx.AsyncClient):
        async with self._lock:
            if time.time() - self.last_try < FLOOR_S:
                return
            self.last_try = time.time()
            try:
                r = await client.get(URL, timeout=TIMEOUT)
                if r.status_code != 200:
                    return self._failed(f"HTTP {r.status_code}")
                body = r.json()
            except (httpx.HTTPError, ValueError) as e:
                return self._failed(type(e).__name__)
            now = time.time()
            self.body_buses = parse(body, now, everything=True)
            self.feed_time = _num((body.get("header") or {}).get("timestamp")) if isinstance(body, dict) else None
            self.last_success, self.error = now, None

    @property
    def ok(self) -> bool:
        return time.time() - self.last_success < FEED_OK_S

    def current(self, everything: bool = False) -> dict:
        now = time.time()
        buses = [b for b in self.body_buses if now - b["t"] <= STALE_S] if self.ok else []
        if not everything and AIRPORT_ROUTES and any(b["route_id"] for b in buses):
            buses = [b for b in buses if b["airport"]]
        return {"time": self.feed_time, "buses": buses, "source_ok": self.ok, "error": self.error,
                "age_s": round(now - self.last_success) if self.last_success else None}

    async def run(self):
        async with httpx.AsyncClient(headers={"User-Agent": "blr-3d-radar/1.3"}) as client:
            while True:
                if self.active() and time.time() - self.last_try >= EVERY_S:
                    try:
                        await self.poll(client)
                    except Exception:  # never let the poller die
                        log.exception("bus poll failed")
                await asyncio.sleep(5)
