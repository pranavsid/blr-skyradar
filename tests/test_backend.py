"""Offline tests: OpenSky + ADSB.lol polling (OAuth, failover, 429 backoff), enrichment, demo, API."""
import asyncio
import os
import time

import httpx
import pytest

os.environ["DISABLE_POLLER"] = "1"

from backend import main  # noqa: E402
from backend.tracker import Tracker  # noqa: E402

STATE = ["800a51", "IGO512  ", "India", 0, 0, 77.60, 13.205, 1500.0, False, 75.0, 90.0, -3.5, None, 1520.0, "2101", False, 0]


def run(coro):
    return asyncio.run(coro)


def make_feed(handler, client_id=None, secret=None, live_source="opensky", adsblol_key=None):
    feed = main.LiveFeed(live_source=live_source, adsblol_key=adsblol_key)
    feed.tokens = main.TokenManager(client_id, secret)
    return feed, httpx.AsyncClient(transport=httpx.MockTransport(handler))


def test_anonymous_success_and_enrichment():
    now = time.time()
    s = list(STATE); s[3] = s[4] = now

    def handler(req):
        assert "Authorization" not in req.headers
        assert req.url.params["lamin"] == "12.75" and req.url.params["lomax"] == "78.15"
        return httpx.Response(200, json={"time": int(now), "states": [s]}, headers={"X-Rate-Limit-Remaining": "399"})

    feed, client = make_feed(handler)
    run(feed.poll_once(client))
    assert feed.available and feed.auth_mode == "anonymous" and feed.rate_limit_remaining == "399"
    a = feed.tracker.snapshot()[0]
    assert a["airline"] == "IndiGo" and a["color"] == "#1d4ed8" and a["model"] == "a320.glb"
    assert a["agl_m"] == pytest.approx(1500 - 915, abs=0.2)  # baro preferred over geo
    assert a["pitch"] == pytest.approx(-2.67, abs=0.05)  # atan2(-3.5, 75)
    assert a["category"] == "arrival"


def test_oauth_token_used_and_cached():
    calls = {"token": 0}

    def handler(req):
        if "openid-connect/token" in str(req.url):
            calls["token"] += 1
            body = req.content.decode()
            assert "grant_type=client_credentials" in body and "client_id=abc" in body
            return httpx.Response(200, json={"access_token": "T0K", "expires_in": 1800})
        assert req.headers["Authorization"] == "Bearer T0K"
        return httpx.Response(200, json={"time": 1, "states": []})

    feed, client = make_feed(handler, "abc", "xyz")
    run(feed.poll_once(client)); run(feed.poll_once(client))
    assert calls["token"] == 1 and feed.auth_mode == "oauth2"


def test_token_failure_falls_back_to_anonymous():
    def handler(req):
        if "openid-connect/token" in str(req.url):
            return httpx.Response(401, json={"error": "invalid_client"})
        assert "Authorization" not in req.headers
        return httpx.Response(200, json={"time": 1, "states": []})

    feed, client = make_feed(handler, "abc", "bad")
    run(feed.poll_once(client))
    assert feed.available and feed.auth_mode == "anonymous"


def test_429_sets_backoff_from_header():
    def handler(req):
        return httpx.Response(429, headers={"X-Rate-Limit-Retry-After-Seconds": "120"})

    feed, client = make_feed(handler)
    run(feed.poll_once(client))
    assert 115 < feed.backoff_until - time.time() <= 120
    assert not feed.available and "429" in feed.last_error


def test_unreachable_sets_error():
    def handler(req):
        raise httpx.ConnectError("boom")

    feed, client = make_feed(handler)
    run(feed.poll_once(client))
    assert not feed.available and "unreachable" in feed.last_error


