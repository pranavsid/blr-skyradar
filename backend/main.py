"""BLR / VOBL 3D Flight Radar backend.

* Polls OpenSky every 15 s in a background task (OAuth2 client credentials if configured,
  anonymous otherwise), honours HTTP 429 + X-Rate-Limit-Retry-After-Seconds.
* OpenSky blocks cloud hosts, so in "auto" mode it switches to ADSB.lol (every 30 s,
  optional ADSBLOL_API_KEY) when OpenSky is unreachable or rate limited.
* Extra position feeds merged into the same tracker by transponder address (newest report
  wins): adsb.fi every 6 s (no key) and FlyItalyADSB every 10 s (FLYITALYADSB_KEY).
* Keeps a rolling 40-point 3D trail per aircraft and derives AGL, pitch, bank and category.
* Falls back to a deterministic demo simulation when live data is unavailable.
* Airport stats (backend/stats.py), weather (backend/weather.py) and BMTC airport buses (backend/buses.py),
  polled only while the page is open.
* Any other airport with a record (`?ap=VABB`) is live too while someone watches it, through its own reader
  (backend/fields.py): adsb.fi first, at most MAX_LIVE_FIELDS such airports at once.
* Serves the static frontend, so the whole app is a single Render Web Service.
"""
from __future__ import annotations

import asyncio
import gzip
import logging
import os
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import adsblol, airlabs, buses, demo, fields, routes, stats, viewers, weather
from . import airport as airports
from .geo import BBOX
from .tracker import Tracker, runway_flow

log = logging.getLogger("blr-radar")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
# httpx logs every request URL at INFO; AirLabs takes its key in the URL, so keep those lines out of the logs
logging.getLogger("httpx").setLevel(logging.WARNING)

OPENSKY_URL = "https://opensky-network.org/api/states/all"
TOKEN_URL = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token"
POLL_INTERVAL_S = float(os.getenv("POLL_INTERVAL_S", "15"))
# Stop spending OpenSky credits when nobody has the page open (0 = always poll)
IDLE_PAUSE_S = float(os.getenv("IDLE_PAUSE_S", "300"))
STALE_AFTER_S = 75  # live data older than this counts as unavailable
# Live source: "auto" tries OpenSky and switches to ADSB.lol when OpenSky is unreachable
# (it blocks cloud hosts such as Render) or rate limited; "opensky" / "adsblol" force one.
LIVE_SOURCE = os.getenv("LIVE_SOURCE", "auto").strip().lower()
ADSBLOL_API_KEY = os.getenv("ADSBLOL_API_KEY") or None
ADSBLOL_POLL_INTERVAL_S = float(os.getenv("ADSBLOL_POLL_INTERVAL_S", "30"))
# Extra feeds, merged with the primary one. adsb.fi allows 1 request/s; FlyItalyADSB's free key
# 30/min and 300,000/month (it reports X-FIA-Used-Month).
ADSBFI_ENABLED = os.getenv("ADSBFI_ENABLED", "1") != "0"
ADSBFI_POLL_INTERVAL_S = float(os.getenv("ADSBFI_POLL_INTERVAL_S", "6"))
FLYITALYADSB_KEY = os.getenv("FLYITALYADSB_KEY") or None
FLYITALY_POLL_INTERVAL_S = max(10.0, float(os.getenv("FLYITALY_POLL_INTERVAL_S", "10")))
AIRPLANESLIVE_KEY = os.getenv("AIRPLANESLIVE_KEY") or None  # airplanes.live now needs a key; only other airports use it
PARKED_FILE = os.getenv("PARKED_FILE") or str(Path(__file__).resolve().parent.parent / "data" / "parked.json")
STATS_FILE = os.getenv("STATS_FILE") or str(Path(__file__).resolve().parent.parent / "data" / "stats.json")
OPENSKY_RETRY_S = float(os.getenv("OPENSKY_RETRY_S", "1800"))  # re-try a blocked OpenSky after this
HTTP_TIMEOUT = httpx.Timeout(20.0, connect=6.0)  # blocked hosts time out on connect; fail fast
STATIC_DIR = Path(__file__).resolve().parent.parent / "static"


