"""Offline tests: the airport build pipeline (tools/build_airport.py) and the maps it wrote."""
import gzip
import json
import os
import pathlib
import sys

os.environ.setdefault("DISABLE_POLLER", "1")
ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import build_airport as B  # noqa: E402
from backend import airport  # noqa: E402
from backend.main import app  # noqa: E402

VOBL_ROW = {"ident": "VOBL", "name": "Kempegowda International Airport Bengaluru", "latitude_deg": "13.1979",
            "longitude_deg": "77.706299", "elevation_ft": "3000", "iso_country": "IN", "country_name": "India",
            "municipality": "Bengaluru", "iata_code": "BLR"}
VOBL_RUNWAYS = [
    {"closed": "0", "surface": "ASP", "width_ft": "148", "length_ft": "13123", "le_ident": "09L",
     "le_latitude_deg": "13.207164", "le_longitude_deg": "77.686073", "he_ident": "27R",
     "he_latitude_deg": "13.206847", "he_longitude_deg": "77.722969"},
    {"closed": "0", "surface": "ASP", "width_ft": "148", "length_ft": "13123", "le_ident": "09R",
     "le_latitude_deg": "13.189734", "le_longitude_deg": "77.68998", "he_ident": "27L",
     "he_latitude_deg": "13.189414", "he_longitude_deg": "77.726875"},
    {"closed": "1", "surface": "ASP", "width_ft": "100", "length_ft": "1000", "le_ident": "04",
     "le_latitude_deg": "13.1", "le_longitude_deg": "77.6", "he_ident": "22", "he_latitude_deg": "13.11",
     "he_longitude_deg": "77.61"},
    {"closed": "0", "surface": "CON", "width_ft": "", "length_ft": "", "le_ident": "H1", "le_latitude_deg": "",
     "le_longitude_deg": "", "he_ident": "", "he_latitude_deg": "", "he_longitude_deg": ""},
]
IST = {"name": "Asia/Kolkata", "offset_min": 330, "label": "IST"}


def empty_geo():
    return {k: [] for k in ("aprons", "taxiway_areas", "taxiways", "runways", "terminals", "buildings",
                            "jet_bridges", "stands")} | {"tower": None}


def test_runways_from_ourairports_skips_closed_and_helipads():
    rws = B.runways_from_ourairports(VOBL_RUNWAYS)
    assert [r["name"] for r in rws] == ["09L/27R", "09R/27L"]
    assert rws[0]["width_m"] == 45 and rws[0]["ends"][0] == {"id": "09L", "lon": 77.686073, "lat": 13.207164}


def test_generated_record_matches_the_hand_made_vobl_one():
    """Built from OurAirports alone, VOBL comes out close to the record BLR was tuned on."""
    rec = B.make_record("VOBL", VOBL_ROW, B.runways_from_ourairports(VOBL_RUNWAYS), IST, None)
    ref = airport.get("VOBL").raw
    airport._validate(rec, "VOBL")
    assert rec["iata"] == "BLR" and rec["short_name"] == "Kempegowda Intl Bengaluru" and rec["country"] == "India"
    assert abs(rec["elevation_m"] - ref["elevation_m"]) < 5
    assert abs(rec["scene"]["island_radius_m"] - ref["scene"]["island_radius_m"]) <= 400
    cam, rcam = rec["scene"]["camera"], ref["scene"]["camera"]
    assert abs(cam["bearing"] - rcam["bearing"]) < 1.5 and abs(cam["zoom"] - rcam["zoom"]) < 0.2
    flows = airport.Airport(rec).flow_groups()
    assert [g["ends"] for g in flows] == [["09L", "09R"], ["27R", "27L"]]


def test_runways_from_osm_orders_ends_by_heading():
    geo = empty_geo()
    geo["runways"] = [{"ref": "09/27", "path": [[77.72, 13.2], [77.70, 13.2]], "width": 45.0}]  # drawn east to west
    (r,) = B.runways_from_osm(geo)
    assert r["ends"][0]["id"] == "09" and r["ends"][0]["lon"] == 77.70  # the 09 end is the western one


def test_grade_and_fill_gaps():
    geo = empty_geo()
    assert B.grade(geo) == "minimal"
    rws = B.runways_from_ourairports(VOBL_RUNWAYS)
    B.fill_gaps(geo, rws, [77.706, 13.198])
    assert len(geo["runways"]) == 2 and geo["runways"][0]["synthetic"]
    (t,) = geo["terminals"]
    assert t["synthetic"] and t["poly"][0] == t["poly"][-1] and len(t["poly"]) == 5
    geo["aprons"] = [[[0, 0], [0, 1], [1, 1], [0, 0]]]
    assert B.grade(geo) == "basic"


def test_box_around():
    S, W, N, E = B.box_around(77.7, 13.2, 5000)
    assert S < 13.2 < N and W < 77.7 < E and abs((N - S) * 111320 - 10000) < 50


def test_vobl_map_is_the_baked_blr_geometry():
    m = json.loads(gzip.decompress((ROOT / "backend" / "airports" / "VOBL.map.json.gz").read_bytes()))
    assert m["grade"] == "full" and m["counts"]["stands"] == 194 and len(m["roads"]["roads"]) > 4000


def test_map_endpoint():
    c = TestClient(app)
    r = c.get("/api/airport/map?ap=VOBL")
    assert r.status_code == 200 and r.json()["icao"] == "VOBL"
    assert c.get("/api/airport/map?ap=ZZZZ").status_code == 404
    rec = c.get("/api/airport?ap=VOBL").json()
    assert rec["home"] and rec["map_url"] == "/api/airport/map?ap=VOBL"


@pytest.mark.parametrize("icao", airport.ids())
def test_every_built_airport_loads(icao):
    """Each record validates, has a map, and its runways make flow groups the frontend can draw."""
    rec = airport.public(icao)
    assert rec["map_url"], f"{icao} has no map"
    assert rec["runways"] and all(r["width_m"] > 0 for r in rec["runways"])
    assert rec["flow_groups"] and 2000 <= rec["scene"]["island_radius_m"] <= 9000
    assert rec["home"] == (icao == airport.active().icao)
    m = airport.map_data(icao)
    assert m["grade"] in ("full", "basic", "minimal") and m["airport"]["runways"] and m["airport"]["terminals"]


def test_airport_index_for_search():
    rows = TestClient(app).get("/api/airports").json()["airports"]
    assert rows[0]["icao"] == "VOBL" and rows[0]["home"] and sum(r["home"] for r in rows) == 1
    by = {r["icao"]: r for r in rows}
    assert by["VABB"]["iata"] == "BOM" and by["VIDP"]["city"] and len(rows) == len(airport.ids())