def test_trail_buffer_bank_and_prune():
    tr = Tracker()
    t0 = time.time() - 49 * 15
    for i in range(50):
        s = list(STATE); s[3] = s[4] = t0 + i * 15; s[10] = (90 + i * 30) % 360  # 2 deg/s right turn
        tr.ingest([s], now=t0 + i * 15)
    a = tr.snapshot()[0]
    assert len(a["trail"]) == 40 and len(a["trail"][0]) == 3
    assert a["roll"] > 10  # right bank for a right turn
    s = list(STATE); s[3] = s[4] = t0 + 49 * 15  # duplicate report must not decay the bank
    tr.ingest([s], now=t0 + 49 * 15 + 5)
    assert tr.snapshot()[0]["roll"] == a["roll"]
    assert tr.snapshot(now=t0 + 49 * 15 + 61) == []  # stale position hidden
    tr.prune(t0 + 49 * 15 + 186)
    assert tr.aircraft == {}


def test_demo_snapshot():
    from backend import demo
    s = demo.snapshot()
    assert 10 <= len(s) <= 12
    cats = {a["category"] for a in s}
    assert {"arrival", "departure", "overflight"} <= cats
    assert any(a["model"] == "a380.glb" for a in s)


def test_api_demo_and_fallback():
    from fastapi.testclient import TestClient
    main.feed.live_source = "opensky"  # keep the test offline (auto would try ADSB.lol)
    main.feed.last_success = 0
    main.feed.backoff_until = time.time() + 60  # simulate a 429 so no real network call is made
    main.feed.last_error = "Rate limited by OpenSky (429), retrying in 60 s"
    with TestClient(main.app) as c:
        r = c.get("/api/traffic?mode=demo").json()
        assert r["source"] == "demo" and r["fallback_reason"] is None
        r = c.get("/api/traffic").json()
        assert r["source"] == "demo" and "429" in r["fallback_reason"]
        assert r["flow"]["direction"] in ("09", None)
        assert c.get("/").status_code == 200 and c.get("/models/a380.glb").status_code == 200
        assert c.get("/healthz").json()["ok"] is True


def test_altitude_prefers_baro_and_corrects_geo():
    from backend.tracker import msl_altitude, GEOID_UNDULATION_M
    assert msl_altitude(1200.0, 1100.0) == 1200.0
    assert msl_altitude(None, 1000.0) == 1000.0 - GEOID_UNDULATION_M
    assert msl_altitude(None, None) is None


def adsblol_body(now_ms):
    return {"now": now_ms, "msg": "No error", "ac": [
        {"hex": "800b61", "flight": "AXB2963 ", "t": "A320", "r": "VT-EXC", "lat": 13.25, "lon": 77.60,
         "alt_baro": 12000, "alt_geom": 12550, "gs": 300.0, "track": 230.0, "baro_rate": -1000,
         "seen_pos": 1.0, "seen": 0.5, "squawk": "2634", "category": "A3", "roll": -12.5},
        {"hex": "800a00", "flight": "IGO1 ", "t": "A21N", "lat": 13.199, "lon": 77.70, "alt_baro": "ground",
         "gs": 12.0, "track": 90.0, "seen_pos": 0.2, "seen": 0.2, "category": "A3"},
        {"hex": "0c0001", "flight": "TXLU01", "lat": 13.2, "lon": 77.7, "alt_baro": "ground", "category": "C1"},
        {"hex": "800fff", "flight": "FAR1", "lat": 14.5, "lon": 77.7, "alt_baro": 30000, "category": "A3"},
    ]}