class TokenManager:
    """OAuth2 client-credentials token, refreshed shortly before its ~30 min expiry."""

    def __init__(self, client_id: str | None, client_secret: str | None):
        self.client_id, self.client_secret = client_id, client_secret
        self.token: str | None = None
        self.expires_at = 0.0
        self.failed_until = 0.0
        self._lock = asyncio.Lock()

    @property
    def configured(self) -> bool:
        return bool(self.client_id and self.client_secret)

    def invalidate(self):
        self.token, self.expires_at = None, 0.0

    async def get(self, client: httpx.AsyncClient) -> str | None:
        if not self.configured or time.time() < self.failed_until:
            return None
        async with self._lock:
            if self.token and time.time() < self.expires_at - 60:
                return self.token
            try:
                r = await client.post(TOKEN_URL, data={
                    "grant_type": "client_credentials",
                    "client_id": self.client_id,
                    "client_secret": self.client_secret,
                }, timeout=15)
                r.raise_for_status()
                body = r.json()
                self.token = body["access_token"]
                self.expires_at = time.time() + float(body.get("expires_in", 1800))
                log.info("OpenSky OAuth token refreshed (expires in %ss)", body.get("expires_in", 1800))
                return self.token
            except Exception as exc:  # fall back to anonymous for 5 minutes
                log.warning("OpenSky token request failed, using anonymous access: %s", exc)
                self.invalidate()
                self.failed_until = time.time() + 300
                return None


OK, UNREACHABLE, LIMITED, FAILED = "ok", "unreachable", "rate_limited", "failed"


class ExtraFeed:
    """A secondary ADSBexchange-v2 feed polled on its own clock and merged into the tracker."""

    def __init__(self, name: str, label: str, url: str, interval: float, headers: dict | None = None,
                 used_header: str | None = None):
        self.name, self.label, self.url, self.interval = name, label, url, interval
        self.headers = headers or {}
        self.used_header = used_header
        self.last_success = 0.0
        self.last_error: str | None = None
        self.backoff_until = 0.0
        self.count = 0
        self.used: str | None = None

    def status(self) -> dict:
        now = time.time()
        return {"label": self.label, "ok": now - self.last_success < STALE_AFTER_S,
                "count": self.count, "last_error": self.last_error, "used_month": self.used,
                "last_success_age_s": None if not self.last_success else round(now - self.last_success, 1)}


def default_extras() -> list[ExtraFeed]:
    out = []
    if ADSBFI_ENABLED:
        out.append(ExtraFeed("adsbfi", "adsb.fi", adsblol.ADSBFI_URL, ADSBFI_POLL_INTERVAL_S))
    if FLYITALYADSB_KEY:
        out.append(ExtraFeed("flyitaly", "FlyItalyADSB", adsblol.FLYITALY_URL, FLYITALY_POLL_INTERVAL_S,
                             {"X-Api-Key": FLYITALYADSB_KEY}, "X-FIA-Used-Month"))
    return out


