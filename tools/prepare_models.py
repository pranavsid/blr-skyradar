"""Download the open-source aircraft models and normalize them for deck.gl.

Airframes come from Flightradar24/fr24-3d-models (GPL-2.0): 15k-45k triangles each with
proper engines, flap-track fairings and gear, far more detailed than the earlier amvlab set.
They ship as glTF 1.0, so each one goes through this pipeline:
  1. convert glTF 1.0 -> 2.0 with gltf-pipeline (npx)
  2. wrap the model in a new root node that points the nose along +Y (north), the fin
     along +Z (up) and the right wing along +X, rescales it to the real fuselage length
     (and, optionally, wingspan) in metres, centres it and puts the wheels on z = 0
  3. strip the manufacturer demo liveries (Boeing blue, Airbus navy) from the textures,
     keeping windows, doors and panel lines, so the app's airline tint reads cleanly;
     textures are capped at 1024 px
  4. dedup, weld and join the geometry with gltf-transform (npx), which roughly halves the
     files and cuts the draw calls by an order of magnitude
Nose / up detection is automatic: the smallest extent is "up"; of the other two axes the
one that is NOT mirror-symmetric is the fuselage; the vertical fin sits at the tail, so the
nose is the opposite end.

Run (needs Node for npx):
    uv run --with numpy --with pillow python tools/prepare_models.py [slot ...]
Models: Flightradar24/fr24-3d-models (GPL-2.0), CesiumGS Cesium_Air (Apache 2.0) fallback.
"""
import io, json, struct, subprocess, sys, pathlib, urllib.request
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent
RAW = ROOT / "raw_models"
OUT = ROOT.parent / "static" / "models"
FR24 = "https://raw.githubusercontent.com/Flightradar24/fr24-3d-models/master/models/{}.glb"
CESIUM = "https://raw.githubusercontent.com/CesiumGS/cesium/main/Apps/SampleData/models/CesiumAir/Cesium_Air.glb"
GLTF_PIPELINE = ["npx", "-y", "gltf-pipeline@4"]
GLTF_TRANSFORM = ["npx", "-y", "@gltf-transform/cli@4"]
MAX_TEXTURE = 1024

# app slot -> (source url, real fuselage length m, real wingspan m or None = keep proportions)
MODELS = {
    "a320": (FR24.format("a320"), 37.6, None),
    "a321": (FR24.format("a321"), 44.5, None),
    "b737": (FR24.format("b738"), 39.5, None),
    "b787": (FR24.format("b788"), 56.7, None),
    "a330": (FR24.format("a333"), 63.7, None),
    "a350": (FR24.format("a359"), 66.8, None),
    "b777": (FR24.format("b773"), 73.9, None),
    "a380": (FR24.format("a380"), 72.7, None),
    # ATR 72 built from the ATR 42 airframe: stretched along the fuselage more than the wing
    "atr": (FR24.format("atr42"), 27.2, 27.05),
    "bizjet": (FR24.format("citation"), 22.0, None),
    "fallback": (CESIUM, 37.6, None),  # scaled up to stand in for an A320
}
COMP = {5126: (np.float32, 4)}
NCOMP = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def read_glb(b):
    magic, ver, total = struct.unpack("<4sII", b[:12])
    assert magic == b"glTF" and ver == 2
    jlen, jtype = struct.unpack("<II", b[12:20])
    j = json.loads(b[20:20 + jlen])
    rest = b[20 + jlen:]
    binchunk = b""
    if rest:
        blen, btype = struct.unpack("<II", rest[:8])
        binchunk = rest[8:8 + blen]
    return j, binchunk


def write_glb(j, binchunk):
    js = json.dumps(j, separators=(",", ":")).encode()
    js += b" " * ((4 - len(js) % 4) % 4)
    out = struct.pack("<II", len(js), 0x4E4F534A) + js
    if binchunk:
        bc = binchunk + b"\0" * ((4 - len(binchunk) % 4) % 4)
        out += struct.pack("<II", len(bc), 0x004E4942) + bc
    return struct.pack("<4sII", b"glTF", 2, 12 + len(out)) + out


def quat_mat(q):
    x, y, z, w = q
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ])


