// The aircraft drawn with three.js into deck.gl's own WebGL context, after deck has drawn the airport, so they share
// its depth buffer (terminals and the tower still hide what is behind them) and its camera, to the pixel.
//
// The look is Tiny BLR's (github.com/notacp/tiny-blr, public/models.js and docs/BLEND.md, GPL-2.0-or-later): each model
// lit in three flat tones, drawn again inside out and a little swollen for an ink outline, and the "scene grade" laid
// over both (paint pulled towards the ground's own paper colour and brightness range), with the ground's night tint
// at night, lifted for aircraft standing under the apron floodlights. This file is a derived work under the same
// licence (GPL-2.0-or-later).
//
// Every aircraft of one kind (type and livery) is one instanced draw per pass. A kind's parts (fuselage, body, gear,
// nose gear, reversers, propellers, flaps and spoilers, the tug and the turnaround vehicles) are one geometry, each
// vertex marked with its part (aircraft3d.js assemble). Each aircraft's matrices for its parts are rows of a float
// texture read in the vertex shader, so a part moves, folds away or vanishes (a zero matrix) at no extra cost.
//
// Frames: the builder's model frame is x forward, y up, z right (metres). deck's common space is x east, y north,
// z up, in Web Mercator units. Each instance matrix is: offset from the viewport centre (common units, worked out in
// float64 here), heading, pitch, roll, then the metres-to-units scale times the plane's drawing scale.
import * as THREE from './tinyblr/vendor/three.min.js'
import { assemble, buildAircraft, buildService, buildTug, SERVICE, propeller, vehicleShape } from './tinyblr/aircraft3d.js'
import { kindOf } from './tinymodels.js'

const D = Math.PI / 180
/** Tiny BLR's tones (of 255) for shade, half light and light: as drawn by day, and nearer each other with the grade. */
const TONES = [[168, 212, 255], [205, 232, 255]]
const GRADE_DAY = 0.5
const GRADE_NIGHT = 1
const OUTLINE_LOOK = 0.5
const GRADE_SATURATION = 0.58
const GRADE_PAPER = [1, 211 / 214, 201 / 214]
const GRADE_FLOOR = 0.26
const GRADE_KNEE = 0.72
const GRADE_CEILING = 0.9
const GROUND_INK = [42 / 255, 48 / 255, 58 / 255]
const INK_STRENGTH = 0.55
const OUTLINE_DARKEN = 0.45
const INK = '#2a303a'
const NIGHT_TINT = [10 / 255, 17 / 255, 40 / 255]
const NIGHT_STRENGTH = 0.72 * 0.6  // lighter than Tiny BLR's 0.86, so aircraft stay easy to pick out at night
/** How much of the night tint the apron floodlights take off an aircraft standing in their light. */
const LAMP_LIFT = 0.45
/** Outline width in CSS pixels. Tiny BLR's is 0.67 at its fixed 45° view; a little more here, where planes are small. */
const OUTLINE_PX = 0.9

/** Parts: each vertex's part number picks its matrix. */
export const PART = { fuselage: 0, body: 1, gear: 2, nose: 3, reverser: 4, blades: 5, tug: 6, crew: 7, moving: 7 + SERVICE.length }
/** Vehicles with a piece that moves once at work (belt loader booms, the catering truck's box). */
export const TWO_STATE = ['belt', 'catering', 'belt2']
PART.panel = PART.moving + TWO_STATE.length
export const PANELS = 10
const PARTS = PART.panel + PANELS
/** Texels per instance: four per part matrix, then its own values (highlight, fade, lamp lift, spare). */
const ROW = PARTS * 4 + 1

