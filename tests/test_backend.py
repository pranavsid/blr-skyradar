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
    feed = main.LiveFeed(live_source=live_source, adsblol_key=adsblol_key, extras=[])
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
    s = demo.snapshot(1_700_000_000.0)  # fixed time: the always-on-final A380 is in view
    flying = [a for a in s if not a["parked"]]
    parked = [a for a in s if a["parked"]]
    assert 10 <= len(flying) <= 12
    assert len(parked) == len(demo.PARKED_FLEET) and all(a["stand"] for a in parked)
    assert len({a["stand"] for a in parked}) == len(parked)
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


def vrs_body(cs, stops):
    return {"callsign": cs, "airline_code": cs[:3], "_airports": [
        {"icao": i, "iata": a, "name": f"{a} Airport", "location": a.title(), "countryiso2": "IN",
         "lat": 10.0 + n, "lon": 77.0} for n, (i, a) in enumerate(stops)]}


def test_route_cache_vrs_first_hits_misses_dedup_and_budget(monkeypatch):
    from backend import routes
    calls = []

    def handler(req):
        calls.append(req.url.host + req.url.path)
        if req.url.path.endswith("/AK/AKJ1572.json"):
            return httpx.Response(200, json=vrs_body("AKJ1572", [("VEGK", "GOP"), ("VOBL", "BLR")]))
        return httpx.Response(404)

    monkeypatch.setattr(routes, "USE_ADSBDB", False)
    cache = routes.RouteCache()
    cache._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    async def go():
        a, b = await asyncio.gather(cache.lookup("AKJ1572"), cache.lookup("AKJ1572"))
        assert a == b and a[1] is None and a[0]["source"] == "vrs"
        assert [x["iata"] for x in a[0]["stops"]] == ["GOP", "BLR"]
        assert (await cache.lookup("AKJ1572"))[0]["stops"][1]["iata"] == "BLR"  # cached
        assert await cache.lookup("ZZZ999") == (None, None)  # unknown, cached as a miss
        assert await cache.lookup("ZZZ999") == (None, None)
        monkeypatch.setattr(routes, "MAX_UPSTREAM_PER_MIN", 2)
        route, err = await cache.lookup("ABC123")
        assert route is None and "busy" in err
    run(go())
    # adsbdb is never asked while ROUTES_ADSBDB is off
    assert calls == ["vrs-standing-data.adsb.lol/routes/AK/AKJ1572.json", "vrs-standing-data.adsb.lol/routes/ZZ/ZZZ999.json"]


def test_route_adsbdb_fallback_only_when_enabled(monkeypatch):
    from backend import routes

    def handler(req):
        if req.url.host == "api.adsbdb.com":
            return httpx.Response(200, json=ADSBDB_BODY)
        return httpx.Response(404)

    monkeypatch.setattr(routes, "USE_ADSBDB", True)
    cache = routes.RouteCache()
    cache._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    route, err = run(cache.lookup("UAE568"))
    assert err is None and route["source"] == "adsbdb"
    assert [x["iata"] for x in route["stops"]] == ["DXB", "BLR"]


def test_pick_leg_multi_stop_and_reversed():
    from backend import routes
    r = routes.parse_vrs(vrs_body("AXB2882", [("VEIM", "IMF"), ("VEGT", "GAU"), ("VOBL", "BLR")]))
    leg = routes.pick_leg(r, "arrival")
    assert (leg["origin"]["iata"], leg["destination"]["iata"]) == ("GAU", "BLR") and routes.plausible(leg, "arrival")
    thru = routes.parse_vrs(vrs_body("IGO9", [("VOHS", "HYD"), ("VOBL", "BLR"), ("VOCI", "COK")]))
    assert routes.pick_leg(thru, "departure")["destination"]["iata"] == "COK"
    assert routes.pick_leg(thru, "arrival")["origin"]["iata"] == "HYD"
    rev = routes.parse_vrs(vrs_body("AXB1894", [("VOCI", "COK"), ("VOBL", "BLR")]))
    assert routes.plausible(routes.pick_leg(rev, "departure"), "departure") is False  # stale, flagged
    away = routes.parse_vrs(vrs_body("IGO2456", [("VOHS", "HYD"), ("VIDP", "DEL")]))
    leg = routes.pick_leg(away, "arrival")
    assert leg["origin"]["iata"] == "HYD" and routes.plausible(leg, "arrival") is False
    assert leg["origin"]["country"] == "India"
    for bad in (None, [], {"_airports": "x"}, {"_airports": [{"icao": "VOBL"}]}, {"_airports": [{"iata": "X"}, {}]}):
        assert routes.parse_vrs(bad) is None


