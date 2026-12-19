// Builds aircraft, tugs and jet bridges as three-dimensional models, from a type's span and length.
//
// Everything is made here in code: no model files and no pictures. The shapes follow airliner proportions, with
// the differences that show at map scale kept per type: rear or wing-mounted engines, two or four of them,
// turboprops on a high wing with a T-tail, winglets, the length of the nose and tail.
//
// Model frame (three.js): x forward, y up, z to the right, in metres, origin on the fuselage axis halfway along it
// at ground level. Parts are written in the body frame used elsewhere in this project (x forward, y to the left,
// z up) and turned into the model frame by `B`.
import * as THREE from './vendor/three.min.js'
import { size, known, QUADS, PROPS, WINGLETS, LAYOUT } from './shared/types.js'
import { AIRFRAMES } from './shared/airframes.js'
import { STATUE, ATC_TOWER, T2 } from './shared/landmarks.js'
import { CANOPY_M } from './shared/laws.js'

const REAR_ENGINED = new Set(['CRJ7', 'CRJ9', 'E35L', 'GLF6', 'GL7T', 'CL60', 'C56X', 'C68A', 'F2TH', 'F900', 'GA5C'])
const WIDEBODY = (S) => S > 44
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const D = Math.PI / 180
/** A swept wing's leading edge is swept about this much more than its quarter-chord line, in degrees. */
const LE_OVER_QUARTER_DEG = 3
/** How far below the fuselage's axis a jet's nose tip sits, as a share of its half height. */
const NOSE_DROOP = 0.38
/** How far a wingtip device leans outboard for each metre it rises, by kind. */
const CANT = { sharklet: 0.12, blended: 0.15, curved: 0.2, canted: 0.45, split: 0.1 }
/** A body-frame point (x forward, y left, z up) in the model frame. */
const B = (x, y, z) => [x, z, -y]

/** Where the planning documents give no nacelle length: this many diameters long. */
const NACELLE_LENGTH_PER_D = 1.5
/** An intake sits about this share of its nacelle's length ahead of the wing (A320neo 0.93, A350 0.97, from the drawings). */
const INTAKE_AHEAD_PER_LEN = 0.95
/** A nose propeller's radius as a share of the aircraft's length (the HTT-40's is about 1.2 m of 10 m). */
const NOSE_PROP_PER_L = 0.12
/** Flaps run out to this share of the half span; the ailerons are beyond. */
const FLAP_END_SHARE = 0.72
/** A thrust reverser opens this far back along its nacelle (share of the fan cowl), and slides back this many radii. */
const REVERSER_AT = 0.55
const REVERSER_SLIDE_PER_R = 0.45
/** Flap-track fairings, at these shares of the half span out from the body. */
const FLAP_TRACKS = [0.22, 0.45, 0.68]
/** A jet's core cowl, behind its fan cowl, as a share of the fan cowl's length. */
const CORE_SHARE = 0.4
/** A jet wing's root chord, as a share of the aircraft's length (A320 about 6 m of 37.6 m). */
const ROOT_CHORD_PER_L = 0.165
/** Where a jet wing's trailing edge kinks, as a share of the half span out from the body. */
const KINK_SHARE = 0.33
/** How far the inboard trailing edge sweeps back for each metre out (nearly straight across). */
const INBOARD_TE_SWEEP = 0.08
/** Main wheel axles on a bogie are this many tyre radii apart. */
const AXLE_SPACING_TYRES = 2.2

const COLOURS = { lip: '#e3e6ea', line: '#878e98', walk: '#3b4048', cap: '#b4463a', wing: '#bcc3cc', metal: '#9aa2ad', tyre: '#24282d', fan: '#2a3038', spinner: '#cfd5dc', glass: '#26303c', dark: '#3b4048' }

// Geometry

/**
 * A part made of rings of points joined in order, like a loft: `rings` is a list of rings, each a list of body-frame
 * points with the same count. `closed` joins each ring's last point to its first. `uv(i, j)` gives texture
 * coordinates. The ends are capped when `caps`.
 */
function loft(rings, { closed = true, caps = true, uv } = {}) {
	const n = rings[0].length
	const pos = []
	const uvs = []
	const idx = []
	const cols = closed ? n + 1 : n
	rings.forEach((ring, i) => {
		for (let j = 0; j < cols; j++) {
			const p = ring[j % n]
			pos.push(...B(...p))
			uvs.push(...(uv ? uv(i, j / n) : [0, 0]))
		}
	})
	for (let i = 0; i < rings.length - 1; i++)
		for (let j = 0; j < cols - 1; j++) {
			const a = i * cols + j
			const b = a + 1
			const c = a + cols
			const d = c + 1
			idx.push(a, c, b, b, c, d)
		}
	if (caps)
		for (const [i, flip] of [[0, true], [rings.length - 1, false]]) {
			const ring = rings[i]
			const centre = ring.reduce((s, p) => [s[0] + p[0] / n, s[1] + p[1] / n, s[2] + p[2] / n], [0, 0, 0])
			const c = pos.length / 3
			pos.push(...B(...centre))
			uvs.push(...(uv ? uv(i, 0.5) : [0, 0]))
			for (let j = 0; j < n; j++) {
				const a = i * cols + j
				const b = i * cols + ((j + 1) % n)
				if (flip) idx.push(c, a, b)
				else idx.push(c, b, a)
			}
		}
	const g = new THREE.BufferGeometry()
	g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
	g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
	g.setIndex(idx)
	return outward(g)
}

/**
 * `g` with its faces wound so that they face outwards (away from its middle), whichever way its rings were listed,
 * and its normals worked out from them.
 */
function outward(g) {
	g.computeVertexNormals()
	const p = g.getAttribute('position')
	const n = g.getAttribute('normal')
	const c = [0, 0, 0]
	for (let i = 0; i < p.count; i++) for (let k = 0; k < 3; k++) c[k] += p.getComponent(i, k) / p.count
	let facing = 0
	for (let i = 0; i < p.count; i++) facing += (p.getX(i) - c[0]) * n.getX(i) + (p.getY(i) - c[1]) * n.getY(i) + (p.getZ(i) - c[2]) * n.getZ(i)
	if (facing < 0) {
		const index = g.getIndex().array
		for (let i = 0; i < index.length; i += 3) [index[i + 1], index[i + 2]] = [index[i + 2], index[i + 1]]
		g.getIndex().needsUpdate = true
		g.computeVertexNormals()
	}
	return g
}

/** `geometry` mirrored left to right (body y → −y), its faces turned so they still face out. */
function mirrored(geometry) {
	const g = geometry.clone()
	g.scale(1, 1, -1)
	const index = g.getIndex().array
	for (let i = 0; i < index.length; i += 3) [index[i + 1], index[i + 2]] = [index[i + 2], index[i + 1]]
	g.getIndex().needsUpdate = true
	return outward(g)
}

/** The vehicles modelled in Blender (tools/models/*.py), packed by tools/models/pack.mjs: one fetch for all of them. */
const VEHICLES = await fetch(new URL('./models/vehicles.json', import.meta.url)).then((r) => r.json())

/** A packed vehicle as a geometry in the model frame (x forward, y up, z right; metres), with its vertex colours. */
export const vehicleShape = (name) => fromPack(name)
function fromPack(name) {
	const v = VEHICLES[name]
	const palette = v.colours.map((c) => new THREE.Color(c))
	const g = new THREE.BufferGeometry()
	g.setAttribute('position', new THREE.Float32BufferAttribute(v.p.map((mm) => mm / 1000), 3))
	// (A road vehicle with parts comes without normals: worked out here, its vertices already split at sharp edges.)
	if (v.n) g.setAttribute('normal', new THREE.Float32BufferAttribute(v.n.map((h) => h / 100), 3))
	g.setAttribute('color', new THREE.Float32BufferAttribute(v.c.flatMap((k) => [palette[k].r, palette[k].g, palette[k].b]), 3))
	g.setIndex(v.i)
	if (!v.n) g.computeVertexNormals()
	// The parts the road traffic's shader moves or lights (tools/models/pack.mjs partOf), and each wheel's middle (m).
	if (v.k) {
		g.setAttribute('part', new THREE.Float32BufferAttribute(v.k.map((k) => k >> 4), 1))
		g.setAttribute('hub', new THREE.Float32BufferAttribute(v.k.flatMap((k) => ((k >> 4) === 1 || (k >> 4) === 2 ? v.hubs[k & 15].map((mm) => mm / 1000) : [0, 0, 0])), 3))
	}
	return g
}

/** Packed vehicles as one geometry, with their individual colours. */
function combineVehicles(geometries) {
	const pos = []
	const nor = []
	const col = []
	const idx = []
	for (const g of geometries) {
		const base = pos.length / 3
		pos.push(...g.getAttribute('position').array)
		nor.push(...g.getAttribute('normal').array)
		col.push(...g.getAttribute('color').array)
		for (const k of g.getIndex().array) idx.push(base + k)
	}
	const out = new THREE.BufferGeometry()
	out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
	out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3))
	out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
	out.setIndex(idx)
	return out
}

/** A tractor and what it tows, each unit dx metres forward of the origin. */
function train(units) {
	return combineVehicles(units.map(([name, dx]) => fromPack(name).translate(dx, 0, 0)))
}

export function storedVehicles(units) {
	return combineVehicles(units.map(({ kind, pos: [x, y], angle }) => fromPack(kind).rotateY(angle).translate(x, 0, -y)))
}

/** Where a packed vehicle's amber beacon is, in its own frame. */
export const beaconOf = (name) => new THREE.Vector3(...VEHICLES[name].beacon)

/** One geometry from several, each painted one colour (as a vertex colour), keeping uv where there is one. */
function merge(parts) {
	return mergeAll(parts)
}

/**
 * `attr`'s values for vertex i on, `size` a vertex, into `out` from `at`: copied whole where they lie plainly in its
 * array, else one by one as getX..getZ give them (the same values either way).
 */
function copy(attr, size, out, at) {
	if (!attr.isInterleavedBufferAttribute && !attr.normalized && attr.itemSize === size) return out.set(attr.array.subarray(0, attr.count * size), at)
	const get = [attr.getX, attr.getY, attr.getZ].slice(0, size)
	for (let i = 0; i < attr.count; i++) for (let k = 0; k < size; k++) out[at + i * size + k] = get[k].call(attr, i)
}

/**
 * merge, and mergeColoured: one geometry from [geometry, colour] parts, in order; a part with a colour is painted it and
 * keeps its uv, one without keeps its own colours and gets uv 0. Written into arrays of the full size at once: the
 * buildings alone are hundreds of thousands of vertices, built when the page starts (tools/launch/speed.mjs).
 */
function mergeAll(parts) {
	let vertices = 0
	let indices = 0
	for (const [g] of parts) {
		const n = g.getAttribute('position').count
		vertices += n
		indices += g.getIndex()?.count ?? n
	}
	const pos = new Float32Array(vertices * 3)
	const nor = new Float32Array(vertices * 3)
	const col = new Float32Array(vertices * 3)
	const uvs = new Float32Array(vertices * 2)
	const idx = new Array(indices)
	const c = new THREE.Color()
	let base = 0
	let k = 0
	let wide = false
	for (const [g, colour] of parts) {
		const p = g.getAttribute('position')
		copy(p, 3, pos, base * 3)
		copy(g.getAttribute('normal'), 3, nor, base * 3)
		if (colour) {
			c.setStyle(colour)
			for (let i = 0; i < p.count; i++) col.set([c.r, c.g, c.b], (base + i) * 3)
			const u = g.getAttribute('uv')
			if (u) copy(u, 2, uvs, base * 2)
		} else copy(g.getAttribute('color'), 3, col, base * 3)
		const index = g.getIndex()
		if (index) for (let i = 0; i < index.count; i++) idx[k++] = base + index.getX(i)
		else for (let i = 0; i < p.count; i++) idx[k++] = base + i
		base += p.count
	}
	// (setIndex makes 32-bit indices when any is 65535 or more, else 16-bit, as it always has.)
	for (let i = idx.length - 1; i >= 0 && !wide; i--) wide = idx[i] >= 65535
	const g = new THREE.BufferGeometry()
	g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
	g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3))
	g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
	g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
	g.setIndex(new (wide ? THREE.Uint32BufferAttribute : THREE.Uint16BufferAttribute)(idx, 1))
	g.computeBoundingSphere()
	return g
}

/** How far an outline normal may reach, as a share of the outline's width: it keeps thin sharp edges from spiking. */
const OUTLINE_REACH = 2.5

/**
 * The direction each vertex of `g` is pushed out to draw the outline. Where faces meet at a hard edge (a box's corner,
 * a cylinder's rim) the vertices there are split, each with its own face's normal, and pushing them apart would crack
 * the outline open. Instead every vertex at one place takes the average of their normals, lengthened so that each face
 * still moves out by the full width (a box's corner moves along its diagonal by √3).
 */
function outlineNormals(g) {
	const p = g.getAttribute('position')
	const n = g.getAttribute('normal')
	const sums = new Map()
	const keyAt = (i) => `${Math.round(p.getX(i) * 1000)},${Math.round(p.getY(i) * 1000)},${Math.round(p.getZ(i) * 1000)}` // to the millimetre
	for (let i = 0; i < p.count; i++) {
		const k = keyAt(i)
		const s = sums.get(k) ?? { x: 0, y: 0, z: 0, n: 0, seen: new Set() }
		// A direction counts once, however many vertices at this place share it.
		const d = `${Math.round(n.getX(i) * 100)},${Math.round(n.getY(i) * 100)},${Math.round(n.getZ(i) * 100)}`
		if (!s.seen.has(d)) {
			s.seen.add(d)
			s.x += n.getX(i)
			s.y += n.getY(i)
			s.z += n.getZ(i)
			s.n++
		}
		sums.set(k, s)
	}
	const out = new Float32Array(p.count * 3)
	for (let i = 0; i < p.count; i++) {
		const s = sums.get(keyAt(i))
		const a = [s.x / s.n, s.y / s.n, s.z / s.n]
		const l2 = a[0] ** 2 + a[1] ** 2 + a[2] ** 2
		// a / |a|² moves each face out by one width; capped where faces nearly face apart.
		const k = l2 > 1e-6 ? Math.min(1 / l2, OUTLINE_REACH / Math.sqrt(l2)) : 0
		out.set([a[0] * k, a[1] * k, a[2] * k], i * 3)
	}
	return out
}

/**
 * One geometry from a model's parts, for drawing all of them in one call: `parts` is [[geometry, part, colour?], …].
 * Each vertex keeps its part's number (`part`), so the shader can move that part on its own, and its outline normal.
 * A part without vertex colours takes `colour`, or white (the fuselage, whose paint is its livery texture).
 */
export function assemble(parts) {
	const pos = []
	const nor = []
	const col = []
	const uvs = []
	const ids = []
	const onr = []
	const idx = []
	const c = new THREE.Color()
	for (const [g, part, colour] of parts) {
		if (!g) continue
		const base = pos.length / 3
		const p = g.getAttribute('position')
		const n = g.getAttribute('normal')
		const u = g.getAttribute('uv')
		const vc = g.getAttribute('color')
		c.setStyle(colour ?? '#ffffff')
		const o = outlineNormals(g)
		for (let i = 0; i < p.count; i++) {
			pos.push(p.getX(i), p.getY(i), p.getZ(i))
			nor.push(n.getX(i), n.getY(i), n.getZ(i))
			if (vc) col.push(vc.getX(i), vc.getY(i), vc.getZ(i))
			else col.push(c.r, c.g, c.b)
			uvs.push(u ? u.getX(i) : 0, u ? u.getY(i) : 0)
			ids.push(part)
		}
		for (const v of o) onr.push(v)
		const index = g.getIndex()
		if (index) for (let i = 0; i < index.count; i++) idx.push(base + index.getX(i))
		else for (let i = 0; i < p.count; i++) idx.push(base + i)
	}
	const g = new THREE.BufferGeometry()
	g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
	g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3))
	g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
	g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
	g.setAttribute('part', new THREE.Float32BufferAttribute(ids, 1))
	g.setAttribute('outlineNormal', new THREE.Float32BufferAttribute(onr, 3))
	g.setIndex(idx)
	g.computeBoundingSphere()
	return g
}

/** A ring of `n` points around an axis along body x, at `x`, centred on (y, z), `ry` wide and `rz` tall. */
const ring = (x, y, z, ry, rz, n) => Array.from({ length: n }, (_, j) => {
	const a = (j / n) * Math.PI * 2
	return [x, y + ry * Math.sin(a), z + rz * Math.cos(a)]
})

/** A solid of revolution about an axis along body x through (y, z): `profile` is [[x, radius], …] from front to back. */
const lathe = (profile, y, z, n = 16) => loft(profile.map(([x, r]) => ring(x, y, z, Math.max(r, 0.001), Math.max(r, 0.001), n)))

