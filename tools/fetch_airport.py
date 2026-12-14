"""Bake Kempegowda (VOBL) airport geometry from OpenStreetMap into static/airport.json.

Run once (output is committed):  uv run python tools/fetch_airport.py [--from-file raw_overpass.json]
Data (c) OpenStreetMap contributors, ODbL 1.0. Credit it wherever the file is shown.

Output (all coordinates [lon, lat], rounded to 6 dp):
  aprons, taxiway_areas : polygons (list of rings)
  taxiways              : centrelines  {ref, path}
  runways               : centrelines  {ref, path, width}
  terminals, buildings  : {poly, h}    extruded footprints, h in metres
  jet_bridges           : {path}
  stands                : {pos, ref}
  tower                 : {pos, h} or null
"""
import json
import pathlib
import sys
import time
import urllib.parse
import urllib.request

# aerodrome plus a margin; the island view shows about 8 km around the field
S, W, N, E = 13.155, 77.655, 13.245, 77.760
BS, BW, BN, BE = 13.165, 77.675, 13.232, 77.735  # buildings: the airport campus only
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
            "https://overpass.private.coffee/api/interpreter"]
OUT = pathlib.Path(__file__).resolve().parent.parent / "static" / "airport.json"

QUERY = f"""
[out:json][timeout:60];
(
  way["aeroway"]({S},{W},{N},{E});
  relation["aeroway"]({S},{W},{N},{E});
  node["aeroway"~"parking_position|gate|tower"]({S},{W},{N},{E});
  way["building"]({BS},{BW},{BN},{BE});
  relation["building"]({BS},{BW},{BN},{BE});
);
out geom;
"""

DEFAULT_H = {"terminal": 24.0, "hangar": 16.0, "tower": 55.0, "industrial": 10.0, "warehouse": 10.0,
             "commercial": 14.0, "office": 14.0, "hotel": 30.0, "service": 5.0, "roof": 6.0}


def r6(pt):
    return [round(pt["lon"], 6), round(pt["lat"], 6)]


def height(tags, kind):
    for k in ("height", "building:height"):
        try:
            return float(str(tags[k]).split()[0])
        except (KeyError, ValueError):
            pass
    try:
        return float(tags["building:levels"]) * 3.5 + 2
    except (KeyError, ValueError):
        pass
    return DEFAULT_H.get(kind, DEFAULT_H.get(tags.get("building", ""), 8.0))


def rings(el):
    """Closed rings for a way or the outer members of a multipolygon relation."""
    if el["type"] == "way":
        g = [r6(p) for p in el.get("geometry", [])]
        return [g] if len(g) >= 4 and g[0] == g[-1] else []
    out, parts = [], [[r6(p) for p in m.get("geometry", [])] for m in el.get("members", [])
                      if m.get("role") == "outer" and m.get("geometry")]
    # stitch open outer segments into rings
    while parts:
        ring = parts.pop(0)
        changed = True
        while ring[0] != ring[-1] and changed:
            changed = False
            for i, p in enumerate(parts):
                if p[0] == ring[-1]:
                    ring += p[1:]
                elif p[-1] == ring[-1]:
                    ring += p[::-1][1:]
                else:
                    continue
                parts.pop(i)
                changed = True
                break
        if len(ring) >= 4 and ring[0] == ring[-1]:
            out.append(ring)
    return out


def main():
    els = None
    if len(sys.argv) > 2 and sys.argv[1] == "--from-file":  # raw Overpass JSON saved earlier (e.g. with curl)
        els = json.loads(pathlib.Path(sys.argv[2]).read_text())["elements"]
    for url in [] if els is not None else OVERPASS * 2:  # mirrors shed load when busy: two rounds  # public mirrors are often busy; try each in turn
        req = urllib.request.Request(url, data=urllib.parse.urlencode({"data": QUERY}).encode(),
                                     headers={"User-Agent": "blr-3d-radar/1.3", "Accept": "*/*"})
        try:
            els = json.load(urllib.request.urlopen(req, timeout=90))["elements"]
            break
        except Exception as e:  # noqa: BLE001
            print(f"{url}: {e}")
            time.sleep(5)
    if els is None:
        raise SystemExit("all Overpass mirrors failed, try again later")
    o = {"aprons": [], "taxiway_areas": [], "taxiways": [], "runways": [], "terminals": [],
         "buildings": [], "jet_bridges": [], "stands": [], "tower": None,
         "attribution": "© OpenStreetMap contributors (ODbL)"}
    seen_bld = set()
    for el in els:
        t = el.get("tags", {})
        aw = t.get("aeroway")
        if el["type"] == "node":
            pos = [round(el["lon"], 6), round(el["lat"], 6)]
            if aw in ("parking_position", "gate"):
                o["stands"].append({"pos": pos, "ref": t.get("ref", "")})
            elif aw == "tower" and not o["tower"]:
                o["tower"] = {"pos": pos, "h": height(t, "tower")}
            continue
        if aw == "apron":
            o["aprons"] += rings(el)
        elif aw == "taxiway" and t.get("area") == "yes":
            o["taxiway_areas"] += rings(el)
        elif aw in ("taxiway", "taxilane") and el["type"] == "way":
            o["taxiways"].append({"ref": t.get("ref", ""), "path": [r6(p) for p in el["geometry"]]})
        elif aw == "runway" and el["type"] == "way" and not rings(el):
            w = t.get("width", "45")
            o["runways"].append({"ref": t.get("ref", ""), "path": [r6(p) for p in el["geometry"]],
                                 "width": float(w) if w.replace(".", "").isdigit() else 45.0})
        elif aw == "jet_bridge" and el["type"] == "way":
            o["jet_bridges"].append({"path": [r6(p) for p in el["geometry"]]})
        elif aw == "tower" and el["type"] == "way" and not o["tower"]:
            g = el["geometry"]
            o["tower"] = {"pos": [round(sum(p["lon"] for p in g) / len(g), 6), round(sum(p["lat"] for p in g) / len(g), 6)],
                          "h": height(t, "tower")}
        if "building" in t or aw in ("terminal", "hangar"):
            kind = "terminal" if aw == "terminal" or t.get("building") == "terminal" else ("hangar" if aw == "hangar" else t.get("building", ""))
            for ring in rings(el):
                key = (ring[0][0], ring[0][1], len(ring))
                if key in seen_bld:
                    continue
                seen_bld.add(key)
                (o["terminals"] if kind == "terminal" else o["buildings"]).append({"poly": ring, "h": height(t, kind)})
    OUT.write_text(json.dumps(o, separators=(",", ":")))
    print(OUT, f"{OUT.stat().st_size / 1024:.0f} KB", {k: len(v) for k, v in o.items() if isinstance(v, list)},
          "tower" if o["tower"] else "no tower")


if __name__ == "__main__":
    main()