def test_extra_feeds_merge_seconds_clock_and_backoff():
    now = time.time()
    fi = {"now": now, "aircraft": [
        {"hex": "800b61", "flight": "AXB2963 ", "lat": 13.25, "lon": 77.60, "alt_baro": 11000, "gs": 290.0,
         "track": 231.0, "seen_pos": 0.5, "category": "A3"},
        {"hex": "800c00", "flight": "AKJ1572 ", "lat": 13.20, "lon": 77.70, "alt_baro": "ground", "gs": 8.0,
         "track": 90.0, "seen_pos": 0.1, "category": "A3"}]}
    seen = []

    def handler(req):
        seen.append(dict(req.headers))
        if req.url.host == "opendata.adsb.fi":
            return httpx.Response(200, json=fi)
        return httpx.Response(429, headers={"Retry-After": "45"})

    fia = main.ExtraFeed("flyitaly", "FlyItalyADSB", "https://api.flyitalyadsb.com/v2/x", 10, {"X-Api-Key": "K"})
    adsbfi = main.ExtraFeed("adsbfi", "adsb.fi", "https://opendata.adsb.fi/api/v2/x", 6)
    feed = main.LiveFeed(live_source="adsblol", extras=[adsbfi, fia])
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    assert run(feed.poll_extra(client, adsbfi)) == main.OK
    assert feed.available and adsbfi.count == 2
    snap = {a["icao24"]: a for a in feed.tracker.snapshot(now=now)}
    assert snap["800c00"]["on_ground"] and snap["800b61"]["callsign"] == "AXB2963"
    assert run(feed.poll_extra(client, fia)) == main.LIMITED and seen[-1]["x-api-key"] == "K"
    assert 40 < fia.backoff_until - time.time() <= 45
    st = feed.status()["extra_sources"]
    assert st["adsbfi"]["ok"] and not st["flyitaly"]["ok"]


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


def test_ground_heading_held_when_stopped():
    tr = Tracker()
    t0 = time.time() - 60
    s = list(STATE); s[3] = s[4] = t0; s[8] = True; s[9] = 8.0; s[10] = 92.0  # taxiing east
    tr.ingest([s], now=t0)
    s = list(STATE); s[3] = s[4] = t0 + 15; s[8] = True; s[9] = 0.4; s[10] = 251.0  # stopped: track is noise
    tr.ingest([s], now=t0 + 15)
    assert tr.snapshot()[0]["track"] == 92.0
    s = list(STATE); s[3] = s[4] = t0 + 30; s[8] = True; s[9] = 6.0; s[10] = 180.0  # moving again
    tr.ingest([s], now=t0 + 30)
    assert tr.snapshot()[0]["track"] == 180.0


# ---------- parked aircraft on stands ----------
from backend.stands import Stand  # noqa: E402
from backend.geo import from_enu  # noqa: E402

STANDS = [Stand("1", 0.0, 0.0, 180.0), Stand("2", 0.0, 80.0, 180.0), Stand("3", 200.0, 0.0, 90.0)]


def ground_state(icao, e, n, t, vel=0.0, cs="IGO123"):
    lon, lat = from_enu(e, n)
    return [icao, cs, "India", t, t, lon, lat, None, True, vel, 0.0, 0.0, None, None, "1000", False, 0]


def test_silent_on_stand_is_parked_and_heard_again_unparks():
    tr = Tracker(stand_list=STANDS)
    t0 = 1_700_000_000.0
    tr.ingest([ground_state("aaa001", 5, 5, t0)], now=t0)
    assert tr.aircraft["aaa001"].stand == "1"
    tr.ingest([], now=t0 + 120)  # fell silent
    assert "aaa001" not in tr.aircraft and tr.parked["aaa001"].stand == "1"
    p = tr.snapshot(now=t0 + 120)[0]
    assert p["parked"] and not p["parked_assumed"] and p["track"] == 180.0
    assert tr.parked["aaa001"].parked_until == t0 + 16 * 3600  # from when it was last heard
    tr.ingest([ground_state("aaa001", 5, 30, t0 + 200, vel=8.0)], now=t0 + 200)  # heard taxiing out
    assert "aaa001" not in tr.parked and tr.aircraft["aaa001"].stand is None
    assert not tr.snapshot(now=t0 + 200)[0]["parked"]


def test_silent_taxiing_is_assumed_parked_on_nearest_free_stand():
    tr = Tracker(stand_list=STANDS)
    t0 = 1_700_000_000.0
    tr.ingest([ground_state("aaa001", 5, 5, t0)], now=t0)
    tr.ingest([ground_state("bbb002", 10, 10, t0, vel=8.0)], now=t0)  # taxiing near stand 1
    tr.ingest([], now=t0 + 120)
    assert tr.parked["aaa001"].stand == "1"
    b = tr.parked["bbb002"]
    assert b.stand == "2" and b.assumed and b.parked_until == t0 + 3 * 3600
    tr.prune(t0 + 3 * 3600 + 1)
    assert "bbb002" not in tr.parked and "aaa001" in tr.parked