/** A box between two body-frame points `a` and `b`, `w` wide and `h` tall, its long axis from a to b. */
function beam(a, b, w, h) {
	const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
	const len = Math.hypot(...d)
	const g = new THREE.BoxGeometry(len, h, w)
	const m = new THREE.Matrix4()
	const from = new THREE.Vector3(1, 0, 0)
	const to = new THREE.Vector3(...B(...d)).normalize()
	m.makeRotationFromQuaternion(new THREE.Quaternion().setFromUnitVectors(from, to))
	m.setPosition(new THREE.Vector3(...B((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2)))
	g.applyMatrix4(m)
	return g
}

/** A wheel: a short cylinder across the aircraft at body (x, y, z) of radius r and width w. */
function wheel(x, y, z, r, w) {
	const g = new THREE.CylinderGeometry(r, r, w, 14)
	g.rotateX(Math.PI / 2)
	g.applyMatrix4(new THREE.Matrix4().makeTranslation(...B(x, y, z)))
	return g
}

/**
 * A wing-like surface: sections at the root and tip, each a lens of four points. `root` and `tip` are
 * { x: leading edge, y: across, z: height, c: chord }, `t` the thickness as a share of chord.
 */
/**
 * An airfoil: [share of chord back from the leading edge, height as a share of the thickness], round the section
 * from the leading edge over the top to the trailing edge and back underneath. Fuller above than below.
 */
/** The airfoil's top, as a share of its thickness above the chord line (AIRFOIL's highest point). */
const AIRFOIL_TOP = 0.82
/** Its whole depth, top to bottom, as a share of its thickness. */
const AIRFOIL_DEPTH = 1.12
const AIRFOIL = [[0, 0], [0.025, 0.42], [0.12, 0.72], [0.3, 0.82], [0.6, 0.6], [1, 0.02], [0.6, -0.2], [0.3, -0.3], [0.12, -0.27], [0.025, -0.18]]

/**
 * A wing-like surface through `sections` from root to tip, each { x: leading edge, y: across, z: height, c: chord },
 * `t` the thickness as a share of chord (a section's own `t` where it has one).
 */
function surface(sections, t = 0.11) {
	return loft(sections.map(({ x, y, z, c, t: own }) => AIRFOIL.map(([f, h]) => [x - f * c, y, z + h * (own ?? t) * c])))
}

/** The fin: an upright surface through `sections` from the fuselage up, each { x: leading edge, z, c }, `t` thick. */
function fin(sections, t = 0.1) {
	const section = ({ x, z, c }) => [[x, 0, z], [x - 0.3 * c, t * c * 0.5, z], [x - c, 0, z], [x - 0.3 * c, -t * c * 0.5, z]]
	return loft(sections.map(section))
}

// Liveries

/**
 * Airline marks on the fins. Drawn here in code for a personal, non-commercial display; turn off if the site goes
 * public without the airlines' leave (HANDOFF §9.2, §9.4).
 */
const LOGOS = true
/** The livery texture holds the fuselage's band in its top half (v 0 to FUS_V) and the fin, side on, in a box below. */
const FUS_V = 0.5
const FIN_BOX = { u0: 0.01, u1: 0.49, v0: 0.52, v1: 0.98 }

/**
 * Texture coordinates for the fin, seen side on: its leading edge at the root to the right of the box, its tip at the
 * top. `f` is { x0, x1, z0, z1 }, the fin's extent in body metres. Both sides show the same picture, nose forward.
 */
function finUV(g, f) {
	const p = g.getAttribute('position')
	const uv = []
	for (let i = 0; i < p.count; i++) {
		const x = (p.getX(i) - f.x0) / (f.x1 - f.x0)
		const z = (p.getY(i) - f.z0) / (f.z1 - f.z0)
		uv.push(FIN_BOX.u0 + x * (FIN_BOX.u1 - FIN_BOX.u0), FIN_BOX.v0 + (1 - z) * (FIN_BOX.v1 - FIN_BOX.v0))
	}
	g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2))
	return g
}

/**
 * Airline marks, each drawn in the fin's frame: metres, origin at `o`, x forward and y up. `h` is the fin's height,
 * `fin` the fin as given to liveryTexture. Simple shapes that read at map scale, drawn here, not copied artwork.
 */
const TAIL_ART = {
	// A small aircraft made of dots, nose forward.
	dots(g, h) {
		const u = h * 0.1
		const pts = [[3, 0], [2, 0], [1, 0], [0, 0], [-1, 0], [-2, 0], [-3, 0], [0, 1], [-1, 2], [-2, 3], [0, -1], [-1, -2], [-2, -3], [-3, 1.2], [-3, -1.2]]
		g.fillStyle = '#ffffff'
		for (const [x, y] of pts) {
			g.beginPath()
			g.arc(x * u, y * u, u * 0.32, 0, Math.PI * 2)
			g.fill()
		}
	},
	// A gold window frame, arched at the top.
	vista(g, h) {
		const w = h * 0.32
		const t = h * 0.62
		g.strokeStyle = '#c9a24a'
		g.lineWidth = h * 0.06
		g.beginPath()
		g.moveTo(-w / 2, -t / 2)
		g.lineTo(-w / 2, t / 2 - w / 2)
		g.arc(0, t / 2 - w / 2, w / 2, Math.PI, 0, true)
		g.lineTo(w / 2, -t / 2)
		g.closePath()
		g.stroke()
	},
	// The flag of the UAE across the fin: a red band at the front, green, white and black behind it.
	flag(g, h) {
		const w = h * 1.6
		const t = h * 0.6
		for (const [i, c] of ['#00843d', '#ffffff', '#111111'].entries()) {
			g.fillStyle = c
			g.fillRect(-w / 2, t / 2 - (i + 1) * (t / 3), w * 0.75, t / 3 + 0.01)
		}
		g.fillStyle = '#ce1126'
		g.fillRect(w / 4, -t / 2, w / 4, t)
	},
	// A gold bird in flight: a long swept body and tail, one wing raised behind its head.
	bird(g, h) {
		const u = h * 0.36
		g.fillStyle = '#d6a637'
		g.beginPath()
		// The body, from the beak forward and up to the forked tail behind and below.
		g.moveTo(u * 0.95, u * 0.35)
		g.quadraticCurveTo(u * 0.1, u * 0.05, -u * 0.95, -u * 0.55)
		g.quadraticCurveTo(-u * 0.2, -u * 0.15, u * 0.95, u * 0.35)
		g.fill()
		// The raised wing.
		g.beginPath()
		g.moveTo(u * 0.35, u * 0.2)
		g.quadraticCurveTo(u * 0.05, u * 0.75, -u * 0.55, u * 0.95)
		g.quadraticCurveTo(-u * 0.15, u * 0.45, -u * 0.05, u * 0.05)
		g.fill()
	},
}

/**
 * The fin's paint for the airlines whose fins are more than one colour, each drawn in the fin's own frame through
 * `at(fx, fz)`: `fx` a share of the chord from the trailing edge (0) to the leading edge (1), `fz` of the way up.
 * Blocks of colour as the real aircraft carry them (described from photographs; no airline's logo is drawn).
 */
const FIN_PAINT = {
	// IndiGo: dark blue below and behind a line from the foot of the leading edge to the top of the trailing edge, a
	// pale blue band along it, white above and ahead.
	indigo(g, at, paint) {
		const poly = (pts, colour) => {
			g.fillStyle = colour
			g.beginPath()
			for (const p of pts) g.lineTo(...at(...p))
			g.closePath()
			g.fill()
		}
		poly([[-0.2, -0.1], [1.3, -0.1], [1.3, 1.2], [-0.2, 1.2]], paint.body)
		poly([[1.12, -0.1], [-0.2, 1.02], [-0.2, -0.1]], paint.accent)
		poly([[0.94, -0.1], [-0.2, 0.84], [-0.2, -0.1]], paint.tail)
	},
	// Air India: red, with a gold and then a purple band running up the fin ahead of it, and white at the foot of the
	// leading edge: the bands of the rear fuselage carried on up.
	airindia(g, at, paint) {
		const band = (f0, f1, colour) => {
			g.fillStyle = colour
			g.beginPath()
			for (const p of [[f0, -0.1], [f1, -0.1], [f1 - 0.5, 1.2], [f0 - 0.5, 1.2]]) g.lineTo(...at(...p))
			g.closePath()
			g.fill()
		}
		band(-1, 3, paint.tail)
		band(0.6, 0.72, paint.accent)
		band(0.72, 0.9, paint.accent2)
		band(0.9, 3, paint.body)
	},
	// Air India Express: a pale fin under a lattice of small diamonds, an orange band up its leading edge.
	express(g, at, paint) {
		g.fillStyle = '#e6f1f0'
		g.beginPath()
		for (const p of [[-0.2, -0.1], [1.3, -0.1], [1.3, 1.2], [-0.2, 1.2]]) g.lineTo(...at(...p))
		g.fill()
		g.fillStyle = paint.accent
		for (let i = 0; i < 9; i++)
			for (let j = 0; j < 14; j++) {
				const [x, y] = at((i + (j % 2) * 0.5) / 8, j / 13)
				const [x1, y1] = at((i + (j % 2) * 0.5) / 8 + 0.045, j / 13 + 0.03)
				const r = Math.hypot(x1 - x, y1 - y) * 0.6
				g.beginPath()
				g.moveTo(x, y - r)
				g.lineTo(x + r * 0.7, y)
				g.lineTo(x, y + r)
				g.lineTo(x - r * 0.7, y)
				g.fill()
			}
		g.fillStyle = paint.tail
		g.beginPath()
		for (const p of [[0.62, -0.1], [1.4, -0.1], [1.4, 0.75], [0.84, 0.75]]) g.lineTo(...at(...p))
		g.fill()
	},
}

/**
 * Paints the fin into its box of the livery canvas (`cw` × `ch` pixels): the airline's tail colour or its fin's own
 * scheme, then its mark, kept within the fin's outline.
 */
function paintFin(g, paint, fin, cw, ch) {
	const mx = ((FIN_BOX.u1 - FIN_BOX.u0) * cw) / (fin.x1 - fin.x0) // canvas px per metre along the fin
	const mz = ((FIN_BOX.v1 - FIN_BOX.v0) * ch) / (fin.z1 - fin.z0) // and up it
	/** The canvas point a share `fx` of the chord from the trailing edge (0) to the leading edge (1), `fz` of the way up. */
	const at = (fx, fz) => {
		const le = fin.root.x + (fin.tip.x - fin.root.x) * fz
		const c = fin.root.c + (fin.tip.c - fin.root.c) * fz
		return [(FIN_BOX.u0 * cw) + (le - c * (1 - fx) - fin.x0) * mx, (FIN_BOX.v0 + (1 - fz) * (FIN_BOX.v1 - FIN_BOX.v0)) * ch]
	}
	g.save()
	g.beginPath()
	g.rect(0, FIN_BOX.v0 * ch - 4, cw / 2, ch)
	g.clip()
	g.fillStyle = paint.fin ?? paint.tail
	g.fillRect(0, FIN_BOX.v0 * ch - 4, cw / 2, ch)
	// An airline's bands across its fin (`finBands`): side by side up the fin, leaning with its leading edge.
	for (const [i, colour] of (paint.finBands ?? []).entries()) {
		const w = 0.5 / paint.finBands.length
		g.fillStyle = colour
		g.beginPath()
		for (const p of [[0.18 + i * w, -0.1], [0.18 + (i + 1) * w, -0.1], [0.18 + (i + 1) * w - 0.12, 1.2], [0.18 + i * w - 0.12, 1.2]]) g.lineTo(...at(...p))
		g.closePath()
		g.fill()
	}
	FIN_PAINT[paint.scheme]?.(g, at, paint)
	g.restore()
	const art = LOGOS && TAIL_ART[paint.art]
	if (!art) return
	g.save()
	g.beginPath()
	for (const p of [at(0, 0), at(1, 0), at(1, 1), at(0, 1)]) g.lineTo(...p)
	g.clip()
	g.translate(...at(0.5, 0.48))
	g.scale(mx, -mz)
	art(g, fin.z1 - fin.z0)
	g.restore()
}

/**
 * The cockpit's glazing by family, as the makers' side views draw it (tools/models/details.py `nose`, and the
 * picture pages read off under a metre grid): each pane a ring of corners [back from the nose, height above the
 * ground] in metres on the family's `ref` type, a corner on the aircraft's centre line marked 'c'. The panes of the
 * left side; the right side is their mirror. `mask`: a black surround round the panes (the A350's).
 * Where a drawing shows only some panes (Boeing's general-dimension sheets leave out the windscreen), the others are
 * set from photographs between the drawn ones and the nose's own slope.
 */
const GLASS = {
	// Airbus A320 AC 2-2-0 (A320neo): windscreen, sliding window, and the rear window with its clipped corner.
	A320: { ref: 'A20N', panes: [
		[[1.34, 'c'], [1.82, 'c'], [2.23, 4.74], [1.88, 4.29]],
		[[1.94, 4.3], [2.27, 4.74], [2.62, 4.74], [2.62, 4.18], [2.55, 4.18]],
		[[2.7, 4.74], [3.13, 4.74], [3.27, 4.6], [3.27, 4.22], [3.25, 4.18], [2.7, 4.18]],
	] },
	// Boeing D6-58325-7 2.2.6 (737-800): the windscreen, the second window sloping down aft and the third up to a point.
	B737: { ref: 'B738', panes: [
		[[1.33, 'c'], [1.87, 'c'], [2.01, 3.76], [1.77, 3.35]],
		[[1.84, 3.36], [2.05, 3.74], [2.36, 3.69], [2.22, 3.21]],
		[[2.42, 3.69], [2.82, 3.76], [3.02, 3.56], [2.28, 3.21]],
	] },
	// Boeing D6-58329-2 2.2.2 (777-300ER): the two side windows as drawn, the windscreen ahead of them.
	B777: { ref: 'B77W', panes: [
		[[1.07, 'c'], [1.55, 'c'], [2.2, 6.72], [1.9, 6.23]],
		[[1.96, 6.23], [2.25, 6.72], [2.54, 6.72], [2.38, 6.11], [2.13, 6.21]],
		[[2.57, 6.13], [2.71, 6.71], [2.77, 6.73], [3.06, 6.68], [3.0, 6.18]],
	] },
	// Boeing D6-58327 2.2.1 (757-200): the second window as drawn; the 767 has the same glazing.
	B757: { ref: 'B752', panes: [
		[[0.97, 'c'], [1.46, 'c'], [2.08, 5.03], [1.8, 4.49]],
		[[1.86, 4.49], [2.13, 5.03], [2.48, 5.0], [2.38, 4.42]],
		[[2.53, 5.0], [2.86, 4.95], [2.95, 4.62], [2.44, 4.42]],
	] },
	// Boeing D6-58333 2.2.1 (787-8): four panes in all, the side one large and rounded behind.
	B787: { ref: 'B788', panes: [
		[[1.45, 'c'], [2.4, 'c'], [2.55, 6.15], [2.0, 5.5]],
		[[2.3, 5.48], [2.75, 6.16], [3.25, 6.2], [3.42, 6.05], [3.45, 5.85], [3.38, 5.62], [3.0, 5.42]],
	] },
	// Boeing D6-58326-1 2.2.1 (747-400): on the upper deck.
	B747: { ref: 'B744', panes: [
		[[4.4, 'c'], [5.04, 'c'], [5.53, 7.72], [5.16, 7.29]],
		[[5.23, 7.27], [5.61, 7.72], [5.8, 7.72], [5.79, 7.22]],
		[[5.86, 7.72], [6.22, 7.7], [6.28, 7.38], [5.86, 7.22]],
	] },
	// Airbus A330 AC 2-2-0 (A330-300).
	A330: { ref: 'A333', panes: [
		[[1.17, 'c'], [1.66, 'c'], [1.97, 6.14], [1.99, 6.07], [1.79, 5.75], [1.73, 5.71]],
		[[1.95, 5.74], [2.19, 6.13], [2.5, 6.13], [2.52, 5.63], [2.15, 5.61], [1.97, 5.67]],
		[[2.63, 6.09], [2.67, 6.16], [3.02, 6.16], [3.2, 5.93], [3.21, 5.66], [3.16, 5.62], [2.66, 5.63]],
	] },
	// Airbus A350 AC 2-2-0 (A350-900), a picture page: six panes in a black surround.
	A350: { ref: 'A359', mask: true, panes: [
		[[1.95, 'c'], [2.6, 'c'], [2.75, 6.9], [2.4, 6.38]],
		[[2.55, 6.3], [2.85, 6.88], [3.22, 6.92], [3.22, 6.15], [2.95, 6.15]],
		[[3.3, 6.92], [3.6, 6.88], [3.8, 6.6], [3.75, 6.25], [3.45, 6.15], [3.3, 6.17]],
	] },
	// ATR 42 and 72, from photographs (ATR publishes no drawing): each corner [back from the nose in fuselage
	// half-widths, degrees round from the crown]. Tall panes high on a short nose, the third a small one behind.
	ATR: { round: true, panes: [
		[[0.87, 0], [1.38, 0], [1.6, 36], [1.24, 60]],
		[[1.3, 62], [1.65, 38], [2.0, 40], [2.0, 68], [1.56, 70]],
		[[2.06, 41], [2.36, 48], [2.3, 66], [2.06, 68]],
	] },
}
/** Which family's glazing a type has; any other type takes the A320's, sized by its fuselage. */
const GLASS_OF = {
	A318: 'A320', A319: 'A320', A19N: 'A320', A320: 'A320', A20N: 'A320', A321: 'A320', A21N: 'A320',
	B732: 'B737', B737: 'B737', B738: 'B737', B739: 'B737', B38M: 'B737', B39M: 'B737',
	B772: 'B777', B77L: 'B777', B77W: 'B777', B752: 'B757', B753: 'B757', B762: 'B757', B763: 'B757',
	B788: 'B787', B789: 'B787', B78X: 'B787', B744: 'B747', B748: 'B747',
	A332: 'A330', A333: 'A330', A339: 'A330', A343: 'A330', A306: 'A330', A359: 'A350', A35K: 'A350',
	AT72: 'ATR', AT75: 'ATR', AT76: 'ATR', AT45: 'ATR', AT46: 'ATR',
}

/** Types whose doors and windows are a sister type's: the same fuselage, drawn in another document. */
const DETAIL_OF = { B38M: 'B738' }

/** A fuselage's section `b` metres back from the nose, from its stations [{ b, zc, ry, rz }] in order. */
function sectionAt(stations, b) {
	for (let i = 1; i < stations.length; i++)
		if (b <= stations[i].b || i === stations.length - 1) {
			const [p, q] = [stations[i - 1], stations[i]]
			const k = clamp((b - p.b) / Math.max(q.b - p.b, 1e-6), 0, 1)
			return { zc: p.zc + (q.zc - p.zc) * k, ry: p.ry + (q.ry - p.ry) * k, rz: p.rz + (q.rz - p.rz) * k }
		}
	return stations[0]
}

/**
 * A type's cockpit panes as rings of [back from the nose in metres, angle round from the crown in radians], and
 * whether they sit in a black surround. A pane's height in the family's drawing becomes an angle round that drawing's
 * own fuselage, so that it lies the same way round any fuselage; on a type outside the family its distances back are
 * scaled by the fuselages' widths.
 */
function glazingOf(type, R) {
	const family = GLASS[GLASS_OF[type] ?? 'A320']
	if (family.round) return { mask: false, panes: family.panes.map((pane) => pane.map(([q, deg]) => [q * R, deg * D])) }
	const ref = AIRFRAMES[family.ref]
	const stations = ref.outline.body.map(([b, top, belly, half]) => ({ b, zc: (top + belly) / 2, ry: half, rz: (top - belly) / 2 }))
	const cabin = Math.max(...stations.map((q) => q.ry))
	const k = GLASS_OF[type] ? 1 : R / cabin
	return {
		mask: !!family.mask,
		panes: family.panes.map((pane) => pane.map(([b, z]) => {
			const q = sectionAt(stations, b)
			return [b * k, z === 'c' ? 0 : Math.acos(clamp((z - q.zc) / q.rz, -1, 1))]
		})),
	}
}

