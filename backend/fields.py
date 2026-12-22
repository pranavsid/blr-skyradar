"""Live traffic, weather and stats for airports other than the home one.

Each such airport is a `Field`: its own tracker, movement stats and weather, and one reader that polls a
point query around it. A Field exists only while someone is watching: the first request for an airport
starts it, every request keeps it alive, and FIELD_IDLE_S after the last one its reader stops and it is
dropped. At most MAX_LIVE_FIELDS airports are live at once (the home airport is not counted); past that
`Pool.get` raises `Busy` and the page says so.

Feeds, in order: adsb.fi (no key), airplanes.live (only with AIRPLANESLIVE_KEY), then ADSB.lol (only with
ADSBLOL_API_KEY, and at most FIELD_ADSBLOL_PER_DAY calls a day for all Fields together, because the keyed
ADSB.lol allowance is the home airport's). adsb.fi and airplanes.live allow about one request a second per IP
for all airports together; adsblol.gate() spaces the requests.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time

import httpx

from . import adsblol, airlabs, geo, stats, weather
from .tracker import Tracker

log = logging.getLogger("blr-radar.fields")

FIELD_POLL_S = max(5.0, float(os.getenv("FIELD_POLL_S", "10")))
FIELD_IDLE_S = float(os.getenv("FIELD_IDLE_S", "300"))
MAX_LIVE_FIELDS = int(os.getenv("MAX_LIVE_FIELDS", "5"))
FIELD_ADSBLOL_PER_DAY = int(os.getenv("FIELD_ADSBLOL_PER_DAY", "200"))
STALE_AFTER_S = 75
RETRY_429_S = 15.0  # after a 429 with no Retry-After
MAX_BACKOFF_429_S = 120.0  # never sit out longer than this on one 429 (ADSB.lol's daily cap says ~14 h; budget keeps it in check)
HTTP_TIMEOUT = httpx.Timeout(15.0, connect=6.0)
USER_AGENT = "blr-3d-radar/2.0 (github.com/pranavsid/blr-skyradar)"


class Busy(Exception):
    """Too many airports are live; `live` lists them."""

    def __init__(self, live: list[str]):
        super().__init__(f"{len(live)} airports are live already")
        self.live = live


class DailyBudget:
    """At most `per_day` takes per UTC day."""

    def __init__(self, per_day: int):
        self.per_day = per_day
        self.day = ""
        self.used = 0

    def take(self, now: float | None = None) -> bool:
        day = time.strftime("%Y-%m-%d", time.gmtime(now or time.time()))
        if day != self.day:
            self.day, self.used = day, 0
        if self.used >= self.per_day:
            return False
        self.used += 1
        return True


ADSBLOL_BUDGET = DailyBudget(FIELD_ADSBLOL_PER_DAY)


class Source:
    def __init__(self, name: str, label: str, url: str, headers: dict | None = None, budget: DailyBudget | None = None):
        self.name, self.label, self.url = name, label, url
        self.headers = headers or {}
        self.budget = budget
        self.backoff_until = 0.0
        self.last_success = 0.0
        self.last_error: str | None = None

    def status(self) -> dict:
        now = time.time()
        return {"label": self.label, "ok": now - self.last_success < STALE_AFTER_S, "last_error": self.last_error,
                "last_success_age_s": None if not self.last_success else round(now - self.last_success, 1)}


class Field:
    def __init__(self, icao: str, adsblol_key: str | None = None, airplaneslive_key: str | None = None,
                 airlabs_key: str | None = None):
        self.site = geo.site(icao)
        self.ap = self.site.ap
        self.icao = self.site.icao
        self.tracker = Tracker(site=self.site)  # nothing written to disk: a Field lives only while watched
        self.stats = stats.Stats(None, site=self.site)
        self.tracker.listeners.append(self.stats.observe)
        self.wx = weather.WeatherFeed(active=lambda: not self.idle, ap=self.ap)
        urls = adsblol.point_urls(*self.site.arp, self.ap.feed["radius_nm"])
        self.sources = [Source("adsbfi", "adsb.fi", urls["adsbfi"])]
        if airplaneslive_key:
            self.sources.append(Source("airplaneslive", "airplanes.live", urls["airplaneslive"],
                                       {"X-API-Key": airplaneslive_key}))
        if adsblol_key:
            self.sources.append(Source("adsblol", "ADSB.lol", urls["adsblol"], {"x-api-key": adsblol_key},
                                       budget=ADSBLOL_BUDGET))
        # AirLabs top-up: a slow, scarce feed, asked only while the free ones show few aircraft
        self.airlabs_key = airlabs_key
        self.airlabs_at = 0.0
        self.airlabs_error: str | None = None
        self.airlabs_count = 0
        self._airlabs_try = 0.0
        self.routes: dict[str, tuple[float, dict]] = {}  # callsign -> (expiry, route) from AirLabs
        if airlabs_key:
            self.tracker.stale_s = airlabs.AIRLABS_EVERY_S + 30  # an AirLabs position lasts until the next call
        now = time.time()
        self.started = self.last_client_seen = now
        self.last_success = self.last_attempt = 0.0
        self.source: str | None = None
        self.last_error: str | None = None
        self.task: asyncio.Task | None = None
        self._lock = asyncio.Lock()

    @property
    def idle(self) -> bool:
        return time.time() - self.last_client_seen > FIELD_IDLE_S

    @property
    def available(self) -> bool:
        return time.time() - self.last_success < STALE_AFTER_S

    def touch(self):
        self.last_client_seen = time.time()

    def status(self) -> dict:
        now = time.time()
        al = {"airlabs": {"label": "AirLabs", "ok": now - self.airlabs_at < airlabs.AIRLABS_EVERY_S + 60,
                          "last_error": self.airlabs_error, "count": self.airlabs_count,
                          "last_success_age_s": round(now - self.airlabs_at, 1) if self.airlabs_at else None,
                          **airlabs.BUDGET.status()}} if self.airlabs_key else {}
        return {"source": self.source, "last_error": self.last_error,
                "last_success_age_s": None if not self.last_success else round(now - self.last_success, 1),
                "poll_interval_s": FIELD_POLL_S, "paused_idle": self.idle,
                "extra_sources": {**{s.name: s.status() for s in self.sources}, **al}}

    async def poll_once(self, client: httpx.AsyncClient) -> bool:
        """Ask the first feed that answers; True when one did."""
        async with self._lock:
            if time.time() - self.last_attempt < FIELD_POLL_S - 1:
                return self.available  # another request just polled
            self.last_attempt = time.time()
            for src in self.sources:
                if time.time() < src.backoff_until:
                    continue
                if src.budget and not src.budget.take():
                    src.last_error = f"{src.label}: daily allowance for other airports used"
                    continue
                if await self._ask(client, src):
                    await self._top_up(client)
                    return True
            if await self._top_up(client):
                return True
            self.last_error = "; ".join(s.last_error for s in self.sources if s.last_error) or "no feed answered"
            return False

    def thin(self, now: float | None = None) -> bool:
        """Fewer than airlabs.THIN_BELOW aircraft heard from the free feeds in the last minute."""
        now = now or time.time()
        heard = sum(1 for a in self.tracker.aircraft.values() if now - a.time_position < 60 and a.source != "airlabs")
        return heard < airlabs.THIN_BELOW

    async def _top_up(self, client: httpx.AsyncClient) -> bool:
        """One AirLabs call when the airport looks thin, within its pace and the shared daily allowance."""
        now = time.time()
        if not self.airlabs_key or now - self.airlabs_at < airlabs.AIRLABS_EVERY_S or not self.thin(now):
            return False
        if self.airlabs_error and now - self._airlabs_try < 300:
            return False  # failed lately: wait 5 min before spending another call
        if not airlabs.BUDGET.take(now):
            self.airlabs_error = "AirLabs: daily allowance used"
            return False
        self._airlabs_try = now
        try:
            r = await client.get(airlabs.URL, params=airlabs.params(self.site.bbox, self.airlabs_key), timeout=HTTP_TIMEOUT)
            body = r.json()
        except (httpx.HTTPError, ValueError) as exc:
            self.airlabs_error = f"AirLabs unreachable: {type(exc).__name__}"
            return False
        if r.status_code != 200 or "error" in body:
            err = body.get("error") if isinstance(body, dict) else None
            self.airlabs_error = f"AirLabs: {(err or {}).get('message') or f'HTTP {r.status_code}'}"[:160]
            return False
        states = airlabs.to_states(body, self.site.elev)
        self.tracker.ingest(states, now, source="airlabs")
        exp = now + airlabs.ROUTE_TTL_S
        self.routes.update({cs: (exp, r_) for cs, r_ in airlabs.routes(body).items()})
        for cs in [cs for cs, (e, _) in self.routes.items() if e < now]:
            del self.routes[cs]
        self.airlabs_at, self.airlabs_error, self.airlabs_count = now, None, len(states)
        self.last_success = now
        self.source = self.source or "airlabs"
        return True

    def route(self, callsign: str) -> dict | None:
        hit = self.routes.get(callsign.strip().upper())
        return hit[1] if hit and hit[0] > time.time() else None

    async def _ask(self, client: httpx.AsyncClient, src: Source) -> bool:
        await adsblol.gate(src.url)
        try:
            r = await client.get(src.url, headers=src.headers, timeout=HTTP_TIMEOUT)
        except httpx.HTTPError as exc:
            src.last_error = f"{src.label} unreachable: {type(exc).__name__}"
            src.backoff_until = time.time() + 60
            return False
        if r.status_code == 429:
            # A host shares one address with many apps (Render), so the feed's per-address limit is often hit
            # by others: without a Retry-After, try again on the next poll or two rather than waiting a minute.
            try:
                wait = float(r.headers.get("Retry-After") or RETRY_429_S)
            except ValueError:
                wait = RETRY_429_S
            src.backoff_until = time.time() + min(max(wait, FIELD_POLL_S), MAX_BACKOFF_429_S)
            src.last_error = f"Rate limited by {src.label} (429)"
            return False
        if r.status_code != 200:
            src.last_error = f"{src.label} HTTP {r.status_code}"
            src.backoff_until = time.time() + (600 if r.status_code in (401, 403) else 30)
            return False
        try:
            states = adsblol.to_states(r.json(), self.site.bbox)
        except (ValueError, TypeError, AttributeError):
            src.last_error = f"{src.label} returned invalid data"
            src.backoff_until = time.time() + 30
            return False
        self.tracker.ingest(states, time.time())
        src.last_success = self.last_success = time.time()
        src.last_error = self.last_error = None
        self.source = src.name
        return True

    async def run(self):
        """Poll until nobody has asked for this airport for FIELD_IDLE_S."""
        log.info("%s: live", self.icao)
        async with httpx.AsyncClient(headers={"User-Agent": USER_AGENT}) as client:
            wx = asyncio.create_task(self._weather(client))
            try:
                while not self.idle:
                    started = time.time()
                    try:
                        await self.poll_once(client)
                    except Exception as exc:  # never let the reader die
                        self.last_error = f"Poller error: {exc}"
                        log.exception("%s poll failed", self.icao)
                    await asyncio.sleep(max(1.0, FIELD_POLL_S - (time.time() - started)))
            finally:
                wx.cancel()
        log.info("%s: idle, stopped", self.icao)

    async def _weather(self, client: httpx.AsyncClient):
        while True:
            try:
                await self.wx.refresh(client, force=not self.wx.metar and not self.wx.meteo)
            except Exception:  # never let the poller die
                log.exception("%s weather failed", self.icao)
            await asyncio.sleep(30)


class Pool:
    """The live Fields, by ICAO code."""

    def __init__(self, max_live: int = MAX_LIVE_FIELDS, start: bool = True, **field_kw):
        self.max_live = max_live
        self.start = start  # False in tests (DISABLE_POLLER): Fields are made but never polled on their own
        self.field_kw = field_kw
        self.fields: dict[str, Field] = {}

    def live(self) -> list[str]:
        self.reap()
        return sorted(self.fields)

    def reap(self):
        for k in [k for k, f in self.fields.items() if f.idle and (f.task is None or f.task.done())]:
            del self.fields[k]

    def get(self, icao: str) -> Field:
        """The Field for `icao`, started if need be; raises Busy past the cap, airport.UnknownAirport."""
        icao = geo.site(icao).icao
        f = self.fields.get(icao)
        if f is None or (f.task is not None and f.task.done()):
            self.reap()
            if icao not in self.fields and len(self.fields) >= self.max_live:
                raise Busy(sorted(self.fields))
            f = self.fields[icao] = Field(icao, **self.field_kw)
        f.touch()
        if self.start and (f.task is None or f.task.done()):
            f.task = asyncio.get_running_loop().create_task(f.run())
        return f

    def status(self) -> dict:
        return {"live": self.live(), "max": self.max_live,
                "adsblol_today": {"used": ADSBLOL_BUDGET.used, "per_day": ADSBLOL_BUDGET.per_day}}
