"""Split each aircraft model into livery zones (body, belly, tail, engine, winglet, keep).

The app recolours zone materials per airline at load time (static/liveries.js), so one .glb per
type serves every airline. Zones come from geometry in the normalised model frame written by
prepare_models.py (nose +Y, fin +Z, metres, wheels at z = 0):

* keep     glass, lights, dark parts (tyres, fans, intakes) and mid-grey wings keep their own colour
* engine   nacelle-named parts and connected pieces shaped like a nacelle (off the centreline, below
           the crown); dark parts can still become engine, since many cowls here are modelled dark
* winglet  outer 12 % of the span, above the wing plane
* tail     the fin: rear 30 % of the length, above the fuselage crown, near the centreline
* belly    lower fuselage
* body     light and textured skin elsewhere

Node and material names in these models are unreliable (the bizjet's skin is called "chrome"), so
names only decide glass and lights; everything else is geometry, colour and triangle share.

Triangles are re-ordered inside their own index buffer so each zone is one contiguous range,
and each original primitive becomes one primitive per zone: the file does not grow.

    uv run --with numpy --with matplotlib python tools/paint_zones.py [slot ...] [--preview DIR]
"""
from __future__ import annotations

import copy
import json
import re
import struct
import sys
from pathlib import Path

import numpy as np

MODELS = Path(__file__).resolve().parent.parent / "static" / "models"
SLOTS = ["a320", "a321", "b737", "b787", "a330", "a350", "b777", "a380", "atr", "bizjet"]
ZONES = ["body", "belly", "tail", "engine", "winglet"]  # "keep" keeps the original material
GLASS_RE = re.compile(r"glass|window|windshield|light|lamp|beacon|cockpit|interior", re.I)  # material names
PART_RE = re.compile(r"tire|tyre|wheel|gear|blade|prop|spinner|fan|intake|nozzle|strut", re.I)  # node/mesh names
ENGINE_RE = re.compile(r"casing|nacelle|cowl|revers|exhaust|engine", re.I)  # node/mesh/material names
CONE_RE = re.compile(r"\bcone", re.I)  # Airbus nacelle meshes; also holds the black spinner, so mid grey only
COMP = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def read_glb(path: Path):
    b = path.read_bytes()
    jlen = struct.unpack_from("<I", b, 12)[0]
    j = json.loads(b[20:20 + jlen])
    off = 20 + jlen
    blen = struct.unpack_from("<I", b, off)[0]
    return j, bytearray(b[off + 8:off + 8 + blen])


def write_glb(path: Path, j: dict, bin_: bytearray):
    js = json.dumps(j, separators=(",", ":")).encode()
    js += b" " * (-len(js) % 4)
    bin_ = bytes(bin_) + b"\0" * (-len(bin_) % 4)
    total = 12 + 8 + len(js) + 8 + len(bin_)
    path.write_bytes(struct.pack("<III", 0x46546C67, 2, total) + struct.pack("<II", len(js), 0x4E4F534A) + js
                     + struct.pack("<II", len(bin_), 0x004E4942) + bin_)


def acc_view(j, bin_, ai):
    a = j["accessors"][ai]
    bv = j["bufferViews"][a["bufferView"]]
    dt = np.dtype(COMP[a["componentType"]])
    n = NCOMP[a["type"]]
    start = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    stride = bv.get("byteStride") or dt.itemsize * n
    raw = np.frombuffer(bin_, dtype=np.uint8, count=stride * (a["count"] - 1) + dt.itemsize * n, offset=start)
    arr = np.lib.stride_tricks.as_strided(raw, shape=(a["count"], dt.itemsize * n), strides=(stride, 1))
    return np.ascontiguousarray(arr).view(dt).reshape(a["count"], n), start