/**
 * How an airline's fuselage is painted beyond one colour, by `paint.scheme`: each is given the painter `c` and draws
 * blocks of colour in the side view's own terms, `c.t(share)` a distance back from the nose as a share of the length
 * and `c.h(share)` a height as a share of the cabin's, belly (0) to crown (1). Described from photographs of the real
 * aircraft; colours and their edges only, no airline's logo.
 */
const SCHEMES = {
	// IndiGo: a dark blue belly that begins behind the radome, runs low under the cabin and sweeps up over the rear
	// fuselage to the fin, under a pale blue band that widens as it rises.
	// On its ATRs the nose is white and the belly's blue begins under the title.
	indigo(c, paint, s) {
		const dark = s.prop
			? curve([[0.2, -0.1], [0.3, 0.17], [0.5, 0.25], [0.68, 0.33], [0.8, 0.5], [0.87, 0.8], [0.91, 1.3]])
			: curve([[0.03, 0.02], [0.08, 0.13], [0.3, 0.2], [0.55, 0.25], [0.7, 0.33], [0.8, 0.5], [0.87, 0.8], [0.91, 1.3]])
		const pale = s.prop
			? curve([[0.15, -0.1], [0.27, 0.22], [0.5, 0.34], [0.66, 0.46], [0.77, 0.68], [0.83, 0.98], [0.86, 1.3]])
			: curve([[0.03, 0.06], [0.08, 0.2], [0.3, 0.28], [0.55, 0.35], [0.68, 0.46], [0.77, 0.68], [0.83, 0.98], [0.86, 1.3]])
		const from = c.t(s.prop ? 0.15 : 0.03)
		c.below((b) => c.h(pale(b / c.L)), paint.accent, from)
		c.below((b) => c.h(dark(b / c.L)), paint.belly, from)
	},
	// Air India: red over the tail cone behind a gold and a purple band that slant down and forward from the fin; a
	// red flash low on the fuselage over the wing, under a gold line.
	airindia(c, paint) {
		c.aft(0.8, 0.775, paint.accent2)
		c.aft(0.83, 0.805, paint.accent)
		c.aft(0.845, 0.82, paint.tail)
		const flash = curve([[0.36, -0.1], [0.4, 0.2], [0.47, 0.26], [0.56, 0.2], [0.64, -0.1]])
		const line = curve([[0.345, -0.1], [0.39, 0.25], [0.47, 0.31], [0.57, 0.25], [0.655, -0.1]])
		c.below((b) => c.h(line(b / c.L)), paint.accent, c.t(0.345), c.t(0.655))
		c.below((b) => c.h(flash(b / c.L)), paint.tail, c.t(0.36), c.t(0.64))
	},
	// Air India Express: a turquoise band round the fuselage behind the rear door, the tail cone orange behind it; an
	// orange flash low over the wing.
	express(c, paint) {
		c.aft(0.845, 0.835, paint.accent)
		c.aft(0.885, 0.87, paint.tail)
		const flash = curve([[0.36, -0.1], [0.42, 0.17], [0.52, 0.2], [0.6, 0.12], [0.66, -0.1]])
		c.below((b) => c.h(flash(b / c.L)), paint.tail, c.t(0.36), c.t(0.66))
	},
	// Akasa Air: the fin's orange sweeping down and forward across the rear fuselage to the belly, a purple band ahead of it.
	akasa(c, paint) {
		c.aft(0.845, 0.735, paint.text)
		c.aft(0.865, 0.765, paint.tail)
	},
}

/** A smooth curve through `points` [[x, y], …] in order of x (level beyond its ends): y at x. */
function curve(points) {
	return (x) => {
		if (x <= points[0][0]) return points[0][1]
		for (let i = 1; i < points.length; i++)
			if (x <= points[i][0]) {
				const [p, q] = [points[i - 1], points[i]]
				const k = (x - p[0]) / (q[0] - p[0])
				// Catmull-Rom through the neighbours, so that the line bends through each point without a corner.
				const y0 = (points[i - 2] ?? p)[1]
				const y3 = (points[i + 1] ?? q)[1]
				return 0.5 * (2 * p[1] + (q[1] - y0) * k + (2 * y0 - 5 * p[1] + 4 * q[1] - y3) * k * k + (3 * p[1] - y0 - 3 * q[1] + y3) * k ** 3)
			}
		return points.at(-1)[1]
	}
}

/** The belly's colour where an airline has none of its own (types.js `livery`). */
const PLAIN_BELLY = '#d9dde3'
const liveryCache = new Map()
/**
 * The fuselage's paint, as a texture wrapped round it: u runs from tail to nose, v round from the top (0) by the left
 * side (¼), the belly (½) and the right side (¾). Everything is placed as a side view has it, in metres back from the
 * nose and up from the ground, and carried onto the fuselage's own surface through its `stations` (the sections it is
 * lofted through): the cockpit's panes, the doors and cabin windows where the maker's drawing gives them
 * (airframes.js `detail`), the airline's blocks of colour and its name. No airline's logo is drawn.
 */
function liveryTexture(paint, type, s, stations, fin) {
	const { L, R } = s
	const key = `${type}|${JSON.stringify(paint)}|${Math.round(L * 10)}|${fin.x0.toFixed(1)}|${fin.z1.toFixed(1)}`
	if (liveryCache.has(key)) return liveryCache.get(key)
	const W = 2048
	/** The fuselage's band, in canvas pixels tall. */
	const H = 512
	const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(W, H / FUS_V) : Object.assign(document.createElement('canvas'), { width: W, height: H / FUS_V })
	const g = cv.getContext('2d')
	const pxPerM = W / L
	const TAU = Math.PI * 2
	/** Canvas x of a station `b` metres back from the nose. */
	const X = (b) => (1 - b / L) * W
	/** Canvas y of an angle `a` round from the crown (radians), on the left side (−1) or the right (1). */
	const Y = (a, side) => ((side < 0 ? a : TAU - a) / TAU) * H
	/** The angle round from the crown at which the fuselage's side is `z` metres above the ground, `b` back from the nose. */
	const angle = (b, z) => {
		const q = sectionAt(stations, b)
		return Math.acos(clamp((z - q.zc) / Math.max(q.rz, 1e-3), -1, 1))
	}
	// The cabin: the tallest section, whose belly and crown the schemes' heights are shares between.
	const cabin = stations.reduce((m, q) => (q.rz > m.rz ? q : m))
	const [z0, z1] = [cabin.zc - cabin.rz, cabin.zc + cabin.rz]
	/** A ring of side-view points [b, z] as a canvas path on one side, each edge followed along the surface. */
	const ring = (side, pts, steps = 6) => {
		g.beginPath()
		pts.forEach(([b, z], i) => {
			const [nb, nz] = pts[(i + 1) % pts.length]
			for (let k = 0; k < steps; k++) {
				const [qb, qz] = [b + ((nb - b) * k) / steps, z + ((nz - z) * k) / steps]
				g.lineTo(X(qb), Y(angle(qb, qz), side))
			}
		})
		g.closePath()
	}
	/** The same for points given as [b, angle]. */
	const ringRound = (side, pts) => {
		g.beginPath()
		for (const [b, a] of pts) g.lineTo(X(b), Y(a, side))
		g.closePath()
	}
	const c = {
		L,
		t: (share) => share * L,
		h: (share) => z0 + share * (z1 - z0),
		/** Colours both sides between two lines of height (functions of b; none: the crown, the keel), from b0 to b1. */
		between(top, bottom, colour, b0 = 0, b1 = L) {
			g.fillStyle = colour
			const n = Math.max(8, Math.ceil((b1 - b0) / 0.15))
			for (const side of [-1, 1]) {
				g.beginPath()
				for (let i = 0; i <= n; i++) {
					const b = b0 + ((b1 - b0) * i) / n
					g.lineTo(X(b), Y(top ? angle(b, top(b)) : 0, side))
				}
				for (let i = n; i >= 0; i--) {
					const b = b0 + ((b1 - b0) * i) / n
					g.lineTo(X(b), Y(bottom ? angle(b, bottom(b)) : Math.PI, side))
				}
				g.closePath()
				g.fill()
			}
		},
		below(line, colour, b0, b1) { c.between(line, undefined, colour, b0, b1) },
		above(line, colour, b0, b1) { c.between(undefined, line, colour, b0, b1) },
		/** Colours everything behind a straight slanted line that crosses the crown at `top` and the keel at `bottom` (shares of the length). */
		aft(top, bottom, colour) {
			const [bt, bb] = [top * L, bottom * L]
			const z = (b) => z0 + ((b - bb) / (bt - bb)) * (z1 - z0)
			if (bt > bb) {
				c.below(z, colour, bb, bt)
				c.between(undefined, undefined, colour, bt, L)
			} else {
				c.above(z, colour, bt, bb)
				c.between(undefined, undefined, colour, bb, L)
			}
		},
	}

	g.fillStyle = paint.body
	g.fillRect(0, 0, W, H)
	if (SCHEMES[paint.scheme]) SCHEMES[paint.scheme](c, paint, s)
	else {
		// The belly's colour, up to `bellyAt` of the cabin's height; an airline's own belly colour (not the plain grey)
		// meets the side along a fine line, of its `line` colour or the fin's.
		if (paint.belly && paint.belly.toLowerCase() !== paint.body.toLowerCase()) {
			const top = paint.bellyAt ?? 0.235
			if (paint.belly.toLowerCase() !== PLAIN_BELLY) c.below(() => c.h(top + 0.015), paint.line ?? paint.tail)
			c.below(() => c.h(top), paint.belly)
		}
		// Lines along the fuselage (`cheat`), each [height, width in metres, colour].
		for (const [at, w, colour] of paint.cheat ?? []) c.between(() => c.h(at) + w / 2, () => c.h(at) - w / 2, colour, 0.035 * L, 0.93 * L)
		// Colours carried across the rear fuselage (`sweeps`), each [where its front edge crosses the crown, the keel,
		// colour], the foremost first.
		for (const [top, bottom, colour] of paint.sweeps ?? []) c.aft(top, bottom, colour)
	}

	const a = AIRFRAMES[type] ?? {}
	/** How far back from the nose the airline's name may begin. */
	let titleFrom = () => 0
	if (s.noseProp && !a.detail) {
		// A trainer's tandem canopy: one long glazed hood over the top, framed between the two seats.
		g.fillStyle = '#1f2833'
		for (const [v0, v1] of [[0, 0.13], [0.87, 1]]) g.fillRect(X(0.45 * L), v0 * H, X(0.78 * L) - X(0.45 * L), (v1 - v0) * H)
		g.fillStyle = paint.body
		g.fillRect(X(0.61 * L), 0, Math.max(2, 0.08 * pxPerM), H)
	} else {
		// Doors, each [front, back, sill, top] in the side view: the drawing's where it has them; else at the measured
		// places (or by class) and a class size. One wholly below the windows is a hold door, on the right side only.
		// A type with no drawing of its own here takes a sister's (DETAIL_OF), moved up or down to its own cabin.
		const sister = AIRFRAMES[DETAIL_OF[type]]
		const lift = sister && !a.detail ? z1 - Math.max(...sister.outline.body.map((q) => q[1])) : 0
		const detail = a.detail ?? sister?.detail
		const rows = (detail?.rows ?? []).map(([z, ...rest]) => [z + lift, ...rest])
		const sill = c.h(0.4)
		const doorH = Math.min(1.9, 0.47 * (z1 - z0))
		const places = a.doors ?? [0.15 * L, 0.84 * L]
		// (Kept for the title below, which starts behind the first cabin door.)
		titleFrom = () => (doors.find((d) => d[3] - d[2] > 1.5 && d[0] < 0.3 * L)?.[1] ?? 0) + 0.35
		const doors = detail?.doors.map(([b0, b1, d0, d1]) => [b0, b1, d0 + lift, d1 + lift]) ?? places.map((b, i) =>
			// Two doors within two metres of each other are the exits over the wing: half the size, at the windows.
			[places[i - 1], places[i + 1]].some((o) => Math.abs(o - b) < 2) ? [b - 0.26, b + 0.26, c.h(0.5), c.h(0.5) + 0.98] : [b - 0.43, b + 0.43, sill, sill + doorH])
		// Cabin windows, each row [height, width, height of a window, [places]]: the drawing's, else one row at the
		// usual pitch of 0.53 m between the first and last doors, left out where a door stands.
		const windowZ = rows[0]?.[0] ?? c.h(0.645)
		const cabinRows = rows.length ? rows : [[windowZ, 0.23, 0.33, (() => {
			const main = doors.filter((d) => d[3] - d[2] > 1.5)
			const [first, last] = [main[0] ?? doors[0], main.at(-1) ?? doors.at(-1)]
			const out = []
			for (let b = first[1] + 0.75; b < last[0] - 0.6; b += 0.53) if (!main.some((d) => b > d[0] - 0.35 && b < d[1] + 0.35)) out.push(b)
			return out
		})()]]
		g.fillStyle = '#28323f'
		for (const side of [-1, 1])
			for (const [z, w, hgt, places] of cabinRows) {
				// A little larger than life, so that the row still reads at map scale.
				const [ww, hh] = [Math.max(w, 0.22) * 1.1, Math.max(hgt, 0.3) * 1.1]
				for (const b of places) {
					const [x0, x1] = [X(b + ww / 2), X(b - ww / 2)]
					const [ya, yb] = [Y(angle(b, z + hh / 2), side), Y(angle(b, z - hh / 2), side)]
					const [top, tall] = [Math.min(ya, yb), Math.abs(yb - ya)]
					g.beginPath()
					g.roundRect(x0, top, x1 - x0, tall, Math.min(x1 - x0, tall) * 0.4)
					g.fill()
				}
			}
		g.lineJoin = 'round'
		for (const side of [-1, 1])
			for (const [b0, b1, d0, d1] of doors) {
				const hold = d1 < windowZ - 0.15
				if (hold && side < 0) continue
				g.strokeStyle = 'rgba(54,64,80,0.62)'
				g.lineWidth = Math.max(1.4, 0.045 * pxPerM)
				ring(side, [[b0, d0], [b0, d1], [b1, d1], [b1, d0]])
				g.stroke()
				if (!hold && d1 - d0 > 1.5) {
					// A cabin door's small window.
					const [bm, zm] = [(b0 + b1) / 2, d0 + 0.62 * (d1 - d0)]
					g.fillStyle = '#28323f'
					g.beginPath()
					g.ellipse(X(bm), Y(angle(bm, zm), side), 0.09 * pxPerM, Math.abs(Y(angle(bm, zm + 0.11), side) - Y(angle(bm, zm - 0.11), side)) / 2, 0, 0, TAU)
					g.fill()
				}
			}
		// The cockpit: one dark band of glass wrapped over the nose, as it reads from the map's height, with only fine
		// posts between its panes (a pane's outline alone left pale gaps that broke the band into dashes).
		const glass = glazingOf(type, R)
		const GLASS_COLOUR = '#18202b'
		const post = Math.max(1.3, 0.03 * pxPerM)
		for (const side of [-1, 1]) {
			// The band: every pane, and a line round each wide enough to close the gaps between them.
			g.strokeStyle = g.fillStyle = glass.mask ? '#12161c' : GLASS_COLOUR
			g.lineWidth = (glass.mask ? 0.34 : 0.11) * pxPerM
			for (const pane of glass.panes) {
				ringRound(side, pane)
				g.fill()
				g.stroke()
			}
			if (glass.mask) {
				g.fillStyle = GLASS_COLOUR
				for (const pane of glass.panes) {
					ringRound(side, pane)
					g.fill()
				}
			}
			// A post between each pane and the next: from the middle of one pair of facing corners to the middle of the other.
			g.strokeStyle = glass.mask ? '#0c0f14' : 'rgba(226,231,237,0.9)'
			g.lineWidth = post
			const at = ([b, a]) => [X(b), Y(a, side)]
			for (let i = 1; i < glass.panes.length; i++) {
				const [front, back] = [glass.panes[i - 1].map(at), glass.panes[i].map(at)]
				const pairs = front.map((p) => {
					const q = back.reduce((m, o) => (Math.hypot(o[0] - p[0], o[1] - p[1]) < Math.hypot(m[0] - p[0], m[1] - p[1]) ? o : m))
					return { d: Math.hypot(q[0] - p[0], q[1] - p[1]), mid: [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2] }
				}).sort((m, o) => m.d - o.d)
				g.beginPath()
				g.moveTo(...pairs[0].mid)
				g.lineTo(...pairs[1].mid)
				g.stroke()
			}
			// The post down the middle of the windscreen, on the crown (half of the line falls off the band's edge).
			const middle = glass.panes[0].filter(([, a]) => a === 0).map(at)
			if (middle.length > 1) {
				g.lineWidth = post * 2
				g.beginPath()
				g.moveTo(...middle[0])
				g.lineTo(...middle.at(-1))
				g.stroke()
			}
		}
	}
	if (paint.flag) {
		// India's flag, where the airline paints it: saffron, white and green, 0.6 m long, the wheel a dot.
		const [fb, fz] = [paint.flag[0] * L, c.h(paint.flag[1])]
		for (const side of [-1, 1]) {
			for (const [i, colour] of ['#ff9933', '#ffffff', '#138808'].entries()) {
				g.fillStyle = colour
				ring(side, [[fb - 0.3, fz + 0.2 - i * 0.133], [fb + 0.3, fz + 0.2 - i * 0.133], [fb + 0.3, fz + 0.2 - (i + 1) * 0.133], [fb - 0.3, fz + 0.2 - (i + 1) * 0.133]], 2)
				g.fill()
			}
			g.strokeStyle = 'rgba(54,64,80,0.5)'
			g.lineWidth = 1
			ring(side, [[fb - 0.3, fz + 0.2], [fb + 0.3, fz + 0.2], [fb + 0.3, fz - 0.2], [fb - 0.3, fz - 0.2]], 2)
			g.stroke()
			g.fillStyle = '#1a2f8a'
			g.beginPath()
			g.arc(X(fb), Y(angle(fb, fz), side), Math.max(1, 0.045 * pxPerM), 0, TAU)
			g.fill()
		}
	}
	// The airline's name, reading from front to back on both sides: `titleAt` its middle (a share of the length back
	// from the nose) and `titleZ` its foot and head (shares of the cabin's height), where the real aircraft carries it;
	// else above the windows over the forward cabin.
	if (paint.name) {
		const text = paint.title ?? paint.name
		const [f0, f1] = paint.titleZ ?? [0.68, 0.92]
		const face = (px) => `700 ${px / 0.72}px "Helvetica Neue", Arial, sans-serif`
		// Its letters' height on the canvas, where it would stand unmoved (the fuselage is as round all along the cabin).
		let bm = (paint.titleAt ?? 0.36) * L
		const size = ((angle(bm, c.h(f0)) - angle(bm, c.h(f1))) / TAU) * H
		g.font = face(size)
		// Letters as wide for their height as the side view has them (`titleWide` times a plain bold face's).
		const wide = ((paint.titleWide ?? 1) * pxPerM * (f1 - f0) * (z1 - z0)) / size
		const length = Math.min(g.measureText(text).width, (0.5 * W) / wide)
		// Moved back if it would begin on or ahead of the first door, as the real ones begin behind it.
		bm = Math.max(bm, titleFrom() + (length * wide) / pxPerM / 2)
		g.textBaseline = 'alphabetic'
		for (const side of [-1, 1]) {
			g.save()
			// The letters' feet at the lower height on both sides.
			g.translate(X(bm), Y(angle(bm, c.h(f0)), side))
			// On the left side the nose is to the viewer's left and the texture is seen mirrored; on the right, upside down.
			if (side < 0) g.scale(-wide, 1)
			else g.scale(wide, -1)
			g.font = face(size)
			g.textAlign = 'center'
			g.fillStyle = paint.text ?? paint.tail
			g.fillText(text, 0, 0, length)
			if (paint.over) {
				// A smaller line over the name's beginning (Air India Express's "AIR INDIA"), a third of its height.
				g.font = face(size * 0.3)
				g.textAlign = 'left'
				g.fillStyle = paint.overText ?? paint.text ?? paint.tail
				g.fillText(paint.over, -length / 2, -size * 1.08)
			}
			g.restore()
		}
	}
	// Past the band's lower edge (the crown again, at the end of the right side) the crown's first rows are repeated,
	// so that the texture's smoothing has paint to take there, not the empty canvas: that showed as a dark line along
	// the top of every fuselage.
	g.drawImage(cv, 0, 0, W, 8, 0, H, W, 8)
	paintFin(g, paint, fin, W, H / FUS_V)
	const tex = new THREE.CanvasTexture(cv)
	tex.colorSpace = THREE.SRGBColorSpace
	tex.flipY = false
	tex.anisotropy = 4
	tex.generateMipmaps = true
	liveryCache.set(key, tex)
	return tex
}

