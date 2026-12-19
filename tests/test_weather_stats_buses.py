"""Offline tests: METAR parsing and the weather line, airport movement stats, BMTC bus filtering, their APIs."""
import os
import time
from datetime import datetime, timezone

import pytest

os.environ["DISABLE_POLLER"] = "1"

from fastapi.testclient import TestClient  # noqa: E402

from backend import buses, main, stats, weather  # noqa: E402
from backend.geo import FIELD_ELEV_M, from_enu, runway_axis, to_enu  # noqa: E402
from backend.stands import Stand  # noqa: E402
from backend.tracker import Tracker  # noqa: E402

NOW = datetime(2026, 12, 19, 14, 30, tzinfo=timezone.utc)


# ---------- METAR ----------
def test_metar_typical_vobl():
    w = weather.parse_metar("METAR VOBL 191400Z 08010KT 6000 FEW012 22/14 Q1020 NOSIG", NOW)
    assert w["station"] == "VOBL" and w["time"] == "2026-12-19T14:00:00Z"
    assert w["wind"] == {"dir": 80, "kt": 10, "gust": None}
    assert w["vis_m"] == 6000 and w["cloud"] == ["FEW012"] and w["cover"] == 0.2
    assert (w["temp"], w["dew"], w["qnh"], w["wx"]) == (22, 14, 1020, [])
    assert weather.weather_line(weather.merge(w, None)) == "22°, some cloud, fresh wind from the east."


def test_metar_cavok_and_variable_wind():
    w = weather.parse_metar("VOBL 190030Z VRB02KT CAVOK 17/14 Q1019 NOSIG", NOW)
    assert w["cavok"] and w["vis_m"] == 10000 and w["cloud"] == [] and w["cover"] == 0.0
    assert w["wind"]["dir"] is None and w["wind"]["kt"] == 2
    assert weather.weather_line(w) == "17°, clear, light wind, changing direction."


def test_metar_gusts_thunderstorm_and_trend_ignored():
    w = weather.parse_metar("VOBL 101200Z 27015G28KT 240V300 3000 +TSRA BR FEW015CB BKN030 M01/M03 A2992 "
                            "TEMPO 1500 TSRA", NOW)
    assert w["wind"] == {"dir": 270, "kt": 15, "gust": 28}
    assert w["vis_m"] == 3000 and w["wx"] == ["+TSRA", "BR"]
    assert w["cloud"] == ["FEW015CB", "BKN030"] and w["cover"] == 0.75
    assert (w["temp"], w["dew"], w["qnh"]) == (-1, -3, 1013)
    assert weather.weather_line(w).startswith("-1°, heavy thunderstorm and rain, mist, fresh wind from the west")


def test_metar_fog_with_rvr_and_without():
    w = weather.parse_metar("VOBL 190100Z 00000KT 0300 R09L/0550N R09R/P1500 FG VV001 15/15 Q1018", NOW)
    assert w["vis_m"] == 300 and w["wx"] == ["FG"] and w["cloud"] == ["VV001"] and w["cover"] == 1.0
    assert w["wind"] == {"dir": None, "kt": 0, "gust": None}
    w2 = weather.parse_metar("VOBL 190100Z 36003KT 0800 FG NSC 15/15 Q1018", NOW)  # RVR-less
    assert w2["vis_m"] == 800 and w2["wx"] == ["FG"] and w2["cloud"] == [] and w2["cover"] == 0.0
    assert weather.weather_line(w2) == "15°, fog, light wind from the north."


def test_metar_missing_fields_and_meteo_fallback():
    w = weather.parse_metar("VOBL 191400Z 9999 ///", NOW)
    assert w["temp"] is None and w["wind"]["kt"] is None and w["cover"] is None and w["vis_m"] == 10000
    meteo = weather.parse_meteo({"current": {"temperature_2m": 21.4, "rain": 0.6, "cloud_cover": 88,
                                             "wind_speed_10m": 6.2, "wind_direction_10m": 95}})
    m = weather.merge(w, meteo)
    assert m["temp"] == 21 and m["cover"] == 0.88 and m["rain_mm"] == 0.6 and m["wind"]["kt"] == 6
    assert weather.weather_line(m) == "21°, cloudy, light wind from the east."
    assert weather.merge(None, None)["vis_m"] == 10000


def test_metar_report_time_from_last_month():
    w = weather.parse_metar("VOBL 302330Z 09005KT 9999 SCT020 20/15 Q1016", datetime(2026, 12, 1, 1, 0, tzinfo=timezone.utc))
    assert w["time"] == "2026-11-30T23:30:00Z"