def node_matrix(nd):
    if "matrix" in nd:
        return np.array(nd["matrix"], dtype=float).reshape(4, 4).T
    t = np.eye(4)
    t[:3, 3] = nd.get("translation", [0, 0, 0])
    x, y, z, w = nd.get("rotation", [0, 0, 0, 1])
    r = np.eye(4)
    r[:3, :3] = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                 [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                 [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
    s = np.diag(list(nd.get("scale", [1, 1, 1])) + [1])
    return t @ r @ s


def mesh_instances(j):
    """mesh index -> world matrix of the first node that draws it."""
    out = {}

    def walk(i, parent):
        nd = j["nodes"][i]
        m = parent @ node_matrix(nd)
        if "mesh" in nd and nd["mesh"] not in out:
            out[nd["mesh"]] = m
        for c in nd.get("children", []):
            walk(c, m)
    for r in j["scenes"][j.get("scene", 0)]["nodes"]:
        walk(r, np.eye(4))
    return out


def components(tris: np.ndarray, n: int) -> np.ndarray:
    """Connected-component label per vertex (union by triangle edges, pointer jumping)."""
    lab = np.arange(n)
    while True:
        m = lab[tris].min(axis=1)
        new = lab.copy()
        for k in range(3):
            np.minimum.at(new, tris[:, k], m)
        new = new[new]
        while True:
            nn = new[new]
            if np.array_equal(nn, new):
                break
            new = nn
        if np.array_equal(new, lab):
            return lab
        lab = new


def lum(c):
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]


def paint_class(j, prim, node_names, share):
    """0 hard keep (glass, lights), 1 dark or small named part (engine shape only),
    2 mid grey (tail, engine, winglet), 3 paintable (any zone). share = this primitive's triangle share."""
    mi = prim.get("material")
    mat = j["materials"][mi] if mi is not None else {}
    pbr = mat.get("pbrMetallicRoughness", {})
    c = pbr.get("baseColorFactor", [1, 1, 1, 1])
    if c[3] < 0.9 or mat.get("alphaMode") == "BLEND" or (GLASS_RE.search(mat.get("name") or "") and share < 0.15):
        return 0
    if "baseColorTexture" in pbr:
        return 3
    if lum(c) < 0.2 or (PART_RE.search(node_names) and share < 0.10):
        return 1
    return 2 if lum(c) < 0.45 else 3


def classify(j, bin_):
    inst = mesh_instances(j)
    names = {}
    for nd in j["nodes"]:
        if "mesh" in nd:
            names[nd["mesh"]] = names.get(nd["mesh"], "") + " " + (nd.get("name") or "") + " " + (
                j["meshes"][nd["mesh"]].get("name") or "")
    raw = []
    for mi, mesh in enumerate(j["meshes"]):
        if mi not in inst:
            continue
        for k, p in enumerate(mesh["primitives"]):
            if p.get("mode", 4) != 4 or "POSITION" not in p.get("attributes", {}):
                continue
            pos, _ = acc_view(j, bin_, p["attributes"]["POSITION"])
            w = (inst[mi] @ np.c_[pos.astype(float), np.ones(len(pos))].T).T[:, :3]
            if "indices" in p:
                idx, _ = acc_view(j, bin_, p["indices"])
                tris = idx.reshape(-1, 3).astype(np.int64)
            else:
                tris = np.arange(len(pos)).reshape(-1, 3)
            raw.append((mi, k, p, w, tris))
    total = sum(len(t) for *_, t in raw)
    prims = [(mi, k, p, w, tris, paint_class(j, p, names.get(mi, ""), len(tris) / total))
             for mi, k, p, w, tris in raw]
    allv = np.vstack([w for *_, w, _t, pc in prims if pc > 0])
    (x0, y0, _), (x1, y1, z1) = allv.min(0), allv.max(0)
    L, half = y1 - y0, max(abs(x0), abs(x1))
    # fuselage section just behind the cockpit, ahead of engines and props
    band = allv[(allv[:, 1] > y1 - 0.22 * L) & (allv[:, 1] < y1 - 0.13 * L)]
    R = np.percentile(np.abs(band[:, 0]), 98) if len(band) else 0.05 * L
    crown = np.percentile(band[:, 2], 99) if len(band) else z1 * 0.5
    zc = crown - R
    tipband = allv[(np.abs(allv[:, 0]) > 0.75 * half) & (np.abs(allv[:, 0]) < 0.86 * half)]
    zwing = np.percentile(tipband[:, 2], 90) if len(tipband) else zc
    info = {"L": L, "span": 2 * half, "R": R, "crown": crown, "zwing": zwing}

    out = []
    for mi, k, p, w, tris, pc in prims:
        cen = w[tris].mean(1)  # geometric zones go by triangle centroid
        ax = np.abs(cen[:, 0])
        tz = np.full(len(tris), -1, dtype=np.int8)
        if pc == 3:
            tz[:] = 0
            tz[(ax < 1.05 * R) & (cen[:, 2] < zc - 0.45 * R) & (cen[:, 1] > y0 + 0.08 * L)
               & (cen[:, 1] < y1 - 0.12 * L)] = 1
        if pc >= 2:
            tz[(cen[:, 1] < y0 + 0.30 * L) & (cen[:, 2] > crown + 0.10 * R) & (ax < 0.9 * R)] = 2
            tz[(ax > 0.88 * half) & (cen[:, 2] > zwing + 0.25 * R)] = 4
        if pc >= 1:
            ext = w.max(0) - w.min(0)
            mname = (j["materials"][p["material"]].get("name") or "") if "material" in p else ""
            label = names.get(mi, "") + " " + mname
            named = (ENGINE_RE.search(label) or (pc >= 2 and CONE_RE.search(label))) and ext[1] < 0.25 * L
            # engine triangles: the named nacelle parts, plus connected pieces shaped like a nacelle
            box = (ax > 1.3 * R) & (ax < 0.6 * half) & (cen[:, 2] < crown)
            if named:
                tz[box] = 3
            lab = components(tris, len(w))
            tlab = lab[tris[:, 0]]
            for c in np.unique(tlab):
                v = w[lab == c]
                d = v.max(0) - v.min(0)
                ctr = (v.max(0) + v.min(0)) / 2
                if (abs(ctr[0]) > 1.3 * R and abs(ctr[0]) < 0.6 * half and ctr[2] < crown
                        and 0.5 < d[0] / max(d[2], 1e-6) < 2.0 and d[1] > 0.8 * d[0]
                        and 0.025 * L < d[0] < 0.16 * L and d[1] < 0.3 * L):
                    tz[tlab == c] = 3
        out.append((mi, k, p, tris, tz, w))
    return out, info


def split(j, bin_, classified):
    mats = j.setdefault("materials", [])
    zmat: dict[tuple, int] = {}

    def zone_material(orig, zname):
        key = (orig, zname)
        if key not in zmat:
            m = copy.deepcopy(mats[orig]) if orig is not None else {"pbrMetallicRoughness": {}}
            m["name"] = f"{m.get('name') or 'mat'}#{zname}"
            mats.append(m)
            zmat[key] = len(mats) - 1
        return zmat[key]

    new_prims: dict[int, list] = {}
    counts = {z: 0 for z in ["keep"] + ZONES}
    for mi, k, p, tris, tz, _w in classified:
        order = np.argsort(tz, kind="stable")
        tris_s, tz_s = tris[order], tz[order]
        if "indices" in p:
            a = j["accessors"][p["indices"]]
            dt = np.dtype(COMP[a["componentType"]])
            _, start = acc_view(j, bin_, p["indices"])
            bv = j["bufferViews"][a["bufferView"]]
            assert not bv.get("byteStride"), "strided index buffer"
            bin_[start:start + tris_s.size * dt.itemsize] = tris_s.astype(dt).tobytes()
        else:
            raise SystemExit("non-indexed primitive: not supported")
        parts = []
        for zi in np.unique(tz_s):
            sel = np.nonzero(tz_s == zi)[0]
            first, n = int(sel[0]), int(len(sel))
            acc = {"bufferView": a["bufferView"], "byteOffset": a.get("byteOffset", 0) + first * 3 * dt.itemsize,
                   "componentType": a["componentType"], "count": n * 3, "type": "SCALAR"}
            j["accessors"].append(acc)
            q = copy.deepcopy(p)
            q["indices"] = len(j["accessors"]) - 1
            zname = "keep" if zi < 0 else ZONES[zi]
            counts[zname] += n
            if zi >= 0:
                q["material"] = zone_material(p.get("material"), zname)
            parts.append(q)
        new_prims.setdefault(mi, {})[k] = parts
    for mi, ks in new_prims.items():
        old = j["meshes"][mi]["primitives"]
        j["meshes"][mi]["primitives"] = [q for k, p in enumerate(old) for q in (ks.get(k) or [p])]
    j.setdefault("asset", {}).setdefault("extras", {})["liveryZones"] = ZONES
    return counts


def preview(slot, classified, info, outdir: Path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    col = {-1: "#555555", 0: "#dddddd", 1: "#7aa6ff", 2: "#ff7a1a", 3: "#2aa198", 4: "#d33682"}
    fig, (a1, a2) = plt.subplots(1, 2, figsize=(10, 5))
    for *_, tris, tz, w in classified:
        cen = w[tris].mean(1)
        for zi, c in col.items():
            m = tz == zi
            a1.scatter(cen[m, 0], cen[m, 1], s=0.3, c=c)
            a2.scatter(cen[m, 1], cen[m, 2], s=0.3, c=c)
    a1.set_aspect("equal"); a2.set_aspect("equal")
    a1.set_title(f"{slot} top (grey keep, light body, blue belly, orange tail, teal engine, pink tip)", fontsize=7)
    a2.set_title(f"side  L={info['L']:.1f} m span={info['span']:.1f} m R={info['R']:.2f}", fontsize=7)
    fig.savefig(outdir / f"zones_{slot}.png", dpi=90)
    plt.close(fig)


def main(argv):
    pv = None
    if "--preview" in argv:
        i = argv.index("--preview"); pv = Path(argv[i + 1]); del argv[i:i + 2]
        pv.mkdir(parents=True, exist_ok=True)
    dry = "--dry-run" in argv
    argv = [a for a in argv if a != "--dry-run"]
    for slot in argv or SLOTS:
        path = MODELS / f"{slot}.glb"
        j, bin_ = read_glb(path)
        if any("#" in (m.get("name") or "") for m in j.get("materials", [])):
            print(f"{slot}: already zoned, skipped")
            continue
        classified, info = classify(j, bin_)
        if pv:
            preview(slot, classified, info, pv)
        counts = split(j, bin_, classified)
        print(f"{slot}: L {info['L']:.1f} m, span {info['span']:.1f} m, R {info['R']:.2f} m, triangles {counts}")
        if not dry:
            write_glb(path, j, bin_)


if __name__ == "__main__":
    main(sys.argv[1:])