// Aircraft

/**
 * A type's engines, each traced one [out, intake lip back from the nose, diameter, fan cowl length, height of its
 * lowest point]: where it is, how wide and how high as the drawing shows it (a document's engine figures may be for
 * another engine than the one drawn); how long as the document gives it where it does, but a document's nacelle
 * length well over the drawing's fan cowl includes the core cowl, and the drawing's is taken then.
 */
function tracedEngines(a) {
	const traced = a.outline?.engines
	if (!traced) return a.engines
	const known = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null))
	return (a.engines ?? []).map((e, i) => {
		const [y, lip, d, len, clear] = traced[i] ?? []
		const merged = { ...known({ len }), ...e, ...known({ y, lip, d, clear }) }
		if (len && e.len > 1.3 * len) merged.len = len
		return merged
	})
}

/**
 * The proportions of a type, in metres: span S, length L, fuselage radius R and centre height zc, where its wheels
 * are, and which kind of aircraft it is.
 */
export function shapeOf(type, cat) {
	// Measured where the type is in the table, by class proportions where it is not or a figure is missing.
	const a = AIRFRAMES[type] ?? {}
	const z = size(type, cat)
	const [S, L] = [z.span, z.length]
	const prop = PROPS.has(type)
	const rear = REAR_ENGINED.has(type) || (!prop && (cat === 'A1' || cat === 'A2') && !known(type))
	const wide = WIDEBODY(S)
	// The cabin's section: from the traced outline (its tallest station) where there is one, else measured, else by class.
	const cabin = a.outline?.body.reduce((m, b) => (b[1] - b[2] > m[1] - m[2] ? b : m))
	const R = cabin ? cabin[3] : a.W ? a.W / 2 : clamp(L * (wide ? 0.05 : 0.052), 0.75, 3.2)
	const Rz = cabin ? (cabin[1] - cabin[2]) / 2 : a.Hf ? a.Hf / 2 : R * 1.04
	// The fuselage's middle: the fin's top less the fin less half the fuselage, where the drawings give them.
	const zc = cabin ? (cabin[1] + cabin[2]) / 2 : a.H && a.fin ? a.H - a.fin - Rz : R + (prop ? 1.0 : wide ? 2.1 : 1.45) + L * 0.003
	const noseX = L / 2 - z.noseGear
	const mainX = noseX - z.wheelbase
	const sweep = a.sweep !== undefined ? Math.tan((a.sweep + (prop ? 0 : LE_OVER_QUARTER_DEG)) * D) : prop ? 0.05 : rear ? 0.4 : wide ? 0.58 : 0.5
	const tip = a.tip ?? { kind: WINGLETS.has(type) ? 'blended' : 'none' }
	const lay = LAYOUT[type] ?? {}
	return {
		S, L, R, Rz, zc, prop, rear, wide, quad: QUADS.has(type), tip, noseX, mainX, sweep,
		lowWing: !!lay.lowWing, lowTail: !!lay.lowTail, noseProp: !!lay.noseProp, blades: a.prop?.blades ?? lay.blades ?? 6,
		track: a.track ? a.track / 2 : (prop ? 0.085 : wide ? 0.09 : 0.105) * S,
		wheels: a.wheels ?? (wide ? 4 : 2),
		bodyGear: a.body, engines: tracedEngines(a), wingRoot: a.wingRoot, finTop: a.H, tailSpan: a.tail, cockpit: a.cockpit, propD: a.prop?.d, doors: a.doors,
		outline: a.outline,
	}
}

/**
 * Builds the model of one aircraft. Returns { body, gear, props, discs, lights } where body, gear and the
 * propellers are geometries in the model frame, and lights the lamps in body-frame metres.
 */
