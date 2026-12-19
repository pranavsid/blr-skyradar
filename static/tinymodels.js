// Aircraft models built in code by Tiny BLR's builder (static/tinyblr/, GPL-2.0-or-later, github.com/notacp/tiny-blr):
// each type from its manufacturer's airport-planning drawings (span, length, fuselage, wing, fin, engines, wingtips,
// gear), painted in its airline's livery (fin, belly, engine cowls, winglets, titles and fin art). Each type and
// livery is built once, written out as a small .glb in memory, and handed to deck.gl's ScenegraphLayer like a file.
//
// Frames: the builder's model frame is x forward, y up, z right (metres, origin on the axis halfway along, wheels on
// the ground). deck.gl's models here are x right, y nose, z up, so (x, y, z) -> (z, x, y): a cyclic swap, which keeps
// the winding of every triangle.
import { buildAircraft, shapeOf, propeller } from './tinyblr/aircraft3d.js'
import { livery, AIRLINES, known } from './tinyblr/shared/types.js'

/** A type to build for each of the bundled model slots, when the feed gives no type or one the builder lacks. */
const STAND_IN = { a320: 'A320', a321: 'A321', b737: 'B738', b787: 'B788', a330: 'A333', a350: 'A359', b777: 'B77W', a380: 'A388', atr: 'AT76', bizjet: 'C68A', fallback: 'A320' }
/** Livery texture size (px): the builder's full 2048 x 1024, so doors, windows and titles stay sharp up close. */
const TEX_W = 2048

const typeFor = (typecode, slot) => (typecode && known(typecode) ? typecode : STAND_IN[slot] || 'A320')

/** The paint for a plane: Tiny BLR's table where the airline is in it, else white with the feed's airline colour on the fin. */
function paintFor(p) {
  const code = (p.airline_code || p.callsign || '').slice(0, 3).toUpperCase()
  if (AIRLINES[code]) return { code, paint: livery(code) }
  const base = livery('')
  return { code: `x${(p.color || '#6f7f95').slice(1)}`, paint: { ...base, tail: p.color || base.tail, winglet: p.color || base.tail } }
}

const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)

/** [positions, normals, uvs|null, index] of a three.js geometry, swapped into deck.gl's frame. */
function arrays(g, keepUv) {
  const p = g.getAttribute('position'), n = g.getAttribute('normal'), uv = g.getAttribute('uv')
  const pos = new Float32Array(p.count * 3), nor = new Float32Array(p.count * 3)
  for (let i = 0; i < p.count; i++) {
    pos[i * 3] = p.getZ(i); pos[i * 3 + 1] = p.getX(i); pos[i * 3 + 2] = p.getY(i)
    nor[i * 3] = n.getZ(i); nor[i * 3 + 1] = n.getX(i); nor[i * 3 + 2] = n.getY(i)
  }
  let uvs = null
  if (keepUv && uv) { uvs = new Float32Array(p.count * 2); for (let i = 0; i < p.count; i++) { uvs[i * 2] = uv.getX(i); uvs[i * 2 + 1] = uv.getY(i) } }
  const ix = g.getIndex()
  const index = ix ? Uint32Array.from(ix.array) : Uint32Array.from({ length: p.count }, (_, i) => i)
  return { pos, nor, uvs, index, col: g.getAttribute('color') }
}

