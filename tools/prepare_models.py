"""Download the open-source aircraft models and normalize them for deck.gl.

Each source .glb ships with its own axis convention and unit scale (some are in
centimetres, some are Y-up, some face -Z). deck.gl's ScenegraphLayer works in
ENU metres (x = east, y = north, z = up), so this script wraps every model in a
new root node that:
  * points the nose along +Y (north) and the fin along +Z (up), right wing +X
  * rescales the airframe to its real-world fuselage length in metres
  * centres it horizontally on the origin with the lowest point (gear) at z = 0
Nose / up detection is automatic: the smallest extent is "up"; of the other two
axes the one that is NOT mirror-symmetric is the fuselage; the vertical fin sits
at the tail, so the nose is the opposite end. Only the JSON chunk changes, so
textures and meshes are untouched.

The B737 "nologo" texture has a dark green fuselage baked in, which would fight the
airline tint, so its dark-green pixels are repainted neutral white (needs Pillow).

Run:  uv run --with numpy --with pillow python tools/prepare_models.py
Models: amvlab/aircraft-models (CC BY 4.0), CesiumGS Cesium_Air (Apache 2.0).
"""
import json, struct, pathlib, urllib.request
import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent
RAW = ROOT / "raw_models"
OUT = ROOT.parent / "static" / "models"
AMV = "https://raw.githubusercontent.com/amvlab/aircraft-models/main/models/{}_nologo.glb"
CESIUM = "https://raw.githubusercontent.com/CesiumGS/cesium/main/Apps/SampleData/models/CesiumAir/Cesium_Air.glb"

# name -> (source url, real fuselage length in metres)
MODELS = {
    "a320": (AMV.format("A320"), 37.6),
    "b737": (AMV.format("B737"), 39.5),
    "b787": (AMV.format("B787"), 56.7),
    "a350": (AMV.format("A350"), 66.8),
    "a380": (AMV.format("A380"), 72.7),
    "fallback": (CESIUM, 37.6),  # scaled up to stand in for an A320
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


def neutralize_green(j, binchunk):
    import io
    from PIL import Image
    bv = j["bufferViews"][j["images"][0]["bufferView"]]
    raw = binchunk[bv.get("byteOffset", 0):bv.get("byteOffset", 0) + bv["byteLength"]]
    im = Image.open(io.BytesIO(raw)).convert("RGBA")
    a = np.array(im).astype(int)
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    green = (g > r + 12) & (g > b + 4) & (g < 170)
    shade = np.clip(205 + (g - g[green].mean() if green.any() else 0) * 0.6, 170, 245)
    for c in range(3):
        a[..., c] = np.where(green, shade, a[..., c])
    buf = io.BytesIO()
    Image.fromarray(a.astype(np.uint8), "RGBA").save(buf, format="PNG", optimize=True)
    j["images"][0]["mimeType"] = "image/png"
    print(f"  b737: repainted {int(green.sum())} green texture pixels")
    return replace_image(j, binchunk, 0, buf.getvalue())


def symmetry_error(p, axis):
    c = (p[:, axis].min() + p[:, axis].max()) / 2
    a = np.sort(p[:, axis] - c)
    return np.abs(a + a[::-1]).mean() / (np.ptp(p[:, axis]) + 1e-9)


def normalize(name, length_m):
    url, _ = MODELS[name]
    src = RAW / f"{name}.glb"
    if not src.exists():
        print(f"downloading {url}")
        src.write_bytes(urllib.request.urlopen(url, timeout=60).read())
    j, binchunk = read_glb(src.read_bytes())
    if name == "b737":
        binchunk = neutralize_green(j, binchunk)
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
    M = np.eye(4)
    M[:3, :3] = k * R
    M[:3, 3] = -k * (R @ ctr)
    # sit the wheels on z = 0 so aircraft on the runway are not half-buried in it
    M[2, 3] -= ((M[:3, :3] @ p.T).T + M[:3, 3])[:, 2].min()
    new_root = {"name": "enu_normalized", "matrix": M.T.flatten().tolist(),
                "children": list(j["scenes"][j.get("scene", 0)]["nodes"])}
    j["nodes"].append(new_root)
    j["scenes"][j.get("scene", 0)]["nodes"] = [len(j["nodes"]) - 1]
    j.pop("animations", None) if name != "fallback" else None
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / f"{name}.glb").write_bytes(write_glb(j, binchunk))
    q = (M[:3, :3] @ p.T).T + M[:3, 3]
    print(f"{name:9s} up={'xyz'[up]}{'+' if up_sign > 0 else '-'} nose={'xyz'[lon]}{'+' if -tail_sign > 0 else '-'} "
          f"scale={k:.5f} -> span {np.ptp(q[:,0]):.1f} m, length {np.ptp(q[:,1]):.1f} m, height {np.ptp(q[:,2]):.1f} m")


if __name__ == "__main__":
    RAW.mkdir(exist_ok=True)
    for name, (_, length) in MODELS.items():
        normalize(name, length)