def test_weather_override():
    base = weather.merge(weather.parse_metar("VOBL 191400Z 08010KT 9999 FEW012 22/14 Q1020", NOW), None)
    fg = weather.respond(base, "FG")
    assert fg["vis_m"] == 400 and fg["wx"] == ["FG"] and fg["forced"] == "FG" and "fog" in fg["line"]
    ts = weather.respond(base, "+TSRA")
    assert ts["wx"] == ["+TSRA"] and ts["rain_mm"] > 1 and ts["cover"] >= 0.8
    bkn = weather.respond(base, "BKN")
    assert bkn["cloud"] == ["BKN"] and bkn["cover"] == 0.75 and bkn["wx"] == [] and "cloudy" in bkn["line"]


# ---------- stats ----------
def axis_point(rwy: str, s_m: float, n_off: float = 0.0):
    w, u, _, _ = runway_axis(rwy)
    return from_enu(w[0] + u[0] * s_m - u[1] * n_off, w[1] + u[1] * s_m + u[0] * n_off)


def sv(icao, cs, t, lonlat, agl_m, on_ground, vel, trk, vr=0.0, typ="A20N"):
    lon, lat = lonlat
    alt = FIELD_ELEV_M + agl_m
    return [icao, cs, "India", t, t, lon, lat, alt, on_ground, vel, trk, vr, None, alt, "2101", False, 0, None,
            {"type": typ}]


STAND_E, STAND_N = 300.0, 250.0


def make_tracker():
    tr = Tracker(stand_list=[Stand("41", STAND_E, STAND_N, 0.0)])
    st = stats.Stats()
    tr.listeners.append(st.observe)
    return tr, st


def feed(tr, states):
    for s in states:
        tr.ingest([s], s[3])


def test_runway_end():
    assert stats.runway_end(*axis_point("09R/27L", -3000), 90) == "09R"
    assert stats.runway_end(*axis_point("09R/27L", 1500), 270, on_ground=True) == "27L"
    assert stats.runway_end(*axis_point("09L/27R", 2000), 88, on_ground=True) == "09L"
    assert stats.runway_end(*axis_point("09L/27R", 2000, n_off=600), 90, on_ground=True) is None
    assert stats.runway_end(*axis_point("09L/27R", 2000), 0, on_ground=True) is None  # crossing


def test_landing_and_taxi_in_detected():
    tr, st = make_tracker()
    t0 = 1_800_000_000.0
    stand = from_enu(STAND_E, STAND_N)
    feed(tr, [
        sv("abc001", "IGO512", t0, axis_point("09R/27L", -6000), 330, False, 75, 90, -3.8),
        sv("abc001", "IGO512", t0 + 30, axis_point("09R/27L", -3000), 160, False, 72, 90, -3.8),
        sv("abc001", "IGO512", t0 + 60, axis_point("09R/27L", 600), 0, True, 60, 90),
        sv("abc001", "IGO512", t0 + 90, axis_point("09R/27L", 1800), 0, True, 25, 90),
        sv("abc001", "IGO512", t0 + 300, from_enu(STAND_E, STAND_N - 120), 0, True, 6, 0),
        sv("abc001", "IGO512", t0 + 540, stand, 0, True, 0.0, 0),
    ])
    kinds = [(e["kind"], e.get("runway") or e.get("stand")) for e in st.events]
    assert kinds == [("land", "09R"), ("on", "41")]
    land = st.events[0]
    assert land["t"] == t0 + 60 and land["callsign"] == "IGO512" and land["airline"] == "IndiGo"
    assert land["typecode"] == "A20N" and not land["inferred"]
    tin, tout = stats.taxi_times(st.events)
    assert tin == [pytest.approx(8.0)] and tout == []
    # a second report standing on the stand records nothing more
    feed(tr, [sv("abc001", "IGO512", t0 + 560, stand, 0, True, 0.0, 0)])
    assert len(st.events) == 2


def test_silent_landing_inferred_from_parking():
    tr, st = make_tracker()
    t0 = 1_800_000_000.0
    feed(tr, [
        sv("abc002", "AKJ1104", t0, axis_point("09L/27R", -5000), 280, False, 75, 90, -3.8),
        sv("abc002", "AKJ1104", t0 + 30, axis_point("09L/27R", -1200), 70, False, 72, 90, -3.8),
    ])
    tr.ingest([], t0 + 120)  # silent since: the tracker parks it on the free stand
    assert "abc002" in tr.parked
    assert [(e["kind"], e["runway"], e["inferred"]) for e in st.events] == [("land", "09L", True)]
    assert st.events[0]["t"] == t0 + 30