def node_matrix(n):
    if "matrix" in n:
        return np.array(n["matrix"], dtype=float).reshape(4, 4).T  # column-major
    m = np.eye(4)
    r = quat_mat(n.get("rotation", [0, 0, 0, 1]))
    s = np.diag(n.get("scale", [1, 1, 1]))
    m[:3, :3] = r @ s
    m[:3, 3] = n.get("translation", [0, 0, 0])
    return m


def accessor(j, binchunk, idx):
    a = j["accessors"][idx]
    bv = j["bufferViews"][a["bufferView"]]
    dt, size = COMP[a["componentType"]]
    nc = NCOMP[a["type"]]
    off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
    stride = bv.get("byteStride", size * nc)
    raw = np.frombuffer(binchunk, dtype=np.uint8, count=stride * (a["count"] - 1) + size * nc, offset=off)
    arr = np.lib.stride_tricks.as_strided(raw, shape=(a["count"], size * nc), strides=(stride, 1)).copy()
    return arr.view(dt).reshape(a["count"], nc).astype(float)


def world_points(j, binchunk):
    pts = []

    def walk(ni, parent):
        n = j["nodes"][ni]
        m = parent @ node_matrix(n)
        if "mesh" in n:
            for p in j["meshes"][n["mesh"]]["primitives"]:
                v = accessor(j, binchunk, p["attributes"]["POSITION"])
                pts.append((m[:3, :3] @ v.T).T + m[:3, 3])
        for c in n.get("children", []):
            walk(c, m)

    for ni in j["scenes"][j.get("scene", 0)]["nodes"]:
        walk(ni, np.eye(4))
    return np.vstack(pts)


def replace_image(j, binchunk, img_index, new_bytes):
    """Swap one embedded image and repack the binary chunk (bufferView offsets shift)."""
    target = j["images"][img_index]["bufferView"]
    out, cursor = bytearray(), 0
    for i, bv in enumerate(j["bufferViews"]):
        start = bv.get("byteOffset", 0)
        data = new_bytes if i == target else binchunk[start:start + bv["byteLength"]]
        out += b"\0" * ((4 - len(out) % 4) % 4)
        bv["byteOffset"] = len(out)
        bv["byteLength"] = len(data)
        out += data
    j["buffers"][0]["byteLength"] = len(out)
    return bytes(out)


def image_bytes(j, binchunk, img_index):
    bv = j["bufferViews"][j["images"][img_index]["bufferView"]]
    return binchunk[bv.get("byteOffset", 0):bv.get("byteOffset", 0) + bv["byteLength"]]


def strip_livery(j, binchunk, name):
    """Repaint saturated livery pixels light grey and cap texture size; greys are kept."""
    from PIL import Image
    for i in range(len(j.get("images", []))):
        im = Image.open(io.BytesIO(image_bytes(j, binchunk, i)))
        alpha = im.mode in ("RGBA", "LA", "P") and "A" in im.convert("RGBA").getbands()
        im = im.convert("RGBA" if alpha else "RGB")
        if max(im.size) > MAX_TEXTURE:
            k = MAX_TEXTURE / max(im.size)
            im = im.resize((max(1, round(im.size[0] * k)), max(1, round(im.size[1] * k))), Image.LANCZOS)
        a = np.array(im).astype(int)
        rgb = a[..., :3]
        sat = rgb.max(-1) - rgb.min(-1)
        livery = sat > 24
        if livery.any():
            lum = rgb.mean(-1)
            shade = np.clip(226 + (lum - lum[livery].mean()) * 0.08, 214, 240)
            for c in range(3):
                a[..., c] = np.where(livery, shade, a[..., c])
        buf = io.BytesIO()
        out = Image.fromarray(a.astype(np.uint8), im.mode)
        if alpha and (a[..., 3] < 255).any():
            out.save(buf, format="PNG", optimize=True); mime = "image/png"
        else:
            out.convert("RGB").save(buf, format="JPEG", quality=88); mime = "image/jpeg"
        j["images"][i]["mimeType"] = mime
        binchunk = replace_image(j, binchunk, i, buf.getvalue())
        print(f"  {name}: image {i} {im.size[0]}x{im.size[1]}, repainted {int(livery.sum())} livery px")
    return binchunk


def ensure_gltf2(src):
    """FR24 files are glTF 1.0; convert once with gltf-pipeline, cached next to the raw file."""
    if struct.unpack("<I", src.read_bytes()[4:8])[0] == 2:
        return src
    v2 = src.with_name(src.stem + "_v2.glb")
    if not v2.exists():
        subprocess.run([*GLTF_PIPELINE, "-i", str(src), "-o", str(v2)], check=True)
    return v2