/** A minimal glTF 2.0 binary writer: shared vertex arrays per part, one primitive per colour. */
class Glb {
  constructor() {
    this.chunks = []; this.len = 0
    this.json = { asset: { version: '2.0', generator: 'blr-radar tinymodels' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [] }], buffers: [{ byteLength: 0 }], bufferViews: [], accessors: [], materials: [] }
    this.mats = new Map()
  }
  view(bytes, target) {
    const pad = (4 - (this.len % 4)) % 4
    if (pad) { this.chunks.push(new Uint8Array(pad)); this.len += pad }
    const b = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.chunks.push(b)
    this.json.bufferViews.push({ buffer: 0, byteOffset: this.len, byteLength: b.byteLength, ...(target ? { target } : {}) })
    this.len += b.byteLength
    return this.json.bufferViews.length - 1
  }
  accessor(arr, type, comp, target, minmax) {
    const n = { VEC3: 3, VEC2: 2, SCALAR: 1 }[type]
    const a = { bufferView: this.view(arr, target), componentType: comp, count: arr.length / n, type }
    if (minmax) {
      const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity]
      for (let i = 0; i < arr.length; i += 3) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], arr[i + k]); mx[k] = Math.max(mx[k], arr[i + k]) }
      Object.assign(a, { min: mn, max: mx })
    }
    this.json.accessors.push(a)
    return this.json.accessors.length - 1
  }
  material(rgb, textured) {
    const key = textured ? 'tex' : rgb.map((v) => v.toFixed(3)).join()
    if (!this.mats.has(key)) {
      const pbr = { baseColorFactor: [...rgb, 1], metallicFactor: 0, roughnessFactor: 0.8 }
      if (textured) pbr.baseColorTexture = { index: 0 }
      this.json.materials.push({ name: textured ? 'livery' : `c${key}`, pbrMetallicRoughness: pbr, doubleSided: true })
      this.mats.set(key, this.json.materials.length - 1)
    }
    return this.mats.get(key)
  }
  /** A part: one set of vertex arrays; textured, or split into a primitive per vertex colour. */
  part(g, { textured = false, colour } = {}) {
    if (!g) return
    const a = arrays(g, textured)
    const attributes = { POSITION: this.accessor(a.pos, 'VEC3', 5126, 34962, true), NORMAL: this.accessor(a.nor, 'VEC3', 5126, 34962) }
    if (a.uvs) attributes.TEXCOORD_0 = this.accessor(a.uvs, 'VEC2', 5126, 34962)
    const groups = new Map()
    if (textured || !a.col) groups.set(textured ? 'tex' : 'one', { rgb: colour ? colour.map(lin) : [1, 1, 1], tris: a.index })
    else {
      const byKey = new Map()
      for (let i = 0; i < a.index.length; i += 3) {
        const v = a.index[i], key = `${a.col.getX(v).toFixed(3)},${a.col.getY(v).toFixed(3)},${a.col.getZ(v).toFixed(3)}`
        if (!byKey.has(key)) byKey.set(key, { rgb: [a.col.getX(v), a.col.getY(v), a.col.getZ(v)], list: [] })
        byKey.get(key).list.push(a.index[i], a.index[i + 1], a.index[i + 2])
      }
      for (const [k, gr] of byKey) groups.set(k, { rgb: gr.rgb, tris: Uint32Array.from(gr.list) })
    }
    for (const { rgb, tris } of groups.values())
      this.json.meshes[0].primitives.push({ attributes, indices: this.accessor(tris, 'SCALAR', 5125, 34963), material: this.material(rgb, textured) })
  }
  async texture(canvas) {
    const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type: 'image/png' }) : await new Promise((r) => canvas.toBlob(r, 'image/png'))
    const bv = this.view(new Uint8Array(await blob.arrayBuffer()))
    Object.assign(this.json, { images: [{ bufferView: bv, mimeType: 'image/png' }], samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }], textures: [{ sampler: 0, source: 0 }] })
  }
  bytes() {
    const bin = new Uint8Array(this.len + ((4 - (this.len % 4)) % 4))
    let o = 0
    for (const c of this.chunks) { bin.set(c, o); o += c.byteLength }
    this.json.buffers[0].byteLength = bin.byteLength
    let js = new TextEncoder().encode(JSON.stringify(this.json))
    const jp = (4 - (js.byteLength % 4)) % 4
    if (jp) { const t = new Uint8Array(js.byteLength + jp).fill(0x20); t.set(js); js = t }
    const out = new Uint8Array(12 + 8 + js.byteLength + 8 + bin.byteLength)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.byteLength, true)
    dv.setUint32(12, js.byteLength, true); dv.setUint32(16, 0x4e4f534a, true); out.set(js, 20)
    const b0 = 20 + js.byteLength
    dv.setUint32(b0, bin.byteLength, true); dv.setUint32(b0 + 4, 0x004e4942, true); out.set(bin, b0 + 8)
    return out.buffer
  }
}

/** Halves the builder's livery canvas (sharp enough at map scale, a quarter of the memory). */
function shrink(src) {
  const h = Math.round((TEX_W * src.height) / src.width)
  const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(TEX_W, h) : Object.assign(document.createElement('canvas'), { width: TEX_W, height: h })
  const g = cv.getContext('2d')
  g.imageSmoothingQuality = 'high'
  g.drawImage(src, 0, 0, TEX_W, h)
  return cv
}

const built = new Map()

/** A .glb (ArrayBuffer) of the plane's type in its airline's livery, built once per kind. */
async function glb(type, paint) {
  const a = buildAircraft(type, undefined, paint)
  const w = new Glb()
  w.part(a.fuselage, { textured: true })
  w.part(a.fin, { textured: true })
  w.part(a.body)
  w.part(a.gear)
  w.part(a.noseGear)
  for (const pr of a.props) w.part(propeller(pr.r, pr.n).blades.translate(pr.x, pr.z, -pr.y))
  await w.texture(shrink(a.livery.image))
  return w.bytes()
}

/** { key, type, L, S } for a plane: which kind it is drawn as, and that kind's length and span (m). */
function kindOf(p, slot) {
  const type = typeFor(p.typecode, slot)
  const { code, paint } = paintFor(p)
  const s = shapeOf(type, undefined)
  return { key: `${type}|${code}`, type, paint, L: s.L, S: s.S, noseX: s.noseX }
}

/** A blob: URL of the kind's .glb (cached; the bytes stay with the URL until the page closes). */
function url(kind) {
  if (!built.has(kind.key)) built.set(kind.key, glb(kind.type, kind.paint).then((buf) => URL.createObjectURL(new Blob([buf], { type: 'model/gltf-binary' }))))
  return built.get(kind.key)
}

window.TinyModels = { kindOf, url }
window.dispatchEvent(new Event('tinymodels-ready'))
export { kindOf }