def test_takeoff_and_taxi_out_detected():
    tr, st = make_tracker()
    t0 = 1_800_000_000.0
    feed(tr, [
        sv("abc003", "AIC804", t0, from_enu(STAND_E, STAND_N), 0, True, 0.0, 0, typ="B77W"),
        sv("abc003", "AIC804", t0 + 60, from_enu(STAND_E, STAND_N - 150), 0, True, 6, 180, typ="B77W"),
        sv("abc003", "AIC804", t0 + 720, axis_point("09L/27R", 300), 0, True, 50, 90, typ="B77W"),
        sv("abc003", "AIC804", t0 + 780, axis_point("09L/27R", 2900), 120, False, 85, 90, 10, typ="B77W"),
        sv("abc003", "AIC804", t0 + 810, axis_point("09L/27R", 5500), 420, False, 95, 90, 12, typ="B77W"),
    ])
    assert [e["kind"] for e in st.events] == ["on", "off", "takeoff"]
    to = st.events[-1]
    assert to["runway"] == "09L" and to["t"] == t0 + 780 and to["wide"] and not to["inferred"]
    tin, tout = stats.taxi_times(st.events)
    assert tout == [pytest.approx(12.0)]


def test_takeoff_inferred_when_first_heard_climbing():
    tr, st = make_tracker()
    t0 = 1_800_000_000.0
    feed(tr, [
        sv("abc004", "DLH755", t0, axis_point("09R/27L", 4800), 260, False, 85, 270, 9),
        sv("abc004", "DLH755", t0 + 10, axis_point("09R/27L", 4000), 330, False, 88, 270, 9),
    ])
    evs = [(e["kind"], e["runway"], e["inferred"]) for e in st.events]
    assert evs == [("takeoff", "27L", True)]  # once, not again on the second report
    # an overflight far above never counts
    feed(tr, [sv("abc005", "IGO2031", t0, axis_point("09R/27L", 4000), 9000, False, 230, 270, 0)])
    assert len(st.events) == 1


def test_summary_ist_hours_medians_board():
    day0 = stats.ist_day_start(1_800_000_000.0)
    now = day0 + 10 * 3600 + 20 * 60  # 10:20 IST
    E = stats.make_event
    events = [
        E("land", day0 + 15 * 60, "a1", "IGO1", "A20N", "09L"),  # 00:15 IST
        E("on", day0 + 23 * 60, "a1", "IGO1", "A20N", stand="12"),  # taxi-in 8 min
        E("off", now - 3000, "a2", "AIC2", "B788", stand="5"),
        E("takeoff", now - 3000 + 14 * 60, "a2", "AIC2", "B788", "09R"),  # taxi-out 14 min, 09:44 IST
        E("land", now - 1200, "a3", "AKJ3", "B38M", "09R"),  # 10:00 IST
        E("on", now - 1200 + 10 * 60, "a3", "AKJ3", "B38M", stand="30"),  # taxi-in 10 min
        E("land", day0 - 3600, "a4", "IGO4", "A21N", "27R"),  # 23:00 IST yesterday: hourly, not today
    ]
    aircraft = [
        {"icao24": "a3", "callsign": "AKJ3", "airline": "Akasa Air", "color": "#ea580c", "typecode": "B38M",
         "on_ground": True, "parked": False, "stand": "30", "velocity": 0.0, "agl_m": 0, "alt_ft": 3002,
         "speed_kt": 0, "category": "arrival", "lon": 77.7, "lat": 13.2, "track": 0},
        {"icao24": "a9", "callsign": "IGO9", "airline": "IndiGo", "color": "#1d4ed8", "typecode": "A20N",
         "on_ground": False, "parked": False, "stand": None, "velocity": 110, "agl_m": 2000, "alt_ft": 9600,
         "speed_kt": 214, "category": "arrival", "lon": 77.5, "lat": 13.2, "track": 90},
    ]
    s = stats.summary(events, aircraft, now, 7, lambda cs, cat: "Kolkata" if cs == "IGO9" else None)
    assert s["hourly"][0] == 1 and s["hourly"][9] == 1 and s["hourly"][10] == 1 and s["hourly"][23] == 1
    assert sum(s["hourly"]) == 4 and s["hour_now"] == 10
    assert s["today"]["landed"] == 2 and s["today"]["took_off"] == 1 and s["today"]["flights_seen"] == 7
    assert s["today"]["widebodies"] == 1
    assert s["today"]["busiest_hour"] == {"hour": 0, "movements": 1}
    assert s["last_hour"] == {"landed": 1, "took_off": 1}
    assert s["taxi_min"]["in_median"] == 9.0 and s["taxi_min"]["out_median"] == 14.0
    assert s["runways"]["landing"]["end"] == "09R" and s["runways"]["departing"]["last_seen"] == "09:44"
    assert s["records"]["highest"]["callsign"] == "IGO9" and s["records"]["fastest"]["kt"] == 214
    arr = s["board"]["arrivals"]
    assert [r["callsign"] for r in arr][:2] == ["IGO9", "AKJ3"]
    assert arr[0]["phase"] == "approach" and arr[0]["from"] == "Kolkata" and arr[0]["time"] is None
    assert arr[1]["phase"] == "parked" and arr[1]["time"] == "10:00" and arr[1]["stand"] == "30"
    dep = s["board"]["departures"]
    assert dep[0]["callsign"] == "AIC2" and dep[0]["time"] == "09:44" and "to" in dep[0]


