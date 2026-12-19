"""Writes backend/bmtc_routes.json: BMTC's Vayu Vajra (airport) route ids and names, from BMTC's static GTFS.

The live bus feed's routeId is the static GTFS route_id, so this list tells airport buses apart. The GTFS is
reclaim.city's India_GTFS copy (built from Vonter/bmtc-gtfs, ODbL 1.0); a list drawn from it is ODbL too, so the
file says its source and licence.

usage: python tools/fetch_bmtc_routes.py
"""
import csv
import io
import json
import pathlib
import subprocess
import tempfile
import time
import zipfile

URL = "https://raw.githubusercontent.com/reclaimchennai/India_GTFS/main/karnataka/bengaluru/bus.zip"
OUT = pathlib.Path(__file__).resolve().parent.parent / "backend" / "bmtc_routes.json"


def main():
    with tempfile.TemporaryDirectory() as d:
        z = pathlib.Path(d) / "bus.zip"
        subprocess.run(["curl", "-sSfL", "-m", "180", "-o", str(z), URL], check=True)
        with zipfile.ZipFile(z) as zf:
            rows = list(csv.DictReader(io.TextIOWrapper(zf.open("routes.txt"), "utf-8-sig")))
    vv = sorted((r for r in rows if "vayu vajra" in (r.get("route_desc") or "").lower()), key=lambda r: r["route_short_name"])
    body = {"at": int(time.time()), "source": URL,
            "licence": "Open Database License (ODbL) 1.0; BMTC GTFS by Vonter/bmtc-gtfs (https://github.com/Vonter/bmtc-gtfs)",
            "airport": [r["route_id"] for r in vv],
            "names": {r["route_id"]: r["route_short_name"] for r in vv}}
    OUT.write_text(json.dumps(body, indent=1, ensure_ascii=False) + "\n")
    print(f"{len(vv)} Vayu Vajra routes -> {OUT}")


if __name__ == "__main__":
    main()