export function buildAircraft(type, cat, paint) {
	const s = shapeOf(type, cat)
	const { S, L, R, Rz, zc, prop, rear, wide } = s
	const h = L / 2
	const sw = S / 2

	// Fuselage: an ogive nose that droops a little, a straight cabin, and a tail cone swept up underneath.
	// A single-engined aircraft's nose is the short cowling round its engine.
	const nl = (s.noseProp ? 1.4 : prop ? 2.2 : wide ? 2.6 : 2.5) * R
	const tl = (prop ? 3.4 : 3.1) * R
	const st = []
	for (let i = 0; i <= 10; i++) {
		const t = i / 10
		// An elliptical taper, its tip low: the windscreen sits on the upper slope.
		st.push({ x: h - nl * t, r: R * Math.sqrt(1 - (1 - t) ** 2), dz: -NOSE_DROOP * Rz * (1 - t) ** 2 })
	}
	st[0].x = h
	for (const f of [0.35, 0.7]) st.push({ x: h - nl - (L - nl - tl) * f, r: R, dz: 0 })
	for (let i = 0; i <= 10; i++) {
		const t = i / 10
		const r = R * (1 - 0.84 * t ** 1.35)
		st.push({ x: -h + tl * (1 - t), r, dz: (R - r) * 0.92 * (Rz / R) })
	}
	const N = 28
	const out = s.outline
	// Traced from the drawings where there is an outline: each station [back from the nose, top, belly, half width].
	const rings = out
		? out.body.map(([b, top, bot, half]) => ({ x: h - b, z: (top + bot) / 2, ry: half, rz: (top - bot) / 2 }))
		: st.map(({ x, r, dz }) => ({ x, z: zc + dz, ry: r, rz: (r * Rz) / R }))
	const fus = loft(rings.map(({ x, z, ry, rz }) => ring(x, 0, z, Math.max(ry, 0.02), Math.max(rz, 0.02), N)), {
		uv: (i, v) => [(rings[i].x + h) / L, v * FUS_V],
	})

	// Wings: low on a jet, high on a turboprop, swept and tapered, with a little dihedral.
	const { sweep } = s
	// Root and tip chords by class (the planning documents give neither): the A320's root chord is about 6 m.
	const cr = (prop ? 0.105 : ROOT_CHORD_PER_L) * L
	const ct = (prop ? 0.055 : wide ? 0.035 : 0.04) * L
	// Engines: measured where known, else by class: radius er, length el.
	const er = prop ? 0.03 * L : wide ? 0.034 * L : 0.029 * L
	const el = prop ? 0.2 * L : 0.115 * L
	const engines = (s.engines ?? []).map((e) => {
		const d = e.d ?? 2 * er
		const len = e.len ?? (prop ? el : NACELLE_LENGTH_PER_D * d)
		return { ...e, r: d / 2, len }
	})
	// The wing's root leading edge (body x): measured, or found from the first engine's intake (an intake sits about
	// its nacelle's length ahead of the wing), or by class.
	const first = engines[0]
	const thick = out?.thick ?? (prop ? 0.14 : 0.12)
	/**
	 * A traced section [out, leading edge and trailing edge back from the nose, top, bottom] as a section of `surface`:
	 * the airfoil reaches AIRFOIL_TOP of its thickness above its chord line, and AIRFOIL_DEPTH top to bottom. Without a
	 * bottom, `t` thick.
	 */
	const traced = (rows, t) => rows.map(([y, le, te, top, bottom]) => {
		const c = te - le
		const own = bottom !== undefined ? (top - bottom) / (AIRFOIL_DEPTH * c) : t
		return { x: h - le, y, z: top - AIRFOIL_TOP * own * c, c, t: own }
	})
	const tracedWing = out && traced(out.wing, thick)
	const xr =
		tracedWing ? tracedWing[0].x
		: s.wingRoot !== undefined ? h - s.wingRoot
		: first?.lip !== undefined ? h - first.lip - (first.ahead ?? INTAKE_AHEAD_PER_LEN * first.len) + sweep * (first.y - R)
		: prop ? 0.06 * L : rear ? 0.0 : 0.13 * L
	const wz = tracedWing ? tracedWing[0].z : prop && !s.lowWing ? zc + Rz * 0.92 : zc - Rz * 0.62
	const dihedral = prop ? 0.01 : 0.085
	// A raked tip is a second, more swept panel over the last tenth of the span (a traced wing has its tip already).
	const raked = s.tip.kind === 'raked' && !tracedWing
	// An untraced wingtip device leans out beyond the wing's tip (CANT): the wing stops short by as much, so that the
	// aircraft spans `S` (size()), as its footprint does.
	const device = !tracedWing && !['none', 'raked'].includes(s.tip.kind)
	const reach = device ? (CANT[s.tip.kind] ?? 0.15) * (s.tip.h ?? 0.075 * S) * (s.tip.kind === 'split' ? 0.72 : 1) : 0
	const ys = raked ? R + (sw - R) * 0.9 : sw - reach
	const wingTip = tracedWing ? tracedWing.at(-1) : { x: xr - sweep * (ys - R), y: ys, z: wz + dihedral * (ys - R), c: raked ? ct * 1.3 : ct }
	// A jet's trailing edge runs straight out from the body to a kink, then sweeps to the tip.
	const yk = R + KINK_SHARE * (sw - R)
	const kink = { x: xr - sweep * (yk - R), y: yk, z: wz + dihedral * (yk - R) }
	kink.c = kink.x - (xr - cr) - INBOARD_TE_SWEEP * (yk - R)
	const wingSections =
		tracedWing ? [{ ...tracedWing[0], y: R * 0.6 }, ...tracedWing]
		: prop || rear ? [{ x: xr, y: R * 0.6, z: wz, c: cr }, wingTip] : [{ x: xr, y: R * 0.6, z: wz, c: cr }, kink, wingTip]
	const wingL = surface(wingSections, thick)
	const parts = [[wingL, COLOURS.wing], [mirrored(wingL), COLOURS.wing]]
	const outer = raked ? { x: wingTip.x - (sw - ys) * (sweep + 0.6), y: sw, z: wz + dihedral * (sw - R), c: ct * 0.35 } : wingTip
	if (raked) {
		const rk = surface([wingTip, outer], 0.1)
		parts.push([rk, COLOURS.wing], [mirrored(rk), COLOURS.wing])
	}
	/** `key` of the wing's sections at `y` metres out, in straight lines between them. */
	const wingAt = (y, key) => {
		const ss = wingSections
		for (let i = 1; i < ss.length; i++)
			if (y <= ss[i].y || i === ss.length - 1) {
				const k = clamp((y - ss[i - 1].y) / (ss[i].y - ss[i - 1].y), 0, 1)
				return ss[i - 1][key] + (ss[i][key] - ss[i - 1][key]) * k
			}
	}
	/** The wing's chord, leading edge (body x) and chord plane's height at `y` metres out. */
	const chordAt = (y) => wingAt(y, 'c')
	const leAt = (y) => wingAt(y, 'x')
	const zAt = (y) => wingAt(y, 'z')
	if (!prop && !rear) {
		// The wing-to-body fairing: a long, low blister under the wing root.
		// Traced: its lowest line [back from the nose, height], under a fuselage as wide as the cabin.
		const rings = []
		if (out?.belly?.length) {
			const zt = zc - Rz * 0.3
			for (const [b, low] of out.belly) rings.push(ring(h - b, 0, zt, R * 1.02, Math.max(zt - low, 0.02), 16))
		} else {
			const f0 = xr + 0.15 * cr
			const f1 = xr - 1.2 * cr
			for (let i = 0; i <= 8; i++) {
				const t = i / 8
				const k = Math.sin(t * Math.PI) ** 0.5
				rings.push(ring(f0 + (f1 - f0) * t, 0, zc - Rz * 0.5, Math.max(R * 1.12 * k, 0.02), Math.max(Rz * 0.58 * k, 0.02), 16))
			}
		}
		parts.push([loft(rings), paint.belly])
		// Flap-track fairings: pods under the trailing edge that stick out behind it.
		// Traced: [out, how far it reaches behind the trailing edge].
		for (const [y, jut] of out?.pods ?? FLAP_TRACKS.map((f) => [R + f * (sw - R), 0.3 * chordAt(R + f * (sw - R))])) {
			const c = chordAt(y)
			const te = leAt(y) - c
			const zw = zAt(y) - 0.05 * c
			const pod = lathe([[te + 0.5 * c, 0.02], [te + 0.3 * c, 0.075 * c], [te, 0.07 * c], [te - 0.83 * jut, 0.03 * c], [te - jut, 0.01]], y, zw, 8)
			parts.push([pod, COLOURS.wing], [mirrored(pod), COLOURS.wing])
		}
	}

	{
		// The wing in plan, which is what is seen most from above (docs/MODELS.md §6.3): thin strips a little above
		// its top. `f` is a share of the chord back from the leading edge, `y` metres out from the centre line.
		const top = (y, f) => [leAt(y) - f * chordAt(y), y, zAt(y) + (prop ? 0.065 : 0.055) * chordAt(y) * (f < 0.5 ? 1 : 2 * (1 - f)) + 0.02]
		const span = sw - R
		const strip = (y0, f0, y1, f1, w, colour) => {
			const g = beam(top(y0, f0), top(y1, f1), w, 0.03)
			parts.push([g, colour], [mirrored(g), colour])
		}
		if (prop) {
			// A turboprop's straight wing: the flaps' hinge line out to the aileron's, the break between the two flaps,
			// the black de-icing boot along the whole leading edge, and two fuel caps.
			strip(R + 0.03 * span, 0.72, R + 0.66 * span, 0.72, 0.08, COLOURS.line)
			strip(R + 0.68 * span, 0.76, R + 0.97 * span, 0.76, 0.08, COLOURS.line)
			for (const k of [0.4, 0.67]) strip(R + k * span, 0.72, R + k * span, 0.98, 0.08, COLOURS.line)
			strip(R + 0.03 * span, 0.03, R + 0.98 * span, 0.03, 0.22, COLOURS.walk)
			for (const k of [0.45, 0.7]) strip(R + k * span, 0.4, R + k * span + 0.25, 0.4, 0.25, COLOURS.cap)
		} else {
			// The hinge line of the flaps and spoilers, then of the aileron; the breaks between them.
			strip(R + 0.02 * span, 0.68, R + 0.72 * span, 0.68, 0.09, COLOURS.line)
			strip(R + 0.74 * span, 0.74, R + 0.95 * span, 0.74, 0.09, COLOURS.line)
			for (const k of [0.36, 0.73]) strip(R + k * span, 0.68, R + k * span, 0.98, 0.09, COLOURS.line)
			// A darker leading edge inboard, the walkway's line beside the fuselage, and two fuel caps.
			strip(R + 0.03 * span, 0.035, R + 0.34 * span, 0.035, 0.3, COLOURS.line)
			strip(R + 0.09 * span, 0.12, R + 0.09 * span, 0.64, 0.11, COLOURS.walk)
			for (const k of [0.42, 0.6]) strip(R + k * span, 0.36, R + k * span + 0.3, 0.36, 0.3, COLOURS.cap)
		}
	}

	// Wingtip devices: a blade rising from the tip, leaning out by its kind; the 737 MAX's has a second blade below.
	// Traced: the top's leading edge `x` back from the nose and its chord `c`, as the side view shows them; or the whole
	// blade, `sections` [height, out, leading edge and trailing edge back from the nose] from the wing up, curving as
	// the drawings have it.
	// `inner`: not the blade itself but a skin over its inboard face, 1.5 cm proud of it, for an airline whose winglets
	// are another colour on the side that faces the fuselage.
	const blade = (up, lean, traced, inner = false) => {
		const tip = outer
		const c = tip.c
		/** A thin lens: leading edge at body x `x`, chord `ch`, at (y, z); `w` its half thickness, outboard and inboard. */
		const lens = (x, ch, y, z, w) => [[x, y, z], [x - 0.45 * ch, y + (inner ? -0.2 * w : w), z], [x - ch, y, z], [x - 0.45 * ch, y - w - (inner ? 0.015 : 0), z]]
		const root = lens(tip.x - 0.1 * c, 0.9 * c, tip.y, tip.z, 0.04)
		if (traced?.sections) return loft([root, ...traced.sections.map(([z, y, le, te]) => lens(h - le, te - le, y, z, Math.max(0.03, 0.05 * (te - le))))])
		const top = traced ? { x: h - traced.x, c: traced.c } : { x: tip.x - 0.7 * c, c: 0.35 * c }
		return loft([root, lens(top.x, top.c, tip.y + lean * Math.abs(up), tip.z + up, 0.03)])
	}
	if (!['none', 'raked'].includes(s.tip.kind) && !(out && !out.tip)) {
		// Traced: the blade's top is `h` above the wing's top at the tip and `out` beyond it; a split tip's lower blade
		// reaches `below` under it.
		const t = out?.tip
		const up = t ? t.z + t.h - outer.z : s.tip.h ?? 0.075 * S
		const lean = t ? t.out / up : CANT[s.tip.kind] ?? 0.15
		const down = t ? outer.z - (t.z - t.below) : up * 0.28
		const shape = t?.sections || t?.x ? t : undefined
		const blades = s.tip.kind === 'split' ? [blade(t ? up : up * 0.72, lean, shape), blade(-down, lean)] : [blade(up, lean, shape)]
		// Coloured on both faces: the airline's winglet colour where it has one, else its fin's.
		// (A split tip's lower blade has its own colour where the airline's has: `wingletLow`.)
		for (const [i, wl] of blades.entries()) {
			const colour = (i === 1 && paint.wingletLow) || (paint.winglet ?? paint.tail)
			parts.push([wl, colour], [mirrored(wl), colour])
		}
		// The upper blade's inboard face in its own colour (`wingletIn`), where the airline's differs from the outboard.
		if (paint.wingletIn) {
			const skin = blade(t ? up : s.tip.kind === 'split' ? up * 0.72 : up, lean, shape, true)
			parts.push([skin, paint.wingletIn], [mirrored(skin), paint.wingletIn])
		}
	}

	// Tailplane and fin. A turboprop's and a rear-engined jet's tailplane sits on top of the fin.
	const ttail = (prop && !s.lowTail) || rear
	const finRoot = { x: -h + (prop ? 0.24 : 0.22) * L, z: zc + Rz * 0.7, c: (prop ? 0.17 : 0.19) * L }
	const finH = s.finTop ? s.finTop - finRoot.z : (prop ? 0.21 : wide ? 0.15 : 0.165) * L
	const finTip = { x: finRoot.x - (prop ? 0.55 : 0.85) * finH, z: finRoot.z + finH, c: (prop ? 0.1 : 0.075) * L }
	// The fin takes its paint from the livery texture, so that it can carry the airline's mark.
	// Traced: [height, leading edge and trailing edge back from the nose], from the fuselage's top up; its foot is
	// carried down to just inside the fuselage's top, which falls away under the fin.
	const finSections = out ? out.fin.map(([z, le, te]) => ({ x: h - le, z, c: te - le })) : [finRoot, finTip]
	if (out) {
		/** The traced fuselage's top `b` metres back from the nose. */
		const topAt = (b) => {
			const i = out.body.findIndex((r) => r[0] >= b)
			if (i <= 0) return out.body[Math.max(i, 0)][1]
			const [p, q] = [out.body[i - 1], out.body[i]]
			return p[1] + ((q[1] - p[1]) * (b - p[0])) / (q[0] - p[0])
		}
		const foot = finSections[0]
		finSections.unshift({ ...foot, z: Math.min(topAt(h - foot.x), topAt(h - foot.x + foot.c)) - 0.1 })
	}
	const fz0 = finSections[0].z
	const fz1 = finSections.at(-1).z
	// For the paint: the fin's foot a sixth of the way up (above a dorsal fillet) and its tip.
	const paintRoot = out ? finSections.reduce((m, f) => (Math.abs(f.z - (fz0 + (fz1 - fz0) / 6)) < Math.abs(m.z - (fz0 + (fz1 - fz0) / 6)) ? f : m)) : finRoot
	const finShape = {
		root: paintRoot, tip: finSections.at(-1), x0: Math.min(...finSections.map((f) => f.x - f.c)), x1: Math.max(...finSections.map((f) => f.x)),
		z0: fz0, z1: fz1,
	}
	const finGeometry = finUV(fin(finSections, 0.11), finShape)
	const hs = s.tailSpan ? s.tailSpan / 2 : (prop ? 0.31 : rear ? 0.33 : wide ? 0.34 : 0.36) * S * 0.5
	const tpRoot = ttail ? { x: finTip.x + 0.01 * L, y: 0.2, z: finTip.z - 0.2, c: finTip.c * 1.1 } : { x: -h + 0.19 * L, y: R * 0.35, z: zc + R * 0.15, c: 0.105 * L }
	const tpTip = { x: tpRoot.x - (prop ? 0.1 : 0.6) * hs, y: hs, z: tpRoot.z + (ttail ? 0 : 0.06 * hs), c: tpRoot.c * 0.42 }
	// Traced: sections [out, leading edge and trailing edge back from the nose, top], the first carried in to the middle.
	const tracedTail = out && traced(out.tail, 0.1)
	if (tracedTail) {
		tracedTail.unshift({ ...tracedTail[0], y: 0.2 })
		Object.assign(tpRoot, tracedTail[0])
		Object.assign(tpTip, tracedTail.at(-1))
	} else {
		// A swept tailplane (on a T-tail especially) may not reach behind the aircraft's length: moved forward if it would.
		const over = -h - (tpTip.x - tpTip.c)
		if (over > 0) {
			tpRoot.x += over
			tpTip.x += over
		}
	}
	const tp = surface(tracedTail ?? [tpRoot, tpTip], 0.1)
	parts.push([tp, COLOURS.wing], [mirrored(tp), COLOURS.wing])
	{
		// The elevator's hinge line, as the wing's.
		const at = (k) => [tpRoot.x + (tpTip.x - tpRoot.x) * k - 0.68 * (tpRoot.c + (tpTip.c - tpRoot.c) * k), tpRoot.y + (tpTip.y - tpRoot.y) * k, tpRoot.z + (tpTip.z - tpRoot.z) * k + 0.035 * (tpRoot.c + (tpTip.c - tpRoot.c) * k) + 0.02]
		const g = beam(at(0.08), at(0.94), 0.08, 0.03)
		parts.push([g, COLOURS.line], [mirrored(g), COLOURS.line])
		if (prop) {
			// A turboprop's tailplane has a black de-icing boot along its leading edge too.
			const le = (k) => { const q = at(k); const c = tpRoot.c + (tpTip.c - tpRoot.c) * k; return [q[0] + 0.65 * c, q[1], q[2]] }
			const boot = beam(le(0.08), le(0.96), 0.16, 0.03)
			parts.push([boot, COLOURS.walk], [mirrored(boot), COLOURS.walk])
		}
	}

	// Engines
	const lights = []
	const props = []
	const reverser = []
	const nacelle = (x0, y, z, len, r) => {
		// x0 is the intake lip; the nacelle runs back from it.
		if (prop) {
			const g = lathe([[x0 + 0.02, r * 0.86], [x0, r * 0.95], [x0 - 0.12 * len, r], [x0 - 0.45 * len, r * 0.97], [x0 - 0.85 * len, r * 0.72], [x0 - len, r * 0.5]], y, z, 18)
			parts.push([g, paint.engine ?? '#c9d0d9'])
			return g
		}
		// A jet: the fan cowl in the airline's engine colour, ending in a lip at its fan nozzle; the bare core cowl
		// behind it, narrower; the exhaust cone; the fan and spinner in the intake.
		// `len` is the fan cowl, lip to fan nozzle (what the Airbus drawings measure); the core runs on behind it.
		const fan = len
		const end = len * (1 + CORE_SHARE)
		// A painted cowl has a bare metal intake lip, its first 7 % (docs/MODELS.md §6.2); an unpainted one is all one.
		const lipTo = x0 - 0.07 * len
		const g = lathe([[lipTo, r * 0.99], [x0 - 0.12 * len, r], [x0 - 0.65 * fan, r * 0.97], [x0 - fan, r * 0.8], [x0 - fan - 0.02, r * 0.58]], y, z, 18)
		parts.push([g, paint.engine ?? '#c9d0d9'])
		// The lip is an open ring: closed, its front face would hide the fan and spinner behind it.
		parts.push([loft([[x0 + 0.02, r * 0.86], [x0, r * 0.95], [lipTo, r * 0.99]].map(([x, q]) => ring(x, y, z, q, q, 18)), { caps: false }), paint.lip ?? COLOURS.lip])
		parts.push([lathe([[x0 - fan + 0.05, r * 0.58], [x0 - fan - 0.4 * (end - fan), r * 0.52], [x0 - end, r * 0.38]], y, z, 14), COLOURS.metal])
		parts.push([lathe([[x0 - end + 0.05, r * 0.36], [x0 - end - 0.3 * r, r * 0.24], [x0 - end - 0.75 * r, 0.04]], y, z, 12), COLOURS.dark])
		const disc = loft([ring(x0 - 0.06, y, z, r * 0.84, r * 0.84, 18), ring(x0 - 0.08, y, z, 0.01, 0.01, 18)], { caps: false })
		parts.push([disc, COLOURS.fan])
		parts.push([lathe([[x0 + 0.1, 0.02], [x0 - 0.1, r * 0.25], [x0 - 0.2, r * 0.27]], y, z, 10), COLOURS.spinner])
		// The thrust reverser, deployed: the rear of the fan cowl slid back, the dark cascades bared in the gap. It is a
		// part of its own, shown only while reversing.
		const gap = REVERSER_SLIDE_PER_R * r
		const at = x0 - REVERSER_AT * len
		reverser.push([lathe([[at, r * 0.99], [at - gap, r * 0.99]], y, z, 18), COLOURS.dark])
		reverser.push([lathe([[at - gap, r * 0.99], [at - gap - 0.5 * (fan - REVERSER_AT * len), r * 0.97], [x0 - fan - gap, r * 0.82]], y, z, 18), paint.engine ?? '#c9d0d9'])
		return g
	}
	if (rear) {
		for (const side of [1, -1]) {
			const y = side * (R + er * 1.1)
			nacelle(-h + 0.36 * L, y, zc + R * 0.25, el, er)
			parts.push([beam([-h + 0.3 * L, side * R * 0.6, zc + R * 0.25], [-h + 0.3 * L, y, zc + R * 0.25], 0.5, er * 0.5), paint.engine ?? '#c9d0d9'])
		}
	} else {
		// Measured engines where known; by class, at shares of the half span, where not.
		const fitted = s.noseProp ? [] : engines.length ? engines : (s.quad ? [0.3, 0.62] : [prop ? 0.29 : 0.34]).map((f) => ({ y: R + f * (sw - R), r: er, len: el }))
		if (s.noseProp) {
			// One propeller on the nose, in front of the cowling: a spinner and the blades' disc.
			// Its tip is the aircraft's nose, so that it is `L` long overall (size()).
			parts.push([lathe([[h, 0.02], [h - 0.35 * R, R * 0.35], [h - 0.6 * R, R * 0.42]], 0, zc, 12), COLOURS.spinner])
			props.push({ x: h - 0.4 * R, y: 0, z: zc, r: NOSE_PROP_PER_L * L, n: s.blades })
		}
		for (const e of fitted)
			for (const side of [1, -1]) {
				const y = side * e.y
				const lex = leAt(e.y)
				const zw = zAt(e.y)
				if (prop) {
					const x0 = lex + 0.07 * L
					nacelle(x0, y, zw - e.r * 0.2, e.len, e.r)
					// The propeller: spinner and blades, and the disc its blades sweep when turning.
					parts.push([lathe([[x0 + 0.06 * L, 0.02], [x0 + 0.03 * L, e.r * 0.5], [x0, e.r * 0.6]], y, zw - e.r * 0.2, 12), COLOURS.spinner])
					props.push({ x: x0 + 0.03 * L, y, z: zw - e.r * 0.2, r: (s.propD ?? 0.144 * L) / 2, n: s.blades })
				} else {
					const x0 = e.lip !== undefined ? h - e.lip : lex + (wide ? 0.08 : 0.07) * L
					const z = e.clear !== undefined ? e.clear + e.r : zw - e.r * 1.25
					nacelle(x0, y, z, e.len, e.r)
					// The pylon: a deep blade from the top of the nacelle back and up into the wing's underside.
					const cy = chordAt(e.y)
					parts.push([beam([x0 - 0.15 * e.len, y, z + e.r * 0.62], [lex - 0.55 * cy, y, zw - 0.02 * cy], e.r * 0.3, e.r * 0.8), COLOURS.wing])
				}
			}
	}

	// Moving surfaces, each a panel that turns about its own hinge and is shown only while out: flaps sliding back
	// and down from under the trailing edge, spoilers rising from the upper surface, slats sliding forward and down from
	// the leading edge. Hinges are in the model frame; `slide` is how far the panel moves aft when fully out (metres;
	// forward is negative).
	const panels = []
	const addPanel = (kind, y1, y2, f0, f1, t, lift, hingeF, slideShare) => {
		const sec = (y, side) => {
			const c = chordAt(y)
			return { x: leAt(y) - f0 * c, y: side * y, z: zAt(y) + lift * c, c: (f1 - f0) * c }
		}
		const hinge = (y, side) => {
			const c = chordAt(y)
			return new THREE.Vector3(...B(leAt(y) - hingeF * c, side * y, zAt(y) + lift * c))
		}
		const slide = slideShare * (chordAt(y1) + chordAt(y2)) / 2
		for (const side of [1, -1]) {
			const g = surface([sec(y1, side), sec(y2, side)], t)
			panels.push({ kind, g, colour: COLOURS.wing, hinge: [hinge(y1, side), hinge(y2, side)], slide })
		}
	}
	if (!rear || prop) {
		const yOut = R + FLAP_END_SHARE * (sw - R)
		const yIn = R * 1.05
		const yMid = prop ? R + 0.4 * (sw - R) : yk
		for (const [a, b] of [[yIn, yMid], [yMid, yOut]]) addPanel('flap', a, b, 0.72, 1.0, 0.08, -0.012, 0.72, 0.22)
		if (!prop) {
			for (const [a, b] of [[yIn * 1.05, yk], [yk, yOut * 0.97]]) addPanel('spoiler', a, b, 0.55, 0.72, 0.025, 0.05, 0.55, 0)
			const yEng = (engines.at(-1)?.y ?? R + 0.34 * (sw - R)) + 1.2
			addPanel('slat', yEng, R + 0.95 * (sw - R), 0, 0.14, 0.1, 0, 0.14, -0.07)
		}
	}

	// Lamps: navigation lights on the wingtips and tail, beacons above and below, landing lights in the wing roots.
	lights.push(
		{ kind: 'navL', at: [wingTip.x - 0.5 * ct, sw + 0.1, wingTip.z] },
		{ kind: 'navR', at: [wingTip.x - 0.5 * ct, -sw - 0.1, wingTip.z] },
		{ kind: 'tail', at: [-h - 0.1, 0, zc + R * 0.4] },
		{ kind: 'beacon', at: [-0.02 * L, 0, zc + R * 1.05] },
		{ kind: 'beaconLow', at: [0.05 * L, 0, zc - R * 1.05] },
		{ kind: 'strobeL', at: [wingTip.x - 0.6 * ct, sw + 0.15, wingTip.z] },
		{ kind: 'strobeR', at: [wingTip.x - 0.6 * ct, -sw - 0.15, wingTip.z] },
		{ kind: 'landing', at: [xr - 0.1 * cr, R * 1.6, wz - 0.2] },
		{ kind: 'landing', at: [xr - 0.1 * cr, -R * 1.6, wz - 0.2] },
		{ kind: 'taxi', at: [s.noseX + 0.4, 0, zc - R * 0.9] },
	)

	// Landing gear, kept apart so that it can be raised: struts, and the wheels on them.
	// Tyre radii: traced [nose, main] where there is an outline, else by length.
	const tyre = out?.tyres?.[1] ?? clamp(L * 0.017, 0.35, 0.68)
	const noseTyre = out?.tyres?.[0] ?? tyre * 0.82
	const gearParts = []
	const belly = zc - Rz * 0.75
	// The nose gear is apart from the main gear, so that it can steer.
	const noseParts = [[beam([s.noseX, 0, belly], [s.noseX, 0, noseTyre], 0.22, 0.22), COLOURS.metal]]
	for (const side of [1, -1]) noseParts.push([wheel(s.noseX, side * noseTyre * 0.67, noseTyre, noseTyre, noseTyre * 0.85), COLOURS.tyre])
	// Main legs: two, or on a 747 two under the wings and two under the body, the wheelbase running to between them.
	const legs = s.bodyGear
		? [{ x: s.mainX + s.bodyGear.back / 2, y: s.track, top: wz - 0.2 }, { x: s.mainX - s.bodyGear.back / 2, y: s.bodyGear.track / 2, top: belly }]
		: [{ x: s.mainX, y: s.track, top: prop ? zc - R * 0.6 : wz - 0.2 }]
	const axles = s.wheels / 2
	for (const leg of legs)
		for (const side of [1, -1]) {
			const y = side * leg.y
			gearParts.push([beam([leg.x, y, leg.top], [leg.x, y, tyre], 0.3, 0.3), COLOURS.metal])
			// A jet's side brace, from the leg up and in to the wing root.
			if (!prop && !rear && leg.y > R * 1.2) gearParts.push([beam([leg.x, y, tyre * 2.2], [leg.x, side * R * 0.95, leg.top + 0.1], 0.14, 0.14), COLOURS.metal])
			for (let i = 0; i < axles; i++) {
				const dx = (i - (axles - 1) / 2) * AXLE_SPACING_TYRES * tyre
				for (const dy of [0.5, -0.5]) gearParts.push([wheel(leg.x + dx, y + dy * tyre * 1.25, tyre, tyre, tyre * 0.75), COLOURS.tyre])
			}
			if (prop) gearParts.push([lathe([[leg.x + 1.6, 0.1], [leg.x + 1.0, 0.6], [leg.x - 1.2, 0.6], [leg.x - 2, 0.1]], side * (R * 0.85), zc - R * 0.6, 10), COLOURS.wing])
		}

	return {
		shape: s, fuselage: fus, fin: finGeometry, body: merge(parts), gear: merge(gearParts), noseGear: merge(noseParts),
		reverser: reverser.length ? merge(reverser) : undefined, panels, livery: liveryTexture(paint, type, s, rings.map((q) => ({ b: h - q.x, zc: q.z, ry: q.ry, rz: q.rz })), finShape), props, lights,
	}
}

