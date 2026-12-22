"""Airport geometry from OpenStreetMap: the Overpass query and the parser. Used by tools/build_airport.py.

Data (c) OpenStreetMap contributors, ODbL 1.0. Credit it wherever the output is shown.

Output of build() (all coordinates [lon, lat], rounded to 6 dp):
  aprons, taxiway_areas : polygons (list of rings)
  taxiways              : centrelines  {ref, path}
  runways               : centrelines  {ref, path, width}
  terminals, buildings  : {poly, h}    extruded footprints, h in metres
  jet_bridges           : {path}
  stands                : {pos, ref}
  tower                 : {pos, h} or null
"""


def query(box: tuple, buildings_box: tuple) -> str:
    """Overpass QL for aeroway features in `box` and buildings in `buildings_box`, both (S, W, N, E)."""
    S, W, N, E = box
    BS, BW, BN, BE = buildings_box
    return f"""
[out:json][timeout:180];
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


def build(els: list) -> dict:
    """Overpass elements -> the airport geometry described at the top of this file."""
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
    return o