const PARTS_VERTEX = `
uniform sampler2D uParts;
attribute float part;
mat4 partMatrix() {
	int x = int(part + 0.5) * 4;
	int y = gl_InstanceID;
	return mat4(texelFetch(uParts, ivec2(x, y), 0), texelFetch(uParts, ivec2(x + 1, y), 0), texelFetch(uParts, ivec2(x + 2, y), 0), texelFetch(uParts, ivec2(x + 3, y), 0));
}
vec4 ownValues() { return texelFetch(uParts, ivec2(${ROW - 1}, gl_InstanceID), 0); }
`
const GRADE = `
uniform float uGrade;
uniform vec4 uNight;
varying vec4 vOwn;
float nightLeft() { return uNight.a * (1.0 - ${LAMP_LIFT.toFixed(2)} * vOwn.z); }
vec3 graded(vec3 c) {
	float y = dot(c, vec3(0.2126, 0.7152, 0.0722));
	vec3 g = mix(vec3(y), c, ${GRADE_SATURATION}) * vec3(${GRADE_PAPER.map((v) => v.toFixed(4)).join(', ')});
	g = ${GRADE_FLOOR} + ${(1 - GRADE_FLOOR).toFixed(2)} * g;
	float v = max(g.r, max(g.g, g.b));
	float bent = min(v, ${GRADE_KNEE}) + ${(GRADE_CEILING - GRADE_KNEE).toFixed(2)} * (1.0 - exp(-max(v - ${GRADE_KNEE}, 0.0) / ${(GRADE_CEILING - GRADE_KNEE).toFixed(2)}));
	return g * bent / max(v, 1e-4);
}
vec3 inScene(vec3 c) {
	vec3 s = mix(mix(c, graded(c), uGrade), uNight.rgb, nightLeft());
	return mix(s, vec3(1.0, 0.97, 0.86), 0.22 * vOwn.x);
}`
const FADE = `
float bayer4(vec2 p) {
	ivec2 q = ivec2(mod(p, 4.0));
	int i = q.x + q.y * 4;
	int m[16] = int[16](0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5);
	return (float(m[i]) + 0.5) / 16.0;
}`
const FADE_DISCARD = 'if (vOwn.y > 0.0 && bayer4(gl_FragCoord.xy) < vOwn.y) discard;'

const OUTLINE_VERTEX = `${PARTS_VERTEX}
attribute vec3 outlineNormal;
uniform float uWidth;
varying vec3 vPaint;
varying vec4 vOwn;
void main() {
	vPaint = color;
	vOwn = ownValues();
	mat4 m = modelMatrix * instanceMatrix * partMatrix();
	vec4 w = m * vec4(position, 1.0);
	vec3 n = mat3(m) * outlineNormal;
	float l = length(n);
	if (l > 1e-12) w.xyz += n / l * length(outlineNormal) * uWidth;
	gl_Position = projectionMatrix * viewMatrix * w;
}`
const OUTLINE_FRAGMENT = `${GRADE}${FADE}
uniform vec3 uColour;
uniform vec3 uLit;
uniform float uLine;
varying vec3 vPaint;
void main() {
	${FADE_DISCARD}
	vec3 fill = graded(pow(vPaint * uLit, vec3(1.0 / 2.2)));
	vec3 line = mix(fill, mix(fill * ${OUTLINE_DARKEN}, vec3(${GROUND_INK.map((v) => v.toFixed(4)).join(', ')}), 0.5), ${INK_STRENGTH});
	gl_FragColor = vec4(mix(mix(uColour, line, uLine), uNight.rgb, nightLeft()), 1.0);
}`

const ZERO = new THREE.Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
const I4 = new THREE.Matrix4()
/** Model frame (x forward, y up, z right) to body-on-the-map (x east, y north, z up) facing north. */
const AXES = new THREE.Matrix4().set(0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1)