def test_adsblol_conversion_units_bbox_and_type_model():
    from backend import adsblol
    states = adsblol.to_states(adsblol_body(1_000_000_000_000))
    assert [s[0] for s in states] == ["800b61", "800a00"]  # vehicle and out-of-box aircraft dropped
    s = states[0]
    assert s[7] == pytest.approx(12000 * 0.3048) and s[9] == pytest.approx(300 * 0.514444)
    assert s[11] == pytest.approx(-1000 * 0.00508) and s[3] == pytest.approx(1_000_000_000 - 1.0)
    assert states[1][8] is True and states[1][7] is None
    tr = Tracker(); tr.ingest(states, now=1_000_000_000)
    snap = {a["icao24"]: a for a in tr.snapshot(now=1_000_000_000)}
    axb = snap["800b61"]
    assert axb["airline"] == "Air India Express" and axb["model"] == "a320.glb"  # type beats callsign (b737)
    assert axb["model_label"] == "Airbus A320" and axb["registration"] == "VT-EXC"
    assert axb["roll"] == pytest.approx(-12.5)  # measured bank used when reported
    assert snap["800a00"]["on_ground"] and snap["800a00"]["model_label"] == "Airbus A321neo"


def test_auto_switches_to_adsblol_when_opensky_blocked():
    calls = []

    def handler(req):
        calls.append(req.url.host)
        if req.url.host == "opensky-network.org":
            raise httpx.ConnectTimeout("blocked")
        assert req.headers["x-api-key"] == "KEY123"
        return httpx.Response(200, json=adsblol_body(int(time.time() * 1000)),
                              headers={"x-ratelimit-remaining": "998"})

    feed, client = make_feed(handler, live_source="auto", adsblol_key="KEY123")
    run(feed.poll_once(client))
    assert calls == ["opensky-network.org", "api.adsb.lol"]
    assert feed.available and feed.source == "adsblol" and feed.rate_limit_remaining == "998"
    st = feed.status()
    assert st["opensky_blocked"] and st["auth"] == "api_key" and st["poll_interval_s"] == 30
    run(feed.poll_once(client))  # next cycle skips the blocked OpenSky entirely
    assert calls[2:] == ["api.adsb.lol"]


def test_auto_uses_adsblol_while_opensky_rate_limited():
    def handler(req):
        if req.url.host == "opensky-network.org":
            return httpx.Response(429, headers={"X-Rate-Limit-Retry-After-Seconds": "600"})
        assert "x-api-key" not in req.headers  # no key configured
        return httpx.Response(200, json=adsblol_body(int(time.time() * 1000)))

    feed, client = make_feed(handler, live_source="auto")
    run(feed.poll_once(client))
    assert feed.source == "adsblol" and feed.available and feed.pick_source() == "adsblol"


def test_adsblol_429_backoff():
    def handler(req):
        return httpx.Response(429, headers={"Retry-After": "90"})

    feed, client = make_feed(handler, live_source="adsblol")
    run(feed.poll_once(client))
    assert 85 < feed.backoff_until - time.time() <= 90 and "ADSB.lol" in feed.last_error


ADSBDB_BODY = {"response": {"flightroute": {
    "callsign": "UAE568",
    "origin": {"iata_code": "DXB", "icao_code": "OMDB", "name": "Dubai International Airport",
               "municipality": "Dubai", "country_name": "United Arab Emirates", "latitude": 25.25, "longitude": 55.36},
    "destination": {"iata_code": "BLR", "icao_code": "VOBL", "name": "Kempegowda International Airport",
                    "municipality": "Bangalore", "country_name": "India", "latitude": 13.20, "longitude": 77.71}}}}


def test_route_parse_and_plausibility():
    from backend import routes
    r = routes.parse_adsbdb(ADSBDB_BODY)
    assert r["origin"]["iata"] == "DXB" and r["destination"]["icao"] == "VOBL" and r["origin"]["lat"] == 25.25
    assert routes.parse_adsbdb({"response": "unknown callsign"}) is None
    assert routes.plausible(r, "arrival") is True and routes.plausible(r, "departure") is False
    assert routes.plausible(r, "overflight") is None