/** Blades of a propeller of radius r, and the disc they sweep, as geometries centred on its hub, facing forward. */
export function propeller(r, n = 6) {
	const blades = []
	for (let i = 0; i < n; i++) {
		const a = (i / n) * Math.PI * 2
		blades.push([beam([0, 0, 0], [0, Math.sin(a) * r, Math.cos(a) * r], 0.12, r * 0.07), '#5b636d'])
	}
	const disc = new THREE.CircleGeometry(r, 28)
	disc.rotateY(Math.PI / 2)
	return { blades: merge(blades), disc }
}

/**
 * A pushback tug with its towbar (tools/models/tug.py), ahead of the nose wheel: in the model frame, the towbar's head
 * at the origin and the tug along +x.
 */
export function buildTug() {
	return fromPack('tug')
}

/**
 * The jet bridges, as one model in map metres: each a tube on legs from the terminal along its line, raised to the
 * height of a cabin door, with the round room it turns on at the terminal end.
 */
export function buildBridges(lines) {
	const parts = []
	for (const line of lines) {
		if (line.length < 2) continue
		const floor = 3.6
		const w = 3.0
		const hgt = 2.8
		for (let i = 1; i < line.length; i++) {
			const a = line[i - 1]
			const b = line[i]
			if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.5) continue
			parts.push([beam([a[0], a[1], floor + hgt / 2], [b[0], b[1], floor + hgt / 2], w, hgt), '#c3c9d1'])
			parts.push([beam([a[0], a[1], floor + hgt + 0.1], [b[0], b[1], floor + hgt + 0.1], w * 0.9, 0.2), '#e4e8ed'])
		}
		const end = line.at(-1)
		const prev = line.at(-2)
		const back = [end[0] - (end[0] - prev[0]) * 0.25, end[1] - (end[1] - prev[1]) * 0.25]
		parts.push([beam([back[0], back[1], 0], [back[0], back[1], floor], 0.5, 0.5), '#6f7782'])
		for (const side of [-1, 1]) {
			const d = Math.hypot(end[0] - prev[0], end[1] - prev[1]) || 1
			const n = [-(end[1] - prev[1]) / d, (end[0] - prev[0]) / d]
			parts.push([wheel(back[0] + n[0] * side, back[1] + n[1] * side, 0.4, 0.4, 0.3), COLOURS.tyre])
		}
		const first = line[0]
		// A little taller than the walkway's roof strip (top at hgt + 0.2 m), so their tops do not fight for the same depth.
		const rot = new THREE.CylinderGeometry(2.2, 2.2, hgt + 0.5, 16)
		rot.applyMatrix4(new THREE.Matrix4().makeTranslation(...B(first[0], first[1], floor + hgt / 2)))
		parts.push([rot, '#b7bec7'])
		parts.push([beam([first[0], first[1], 0], [first[0], first[1], floor], 0.9, 0.9), '#6f7782'])
	}
	// Map metres (x east, y north, z up) go into the model frame just as body axes do (B), north becoming −z.
	return merge(parts)
}

/** A jet bridge's floor height, walkway width and tunnel height (m): an A320's forward door sill is about 3.4 m up. */
export const BRIDGE = { floor: 3.6, width: 3.0, height: 2.8 }
/** The bridge moves from where its last this-many metres begin: the telescoping tunnel, swinging on its rotunda. */
export const BRIDGE_MOVING_M = 20

/**
 * Where a bridge's line splits into its fixed walkway and its moving tunnel: the vertex BRIDGE_MOVING_M or so back
 * from its end (or its start). Returns { fixed: the walkway's points, up to and including the rotunda, pivot, end }.
 */
export function splitBridge(line) {
	let k = line.length - 1
	let back = 0
	while (k > 0 && back < BRIDGE_MOVING_M) {
		back += Math.hypot(line[k][0] - line[k - 1][0], line[k][1] - line[k - 1][1])
		k--
	}
	return { fixed: line.slice(0, k + 1), pivot: line[k], end: line.at(-1) }
}

/** A bridge's link where it leaves the terminal: reaching back to a wall at most this far behind the line's start (m),
 * ending this far short of it (m, clear of a rotunda standing there), this much wider than the walkway (m), and this
 * far below its floor and above its roof (m). */
export const BRIDGE_HEAD = { back: 8, short: 1.5, wider: 1.6, into: 0.6, below: 0, above: 0.8 }

/**
 * Where each jet bridge (`lines`, each its whole line) joins the terminal: the mapped lines start 3 to 6 m off the
 * facade, so the bridges stopped short of the building. A head house runs from the first wall straight behind the
 * line's start (a little into it) to just short of the start: [{ s, e: [x, y], f: the bridge's way out }]. None where
 * no wall of `buildings` stands within BRIDGE_HEAD.back behind it (the line starts beside a corner, over open apron).
 */
export function bridgeHeads(lines, buildings) {
	const out = []
	for (const [p, q] of lines) {
		const l = Math.hypot(q[0] - p[0], q[1] - p[1])
		if (l < 0.5) continue
		const f = [(q[0] - p[0]) / l, (q[1] - p[1]) / l]
		// The nearest wall crossed going back from p along −f (segment intersection, distance t along the ray).
		let hit = Infinity
		for (const b of buildings) {
			const ring = b.poly
			for (let i = 0; i < ring.length; i++) {
				const a = ring[i], c = ring[(i + 1) % ring.length]
				const ex = c[0] - a[0], ey = c[1] - a[1]
				const den = -f[0] * ey + f[1] * ex
				if (Math.abs(den) < 1e-9) continue
				const t = ((a[0] - p[0]) * ey - (a[1] - p[1]) * ex) / den
				const u = ((a[0] - p[0]) * -f[1] + (a[1] - p[1]) * f[0]) / den
				if (t > 0 && u >= 0 && u <= 1) hit = Math.min(hit, t)
			}
		}
		const back = hit + BRIDGE_HEAD.into
		// No wall near enough behind it, or one so near the bridge already meets it.
		if (hit > BRIDGE_HEAD.back || back - BRIDGE_HEAD.short < 1) continue
		out.push({ s: [p[0] - f[0] * back, p[1] - f[1] * back], e: [p[0] - f[0] * BRIDGE_HEAD.short, p[1] - f[1] * BRIDGE_HEAD.short], f })
	}
	return out
}
/** The fixed walkways of the jet bridges (each line up to its rotunda), in map metres, on legs. */
export function buildWalkways(lines, heads = []) {
	const { floor, width: w, height: hgt } = BRIDGE
	const parts = []
	// Each bridge's link to the terminal (bridgeHeads): a glazed box at walkway height, wider than the walkway, held up
	// by the wall. Not on the ground: the turnaround crews drive along the facade under it, as under the walkways.
	for (const { s: from, e: to } of heads) {
		const z0 = floor - BRIDGE_HEAD.below, z1 = floor + hgt + BRIDGE_HEAD.above
		parts.push([beam([from[0], from[1], (z0 + z1) / 2], [to[0], to[1], (z0 + z1) / 2], w + BRIDGE_HEAD.wider, z1 - z0), '#6f8aa5'])
		parts.push([beam([from[0], from[1], z1 + 0.15], [to[0], to[1], z1 + 0.15], w + BRIDGE_HEAD.wider + 0.3, 0.3), '#d9dee4'])
	}
	for (const line of lines) {
		for (let i = 1; i < line.length; i++) {
			const [a, b] = [line[i - 1], line[i]]
			if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.5) continue
			parts.push([beam([a[0], a[1], floor + hgt / 2], [b[0], b[1], floor + hgt / 2], w, hgt), '#c3c9d1'])
			parts.push([beam([a[0], a[1], floor + hgt + 0.1], [b[0], b[1], floor + hgt + 0.1], w * 0.9, 0.2), '#e4e8ed'])
			parts.push([beam([b[0], b[1], 0], [b[0], b[1], floor], 0.6, 0.6), '#6f7782'])
		}
	}
	return parts.length ? merge(parts) : undefined
}

/**
 * One moving jet bridge, in its own frame (model axes: x along the tunnel, y up, z across), as parts for assemble:
 * 0 the rotunda at the origin; 1 the tunnel, one metre long from the origin (scaled to its reach); 2 the cab, its
 * door face towards +x, centred on the origin at floor height; 3 the wheeled support leg, at the origin.
 */
export function bridgeUnit() {
	const { floor, width: w, height: hgt } = BRIDGE
	const rot = new THREE.CylinderGeometry(2.2, 2.2, hgt + 0.5, 16)
	rot.translate(0, floor + hgt / 2, 0)
	const post = new THREE.BoxGeometry(0.9, floor, 0.9).translate(0, floor / 2, 0)
	const tunnel = new THREE.BoxGeometry(1, hgt, w).translate(0.5, floor + hgt / 2, 0)
	const roof = new THREE.BoxGeometry(1, 0.2, w * 0.9).translate(0.5, floor + hgt + 0.1, 0)
	const cab = new THREE.BoxGeometry(3.2, hgt + 0.3, 3.6).translate(0, floor + (hgt + 0.3) / 2, 0)
	const hood = new THREE.BoxGeometry(0.6, hgt, 3.2).translate(1.9, floor + hgt / 2, 0)
	const leg = new THREE.BoxGeometry(0.5, floor, 0.5).translate(0, floor / 2, 0)
	const axle = new THREE.BoxGeometry(0.4, 0.3, 2.4).translate(0, 0.45, 0)
	const tyres = [-1, 1].map((side) => new THREE.CylinderGeometry(0.42, 0.42, 0.32, 12).rotateX(Math.PI / 2).translate(0, 0.42, side * 1.1))
	return [
		[merge([[rot, '#b7bec7'], [post, '#6f7782']]), 0],
		[merge([[tunnel, '#c3c9d1'], [roof, '#e4e8ed']]), 1],
		[merge([[cab, '#b9c0c9'], [hood, '#2c333c']]), 2],
		[merge([[leg, '#6f7782'], [axle, '#5b626c'], ...tyres.map((t) => [t, COLOURS.tyre])]), 3],
	]
}

/** Every building as a solid, in map metres, for hiding what stands behind it. */
export function buildBlocks(buildings) {
	const parts = []
	for (const b of buildings) {
		if (!(b.h >= 2.5) || b.poly.length < 3) continue
		const shape = new THREE.Shape(b.poly.map(([x, y]) => new THREE.Vector2(x, y)))
		const g = new THREE.ExtrudeGeometry(shape, { depth: b.h, bevelEnabled: false })
		g.rotateX(-Math.PI / 2)
		parts.push([g, '#000000'])
	}
	return merge(parts)
}

// The airfield's furniture

/** A random number generator that gives the same numbers for the same seed, so the props stay put. */
function seeded(seed) {
	let a = seed >>> 0 || 1
	return () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const inside = (poly, x, y) => {
	let hit = false
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [xi, yi] = poly[i]
		const [xj, yj] = poly[j]
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit
	}
	return hit
}
const area = (poly) => Math.abs(poly.reduce((s, p, i) => s + p[0] * poly[(i + 1) % poly.length][1] - poly[(i + 1) % poly.length][0] * p[1], 0)) / 2
/** The direction of a polygon's longest side, as a unit vector. */
const grain = (poly) => {
	let best = [1, 0]
	let most = 0
	for (let i = 0; i < poly.length; i++) {
		const a = poly[i]
		const b = poly[(i + 1) % poly.length]
		const l = Math.hypot(b[0] - a[0], b[1] - a[1])
		if (l > most) {
			most = l
			best = [(b[0] - a[0]) / l, (b[1] - a[1]) / l]
		}
	}
	return best
}

const WALLS = { terminal: '#b7c3d0', 'Terminal 2': '#c9b48a', tower: '#cfd5dc', hangar: '#c0c7cf', roof: '#c7ccd2', building: '#d9d0bf' }
const ROOFS = { terminal: '#e8ecf0', 'Terminal 2': '#ddd0b0', tower: '#f0f2f4', hangar: '#dde1e6', roof: '#e4e7ea', building: '#ece6da' }

/**
 * Every building as a solid with its roof furniture, in map metres: plant boxes, vents and skylights on the larger
 * flat roofs, and rows of solar panels on the largest. Laid out at random, but the same each time.
 */
export function buildBuildings(buildings) {
	const parts = []
	// The windows again, a hair further out, each band a warm light of its own brightness: lit at night (models.js).
	const lit = []
	const lights = seeded(4242)
	buildings.forEach((b, n) => {
		if (!(b.h >= 2.5) || b.poly.length < 3) return
		if (b.kind === 'statue') return statue(parts)
		if (b.name === ATC_TOWER) return atcTower(parts, b)
		const ring = b.poly.at(-1)[0] === b.poly[0][0] && b.poly.at(-1)[1] === b.poly[0][1] ? b.poly.slice(0, -1) : b.poly
		const shape = new THREE.Shape(ring.map(([x, y]) => new THREE.Vector2(x, y)))
		const canopy = b.kind === 'roof'
		const g = new THREE.ExtrudeGeometry(shape, { depth: canopy ? CANOPY_M : b.h, bevelEnabled: false })
		g.rotateX(-Math.PI / 2)
		if (canopy) g.translate(0, b.h - CANOPY_M, 0)
		// Walls and roof take different colours: the roof faces point up.
		const key = b.name && WALLS[b.name] ? b.name : b.kind
		const wall = new THREE.Color().setStyle(WALLS[key] ?? WALLS.building)
		const roof = new THREE.Color().setStyle(ROOFS[key] ?? ROOFS.building)
		const nrm = g.getAttribute('normal')
		const col = []
		for (let i = 0; i < nrm.count; i++) {
			const c = nrm.getY(i) > 0.5 ? roof : wall
			col.push(c.r, c.g, c.b)
		}
		g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
		parts.push([g, null])
		if (canopy) return
		facades(parts, ring, b, key, wall, lit, lights)
		if (b.name === T2) terminal2(parts, ring, b)
		else if (area(ring) >= SEAM_ROOF_M2) ribs(parts, ring, b, SEAM_M, 0.14, 0.12, `#${roof.clone().multiplyScalar(0.9).getHexString()}`, 0.6)
		// Roof furniture
		const a = area(ring)
		if (a < 250) return
		const rnd = seeded(n * 7919 + 13)
		const xs = ring.map((p) => p[0])
		const ys = ring.map((p) => p[1])
		const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
		const along = grain(ring)
		const place = () => {
			for (let k = 0; k < 12; k++) {
				const x = box[0] + rnd() * (box[2] - box[0])
				const y = box[1] + rnd() * (box[3] - box[1])
				if (inside(ring, x, y) && inside(ring, x + 3, y) && inside(ring, x - 3, y) && inside(ring, x, y + 3) && inside(ring, x, y - 3)) return [x, y]
			}
			return undefined
		}
		if (b.name === T1) return terminal1Roof(parts, ring, b, box, along, rnd)
		const units = Math.min(40, Math.round(a / 500) + 1)
		for (let k = 0; k < units; k++) {
			const p = place()
			if (!p) continue
			const w = 1.6 + rnd() * 2.4
			const l = 2 + rnd() * 3
			const hgt = 0.9 + rnd() * 1.2
			parts.push([beam([p[0] - along[0] * l / 2, p[1] - along[1] * l / 2, b.h + hgt / 2], [p[0] + along[0] * l / 2, p[1] + along[1] * l / 2, b.h + hgt / 2], w, hgt), rnd() < 0.7 ? '#c3c8ce' : '#aab1ba'])
			if (rnd() < 0.5) {
				// A fan on top of the plant box.
				const fan = new THREE.CylinderGeometry(0.45, 0.45, 0.25, 10)
				fan.applyMatrix4(new THREE.Matrix4().makeTranslation(...B(p[0], p[1], b.h + hgt + 0.12)))
				parts.push([fan, '#5c636d'])
			}
		}
		// Skylights: long glazed strips along the roof.
		if (a > 2500 && b.kind !== 'tower') {
			const strips = Math.min(6, Math.round(a / 4000) + 1)
			for (let k = 0; k < strips; k++) {
				const p = place()
				if (!p) continue
				const l = 10 + rnd() * 25
				const e = [p[0] + along[0] * l, p[1] + along[1] * l]
				if (!inside(ring, e[0], e[1])) continue
				parts.push([beam([p[0], p[1], b.h + 0.25], [e[0], e[1], b.h + 0.25], 2.2, 0.5), '#7f97ad'])
			}
		}
		// Solar panels in rows on the largest roofs.
		if (a > 6000 && b.kind !== 'terminal') {
			const across = [-along[1], along[0]]
			const p0 = place()
			if (p0) {
				const rows = 4 + Math.floor(rnd() * 6)
				for (let r = 0; r < rows; r++) {
					const s0 = [p0[0] + across[0] * r * 3.2, p0[1] + across[1] * r * 3.2]
					const len = 12 + rnd() * 20
					const s1 = [s0[0] + along[0] * len, s0[1] + along[1] * len]
					if (!inside(ring, s0[0], s0[1]) || !inside(ring, s1[0], s1[1])) continue
					parts.push([beam([s0[0], s0[1], b.h + 0.5], [s1[0], s1[1], b.h + 0.5], 2.0, 0.12), '#2c3e5c'])
				}
			}
		}
	})
	const out = mergeColoured(parts)
	out.userData.windows = lit.length ? merge(lit) : undefined
	return out
}

/** Lit windows at night: their warm colour, and the share of window bands left dark. */
const WINDOW_LIGHT = '#ffd58a'
const WINDOWS_DARK = 0.3
/** Glazing and frames on terminal walls; window bands, one a floor, on others; facade colours. */
const FACADE = { glass: '#5b7896', frame: '#dfe4ea', window: '#5f7184' }
/** A terminal's mullions stand this far apart (m); other buildings' floors are this tall (m). */
const MULLION_M = 1.8
const FLOOR_M = 3.6
/** How far facade parts stand proud of the wall (m), so that they do not fight it for depth. */
const PROUD_M = 0.08

/**
 * The detail on a building's walls, added to `parts` in map metres: a terminal's curtain wall (glass between a
 * plinth and the roof, with mullions and a transom), or an office's band of windows on every floor; and a parapet
 * round the roof, a shade darker than the walls.
 */
