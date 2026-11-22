"""Offline tests: OpenSky polling (OAuth, 429 backoff, errors), enrichment, demo mode, API."""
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


def make_feed(handler, client_id=None, secret=None):
    feed = main.LiveFeed()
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