def test_stats_persist_roundtrip(tmp_path):
    p = tmp_path / "stats.json"
    st = stats.Stats(p)
    st.events.append(stats.make_event("land", time.time() - 60, "a1", "IGO1", "A20N", "09L"))
    st.events.append(stats.make_event("land", time.time() - 2 * 86400, "a0", "IGO0", "A20N", "09L"))
    st._dirty = True
    st.save(time.time(), force=True)
    again = stats.Stats(p)
    assert [e["icao24"] for e in again.events] == ["a1"]  # older than 24 h dropped


# ---------- buses ----------
def bus(reg, lon, lat, t, route="BMTC:air1"):
    trip = {"routeId": route} if route else {}
    return {"id": reg, "vehicle": {"trip": trip, "position": {"longitude": lon, "latitude": lat, "bearing": 90.0},
                                   "timestamp": str(int(t)), "vehicle": {"id": reg}}}


def test_buses_filtering():
    now = time.time()
    body = {"entity": [
        bus("KA57F1001", 77.70, 13.20, now - 30),
        bus("KA57F1002", 77.70, 13.20, now - 30, "BMTC:city9"),
        bus("KA57F1003", 77.60, 13.20, now - 30),  # outside the box
        bus("KA57F1004", 77.71, 13.21, now - 3600),  # stale
        bus("KA57F1005", 77.72, 13.19, now + 600),  # from the future
        bus("bad id!", 77.72, 13.19, now - 30),
    ]}
    out = buses.parse(body, now, {"BMTC:air1"}, {"BMTC:air1": "KIA-8"})
    assert len(out) == 1 and out[0]["route"] == "KIA-8" and out[0]["airport"]
    assert out[0]["id"].startswith("bus") and "KA57" not in out[0]["id"]
    assert out[0]["id"] == buses.bus_id("KA57F1001")  # stable across polls
    assert set(out[0]) >= {"id", "lon", "lat", "bearing", "speed_ms", "t", "route"}
    every = buses.parse(body, now, {"BMTC:air1"}, {}, everything=True)
    assert len(every) == 2
    no_routes = {"entity": [bus("KA1", 77.70, 13.20, now - 30, None), bus("KA2", 77.75, 13.24, now - 30, None)]}
    assert len(buses.parse(no_routes, now, {"BMTC:air1"}, {})) == 2  # no route info: keep all in the box


def test_bus_routes_file_lists_vayu_vajra():
    airport, names = buses.load_routes()
    assert len(airport) >= 10 and any(n.startswith("KIA-") for n in names.values())


# ---------- APIs ----------
client = TestClient(main.app)


def test_api_weather_demo_and_override():
    r = client.get("/api/weather?mode=demo").json()
    assert r["line"] and r["vis_m"] == 10000 and r["demo"]
    r = client.get("/api/weather?mode=demo&wx=FG").json()
    assert r["vis_m"] == 400 and r["wx"] == ["FG"]


def test_api_stats_demo_shape():
    r = client.get("/api/stats?mode=demo").json()
    assert set(r) >= {"last_hour", "today", "taxi_min", "runways", "hourly", "records", "board"}
    assert len(r["hourly"]) == 24 and sum(r["hourly"]) > 300
    assert 15 <= r["last_hour"]["landed"] + r["last_hour"]["took_off"] <= 60
    assert len(r["today"]["airlines"]) <= 6 and r["today"]["airlines"][0]["name"] == "IndiGo"
    assert 4 <= r["taxi_min"]["in_median"] <= 12 and 9 <= r["taxi_min"]["out_median"] <= 18
    assert r["runways"]["landing"]["end"] in ("09L", "09R")
    for side, key in (("arrivals", "from"), ("departures", "to")):
        rows = r["board"][side]
        assert 0 < len(rows) <= 15 and all(key in x and "icao24" in x and "phase" in x for x in rows)


def test_api_buses_without_poller():
    r = client.get("/api/buses").json()
    assert r["buses"] == [] and r["source_ok"] is False