function facades(parts, ring, b, key, wall, lit = [], lights = Math.random) {
	// A lit copy of a window part: warm, one of several brightnesses, some bands dark (nobody in).
	const light = (g) => {
		const k = lights()
		if (k < WINDOWS_DARK) return
		const c = new THREE.Color(WINDOW_LIGHT).multiplyScalar(0.55 + 0.45 * k)
		lit.push([g.clone().translate(0, 0, 0), `#${c.getHexString()}`])
	}
	if (b.h < 4) return
	const signed = ring.reduce((sum, p, i) => sum + p[0] * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * p[1], 0)
	const glazed = key === 'terminal' || key === 'Terminal 2' || key === 'tower'
	const parapet = `#${wall.clone().multiplyScalar(0.86).getHexString()}`
	for (let i = 0; i < ring.length; i++) {
		const a = ring[i]
		const c = ring[(i + 1) % ring.length]
		const len = Math.hypot(c[0] - a[0], c[1] - a[1])
		if (len < 2) continue
		const d = [(c[0] - a[0]) / len, (c[1] - a[1]) / len]
		// Outwards from the building, whichever way its outline runs.
		const n = signed > 0 ? [d[1], -d[0]] : [-d[1], d[0]]
		const at = (t, out = PROUD_M) => [a[0] + d[0] * t + n[0] * out, a[1] + d[1] * t + n[1] * out]
		parts.push([beam([...at(0, 0), b.h + 0.35], [...at(len, 0), b.h + 0.35], 0.35, 0.7), parapet])
		if (glazed && b.h >= 6) {
			const z0 = 1.0
			const z1 = b.h - 1.2
			if (b.name === T1) glazing(parts, at, len, z0, z1)
			else parts.push([beam([...at(0), (z0 + z1) / 2], [...at(len), (z0 + z1) / 2], 0.05, z1 - z0), FACADE.glass])
			glow(lit, at, len, z0, z1, lights, at(0))
			parts.push([beam([...at(0, PROUD_M * 2), (z0 + z1) / 2], [...at(len, PROUD_M * 2), (z0 + z1) / 2], 0.12, 0.14), FACADE.frame])
			for (let t = MULLION_M / 2; t < len; t += MULLION_M) parts.push([beam([...at(t, PROUD_M * 2), z0], [...at(t, PROUD_M * 2), z1], 0.12, 0.12), FACADE.frame])
		} else if (!glazed && b.h >= 6 && len >= 4) {
			for (let z = 1.2; z + 1.6 < b.h; z += FLOOR_M) {
				parts.push([beam([...at(0.6), z + 0.75], [...at(len - 0.6), z + 0.75], 0.05, 1.3), FACADE.window])
				light(beam([...at(0.6, PROUD_M * 1.5), z + 0.75], [...at(len - 0.6, PROUD_M * 1.5), z + 0.75], 0.05, 1.3))
			}
		}
	}
}

/**
 * A curtain wall's light at night, added to `lit`: sections a few mullions wide, each lit (or dark) on its own, the
 * concourse floor below brighter than the floor above, with a dark gap between sections and floors so the glass's
 * structure still reads; the brightness drifting slowly along the building (`seed`, the wall's start, sets its phase) rather than
 * jumping from section to section. `at(t, out)` is a point `t` m along the wall, `out` m proud of it.
 */
function glow(lit, at, len, z0, z1, rnd, seed) {
	const mid = z0 + (z1 - z0) * GLAZING_SPLIT
	const out = PROUD_M * 1.5
	const drift = (t) => 0.5 + 0.5 * Math.sin((t + seed[0] - seed[1]) / 37)
	for (let t = 0; t < len - 0.5; ) {
		const w = Math.min(len - t, MULLION_M * (3 + Math.floor(rnd() * 4)))
		const k = rnd()
		if (k >= GLAZING_DARK) {
			const bright = 0.5 + 0.3 * drift(t + w / 2) + 0.15 * (k - 0.5)
			for (const [from, to, shade] of [[z0, mid - GAP_M / 2, 1], [mid + GAP_M / 2, z1, GLAZING_UPPER]]) {
				const c = new THREE.Color(GLAZING_LIGHT).multiplyScalar(Math.min(1, bright * shade))
				lit.push([beam([...at(t + GAP_M / 2, out), (from + to) / 2], [...at(t + w - GAP_M / 2, out), (from + to) / 2], 0.05, to - from), `#${c.getHexString()}`])
			}
		}
		t += w
	}
}
/** The curtain wall's light: paler than an office window's; the share of sections dark, the upper floor's share of the
 * lower's brightness, where the floors divide (share of the wall's height) and the dark gap between parts (m). */
const GLAZING_LIGHT = '#ffe2ae'
const GLAZING_DARK = 0.12
const GLAZING_UPPER = 0.62
const GLAZING_SPLIT = 0.55
const GAP_M = 0.3

/** Terminal 1: its name in the map. */
const T1 = 'Terminal 1'
/** Its roof plant in screened yards: how many, their size (m: along, across), the screen's height (m). */
const T1_YARDS = { count: 6, size: [[14, 22], [8, 12]], screen: 1.8, apart: 40 }
/** Its rooflights: in rows along the grain over the halls, one every `every` m in runs of `run` with `skip` left out,
 * the rows `apart` m across; each this square (m), kept this far (m) from the edge. */
const T1_ROOFLIGHTS = { every: 6.5, run: 6, skip: 2, apart: 42, size: 3, edge: 9 }
/** Its curtain wall's glass, by sections of a few mullions: a few close tints, and dark spandrel bands on some. */
const T1_GLASS = ['#5b7896', '#51708f', '#66829f', '#57748f']
const T1_SPANDREL = '#3e4d5e'

/**
 * Terminal 1's roof: the plant gathered into a few screened yards (a low wall round each, two to four units of
 * different sizes inside, fans on some) and a grid of square rooflights over the halls, instead of boxes and strips
 * scattered at random all over it. `box` is its outline's bounds, `along` its grain, `rnd` its own seeded draw.
 */
function terminal1Roof(parts, ring, b, box, along, rnd) {
	const across = [-along[1], along[0]]
	const clear = (x, y, r) => [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]].every(([u, v]) => inside(ring, x + u, y + v))
	const yards = []
	for (let k = 0, tries = 0; k < T1_YARDS.count && tries < 200; tries++) {
		const x = box[0] + rnd() * (box[2] - box[0]), y = box[1] + rnd() * (box[3] - box[1])
		const l = T1_YARDS.size[0][0] + rnd() * (T1_YARDS.size[0][1] - T1_YARDS.size[0][0])
		const w = T1_YARDS.size[1][0] + rnd() * (T1_YARDS.size[1][1] - T1_YARDS.size[1][0])
		if (!clear(x, y, l / 2 + 3) || yards.some((q) => Math.hypot(q.x - x, q.y - y) < T1_YARDS.apart)) continue
		yards.push({ x, y, l, w })
		k++
		const at = (u, v, z) => [x + along[0] * u + across[0] * v, y + along[1] * u + across[1] * v, z]
		const z = b.h + T1_YARDS.screen / 2
		parts.push([beam(at(-l / 2, 0, b.h + 0.05), at(l / 2, 0, b.h + 0.05), w, 0.1), '#a7adb3'])
		for (const v of [-w / 2, w / 2]) parts.push([beam(at(-l / 2, v, z), at(l / 2, v, z), 0.25, T1_YARDS.screen), '#8f979f'])
		for (const u of [-l / 2, l / 2]) parts.push([beam(at(u, -w / 2, z), at(u, w / 2, z), 0.25, T1_YARDS.screen), '#8f979f'])
		// Two to four units inside, each its own size, set along the yard.
		const n = 2 + Math.floor(rnd() * 3)
		for (let i = 0; i < n; i++) {
			const u = -l / 2 + (l * (i + 0.5)) / n
			const ul = (l / n) * (0.55 + rnd() * 0.3), uw = w * (0.4 + rnd() * 0.35), uh = 1.1 + rnd() * 1.3
			parts.push([beam(at(u - ul / 2, 0, b.h + uh / 2), at(u + ul / 2, 0, b.h + uh / 2), uw, uh), rnd() < 0.5 ? '#c3c8ce' : '#b2b9c1'])
			if (rnd() < 0.6)
				for (const f of [-0.25, 0.25]) {
					const fan = new THREE.CylinderGeometry(Math.min(0.9, uw / 4), Math.min(0.9, uw / 4), 0.25, 12)
					const [fx, fy] = at(u + f * ul, 0, 0)
					fan.applyMatrix4(new THREE.Matrix4().makeTranslation(...B(fx, fy, b.h + uh + 0.12)))
					parts.push([fan, '#5c636d'])
				}
		}
	}
	// Rooflights on a grid along the grain, clear of the edge and the yards.
	const o = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]
	const reach = Math.hypot(box[2] - box[0], box[3] - box[1]) / 2
	const { every, run, skip, apart, size, edge } = T1_ROOFLIGHTS
	for (let u = -reach, k = 0; u <= reach; u += every, k++)
		for (let v = -reach + apart / 2; v <= reach; v += apart) {
			if (k % (run + skip) >= run) continue
			const x = o[0] + along[0] * u + across[0] * v, y = o[1] + along[1] * u + across[1] * v
			if (!clear(x, y, edge) || yards.some((q) => Math.hypot(q.x - x, q.y - y) < q.l / 2 + 6)) continue
			parts.push([beam([x - (along[0] * size) / 2, y - (along[1] * size) / 2, b.h + 0.3], [x + (along[0] * size) / 2, y + (along[1] * size) / 2, b.h + 0.3], size, 0.6), '#8199af'])
			parts.push([beam([x - (along[0] * size) / 2, y - (along[1] * size) / 2, b.h + 0.62], [x + (along[0] * size) / 2, y + (along[1] * size) / 2, b.h + 0.62], 0.25, 0.08), '#dfe4ea'])
		}
}

/**
 * Terminal 1's curtain wall: the glass in sections of three to six mullions, each one of a few close tints (the
 * concourses read as built in stages), every third or so with a dark spandrel band at the floor line.
 */
function glazing(parts, at, len, z0, z1) {
	const mid = z0 + (z1 - z0) * 0.5
	for (let t = 0, k = 0; t < len - 0.2; k++) {
		const w = Math.min(len - t, MULLION_M * (3 + ((k * 7 + Math.floor(len)) % 4)))
		parts.push([beam([...at(t), (z0 + z1) / 2], [...at(t + w), (z0 + z1) / 2], 0.05, z1 - z0), T1_GLASS[(k * 5 + Math.floor(len)) % T1_GLASS.length]])
		if ((k + Math.floor(len)) % 3 === 0) parts.push([beam([...at(t, PROUD_M * 1.2), mid], [...at(t + w, PROUD_M * 1.2), mid], 0.05, 0.55), T1_SPANDREL])
		t += w
	}
}

/** Large roofs (m² and up) are metal, in standing seams this far apart (m), a shade darker than the roof. */
const SEAM_ROOF_M2 = 2500
const SEAM_M = 5

/** Terminal 2's skylights run this far apart (m), each in lengths with roof between (m), this wide (m). */
const T2_SKYLIGHT_M = 32
const T2_SKYLIGHT_RUN = [38, 7]
const T2_SKYLIGHT_W = 1.8
/** Their glass, lighter than the walls' so the roof is not ruled in dark lines. */
const T2_SKYLIGHT_GLASS = '#8299ae'
/** Its eaves: how far the roof reaches out over the walls (m), and how thick its edge (m). */
const T2_EAVE_M = 1.8
const T2_EAVE_THICK = 0.5
/** Its planted terraces on the roof's edge: planters this far in from the edge (m), this wide (m), in lengths with gaps (m). */
const T2_TERRACE_IN = 2.6
const T2_TERRACE_W = 2.4
const T2_TERRACE_RUN = [9, 3]
const T2_GREENS = ['#6d8a46', '#7b9650', '#5f7d43', '#86a05a']
/** Its entrances on the landside front: canopies this wide and deep (m), at this height (m), at these shares along it. */
const T2_CANOPY = { w: 18, d: 7, z: 7.5, at: [0.22, 0.5, 0.78] }

/**
 * Terminal 2's roof and front (docs/reference, the "terminal in a garden"): the skylights in lengths with roof
 * between instead of unbroken strips, a deep eave all round that throws the walls into shade, planted terraces along
 * the roof's edge, and entrance canopies on posts along the landside (south-facing) front. The footprint is the map's;
 * nothing reaches below the roof on the airside, where the bridges are.
 */
function terminal2(parts, ring, b) {
	ribs(parts, ring, b, T2_SKYLIGHT_M, T2_SKYLIGHT_W, 0.35, T2_SKYLIGHT_GLASS, 8, T2_SKYLIGHT_RUN)
	const signed = ring.reduce((sum, p, i) => sum + p[0] * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * p[1], 0)
	const roof = new THREE.Color(ROOFS[T2])
	const eave = `#${roof.clone().multiplyScalar(0.93).getHexString()}`
	const rim = `#${roof.clone().multiplyScalar(0.72).getHexString()}`
	let front
	let k = 0
	for (let i = 0; i < ring.length; i++) {
		const a = ring[i]
		const c = ring[(i + 1) % ring.length]
		const len = Math.hypot(c[0] - a[0], c[1] - a[1])
		if (len < 1) continue
		const d = [(c[0] - a[0]) / len, (c[1] - a[1]) / len]
		const n = signed > 0 ? [d[1], -d[0]] : [-d[1], d[0]]
		const at = (t, out, z) => [a[0] + d[0] * t + n[0] * out, a[1] + d[1] * t + n[1] * out, z]
		// The eave, run a little past each corner so that corners close, and its darker edge.
		parts.push([beam(at(-T2_EAVE_M / 2, T2_EAVE_M / 2, b.h + 0.2), at(len + T2_EAVE_M / 2, T2_EAVE_M / 2, b.h + 0.2), T2_EAVE_M, T2_EAVE_THICK), eave])
		parts.push([beam(at(-T2_EAVE_M / 2, T2_EAVE_M, b.h + 0.2), at(len + T2_EAVE_M / 2, T2_EAVE_M, b.h + 0.2), 0.18, T2_EAVE_THICK + 0.1), rim])
		// Planters along the longer edges, in lengths, their greens varying.
		if (len >= 14)
			for (let t = 4; t + 4 < len; t += T2_TERRACE_RUN[0] + T2_TERRACE_RUN[1]) {
				const end = Math.min(len - 4, t + T2_TERRACE_RUN[0])
				parts.push([beam(at(t, -T2_TERRACE_IN, b.h + 0.4), at(end, -T2_TERRACE_IN, b.h + 0.4), T2_TERRACE_W, 0.8), T2_GREENS[k++ % T2_GREENS.length]])
			}
		if (n[1] < -0.5 && (!front || len > front.len)) front = { at, len, d, n }
	}
	if (!front) return
	const { w, d: deep, z, at: shares } = T2_CANOPY
	for (const share of shares) {
		const t = front.len * share
		parts.push([beam(front.at(t - w / 2, deep / 2, z), front.at(t + w / 2, deep / 2, z), deep, 0.45), eave])
		parts.push([beam(front.at(t - w / 2, deep, z), front.at(t + w / 2, deep, z), 0.2, 0.6), rim])
		for (const u of [-w / 2 + 0.8, w / 2 - 0.8]) parts.push([beam(front.at(t + u, deep - 0.6, 0), front.at(t + u, deep - 0.6, z), 0.35, 0.35), rim])
	}
}

/**
 * Ribs along a roof's longest side, `every` metres apart, each `width` wide and standing `lift` above the roof, kept
 * `inset` metres inside the outline (where a line across the roof goes in and out of the outline, the rib runs
 * between): a metal roof's standing seams, or Terminal 2's skylights, those in lengths of `run` m with `gap` m between.
 */
function ribs(parts, ring, b, every, width, lift, ribColour, inset, [run, gap] = [Infinity, 0]) {
	const along = grain(ring)
	const across = [-along[1], along[0]]
	const vs = ring.map((p) => p[0] * across[0] + p[1] * across[1])
	for (let v = Math.min(...vs) + every / 2, row = 0; v < Math.max(...vs); v += every, row++) {
		// Where the line at `v` across the roof crosses the outline, as distances along it.
		const hitsAt = []
		for (let i = 0; i < ring.length; i++) {
			const p = ring[i]
			const q = ring[(i + 1) % ring.length]
			const pv = p[0] * across[0] + p[1] * across[1]
			const qv = q[0] * across[0] + q[1] * across[1]
			if (pv > v === qv > v) continue
			const k = (v - pv) / (qv - pv)
			hitsAt.push((p[0] + (q[0] - p[0]) * k) * along[0] + (p[1] + (q[1] - p[1]) * k) * along[1])
		}
		hitsAt.sort((x, y) => x - y)
		for (let i = 0; i + 1 < hitsAt.length; i += 2) {
			const [u0, u1] = [hitsAt[i] + inset, hitsAt[i + 1] - inset]
			if (u1 - u0 < 2) continue
			const at = (u) => [along[0] * u + across[0] * v, along[1] * u + across[1] * v, b.h + lift / 2]
			// In lengths of `run` with `gap` between, where asked, every other row half a length on: a skylight rather
			// than a seam, and no lines of gaps across the roof.
			const step = run + gap
			for (let u = u0 - (row % 2 && step < Infinity ? step / 2 : 0); u < u1 - 2; u += step) {
				const [from, to] = [Math.max(u0, u), Math.min(u1, u + run)]
				if (to - from >= 3) parts.push([beam(at(from), at(to), width, lift), ribColour])
			}
		}
	}
}

/** A cylinder about a vertical axis at map (x, y), from height z0 to z1, radius r (bottom r0 if given), as a part. */
function drum(x, y, z0, z1, r, r0 = r) {
	const g = new THREE.CylinderGeometry(r, r0, z1 - z0, 28)
	g.translate(...B(x, y, (z0 + z1) / 2))
	return g
}

/**
 * The air traffic control tower: a square beige shaft with a dark window strip up its face, a broad round platform,
 * the glazed cab, a round roof and an antenna mast (Wikimedia Commons photographs; heights from OSM's 65 m).
 */