def test_heard_on_stand_evicts_parked():
    tr = Tracker(stand_list=STANDS)
    t0 = 1_700_000_000.0
    tr.ingest([ground_state("aaa001", 0, 0, t0)], now=t0)
    tr.ingest([], now=t0 + 120)
    assert "aaa001" in tr.parked
    tr.ingest([ground_state("ccc003", 3, -4, t0 + 130)], now=t0 + 130)  # another aircraft heard on stand 1
    assert "aaa001" not in tr.parked and tr.aircraft["ccc003"].stand == "1"


def test_parked_survives_restart(tmp_path):
    f = tmp_path / "parked.json"
    now = time.time()
    tr = Tracker(parked_file=f, stand_list=STANDS)
    tr.ingest([ground_state("aaa001", 200, 2, now - 120)], now=now - 120)
    tr.ingest([], now=now)
    tr.save_parked(now, force=True)
    assert f.exists()
    tr2 = Tracker(parked_file=f, stand_list=STANDS)
    a = tr2.parked["aaa001"]
    assert a.stand == "3" and a.track == 90.0 and a.parked_until == tr.parked["aaa001"].parked_until
    assert a.parked_since == tr.parked["aaa001"].parked_since and a.callsign == "IGO123"


def test_padded_callsign_is_cleaned_and_empty_keeps_last():
    tr = Tracker()
    t0 = time.time()
    s = list(STATE); s[1] = "IGO6432 "; s[3] = s[4] = t0
    tr.ingest([s], now=t0)
    s = list(STATE); s[1] = "@@@@@@@@"; s[3] = s[4] = t0 + 5
    tr.ingest([s], now=t0 + 5)
    assert tr.snapshot()[0]["callsign"] == "IGO6432"
    s = list(STATE); s[0] = "800abc"; s[1] = "@@@@@@@@"; s[3] = s[4] = t0 + 5
    tr.ingest([s], now=t0 + 5)
    assert {a["icao24"]: a["callsign"] for a in tr.snapshot()}["800abc"] == "800ABC"  # the hex stands in


# ---------- ground track: feeds send none, or a stale one ----------
def _ground(icao, e, n, t, vel, trk):
    s = ground_state(icao, e, n, t, vel=vel)
    s[10] = trk
    return s


def test_takeoff_roll_without_track_follows_the_runway():
    """Taxied north onto the runway, then rolled east with no track in the reports: drawn heading east."""
    tr = Tracker(stand_list=STANDS)
    t0 = 1_700_000_000.0
    tr.ingest([_ground("ccc003", 0, -300, t0, 8.0, 0.0)], now=t0)  # taxiing north on a link taxiway
    tr.ingest([_ground("ccc003", 0, -200, t0 + 12, 8.0, 0.0)], now=t0 + 12)
    for i, t in enumerate((20, 26, 32)):  # lined up, rolling east, the feed sends no track
        tr.ingest([_ground("ccc003", 100 + 250 * i, 0, t0 + t, 30.0 + 15 * i, None)], now=t0 + t)
    assert 85 < tr.aircraft["ccc003"].track < 95


def test_stale_ground_track_is_replaced_by_the_direction_moved():
    tr = Tracker(stand_list=STANDS)
    t0 = 1_700_000_000.0
    tr.ingest([_ground("ddd004", 1000, 0, t0, 40.0, 90.0)], now=t0)
    tr.ingest([_ground("ddd004", 1300, 0, t0 + 6, 50.0, 2.0)], now=t0 + 6)  # still says the taxi heading
    assert 85 < tr.aircraft["ddd004"].track < 95
    tr.ingest([_ground("ddd004", 1310, 0, t0 + 7, 50.0, 100.0)], now=t0 + 7)  # moved too little to judge
    assert tr.aircraft["ddd004"].track == 100.0


def test_airborne_track_from_the_feed_is_kept():
    tr = Tracker(stand_list=STANDS)
    t0 = 1_700_000_000.0
    a = _ground("eee005", 0, 0, t0, 80.0, 90.0)
    a[8], a[7] = False, 1200.0
    b = list(a)
    b[3] = b[4] = t0 + 10
    b[5], b[6] = from_enu(500, 400)
    b[10] = 60.0  # crabbing in wind: the track it reports beats the line between two reports
    tr.ingest([a], now=t0)
    tr.ingest([b], now=t0 + 10)
    assert tr.aircraft["eee005"].track == 60.0
