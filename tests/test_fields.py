"""Offline tests: live traffic at airports other than the home one (backend/fields.py) and its endpoints."""
import asyncio
import os
import sys

os.environ.setdefault("DISABLE_POLLER", "1")
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from backend import fields, geo, main, stats, tracker  # noqa: E402

NOW = 1_800_000_000.0


def adsbx(*ac, now=NOW):
    """An adsb.fi answer (ADSBexchange v2 shape, `now` in seconds, list called `aircraft`)."""
    return {"now": now, "aircraft": list(ac)}


def plane(hex_, lat, lon, alt="ground", gs=0.0, track=270.0, flight="IGO123  "):
    return {"hex": hex_, "flight": flight, "lat": lat, "lon": lon, "alt_baro": alt, "gs": gs, "track": track,
            "seen_pos": 0.5, "seen": 0.5, "t": "A20N"}


def run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def client_for(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_site_geodesy_is_local_to_each_airport():
    bom = geo.site("VABB")
    assert bom.icao == "VABB" and geo.site("VOBL") is geo.HOME
    e, n = bom.to_enu(*bom.arp)
    assert abs(e) < 1e-6 and abs(n) < 1e-6
    lon, lat = bom.from_enu(1000, -500)
    assert abs(bom.distance_m(*bom.arp, lon, lat) - 1118.03) < 0.1
    assert 89 < bom.runway_axis("09/27")[2] < 92


def test_field_reads_adsbfi_and_tracks_at_its_own_airport():
    seen = []

    def handler(req):
        seen.append(str(req.url))
        return httpx.Response(200, json=adsbx(plane("aaa111", 19.0886, 72.8600, "ground", 5.0),
                                              plane("bbb222", 19.10, 72.95, 2500, 140.0, 260.0),
                                              plane("ccc333", 13.20, 77.70, 3000, 200.0)))  # BLR: outside VABB's box

    f = fields.Field("VABB")
    async def go():
        async with client_for(handler) as c:
            return await f.poll_once(c)
    assert run(go())
    assert "opendata.adsb.fi" in seen[0] and "lat/19.088699/lon/72.867897" in seen[0]
    snap = {a["icao24"]: a for a in f.tracker.snapshot(now=NOW)}
    assert set(snap) == {"aaa111", "bbb222"}
    assert snap["aaa111"]["agl_m"] == 0 and snap["aaa111"]["on_ground"]
    assert abs(snap["bbb222"]["agl_m"] - (2500 * 0.3048 - 11.9)) < 1  # VABB's elevation, not BLR's 915 m
    assert f.source == "adsbfi" and f.available
    assert f.stats.site is f.site and f.stats.tz.utcoffset(None).total_seconds() == 330 * 60


def test_field_falls_back_to_adsblol_within_its_daily_allowance(monkeypatch):
    monkeypatch.setattr(fields, "ADSBLOL_BUDGET", fields.DailyBudget(1))

    def handler(req):
        if req.url.host == "opendata.adsb.fi":
            return httpx.Response(429, headers={"Retry-After": "120"})
        assert req.headers["x-api-key"] == "k"
        return httpx.Response(200, json={"now": NOW * 1000, "ac": [plane("ddd444", 19.09, 72.87, 1500, 120.0)]})

    f = fields.Field("VABB", adsblol_key="k")
    async def go():
        async with client_for(handler) as c:
            first = await f.poll_once(c)
            f.last_attempt = 0
            for s in f.sources:
                s.backoff_until = 0 if s.name == "adsblol" else s.backoff_until
            second = await f.poll_once(c)  # adsb.fi still backing off, ADSB.lol allowance used up
            return first, second
    first, second = run(go())
    assert first and f.source == "adsblol" and "ddd444" in f.tracker.aircraft
    assert not second and "allowance" in (f.last_error or "")


def test_pool_caps_live_airports_and_frees_idle_ones():
    pool = fields.Pool(max_live=2, start=False)
    a, b = pool.get("VABB"), pool.get("VIDP")
    assert pool.get("VABB") is a and pool.live() == ["VABB", "VIDP"]
    with pytest.raises(fields.Busy) as busy:
        pool.get("VOMM")
    assert busy.value.live == ["VABB", "VIDP"]
    b.last_client_seen -= fields.FIELD_IDLE_S + 1
    assert pool.get("VOMM").icao == "VOMM" and pool.live() == ["VABB", "VOMM"]


def test_runway_flow_and_runway_end_at_another_airport():
    bom = geo.site("VABB")
    lon, lat = bom.from_enu(-2000, 0)  # on the extended centreline west of 09/27, flying east
    rows = [{"agl_m": 300, "velocity": 70, "lon": lon, "lat": lat, "track": 90}]
    assert tracker.runway_flow(rows, bom)["runways"] == ["09"]
    e, n = bom.to_enu(72.848, 19.0884)
    assert stats.runway_end(*bom.from_enu(e - 1500, n), 90, site=bom) == "09"
    assert stats.runway_end(*bom.from_enu(e - 1500, n), 90) is None  # measured at BLR, it is nowhere near a runway


def test_api_other_airport(monkeypatch):
    pool = fields.Pool(max_live=1, start=False)
    monkeypatch.setattr(main, "pool", pool)
    c = TestClient(main.app)
    r = c.get("/api/traffic?ap=VABB").json()
    assert r["source"] == "none" and r["count"] == 0 and r["airport"]["icao"] == "VABB" and not r["airport"]["home"]
    f = pool.fields["VABB"]
    states = fields.adsblol.to_states(adsbx(plane("eee555", 19.09, 72.86, 1200, 130.0, 95.0), now=0), f.site.bbox)
    import time as _t
    states[0][3] = states[0][4] = _t.time()
    f.tracker.ingest(states, _t.time())
    f.last_success, f.source = _t.time(), "adsbfi"
    r = c.get("/api/traffic?ap=VABB").json()
    assert r["source"] == "adsbfi" and [a["icao24"] for a in r["aircraft"]] == ["eee555"]
    assert c.get("/api/stats?ap=VABB").status_code == 200
    w = c.get("/api/weather?ap=VABB").json()
    assert w["station"] == "VABB"
    busy = c.get("/api/traffic?ap=VIDP")
    assert busy.status_code == 503 and busy.json()["detail"]["live"] == ["VABB"]
    assert c.get("/api/traffic?ap=ZZZZ").status_code == 404
    home = c.get("/api/traffic?mode=demo&ap=VOBL").json()  # the home airport keeps its own feed and demo
    assert home["source"] == "demo" and home["airport"]["home"]
    assert c.get("/healthz").json()["fields"]["live"] == ["VABB"]


def test_429_without_retry_after_retries_soon():
    f = fields.Field("VABB")
    async def go():
        async with client_for(lambda req: httpx.Response(429)) as c:
            return await f.poll_once(c)
    import time as _t
    assert not run(go())
    wait = f.sources[0].backoff_until - _t.time()
    assert fields.FIELD_POLL_S - 1 < wait <= fields.RETRY_429_S + 0.5


# ---------- AirLabs top-up ----------
import json  # noqa: E402
import pathlib  # noqa: E402

from backend import airlabs  # noqa: E402

AIRLABS_BODY = json.loads((pathlib.Path(__file__).parent / "airlabs_vabb.json").read_text())


def test_airlabs_states_and_routes():
    st = airlabs.to_states(AIRLABS_BODY, 11.9)
    assert len(st) == len(AIRLABS_BODY["response"])
    a = AIRLABS_BODY["response"][0]
    s = st[0]
    assert s[0] == a["hex"] and s[1] == a["flight_icao"] and s[5] == a["lng"] and s[6] == a["lat"]
    assert abs(s[9] - a["speed"] / 3.6) < 0.01 and s[7] == a["alt"] and not s[8]
    ground = airlabs.to_states({"response": [{"hex": "abc123", "lat": 19.09, "lng": 72.86, "alt": 20, "speed": None}]}, 11.9)
    assert ground[0][8] and ground[0][7] is None
    r = airlabs.routes(AIRLABS_BODY)[a["flight_icao"]]
    assert [x["iata"] for x in r["stops"]] == [a["dep_iata"], a["arr_iata"]]
    bom = next(x for x in r["stops"] if x["icao"] == "VABB")
    assert bom["city"] == "Mumbai" and bom["lat"]


def _feeds(fi_planes, calls):
    def handler(req):
        calls.append(req.url.host)
        if req.url.host == "airlabs.co":
            assert req.url.params["api_key"] == "k" and req.url.params["bbox"].startswith("18.639,")
            now = __import__("time").time()
            return httpx.Response(200, json={"response": [{**x, "updated": now - 14} for x in AIRLABS_BODY["response"]]})
        return httpx.Response(200, json=adsbx(*fi_planes, now=__import__("time").time()))
    return handler


def test_airlabs_tops_up_a_thin_airport_within_its_pace(monkeypatch):
    monkeypatch.setattr(airlabs, "BUDGET", airlabs.Budget(2))
    f = fields.Field("VABB", airlabs_key="k")
    calls = []
    async def go(n):
        async with client_for(_feeds([plane("aaa111", 19.0886, 72.86, "ground", 5.0)], calls)) as c:
            for _ in range(n):
                f.last_attempt = 0
                await f.poll_once(c)
    run(go(2))
    assert calls.count("airlabs.co") == 1  # thin, but the second poll is inside AIRLABS_EVERY_S
    assert len(f.tracker.aircraft) == 1 + len(AIRLABS_BODY["response"])
    a = AIRLABS_BODY["response"][0]
    assert f.route(a["flight_icao"])["source"] == "airlabs"
    assert f.status()["extra_sources"]["airlabs"]["used_today"] == 1
    f.airlabs_at -= airlabs.AIRLABS_EVERY_S + 1
    run(go(1))
    f.airlabs_at -= airlabs.AIRLABS_EVERY_S + 1
    run(go(1))
    assert calls.count("airlabs.co") == 2 and "allowance" in f.airlabs_error  # daily cap of 2


def test_airlabs_not_called_when_the_free_feed_is_busy(monkeypatch):
    monkeypatch.setattr(airlabs, "BUDGET", airlabs.Budget(5))
    f = fields.Field("VABB", airlabs_key="k")
    calls = []
    busy = [plane(f"b{i:05d}", 19.05 + i * 0.01, 72.80, 2000, 120.0) for i in range(6)]
    async def go():
        async with client_for(_feeds(busy, calls)) as c:
            await f.poll_once(c)
    run(go())
    assert "airlabs.co" not in calls and "airlabs" in f.status()["extra_sources"]


def test_no_key_no_airlabs():
    f = fields.Field("VABB")
    assert "airlabs" not in f.status()["extra_sources"] and f.tracker.stale_s == 60


def test_request_urls_are_not_logged():
    import logging
    assert logging.getLogger("httpx").getEffectiveLevel() >= logging.WARNING  # AirLabs' key rides in the URL