function atcTower(parts, b) {
	const x = b.poly.reduce((s, p) => s + p[0], 0) / b.poly.length
	const y = b.poly.reduce((s, p) => s + p[1], 0) / b.poly.length
	const top = b.h
	const cab = top - 13
	parts.push([beam([x, y, 0], [x, y, cab], 8.5, 8.5), '#cfc3a3'])
	parts.push([beam([x, y + 4.3, 3], [x, y + 4.3, cab - 2], 1.6, 0.3), '#5d5a52'])
	parts.push([drum(x, y, cab, cab + 1.4, 9.5, 8.5), '#e8e6e0'])
	parts.push([drum(x, y, cab + 1.4, cab + 5.4, 7.5), '#3f5866'])
	parts.push([drum(x, y, cab + 5.4, cab + 6.2, 8.2, 7.6), '#ecebe6'])
	parts.push([beam([x, y, cab + 6.2], [x, y, top], 0.3, 0.3), COLOURS.metal])
}

/**
 * The Statue of Prosperity: a stepped granite pedestal and a standing bronze figure in a long robe, sword raised in his
 * right hand, wearing a turban (Wikimedia Commons photographs). STATUE.h is to the sword's tip.
 */
function statue(parts) {
	const [x, y] = STATUE.at
	const f = [Math.sin((STATUE.faces * Math.PI) / 180), Math.cos((STATUE.faces * Math.PI) / 180)]
	const r = [f[1], -f[0]]
	const at = (fw, rt, z) => [x + f[0] * fw + r[0] * rt, y + f[1] * fw + r[1] * rt, z]
	const granite = '#b9b2a6'
	const bronze = '#6e5236'
	for (const [w, z0, z1] of [[14, 0, 1.2], [11, 1.2, 2.4], [7, 2.4, 8]]) parts.push([beam(at(0, 0, z0), at(0, 0, z1), w, w), granite])
	for (const side of [-1, 1]) parts.push([beam(at(0, side * 1.1, 8), at(0, side * 1.2, 17), 1.6, 1.6), bronze])
	parts.push([beam(at(0, 0, 14), at(0, 0, 25), 4.4, 2.8), bronze])
	parts.push([beam(at(0, -2.4, 24), at(0.6, -2.8, 17), 1.1, 1.1), bronze])
	parts.push([beam(at(0, 2.4, 24), at(0.8, 3, 21.5), 1.1, 1.1), bronze])
	parts.push([beam(at(0.8, 3, 21.5), at(1, 3.2, STATUE.h), 0.4, 0.25), '#8a7a5c'])
	const head = new THREE.SphereGeometry(1.5, 14, 10)
	head.translate(...B(...at(0, 0, 26.6)))
	parts.push([head, bronze])
	parts.push([drum(...at(0, 0, 0).slice(0, 2), 27.6, 29.6, 1.5, 1.7), bronze])
}

/** Like merge, but a part given no colour keeps the colours it carries (laid in after the others). */
function mergeColoured(parts) {
	return mergeAll([...parts.filter(([, c]) => c), ...parts.filter(([, c]) => !c)])
}

/** Floodlight masts round the aprons: a tall pole every so often along each apron's edge, with its lamp head. */
export function buildMasts(aprons) {
	const parts = []
	const heads = []
	for (const ap of aprons) {
		if (ap.disused) continue
		const ring = ap.poly
		let carry = 60
		for (let i = 1; i < ring.length; i++) {
			const a = ring[i - 1]
			const b = ring[i]
			const l = Math.hypot(b[0] - a[0], b[1] - a[1])
			let d = carry
			while (d < l) {
				const p = [a[0] + ((b[0] - a[0]) * d) / l, a[1] + ((b[1] - a[1]) * d) / l]
				parts.push([beam([p[0], p[1], 0], [p[0], p[1], 24], 0.5, 0.5), '#8a929c'])
				parts.push([beam([p[0] - 1.6, p[1], 24.4], [p[0] + 1.6, p[1], 24.4], 1.2, 0.9), '#5f6670'])
				heads.push([p[0], p[1], 24])
				d += 170
			}
			carry = d - l
		}
	}
	return { geometry: merge(parts.length ? parts : [[beam([0, 0, -50], [0, 0, -49], 0.1, 0.1), '#000000']]), heads }
}

/** A tree one metre tall: a trunk and a round crown, coloured, to be scaled to each tree's height and spread. */
export function treeShape() {
	const crown = new THREE.IcosahedronGeometry(TREE_CROWN, 1)
	crown.translate(0, 1 - TREE_CROWN, 0)
	const trunk = new THREE.CylinderGeometry(0.035, 0.05, 0.5, 6)
	trunk.translate(0, 0.25, 0)
	return merge([[trunk, '#6b5440'], [crown, '#6f9a55']])
}
/** A tree's crown radius as a share of its height, in treeShape. */
export const TREE_CROWN = 0.35

/**
 * Trees of Bengaluru's roadsides and gardens, each one metre tall with its crown `crown` wide (radius, as a share of
 * the height), coloured in its vertices: rain tree (a broad flat umbrella of foliage clumps), gulmohar (a smaller
 * umbrella flecked with flame-red flowers), neem (a round head of clumps), eucalyptus (tall and narrow, pale), and
 * coconut palm (a bare trunk under a star of drooping fronds). `share` is how common each is.
 */
export const TREE_KINDS = [
	{ kind: 'rain', share: 0.32, crown: 0.62 },
	{ kind: 'gulmohar', share: 0.12, crown: 0.5 },
	{ kind: 'neem', share: 0.22, crown: 0.38 },
	{ kind: 'eucalyptus', share: 0.18, crown: 0.2 },
	{ kind: 'palm', share: 0.16, crown: 0.42 },
]
export function treeKindShape(kind) {
	const r = seeded(kind.length * 131 + kind.charCodeAt(0))
	const parts = []
	const bark = '#6b5440'
	const trunk = (h, w0, w1) => parts.push([new THREE.CylinderGeometry(w1, w0, h, 6).translate(0, h / 2, 0), bark])
	/** A foliage clump: a lumpy ball at (x, y, z), `s` across, squashed by `flat`, in `colour`. */
	const clump = (x, y, z, s, flat, colour) => {
		// A low ball (20 faces): there are tens of thousands of trees.
		const g = new THREE.IcosahedronGeometry(s, 0)
		const p = g.getAttribute('position')
		for (let i = 0; i < p.count; i++) {
			const k = 0.85 + r() * 0.3
			p.setXYZ(i, p.getX(i) * k, p.getY(i) * k * flat, p.getZ(i) * k)
		}
		g.computeVertexNormals()
		parts.push([g.translate(x, y, z), colour])
	}
	const ring = (n, rad, y, s, flat, colours) => {
		for (let i = 0; i < n; i++) {
			const a = (i / n) * Math.PI * 2 + r() * 0.6
			clump(Math.cos(a) * rad, y + (r() - 0.5) * 0.06, Math.sin(a) * rad, s * (0.8 + r() * 0.4), flat, colours[Math.floor(r() * colours.length)])
		}
	}
	const greens = ['#6f9a55', '#5f8c4a', '#7aa860']
	if (kind === 'rain') {
		trunk(0.55, 0.05, 0.03)
		clump(0, 0.78, 0, 0.3, 0.55, greens[0])
		ring(7, 0.4, 0.72, 0.24, 0.55, greens)
	} else if (kind === 'gulmohar') {
		trunk(0.5, 0.045, 0.03)
		clump(0, 0.75, 0, 0.26, 0.6, '#6a9650')
		ring(6, 0.32, 0.7, 0.2, 0.6, ['#d9452b', '#6f9a55', '#5f8c4a', '#e8642f', '#6a9650'])
	} else if (kind === 'neem') {
		trunk(0.4, 0.045, 0.03)
		clump(0, 0.7, 0, 0.26, 0.85, greens[1])
		ring(5, 0.2, 0.62, 0.2, 0.85, greens)
		ring(3, 0.12, 0.86, 0.16, 0.85, greens)
	} else if (kind === 'eucalyptus') {
		trunk(0.6, 0.03, 0.018)
		const pale = ['#8ea37a', '#9bae86', '#839c70']
		for (const [y, s] of [[0.55, 0.16], [0.72, 0.15], [0.88, 0.11]]) ring(3, 0.06, y, s, 1.1, pale)
	} else {
		// A coconut palm: a slender trunk leaning a little, and fronds radiating from its top, drooping at the tips.
		const lean = 0.06
		parts.push([new THREE.CylinderGeometry(0.018, 0.028, 0.9, 6).translate(0, 0.45, 0).applyMatrix4(new THREE.Matrix4().makeRotationZ(lean)), bark])
		const top = new THREE.Vector3(-Math.sin(lean) * 0.9, Math.cos(lean) * 0.9, 0)
		for (let i = 0; i < 9; i++) {
			const a = (i / 9) * Math.PI * 2 + r() * 0.3
			const len = 0.36 + r() * 0.1
			const f = new THREE.BoxGeometry(len, 0.012, 0.07)
			f.translate(len / 2, 0, 0)
			f.applyMatrix4(new THREE.Matrix4().makeRotationZ(-0.35 - r() * 0.25))
			f.applyMatrix4(new THREE.Matrix4().makeRotationY(a))
			parts.push([f.translate(top.x, top.y, top.z), i % 3 ? '#4f8a3e' : '#5e9848'])
		}
		clump(top.x, top.y, top.z, 0.05, 1, '#7a6a3a')
	}
	return merge(parts)
}

/** A street lamp: a 9 m pole with an arm reaching 1.8 m forward (body x) and its lamp head. */
export function lampPostShape() {
	return merge([
		[beam([0, 0, 0], [0, 0, 9], 0.18, 0.18), '#8a929c'],
		[beam([0, 0, 8.85], [1.8, 0, 8.85], 0.1, 0.1), '#8a929c'],
		[beam([1.5, 0, 8.75], [2.1, 0, 8.75], 0.35, 0.18), '#4a5058'],
	])
}

/** A village house one metre each way: a box with a low parapet round its flat roof, sat on the ground. */
export function houseShape() {
	const g = new THREE.BoxGeometry(1, 1, 1)
	g.translate(0, 0.5, 0)
	const lip = new THREE.BoxGeometry(1.02, 0.06, 1.02)
	lip.translate(0, 1.03, 0)
	return merge([[g, '#ffffff'], [lip, '#d0ccc4']])
}

/**
 * A person standing, 1.75 m tall, facing +x: dark trousers, a high-visibility vest in `vest` colour, a head; arms out
 * to the sides when `signalling` (a marshaller's wands).
 */
export function personShape(vest = '#ff7a1a', signalling = false) {
	const legs = new THREE.BoxGeometry(0.28, 0.85, 0.36).translate(0, 0.43, 0)
	const body = new THREE.BoxGeometry(0.3, 0.65, 0.44).translate(0, 1.18, 0)
	const head = new THREE.SphereGeometry(0.13, 8, 6).translate(0, 1.62, 0)
	const parts = [[legs, '#2c3036'], [body, vest], [head, '#7a5a44']]
	if (signalling) for (const side of [-1, 1]) parts.push([new THREE.BoxGeometry(0.1, 0.1, 0.75).translate(0.05, 1.45, side * 0.55), '#ff3b1f'])
	return merge(parts)
}

/** The vehicles of a turnaround, in the order they usually arrive at the aircraft. */
/** A belt loader's boom (tools/models/belt_loader.py HINGE, RAISE): where it turns [x forward, height] (m), and how far from down to raised (rad). */
const BOOM_HINGE = [-3.9, 0.75]
const BOOM_RAISE = Math.atan(1.35 / 7.8) - Math.atan(0.43 / 7.8)
/** A catering truck's body (tools/models/catering_truck.py FLOOR, FORWARD): its floor's height down (m), and how far it runs forward once up (m). */
const BODY_FLOOR = 1.22
const BODY_FORWARD = 2.4
/** 0 to 1, eased at both ends. */
const eased = (k) => {
	const t = Math.min(1, Math.max(0, k))
	return t * t * (3 - 2 * t)
}
const moveA = new THREE.Matrix4()
const moveB = new THREE.Matrix4()
export const SERVICE = ['gpu', 'belt', 'tug', 'fuel', 'catering', 'belt2', 'stairs', 'bus']

/**
 * The vehicles that crowd round an aircraft on its stand (tools/models; docs/MODELS.md §3), each its own geometry
 * about the spot where it works, in the frame of the nose wheel (model axes: x forward, z right): a ground power unit
 * at the nose, a belt loader up to the forward hold, a baggage tractor with three carts (container dollies on a
 * widebody), a fuel dispenser behind the right wing, a catering truck at a rear door, and on a widebody a second
 * loader at the rear hold; and, for a stand with no bridge, stairs at the front left door and an apron bus beside
 * them. Returns { [name]: { g, at: [x, z, the way it faces at work (radians, turned to the left
 * from the aircraft's own heading; none: as the aircraft)], beacon } }. A vehicle with a piece that moves once it has
 * stopped also has `moving` (the piece) and `move(k, into)`: the piece's place in the vehicle's frame, written into
 * matrix `into`, from k = 0 (as it drives) to 1 (at work). Which of them come to a given aircraft is decided by
 * whoever draws them.
 */
export function buildService(shape) {
	const { L, R, zc, S, noseX, wide } = shape
	const rel = (x) => x - noseX // body x to the nose wheel's frame
	const right = (d) => -(R + d) // body y of a point d metres out from the right side
	const door = zc - R * 0.55
	const out = {}
	const spot = (x, y) => [rel(x), -y] // model frame: x forward, z to the right (body y to the left)
	/**
	 * A belt loader square to the fuselage, the front of its belt at the hold door at body x. Its boom turns up about
	 * its rear end to the hold's sill.
	 */
	const loader = (name, x) => {
		// The model's origin is the middle of its chassis: the belt's front is 3.96 m ahead of it and 0.3 m to its right.
		out[name] = {
			g: fromPack('belt_loader'), moving: fromPack('belt_loader_boom'), at: [...spot(x - 0.3, right(3.75)), Math.PI / 2], beacon: beaconOf('belt_loader'),
			move: (k, into) => into.makeTranslation(BOOM_HINGE[0], BOOM_HINGE[1], 0).multiply(moveA.makeRotationZ(BOOM_RAISE * eased(k))).multiply(moveB.makeTranslation(-BOOM_HINGE[0], -BOOM_HINGE[1], 0)),
		}
	}
	loader('belt', L / 2 - 0.21 * L)
	{
		// The baggage train, out beyond the wing tip side of the forward hold: the tractor ahead, three carts behind
		// (3.6 m apart), drawn about a spot 5.3 m behind the tractor's middle. On a widebody it waits further forward,
		// beside the loader: back by the hold it would be hidden under the wing and the inner engine.
		// Its last cart stays 4 m ahead of the wing's ground (public/shared/footprint.js: 0.3 L behind the nose wheel,
		// 0.1 L either side of that), not under it, with room to turn in there.
		const g = train([['baggage_tractor', 5.3], ...[1.4, -2.2, -5.8].map((dx) => [wide ? 'container_dolly' : 'baggage_cart', dx])])
		g.computeBoundingBox()
		const clear = noseX - 0.3 * L + Math.max(1.5, 0.1 * L) + 4 - g.boundingBox.min.x
		const x = Math.max(L / 2 - (wide ? 0.16 : 0.36) * L - 4, clear)
		out.tug = { g, at: spot(x, right(13)), beacon: beaconOf('baggage_tractor').add(new THREE.Vector3(5.3, 0, 0)) }
	}
	{
		// The fuel dispenser stands just behind the wing's ground (public/shared/footprint.js: 0.3 L behind the nose wheel,
		// 0.1 L either side of that), square to the fuselage as a loader does, its hose up to the wing: a spot under it
		// could be come to only through the wing, and one behind it, alongside, only by the way to the rear door.
		const g = fromPack('fuel_dispenser')
		g.computeBoundingBox()
		const half = g.boundingBox.max.z
		const x = noseX - 0.3 * L - Math.max(1.5, 0.1 * L) - half - 1.5
		// (Further out than the catering truck where the two would stand side by side, as on a short aircraft: the truck
		// stands square to the fuselage at its rear door, its middle 4.8 m out, its body 4.4 m either side of that.)
		const beside = x - half < -L / 2 + 0.17 * L + 1.2 + 1.5
		out.fuel = { g, at: [...spot(x, -Math.max(S * 0.2 + 3, beside ? R + 4.8 + 4.4 + g.boundingBox.max.x + 1.5 : 0)), Math.PI / 2], beacon: beaconOf('fuel_dispenser') }
	}
	{
		// The catering truck noses up to a rear door on the right. Its body goes up until its floor is at the door's
		// sill (a little under the fuselage's middle), then runs forward over the cab to the door.
		const lift = Math.max(0, zc - 0.23 * R - BODY_FLOOR)
		out.catering = {
			g: fromPack('catering_truck'), moving: fromPack('catering_truck_box'), at: [...spot(-L / 2 + 0.17 * L, right(4.8)), Math.PI / 2], beacon: beaconOf('catering_truck'),
			move: (k, into) => into.makeTranslation(BODY_FORWARD * eased((k - 0.6) / 0.4), lift * eased(k / 0.6), 0),
		}
	}
	// Its cable reaches 3.5 m to its left, to the nose: it stands far enough out for that to stay off the fuselage's ground
	// (public/shared/footprint.js: 0.055 L either side).
	out.gpu = { g: fromPack('gpu'), at: spot(L / 2 - 0.08 * L, -Math.max(R + 3, 0.055 * L + 3.5 + 0.2)), beacon: beaconOf('gpu') }
	{
		// Where there is no bridge: stairs square to the fuselage at the front left door (their platform's edge is
		// 3.95 m ahead of their middle), and the bus alongside, beyond the stairs' foot.
		// shortcut: the platform is 3.4 m up for every type, a narrowbody's sill; a widebody's door is higher. A second model when it shows.
		// (Their platform stops at the fuselage's ground as public/shared/footprint.js has it, 0.055 L either side, where
		// that is wider than the fuselage. The bus stands facing aft, so as to come in from ahead, clear of the wing.)
		const x = L / 2 - 0.13 * L
		out.stairs = { g: fromPack('passenger_stairs'), at: [...spot(x, Math.max(R, 0.055 * L) + 4.15), -Math.PI / 2], beacon: beaconOf('passenger_stairs') }
		out.bus = { g: fromPack('apron_bus'), at: [...spot(x + 2, R + 14), Math.PI], beacon: beaconOf('apron_bus') }
	}
	if (wide) loader('belt2', -L / 2 + 0.3 * L + 1.2)
	return out
}