class LiveFeed:
    def __init__(self, live_source: str = LIVE_SOURCE, adsblol_key: str | None = ADSBLOL_API_KEY,
                 extras: list[ExtraFeed] | None = None):
        if live_source not in ("auto", "opensky", "adsblol"):
            log.warning("Unknown LIVE_SOURCE %r, using auto", live_source)
            live_source = "auto"
        self.live_source = live_source
        self.adsblol_key = adsblol_key
        # parked aircraft survive a restart (a free Render instance forgets them when it sleeps)
        self.tracker = Tracker(parked_file=PARKED_FILE)
        self.tokens = TokenManager(os.getenv("OPENSKY_CLIENT_ID"), os.getenv("OPENSKY_CLIENT_SECRET"))
        self.source = "adsblol" if live_source == "adsblol" else "opensky"  # source of the latest data
        self.last_success = 0.0
        self.last_attempt = 0.0
        self.last_error: str | None = None
        self.backoff = {"opensky": 0.0, "adsblol": 0.0}
        self.remaining = {"opensky": None, "adsblol": None}
        self.opensky_blocked_until = 0.0
        self.auth_mode = "anonymous"
        self.last_client_seen = time.time()
        self.opensky_time: float | None = None
        self.extras = default_extras() if extras is None else extras

    # ---------- source selection ----------
    def pick_source(self) -> str:
        if self.live_source != "auto":
            return self.live_source
        now = time.time()
        if now < self.opensky_blocked_until or now < self.backoff["opensky"]:
            return "adsblol"
        return "opensky"

    @property
    def backoff_until(self) -> float:
        return self.backoff[self.pick_source()]

    @backoff_until.setter
    def backoff_until(self, value: float):
        self.backoff[self.pick_source()] = value

    @property
    def poll_interval(self) -> float:
        return ADSBLOL_POLL_INTERVAL_S if self.pick_source() == "adsblol" else POLL_INTERVAL_S

    @property
    def rate_limit_remaining(self) -> str | None:
        return self.remaining[self.source]

    @property
    def available(self) -> bool:
        if any(e.last_success and time.time() - e.last_success < STALE_AFTER_S for e in self.extras):
            return True
        return time.time() - self.last_success < STALE_AFTER_S and time.time() >= self.backoff_until

    @property
    def idle(self) -> bool:
        return IDLE_PAUSE_S > 0 and time.time() - self.last_client_seen > IDLE_PAUSE_S

    def status(self) -> dict:
        now = time.time()
        return {
            "source": self.source,
            "live_source_setting": self.live_source,
            "auth": self.auth_mode if self.source == "opensky" else ("api_key" if self.adsblol_key else "anonymous"),
            "oauth_configured": self.tokens.configured,
            "adsblol_key_configured": bool(self.adsblol_key),
            "opensky_blocked": now < self.opensky_blocked_until,
            "last_success_age_s": None if not self.last_success else round(now - self.last_success, 1),
            "last_error": self.last_error,
            "backoff_s": max(0, round(self.backoff_until - now)),
            "rate_limit_remaining": self.rate_limit_remaining,
            "poll_interval_s": self.poll_interval,
            "paused_idle": self.idle,
            "extra_sources": {e.name: e.status() for e in self.extras},
        }

    # ---------- polling ----------
    async def poll_once(self, client: httpx.AsyncClient):
        self.last_attempt = time.time()
        src = self.pick_source()
        if src == "adsblol":
            await self._poll_adsblol(client)
            return
        result = await self._poll_opensky(client)
        if self.live_source == "auto" and result in (UNREACHABLE, LIMITED):
            if result == UNREACHABLE:
                self.opensky_blocked_until = time.time() + OPENSKY_RETRY_S
                log.warning("OpenSky unreachable (it blocks cloud hosts); using ADSB.lol for %d min",
                            OPENSKY_RETRY_S // 60)
            await self._poll_adsblol(client)

    def _rate_limited(self, src: str, r: httpx.Response, retry_header: str, label: str) -> str:
        retry = r.headers.get(retry_header) or r.headers.get("Retry-After") or "60"
        try:
            wait = float(retry)
        except ValueError:
            wait = 60.0
        wait = max(wait, POLL_INTERVAL_S)
        self.backoff[src] = time.time() + wait
        self.last_error = f"Rate limited by {label} (429), retrying in {int(wait)} s"
        log.warning(self.last_error)
        return LIMITED

    def _accept(self, src: str, states: list):
        self.tracker.ingest(states, time.time())
        self.source = src
        self.last_success = time.time()
        self.last_error = None
        log.info("%s: %d aircraft in the feed box (credits left %s)", src, len(self.tracker.aircraft),
                 self.remaining[src])

    async def _poll_opensky(self, client: httpx.AsyncClient) -> str:
        token = await self.tokens.get(client)
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        self.auth_mode = "oauth2" if token else "anonymous"
        try:
            r = await client.get(OPENSKY_URL, params=BBOX, headers=headers, timeout=HTTP_TIMEOUT)
        except httpx.HTTPError as exc:
            self.last_error = f"OpenSky unreachable: {type(exc).__name__}"
            log.warning(self.last_error)
            return UNREACHABLE
        self.remaining["opensky"] = r.headers.get("X-Rate-Limit-Remaining", self.remaining["opensky"])
        if r.status_code == 429:
            return self._rate_limited("opensky", r, "X-Rate-Limit-Retry-After-Seconds", "OpenSky")
        if r.status_code in (401, 403) and token:
            self.tokens.invalidate()
            self.last_error = f"OpenSky rejected token ({r.status_code}); will refresh"
            log.warning(self.last_error)
            return FAILED
        if r.status_code != 200:
            self.last_error = f"OpenSky HTTP {r.status_code}"
            log.warning(self.last_error)
            return FAILED
        try:
            body = r.json()
        except ValueError:
            self.last_error = "OpenSky returned invalid JSON"
            return FAILED
        self.opensky_time = body.get("time")
        self._accept("opensky", body.get("states") or [])
        return OK

    async def _poll_adsblol(self, client: httpx.AsyncClient) -> str:
        if time.time() < self.backoff["adsblol"]:
            return LIMITED
        headers = {"x-api-key": self.adsblol_key} if self.adsblol_key else {}
        try:
            r = await client.get(adsblol.URL, headers=headers, timeout=HTTP_TIMEOUT)
        except httpx.HTTPError as exc:
            self.last_error = f"ADSB.lol unreachable: {type(exc).__name__}"
            log.warning(self.last_error)
            return UNREACHABLE
        self.remaining["adsblol"] = r.headers.get("x-ratelimit-remaining", self.remaining["adsblol"])
        if r.status_code == 429:
            return self._rate_limited("adsblol", r, "Retry-After", "ADSB.lol")
        if r.status_code in (401, 403):
            self.last_error = f"ADSB.lol rejected the request ({r.status_code}); check ADSBLOL_API_KEY"
            log.warning(self.last_error)
            return FAILED
        if r.status_code != 200:
            self.last_error = f"ADSB.lol HTTP {r.status_code}"
            log.warning(self.last_error)
            return FAILED
        try:
            body = r.json()
        except ValueError:
            self.last_error = "ADSB.lol returned invalid JSON"
            return FAILED
        self._accept("adsblol", adsblol.to_states(body))
        return OK

    async def poll_extra(self, client: httpx.AsyncClient, ex: ExtraFeed) -> str:
        if time.time() < ex.backoff_until:
            return LIMITED
        await adsblol.gate(ex.url)  # adsb.fi's one-a-second limit is shared with the other airports
        try:
            r = await client.get(ex.url, headers=ex.headers, timeout=HTTP_TIMEOUT)
        except httpx.HTTPError as exc:
            ex.last_error = f"{ex.label} unreachable: {type(exc).__name__}"
            ex.backoff_until = time.time() + 60
            return UNREACHABLE
        if ex.used_header:
            ex.used = r.headers.get(ex.used_header, ex.used)
        if r.status_code == 429:
            try:
                wait = float(r.headers.get("Retry-After") or 60)
            except ValueError:
                wait = 60.0
            ex.backoff_until = time.time() + max(wait, ex.interval)
            ex.last_error = f"Rate limited by {ex.label} (429)"
            return LIMITED
        if r.status_code != 200:
            ex.last_error = f"{ex.label} HTTP {r.status_code}"
            ex.backoff_until = time.time() + (600 if r.status_code in (401, 403) else 30)
            return FAILED
        try:
            states = adsblol.to_states(r.json())
        except (ValueError, TypeError, AttributeError):
            ex.last_error = f"{ex.label} returned invalid data"
            return FAILED
        self.tracker.ingest(states, time.time())
        ex.count, ex.last_success, ex.last_error = len(states), time.time(), None
        return OK

    async def run_extra(self, ex: ExtraFeed):
        async with httpx.AsyncClient(headers={"User-Agent": "blr-3d-radar/1.3"}) as client:
            while True:
                started = time.time()
                if not self.idle:
                    try:
                        await self.poll_extra(client, ex)
                    except Exception as exc:  # never let the poller die
                        ex.last_error = f"Poller error: {exc}"
                        log.exception("%s poll failed", ex.name)
                await asyncio.sleep(max(1.0, ex.interval - (time.time() - started)))

    async def run(self):
        async with httpx.AsyncClient(headers={"User-Agent": "blr-3d-radar/1.1"}) as client:
            while True:
                started = time.time()
                if time.time() < self.backoff_until:
                    pass  # waiting out a 429
                elif self.idle:
                    pass  # nobody watching; save API credits
                elif time.time() - self.last_attempt < self.poll_interval - 1:
                    pass  # a page request just triggered a poll; do not double-spend credits
                else:
                    try:
                        async with _kick_lock:
                            await self.poll_once(client)
                    except Exception as exc:  # never let the poller die
                        self.last_error = f"Poller error: {exc}"
                        log.exception("poll failed")
                await asyncio.sleep(max(1.0, self.poll_interval - (time.time() - started)))


feed = LiveFeed()
airport_stats = stats.Stats(STATS_FILE)
feed.tracker.listeners.append(airport_stats.observe)
wx_feed = weather.WeatherFeed(active=lambda: not feed.idle)
HOME_ICAO = airports.active().icao
watching = viewers.Viewers()  # open tabs per airport, from the `v=` id each page polls with
pool = fields.Pool(start=os.getenv("DISABLE_POLLER") != "1", adsblol_key=ADSBLOL_API_KEY,
                   airplaneslive_key=AIRPLANESLIVE_KEY, airlabs_key=airlabs.AIRLABS_KEY)


def _other(ap: str | None) -> str | None:
    """The ICAO code when `ap` names an airport other than the home one; None for the home airport."""
    if not ap:
        return None
    try:
        icao = airports.get(ap).icao
    except airports.UnknownAirport:
        raise HTTPException(404, f"No airport record for {ap}")
    return None if icao == HOME_ICAO else icao


def _field(icao: str) -> fields.Field:
    try:
        return pool.get(icao)
    except fields.Busy as b:
        raise HTTPException(503, {"busy": True, "live": b.live, "max": pool.max_live,
                                  "message": f"{len(b.live)} airports are live right now, the most this server runs. "
                                             "Try again in a few minutes."})


async def _first_poll(f: fields.Field):
    """First visitor of an airport: wait briefly for its feed instead of answering with nothing."""
    if f.last_success or not pool.start:
        return
    try:
        async with httpx.AsyncClient(headers={"User-Agent": fields.USER_AGENT}) as client:
            await asyncio.wait_for(f.poll_once(client), timeout=8)
    except (asyncio.TimeoutError, httpx.HTTPError):
        pass
bus_feed = buses.BusFeed(active=lambda: not feed.idle)


@asynccontextmanager
async def lifespan(app: FastAPI):
    tasks = []
    if os.getenv("DISABLE_POLLER") != "1":
        tasks.append(asyncio.create_task(feed.run()))
        tasks += [asyncio.create_task(feed.run_extra(ex)) for ex in feed.extras]
        log.info("extra feeds: %s", ", ".join(e.label for e in feed.extras) or "none")
        tasks += [asyncio.create_task(wx_feed.run()), asyncio.create_task(bus_feed.run())]
    yield
    for t in tasks:
        t.cancel()
    feed.tracker.save_parked(time.time(), force=True)  # keep the last 30 s of parking across a restart
    airport_stats.save(time.time(), force=True)


app = FastAPI(title="BLR 3D Flight Radar", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1024)


class TrafficResponse(BaseModel):
    source: Literal["opensky", "adsblol", "adsbfi", "airplaneslive", "airlabs", "demo", "none"]
    requested_mode: Literal["live", "demo"]
    fallback_reason: str | None = None
    server_time: float
    poll_interval_s: float
    count: int
    flow: dict
    airport: dict
    live_status: dict
    aircraft: list[dict]
    viewers: dict = {}  # {"here": tabs watching this airport, "site": tabs on the whole site}


@app.get("/api/airport")
async def airport_record(ap: str | None = Query(None, min_length=4, max_length=4)):
    """The airport record the frontend builds its scene from; no `ap` means the airport this server watches."""
    try:
        return airports.public(ap)
    except airports.UnknownAirport:
        raise HTTPException(404, f"No airport record for {ap}. Available: {', '.join(airports.ids())}")


@app.get("/api/airports")
async def airport_index():
    """Every airport that can be opened, for the search box. Changes only when airports are built."""
    return JSONResponse({"airports": airports.index()}, headers={"Cache-Control": "public, max-age=3600"})


@app.get("/api/airport/map")
async def airport_map(request: Request, ap: str = Query(..., min_length=4, max_length=4)):
    """The airport's map (OSM geometry and roads), sent gzipped as stored; it changes only when rebuilt."""
    try:
        body = airports.map_gz(ap)
    except airports.UnknownAirport:
        raise HTTPException(404, f"No map for {ap}")
    headers = {"Cache-Control": "public, max-age=3600", "Vary": "Accept-Encoding"}
    if "gzip" not in request.headers.get("accept-encoding", ""):
        return Response(gzip.decompress(body), media_type="application/json", headers=headers)
    return Response(body, media_type="application/json", headers={**headers, "Content-Encoding": "gzip"})


@app.get("/api/traffic", response_model=TrafficResponse)
async def traffic(mode: Literal["live", "demo"] = Query("live"), ap: str | None = Query(None, min_length=4, max_length=4),
                  v: str | None = Query(None, max_length=40)):
    icao = _other(ap)
    watching.touch(v, icao or HOME_ICAO)
    if icao:
        r = await _field_traffic(icao)
        r.viewers = watching.counts(icao)
        return r
    was_idle = feed.idle
    feed.last_client_seen = time.time()
    if was_idle and mode == "live":
        # wake the poller immediately instead of waiting for the next tick
        task = asyncio.create_task(_kick())
        _background.add(task)
        task.add_done_callback(_background.discard)
    if mode == "live" and not feed.last_success and time.time() >= feed.backoff_until:
        # first visitor after a cold start: wait briefly for OpenSky instead of flashing demo data
        try:
            await asyncio.wait_for(_kick(), timeout=8)
        except asyncio.TimeoutError:
            pass
    reason = None
    if mode == "demo":
        aircraft, source = demo.snapshot(), "demo"
    elif feed.available:
        aircraft, source = feed.tracker.snapshot(), feed.source
    else:
        aircraft, source = demo.snapshot(), "demo"
        if time.time() < feed.backoff_until:
            reason = feed.last_error or "Rate limited by OpenSky"
        elif feed.last_error:
            reason = feed.last_error
        elif not feed.last_success:
            reason = "Waiting for first OpenSky response"
        else:
            reason = "OpenSky data is stale"
    return TrafficResponse(
        source=source, requested_mode=mode, fallback_reason=reason, server_time=time.time(),
        poll_interval_s=feed.poll_interval, count=len(aircraft), flow=runway_flow(aircraft),
        airport=airports.public(), live_status=feed.status(), aircraft=aircraft, viewers=watching.counts(HOME_ICAO),
    )


async def _field_traffic(icao: str) -> TrafficResponse:
    """Live traffic at another airport (no demo there: the simulator flies BLR's runways)."""
    f = _field(icao)
    await _first_poll(f)
    aircraft = f.tracker.snapshot() if f.available else []
    reason = None if f.available else (f.last_error or "Waiting for the first answer from the flight feed")
    return TrafficResponse(
        source=f.source if f.available and f.source else "none", requested_mode="live", fallback_reason=reason,
        server_time=time.time(), poll_interval_s=fields.FIELD_POLL_S, count=len(aircraft),
        flow=runway_flow(aircraft, f.site), airport=airports.public(icao), live_status=f.status(), aircraft=aircraft)


_kick_lock = asyncio.Lock()
_background: set[asyncio.Task] = set()


async def _kick():
    """On-demand poll (cold start / waking from idle), shared with the background poller."""
    if time.time() < feed.backoff_until:
        return
    if _kick_lock.locked():  # a poll is already in flight; wait for it
        async with _kick_lock:
            return
    async with _kick_lock:
        if time.time() - feed.last_attempt < feed.poll_interval - 1:
            return  # polled moment ago (possibly failed); do not hammer OpenSky per visitor
        async with httpx.AsyncClient(headers={"User-Agent": "blr-3d-radar/1.1"}) as client:
            await feed.poll_once(client)


@app.get("/api/route")
async def route(callsign: str = Query(..., min_length=3, max_length=8), mode: Literal["live", "demo"] = Query("live"),
                ap: str | None = Query(None, min_length=4, max_length=4)):
    """Origin / destination for one callsign that is currently on the radar."""
    cs = callsign.strip().upper()
    if not routes.CALLSIGN_RE.match(cs):
        return JSONResponse({"detail": "Invalid callsign"}, status_code=400)
    other = _other(ap)
    home = other or HOME_ICAO
    if other:
        f = _field(other)
        live, planes = True, f.tracker.snapshot()
    else:
        live = mode == "live" and feed.available
        planes = feed.tracker.snapshot() if live else demo.snapshot()
    ac = next((a for a in planes if (a.get("callsign") or "").strip().upper() == cs), None)
    out = {"callsign": cs, "found": False, "origin": None, "destination": None, "via": [], "plausible": None,
           "source": None if live else "demo", "error": None}
    if ac is None:
        out["error"] = "Not on the radar"
        return out
    if other and (r := f.route(cs)):  # AirLabs said where it flies: live, so it beats the route database
        out["source"] = "airlabs"
        r = routes.pick_leg(r, ac.get("category"), home)
    elif live:
        r, out["error"] = await routes.cache.lookup(cs)
        if r:
            out["source"] = r["source"]
            r = routes.pick_leg(r, ac.get("category"), home)
    else:
        r = demo.route(cs)
    if r:
        out.update(found=True, **r, plausible=routes.plausible(r, ac.get("category"), home))
    return out


def _place_of(live: bool, home: str = HOME_ICAO):
    """Board city for a callsign: from routes already cached (live) or the demo's table; never a new lookup."""
    def place(cs: str, category: str) -> str | None:
        if live:
            ok, r, _ = routes.cache.cached(cs)
            if not ok or not r:
                return None
            leg = routes.pick_leg(r, category, home)
        else:
            leg = demo.route(cs)
            if not leg:
                return None
        ap = leg["origin"] if category == "arrival" else leg["destination"]
        return ap.get("city") or ap.get("name") or ap.get("iata") or ap.get("icao")
    return place


@app.get("/api/stats")
async def airport_stats_api(mode: Literal["live", "demo"] = Query("live"),
                            ap: str | None = Query(None, min_length=4, max_length=4)):
    now = time.time()
    if icao := _other(ap):
        f = _field(icao)
        return stats.summary(f.stats.events, f.tracker.snapshot() if f.available else [], now,
                             f.stats.flights_seen(now), _place_of(True, icao), f.site) | {"source": f.source or "none"}
    if mode == "live" and feed.available:
        return stats.summary(airport_stats.events, feed.tracker.snapshot(), now, airport_stats.flights_seen(now),
                             _place_of(True)) | {"source": feed.source}
    return stats.summary(stats.demo_events(now), demo.snapshot(now), now, stats.demo_flights_seen(now),
                         _place_of(False)) | {"source": "demo"}


@app.get("/api/weather")
async def weather_api(mode: Literal["live", "demo"] = Query("live"),
                      wx: str | None = Query(None, max_length=40), ap: str | None = Query(None, min_length=4, max_length=4)):
    if icao := _other(ap):
        f = _field(icao)
        if not f.wx.metar and not f.wx.meteo and pool.start:
            try:
                async with httpx.AsyncClient(headers={"User-Agent": fields.USER_AGENT}) as client:
                    await asyncio.wait_for(f.wx.refresh(client, force=True), timeout=8)
            except (asyncio.TimeoutError, httpx.HTTPError):
                pass
        return weather.respond(f.wx.current(), wx)
    if mode == "demo":
        return weather.respond({}, wx, demo=True)
    if not wx_feed.metar and not wx_feed.meteo and os.getenv("DISABLE_POLLER") != "1":
        try:  # first visitor after a cold start: fetch now rather than answer with nothing
            async with httpx.AsyncClient(headers={"User-Agent": "blr-3d-radar/1.3"}) as client:
                await asyncio.wait_for(wx_feed.refresh(client, force=True), timeout=8)
        except (asyncio.TimeoutError, httpx.HTTPError):
            pass
    return weather.respond(wx_feed.current(), wx)


@app.get("/api/buses")
async def buses_api(all: bool = Query(False)):
    if not bus_feed.last_try and os.getenv("DISABLE_POLLER") != "1":
        try:
            async with httpx.AsyncClient(headers={"User-Agent": "blr-3d-radar/1.3"}) as client:
                await asyncio.wait_for(bus_feed.poll(client), timeout=10)
        except (asyncio.TimeoutError, httpx.HTTPError):
            pass
    return bus_feed.current(everything=all)


@app.get("/healthz")
async def healthz():
    return JSONResponse({"ok": True, "live_available": feed.available, **feed.status(), "fields": pool.status(), "viewers": len(watching.seen)})


# Static frontend last, so /api/* and /healthz win.
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")
