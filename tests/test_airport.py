"""Airport record: loading, /api/airport, and runway flow for any runway set."""
import os
import sys

os.environ.setdefault("DISABLE_POLLER", "1")
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from backend import airport, tracker  # noqa: E402
from backend.main import app  # noqa: E402


def make(runways, arp=(10.0, 50.0), **scene):
    ends = lambda n, a, b: {"name": n, "width_m": 45, "ends": [{"id": a[0], "lon": a[1], "lat": a[2]}, {"id": b[0], "lon": b[1], "lat": b[2]}]}  # noqa: E731
    return airport.Airport({"icao": "TEST", "arp": list(arp), "elevation_m": 10, "tz": {}, "feed": {"bbox": {}},
                            "weather": {}, "scene": scene, "runways": [ends(*r) for r in runways]})


def test_vobl_record_and_api():
    c = TestClient(app)
    r = c.get("/api/airport?ap=VOBL").json()
    assert r["icao"] == "VOBL" and r["iata"] == "BLR" and r["elevation_m"] == 915
    assert [g["ends"] for g in r["flow_groups"]] == [["09L", "09R"], ["27R", "27L"]]
    assert 89 < r["runways"][0]["ends"][0]["heading"] < 92
    assert c.get("/api/airport").json()["icao"] == r["icao"]  # no ap: the airport this server watches
    assert c.get("/api/airport?ap=ZZZZ").status_code == 404
    assert c.get("/api/airport?ap=..%2Fx").status_code in (404, 422)
    assert c.get("/api/traffic?mode=demo").json()["flow"]["direction"] in ("09", "27", None)


def test_record_validation():
    with pytest.raises(airport.UnknownAirport):
        airport.get("NOPE")
    with pytest.raises(ValueError):
        airport._validate({"icao": "VOBL"}, "VOBL")


def test_island_radius_falls_back_to_runway_reach():
    ap = make([("04/22", ("04", 10.0, 50.0), ("22", 10.02, 50.02))])
    assert ap.island_radius_m() > 2000
    assert make([("04/22", ("04", 10.0, 50.0), ("22", 10.02, 50.02))], island_radius_m=1234).island_radius_m() == 1234


def test_flow_groups_single_runway_and_crossing_pair():
    # one north-south runway; two crossing runways
    ns = make([("18/36", ("36", 10.0, 49.98), ("18", 10.0, 50.02))])
    assert sorted(g["key"] for g in ns.flow_groups()) == ["18", "36"]
    assert {g["word"] for g in ns.flow_groups()} == {"northbound", "southbound"}
    cross = make([("09/27", ("09", 9.98, 50.0), ("27", 10.02, 50.0)), ("18/36", ("36", 10.0, 49.98), ("18", 10.0, 50.02))])
    assert len(cross.flow_groups()) == 4


def test_runway_flow_votes_per_end(monkeypatch):
    ap = make([("18/36", ("36", 10.0, 49.98), ("18", 10.0, 50.02)), ("04/22", ("04", 9.99, 49.99), ("22", 10.01, 50.01))],
              arp=(10.0, 50.0))
    monkeypatch.setattr(tracker, "AP", ap)
    monkeypatch.setattr(tracker, "ARP", ap.arp_t)
    ac = lambda t: {"agl_m": 300, "velocity": 70, "lon": 10.0, "lat": 50.0, "track": t}  # noqa: E731
    f = tracker.runway_flow([ac(180), ac(179), ac(0)])
    assert f["direction"] == "18" and f["runways"] == ["18"] and "southbound" in f["label"]
    f = tracker.runway_flow([ac(45), ac(44), ac(46), ac(180)])
    assert f["direction"] == "04" and "north-eastbound" in f["label"]
    assert tracker.runway_flow([ac(100)])["direction"] is None