export function createFleet(gl) {
	const renderer = new THREE.WebGLRenderer({ canvas: gl.canvas, context: gl, antialias: true })
	renderer.autoClear = false
	renderer.setPixelRatio(1)
	renderer.outputColorSpace = THREE.SRGBColorSpace
	renderer.sortObjects = false
	const scene = new THREE.Scene()
	const camera = new THREE.Camera()
	camera.matrixAutoUpdate = false
	camera.matrixWorldAutoUpdate = false
	const sun = new THREE.DirectionalLight(0xffffff, 1.9)
	const ambient = new THREE.AmbientLight(0xffffff, 1.05)
	scene.add(sun, sun.target, ambient)

	const tones = new THREE.DataTexture(new Uint8Array(TONES[0]), 3, 1, THREE.RedFormat)
	tones.minFilter = tones.magFilter = THREE.NearestFilter
	tones.needsUpdate = true
	const grade = { value: GRADE_DAY }
	const nightTint = { value: new THREE.Vector4(...NIGHT_TINT, 0) }
	const shadeLight = { value: new THREE.Color() }
	const ink = { value: new THREE.Color(INK) }
	const line = { value: OUTLINE_LOOK }
	const width = { value: 1e-6 }

	const partsToon = (parts, map) => {
		const m = new THREE.MeshToonMaterial({ vertexColors: true, gradientMap: tones, ...(map && { map }) })
		m.onBeforeCompile = (shader) => {
			Object.assign(shader.uniforms, { uParts: parts, uGrade: grade, uNight: nightTint })
			shader.vertexShader = `${PARTS_VERTEX}\nvarying float vMapped;\nvarying vec4 vOwn;\n${shader.vertexShader}`
				.replace('#include <beginnormal_vertex>', 'mat4 partM = partMatrix();\nvMapped = part < 0.5 ? 1.0 : 0.0;\nvOwn = ownValues();\n#include <beginnormal_vertex>\nobjectNormal = mat3(partM) * objectNormal;')
				.replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = (partM * vec4(transformed, 1.0)).xyz;')
			shader.fragmentShader = `varying float vMapped;\n${GRADE}\n${FADE}\n${shader.fragmentShader}`
				.replace('#include <map_fragment>', 'if (vMapped > 0.5) {\n#include <map_fragment>\n}')
				.replace('void main() {', `void main() {\n${FADE_DISCARD}`)
				.replace('#include <colorspace_fragment>', '#include <colorspace_fragment>\ngl_FragColor.rgb = inScene(gl_FragColor.rgb);')
		}
		m.customProgramCacheKey = () => 'fleet-parts'
		return m
	}
	const partsOutline = (parts) => new THREE.ShaderMaterial({
		vertexShader: OUTLINE_VERTEX, fragmentShader: OUTLINE_FRAGMENT, side: THREE.BackSide, vertexColors: true,
		uniforms: { uParts: parts, uWidth: width, uColour: ink, uGrade: grade, uNight: nightTint, uLit: shadeLight, uLine: line },
	})

	/** kind key -> { ready, mesh, edge, parts, data, cap, shape, panels, crews, lights } */
	const kinds = new Map()
	const queue = []

	function hinged(p) {
		const [h, h2] = p.hinge
		const axis = h2.clone().sub(h).normalize()
		const probe = new THREE.Vector3(p.kind === 'slat' ? 1 : -1, 0, 0)
		const dy = probe.clone().applyAxisAngle(axis, 0.2).y - probe.y
		const up = p.kind === 'spoiler'
		return { kind: p.kind, h, axis, sign: dy > 0 === up ? 1 : -1, slide: new THREE.Vector3(-p.slide, 0, 0) }
	}

	/** A road or apron vehicle (ground3d.js): one packed model, drawn whole. */
	function buildVehicle(k, name) {
		k.geometry = assemble([[vehicleShape(name), PART.fuselage]])
		k.parts = { value: null }
		k.fill = partsToon(k.parts)
		k.edgeMat = partsOutline(k.parts)
		k.vehicle = name
		k.cap = 0
		fit(k, 8)
		k.ready = true
	}

	function build(k, type, paint, veh) {
		if (veh) return buildVehicle(k, veh)
		const a = buildAircraft(type, undefined, paint)
		const crews = buildService(a.shape)
		const blades = a.props.map((p) => propeller(p.r, p.n).blades.translate(p.x, p.z, -p.y))
		const geometry = assemble([
			[a.fuselage, PART.fuselage],
			[a.fin, PART.fuselage],
			[a.body, PART.body],
			[a.gear, PART.gear],
			[a.noseGear, PART.nose],
			[a.reverser, PART.reverser],
			...a.panels.slice(0, PANELS).map((p, i) => [p.g, PART.panel + i, p.colour]),
			...blades.map((g) => [g, PART.blades]),
			[buildTug(), PART.tug],
			...SERVICE.map((name, v) => [crews[name]?.g, PART.crew + v]),
			...TWO_STATE.map((name, v) => [crews[name]?.moving, PART.moving + v]),
		])
		const tex = a.livery
		tex.anisotropy = renderer.capabilities.getMaxAnisotropy()
		k.parts = { value: null }
		k.fill = partsToon(k.parts, tex)
		k.edgeMat = partsOutline(k.parts)
		k.geometry = geometry
		k.shape = a.shape
		k.props = a.props
		k.lights = a.lights.map((l) => ({ kind: l.kind, at: new THREE.Vector3(l.at[0], l.at[2], -l.at[1]) }))
		k.panels = a.panels.slice(0, PANELS).map(hinged)
		k.crews = SERVICE.map((name) => crews[name] && { name, at: crews[name].at, move: crews[name].move, beacon: crews[name].beacon })
		k.cap = 0
		fit(k, 4)
		k.ready = true
	}

	/** Room for n instances: a new part texture and new meshes when it grows. */
	function fit(k, n) {
		if (n <= k.cap) return
		const cap = Math.max(4, 2 ** Math.ceil(Math.log2(n)))
		if (k.mesh) { scene.remove(k.mesh, k.edge); k.mesh.dispose(); k.edge.dispose(); k.parts.value.dispose() }
		k.data = new Float32Array(ROW * 4 * cap)
		const t = new THREE.DataTexture(k.data, ROW, cap, THREE.RGBAFormat, THREE.FloatType)
		t.minFilter = t.magFilter = THREE.NearestFilter
		t.needsUpdate = true
		k.parts.value = t
		k.mesh = new THREE.InstancedMesh(k.geometry, k.fill, cap)
		k.edge = new THREE.InstancedMesh(k.geometry, k.edgeMat, cap)
		k.edge.instanceMatrix = k.mesh.instanceMatrix
		for (const m of [k.mesh, k.edge]) { m.frustumCulled = false; m.matrixAutoUpdate = false; m.count = 0 }
		k.edge.renderOrder = 1
		scene.add(k.edge, k.mesh)
		k.cap = cap
	}

	const root = new THREE.Matrix4()
	const tmp = new THREE.Matrix4()
	const tmp2 = new THREE.Matrix4()
	const q = new THREE.Quaternion()
	const v3 = new THREE.Vector3()

	/** Writes matrix m as part `part` of instance i. */
	const put = (k, i, part, m) => k.data.set(m.elements, (i * ROW + part * 4) * 4)

	/** The part matrices of one aircraft: gear, nose steering, reversers, panels, tug and turnaround vehicles. */
	function pose(k, i, it) {
		if (k.vehicle) {
			put(k, i, PART.fuselage, I4)
			k.data.set([it.hl ?? 0, it.fade ?? 0, it.lit ?? 0, 0], (i * ROW + ROW - 1) * 4)
			return
		}
		const s = k.shape
		put(k, i, PART.fuselage, I4)
		put(k, i, PART.body, I4)
		put(k, i, PART.blades, I4)
		// Gear: folded up into the belly as `gear` goes from 1 (down) to 0 (up).
		const g = it.gear ?? 1
		if (g < 0.03) { put(k, i, PART.gear, ZERO); put(k, i, PART.nose, ZERO) }
		else {
			const belly = s.zc - (s.Rz ?? s.R) * 0.75
			tmp.makeTranslation(0, belly * (1 - g), 0).multiply(tmp2.makeScale(1, g, 1))
			put(k, i, PART.gear, tmp)
			const steer = (it.steer ?? 0) * D
			tmp2.makeTranslation(s.noseX, 0, 0).multiply(new THREE.Matrix4().makeRotationY(steer)).multiply(new THREE.Matrix4().makeTranslation(-s.noseX, 0, 0))
			put(k, i, PART.nose, tmp.clone().multiply(tmp2))
		}
		put(k, i, PART.reverser, it.reverser ? I4 : ZERO)
		k.panels.forEach((p, j) => {
			const out = p.kind === 'spoiler' ? it.spoilers ?? 0 : p.kind === 'slat' ? Math.min(1, (it.flaps ?? 0) * 2.5) : it.flaps ?? 0
			if (out < 0.01) { put(k, i, PART.panel + j, ZERO); return }
			const ang = (p.kind === 'spoiler' ? 50 : p.kind === 'slat' ? 18 : 32) * D * out * p.sign
			tmp.makeTranslation(p.slide.x * out, 0, 0)
				.multiply(tmp2.makeTranslation(p.h.x, p.h.y, p.h.z))
				.multiply(new THREE.Matrix4().makeRotationAxis(p.axis, ang))
				.multiply(new THREE.Matrix4().makeTranslation(-p.h.x, -p.h.y, -p.h.z))
			put(k, i, PART.panel + j, tmp)
		})
		for (let j = k.panels.length; j < PANELS; j++) put(k, i, PART.panel + j, ZERO)
		// The pushback tug: ahead of the nose wheel, its towbar on it.
		put(k, i, PART.tug, it.tug ? tmp.makeTranslation(s.noseX, 0, 0) : ZERO)
		// Turnaround vehicles: it.crew[v] is 0 (away) to 1 (at work); between, it drives in along its own heading.
		SERVICE.forEach((name, v) => {
			const c = k.crews[v]
			const on = (it.crew && it.crew[v]) || 0
			const two = TWO_STATE.indexOf(name)
			if (!c || on <= 0.001) { put(k, i, PART.crew + v, ZERO); if (two >= 0) put(k, i, PART.moving + two, ZERO); return }
			const drive = Math.min(1, on * 1.6) // drives in over the first part, then works
			const back = (1 - drive) ** 2 * 30
			const ang = c.at[2] ?? 0
			tmp.makeTranslation(c.at[0] + s.noseX, 0, c.at[1]).multiply(tmp2.makeRotationY(ang)).multiply(new THREE.Matrix4().makeTranslation(-back, 0, 0))
			put(k, i, PART.crew + v, tmp)
			if (two >= 0) {
				const work = Math.max(0, (on - 0.62) / 0.38)
				c.move ? put(k, i, PART.moving + two, tmp.clone().multiply(c.move(work, new THREE.Matrix4()))) : put(k, i, PART.moving + two, tmp)
			}
		})
		k.data.set([it.hl ?? 0, it.fade ?? 0, it.lit ?? 0, 0], (i * ROW + ROW - 1) * 4)
	}

	/**
	 * Draws `items` ([{ key, type, paint, lon, lat, z, track, pitch, roll, k, hl, lit, gear, steer, flaps, spoilers,
	 * reverser, tug, crew }]) with deck's `viewport`; env: { night 0..1, toSun [e, n, u] }.
	 */
	function draw(viewport, items, env = {}) {
		const t0 = performance.now()
		// The camera: deck's own projection times its view without the centre, so offsets from the centre go straight in.
		const P = new THREE.Matrix4().fromArray(viewport.projectionMatrix).multiply(new THREE.Matrix4().fromArray(viewport.viewMatrixUncentered))
		camera.projectionMatrix.copy(P)
		camera.projectionMatrixInverse.copy(P).invert()
		const upm = viewport.distanceScales.unitsPerMeter
		const c0 = viewport.center
		const pxPerUnit = viewport.scale

		// Light and grade
		const night = env.night ?? 0
		const g = GRADE_DAY + (GRADE_NIGHT - GRADE_DAY) * night
		if (g !== grade.value) {
			grade.value = g
			tones.image.data.set(TONES[0].map((a, i) => Math.round(a + (TONES[1][i] - a) * g)))
			tones.needsUpdate = true
		}
		const ts = env.toSun || [0.4, 0.6, 1]
		sun.position.set(ts[0], ts[1], ts[2])
		sun.updateMatrixWorld(); sun.target.updateMatrixWorld()
		nightTint.value.w = night > 0.05 ? NIGHT_STRENGTH * night * g : 0
		sun.color.set('#fff6e8')
		shadeLight.value.copy(ambient.color).multiplyScalar(ambient.intensity / Math.PI).add(v3.set(1, 1, 1).multiplyScalar(((sun.intensity / Math.PI) * tones.image.data[0]) / 255))
		width.value = OUTLINE_PX / pxPerUnit

		// Group by kind; build new kinds within a few milliseconds a frame.
		const by = new Map()
		for (const it of items) {
			let k = kinds.get(it.key)
			if (!k) { k = { ready: false, last: 0 }; kinds.set(it.key, k); queue.push([k, it.type, it.paint, it.veh]) }
			k.last = t0
			if (!k.ready) continue
			if (!by.has(k)) by.set(k, [])
			by.get(k).push(it)
		}
		while (queue.length && (performance.now() - t0 < 8 || !by.size)) {
			const [k, type, paint, veh] = queue.shift()
			try { build(k, type, paint, veh) } catch (e) { console.warn('fleet3d: build failed', type, e); k.failed = true }
			if (performance.now() - t0 > 8) break
		}
		for (const [, k] of kinds) if (k.ready && !by.has(k)) { k.mesh.count = k.edge.count = 0 }

		for (const [k, list] of by) {
			fit(k, list.length)
			list.forEach((it, i) => {
				const p = viewport.projectPosition([it.lon, it.lat, it.z])
				const sc = upm[0] * (it.k || 1)
				root.makeTranslation(p[0] - c0[0], p[1] - c0[1], p[2] - (c0[2] || 0))
				root.multiply(tmp.makeRotationZ(-(it.track || 0) * D)).multiply(AXES)
				root.multiply(tmp.makeRotationZ((it.pitch || 0) * D)).multiply(tmp2.makeRotationX((it.roll || 0) * D))
				root.multiply(tmp.makeScale(sc, sc, sc))
				k.mesh.setMatrixAt(i, root)
				pose(k, i, it)
			})
			k.mesh.count = k.edge.count = list.length
			k.mesh.instanceMatrix.needsUpdate = true
			k.parts.value.needsUpdate = true
		}

		renderer.resetState()
		const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight
		renderer.setViewport(0, 0, w, h)
		renderer.render(scene, camera)
		renderer.resetState()
		// resetState leaves GL at its defaults (blending off, depth LESS), but deck set its own once at start-up and
		// its state cache still believes them, so translucent layers would draw unblended on every later frame
		gl.enable(gl.BLEND)
		gl.blendEquation(gl.FUNC_ADD)
		gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
		gl.enable(gl.DEPTH_TEST)
		gl.depthFunc(gl.LEQUAL)
		gl.enable(gl.POLYGON_OFFSET_FILL)
		// Kinds unseen for five minutes are dropped.
		for (const [key, k] of kinds) if (k.ready && t0 - k.last > 300000) { scene.remove(k.mesh, k.edge); k.mesh.dispose(); k.edge.dispose(); k.parts.value.dispose(); k.geometry.dispose(); kinds.delete(key) }
		return { kinds: kinds.size, pending: queue.length, ms: performance.now() - t0 }
	}

	/** A kind's shape (L, S, noseX, ...) once built, for the page's picking and lights. */
	const shapeFor = (key) => kinds.get(key)?.shape
	const kindInfo = (key) => kinds.get(key)
	return { draw, shapeFor, kindInfo, renderer }
}

window.Fleet3D = { createFleet, kindOf, PART }
window.dispatchEvent(new Event('fleet3d-ready'))