def optimize(path):
    """Dedup + weld + join in place. No quantization (luma.gl rejects 3-component int16
    positions), GPU instancing or palettes: deck.gl 9.1 cannot read them."""
    tmp = path.with_name(path.stem + ".opt.glb")
    subprocess.run([*GLTF_TRANSFORM, "optimize", str(path), str(tmp), "--compress", "false",
                    "--texture-compress", "false", "--simplify", "false", "--instance", "false",
                    "--palette", "false"], check=True, stdout=subprocess.DEVNULL)
    tmp.replace(path)


def symmetry_error(p, axis):
    c = (p[:, axis].min() + p[:, axis].max()) / 2
    a = np.sort(p[:, axis] - c)
    return np.abs(a + a[::-1]).mean() / (np.ptp(p[:, axis]) + 1e-9)


def normalize(name):
    url, length_m, span_m = MODELS[name]
    src = RAW / (("fr24_" if "fr24" in url.lower() else "") + url.rsplit("/", 1)[1])
    if not src.exists():
        print(f"downloading {url}")
        src.write_bytes(urllib.request.urlopen(url, timeout=60).read())
    j, binchunk = read_glb(ensure_gltf2(src).read_bytes())
    if name != "fallback":
        binchunk = strip_livery(j, binchunk, name)
    p = world_points(j, binchunk)
    ext = np.ptp(p, axis=0)
    up = int(np.argmin(ext))
    others = [a for a in range(3) if a != up]
    # fuselage axis = the less mirror-symmetric one (wings are symmetric left/right)
    lon = max(others, key=lambda a: symmetry_error(p, a))
    lo, hi = p.min(0), p.max(0)
    ctr = (lo + hi) / 2
    # up direction: the fin sticks up, so more extent above the fuselage centreline
    med_up = np.median(p[:, up])
    up_sign = 1.0 if (hi[up] - med_up) > (med_up - lo[up]) else -1.0
    # tail = where the top-most vertices (the fin) are
    top = p[(p[:, up] - ctr[up]) * up_sign > 0.6 * ext[up] / 2]
    tail_sign = np.sign(top[:, lon].mean() - ctr[lon]) or 1.0
    nose = np.zeros(3); nose[lon] = -tail_sign
    upv = np.zeros(3); upv[up] = up_sign
    right = np.cross(nose, upv)
    R = np.vstack([right, nose, upv])  # rows: new x, y, z expressed in old coords
    k = length_m / ext[lon]
    side = int(np.flatnonzero(right)[0])
    ks = span_m / ext[side] if span_m else k  # span (and height) scale; differs only for stretches
    M = np.eye(4)
    M[:3, :3] = np.diag([ks, k, ks]) @ R
    M[:3, 3] = -(M[:3, :3] @ ctr)
    # sit the wheels on z = 0 so aircraft on the runway are not half-buried in it
    M[2, 3] -= ((M[:3, :3] @ p.T).T + M[:3, 3])[:, 2].min()
    new_root = {"name": "enu_normalized", "matrix": M.T.flatten().tolist(),
                "children": list(j["scenes"][j.get("scene", 0)]["nodes"])}
    j["nodes"].append(new_root)
    j["scenes"][j.get("scene", 0)]["nodes"] = [len(j["nodes"]) - 1]
    j.pop("animations", None) if name != "fallback" else None
    OUT.mkdir(parents=True, exist_ok=True)
    dst = OUT / f"{name}.glb"
    dst.write_bytes(write_glb(j, binchunk))
    if name != "fallback":
        optimize(dst)
    q = (M[:3, :3] @ p.T).T + M[:3, 3]
    print(f"{name:9s} up={'xyz'[up]}{'+' if up_sign > 0 else '-'} nose={'xyz'[lon]}{'+' if -tail_sign > 0 else '-'} "
          f"scale={k:.5f} {dst.stat().st_size / 1e6:.2f} MB -> span {np.ptp(q[:,0]):.1f} m, length {np.ptp(q[:,1]):.1f} m, height {np.ptp(q[:,2]):.1f} m")


if __name__ == "__main__":
    RAW.mkdir(exist_ok=True)
    for name in sys.argv[1:] or MODELS:
        normalize(name)