def test_route_cache_hits_misses_dedup_and_budget(monkeypatch):
    from backend import routes
    calls = []

    def handler(req):
        calls.append(req.url.path)
        if req.url.path.endswith("UAE568"):
            return httpx.Response(200, json=ADSBDB_BODY)
        return httpx.Response(404, json={"response": "unknown callsign"})

    cache = routes.RouteCache()
    cache._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    async def go():
        a, b = await asyncio.gather(cache.lookup("UAE568"), cache.lookup("UAE568"))
        assert a == b and a[0]["origin"]["iata"] == "DXB" and a[1] is None
        assert (await cache.lookup("UAE568"))[0]["destination"]["iata"] == "BLR"  # cached
        assert await cache.lookup("ZZZ999") == (None, None)  # unknown, cached as a miss
        assert await cache.lookup("ZZZ999") == (None, None)
        monkeypatch.setattr(routes, "MAX_UPSTREAM_PER_MIN", len(calls))
        route, err = await cache.lookup("ABC123")
        assert route is None and "busy" in err
    run(go())
    assert calls == ["/v0/callsign/UAE568", "/v0/callsign/ZZZ999"]


def test_route_upstream_error_is_short_cached():
    from backend import routes

    def handler(req):
        raise httpx.ConnectError("boom")

    cache = routes.RouteCache()
    cache._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    route, err = run(cache.lookup("IGO512"))
    assert route is None and "unreachable" in err
    assert cache._cache["IGO512"][0] - time.time() <= routes.ERROR_TTL_S
    # a repeat inside the error window must still report the error, not "no route"
    route, err = run(cache.lookup("IGO512"))
    assert route is None and "unreachable" in err


def test_parse_adsbdb_tolerates_odd_shapes():
    from backend import routes
    for bad in ([], "x", None, {"response": []}, {"response": {"flightroute": "x"}},
                {"response": {"flightroute": {"origin": "x", "destination": []}}}):
        assert routes.parse_adsbdb(bad) is None
    ok = routes.parse_adsbdb({"response": {"flightroute": {
        "origin": {"icao_code": "OMDB", "iata_code": "DXB", "latitude": "25.25", "longitude": None},
        "destination": {"icao_code": "VOBL", "iata_code": "BLR", "municipality": 5}}}})
    assert ok["origin"]["lat"] == 25.25 and ok["origin"]["lon"] is None
    assert ok["destination"]["city"] == ""


def test_api_route_demo_and_validation():
    from fastapi.testclient import TestClient
    from backend import demo
    main.feed.live_source = "opensky"
    main.feed.last_success = 0
    main.feed.backoff_until = time.time() + 60
    snap = {a["callsign"]: a for a in demo.snapshot()}
    cs = next(iter(snap))
    with TestClient(main.app) as c:
        r = c.get(f"/api/route?callsign={cs}&mode=demo").json()
        _, o, d = demo.DEMO_INFO[cs]
        assert r["found"] and r["source"] == "demo"
        assert r["origin"]["icao"] == o and r["destination"]["icao"] == d
        if snap[cs]["category"] in ("arrival", "departure"):
            assert r["plausible"] is True
        assert c.get("/api/route?callsign=AB%2F..%2Fx&mode=demo").status_code in (400, 422)
        gone = c.get("/api/route?callsign=NOPE123&mode=demo").json()
        assert not gone["found"] and gone["error"] == "Not on the radar"
        # live mode with no live data never calls adsbdb for unknown callsigns
        assert c.get("/api/route?callsign=NOPE123").json()["error"] == "Not on the radar"


def test_demo_types_pick_new_models():
    from backend import airlines
    assert airlines.lookup("IGO2147", "A21N")["model"] == "a321.glb"
    assert airlines.lookup("AIC804", "B77W")["model"] == "b777.glb"
    assert airlines.lookup("IGO6193", "AT76")["model"] == "atr.glb"
    assert airlines.lookup("VTABC")["model"] == "bizjet.glb"
    import pathlib
    models = pathlib.Path(main.STATIC_DIR) / "models"
    for _, (model, _) in airlines.TYPES.items():
        assert (models / model).exists(), model
