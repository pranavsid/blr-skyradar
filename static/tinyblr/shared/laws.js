// The laws: what the page may never draw (docs/LAWS.md §2), with their limits in one place and the checks themselves,
// for the harness (tools/harness/laws.mjs) and, later, the page (§4.3). A law is checked on what is drawn: an
// aircraft's pose each frame, its nose wheel at (x, y), metres east and north of the field's middle, z up.
// If a real aircraft is found breaking a limit in the recordings, the limit changes here, with the reason; the check
// is not weakened.
import { size } from './types.js'
import { AIRFRAMES } from './airframes.js'
import { footprint, overlap } from './footprint.js'
import { unit, angDiff } from './geo.js'

const KMH = 1 / 3.6
export const LIMITS = {
	/**
	 * m: below this an aircraft is on the ground or skimming it, for where it may be (pavement, buildings) and how fast
	 * it may go (tools/harness/overlaps.mjs GROUND_M).
	 */
	groundM: 1,
	/**
	 * m: above this its wheels are off the ground, for whether a phase of flight fits (law 4): a line holds an aircraft
	 * on the ground at exactly 0 (public/shared/line.js), and one lifting off is flying from the moment it leaves it.
	 */
	wheelsOffM: 0.05,
	/** m/s, 10 km/h: a tug pushes back at walking pace; airline and handling procedures cap it at about 5 to 10 km/h. */
	pushback: 10 * KMH,
	/** m/s, 60 km/h (about 32 kt): the usual company limit for taxiing on a straight taxiway is 30 kt; less in turns. */
	taxi: 60 * KMH,
	/** m/s, 90 km/h (about 49 kt): taxiing along a runway, to an exit or the far end, goes faster than on a taxiway. */
	taxiRunway: 90 * KMH,
	/** m/s: a parked aircraft drawn moving faster than this is moving (a pose settling by a few centimetres is not). */
	parkedStill: 0.2,
	/** m: "pushed back" only this near a stand (docs/LAWS.md law 4). */
	pushbackNearStand: 150,
	/** m: two aircraft this near on a runway, either faster than `runwayPairSpeed`, cannot both be real there (law 5). */
	runwayPair: 150,
	/** m/s, 60 km/h: below this both are taxiing, as to and from a runway's end one behind the other. */
	runwayPairSpeed: 60 * KMH,
	/** m/s: an airliner climbs at 10 to 20 m/s and comes down at 4 to 8; 30 (about 5,900 ft a minute) is beyond both. */
	climb: 30,
	/** °/s: a rate-one turn is 3 °/s; near the field, banked 25 to 30° at 140 to 180 kt, about 4 to 5. */
	turn: 6,
	/** m: turns are checked above this height; lower, a landing's or a take-off's line is too short to measure one. */
	turnAboveM: 300,
	/** m/s: rolling backwards, but for a pushback, is drawn moving back faster than this (tools/replay.mjs: 0.03 m a frame). */
	backwards: 0.9,
	/** A pivot on the spot: turning faster than this (°/s) while slower than `pivotSpeed` (m/s) (tools/replay.mjs). */
	pivotTurn: 15,
	pivotSpeed: 1.5,
	/**
	 * m beyond a mapped edge still counted as pavement: OpenStreetMap draws taxiways as centre lines with a width, and
	 * has no fillets where they meet, where real wheels cut the corner on paved ground.
	 */
	pavementSlack: 3,
	/** m: a stand is paved this far round its stop mark (stands set apart from an apron, such as X-Plane's). */
	standM: 40,
}

/** The ADS-B phases (public/shared/cards.js PHASE_SENTENCES) by what they must agree with (law 4). */
export const TAXIING = new Set(['taxi-in', 'taxi-out', 'holding'])
export const ON_RUNWAY = new Set(['landing', 'lined up', 'take-off'])
export const ABOVE_GROUND = new Set(['climb', 'approach', 'final'])

const CELL = 100
/** The cells (keys) of a grid of CELL m squares that a box [x0, y0, x1, y1] covers. */
function cellsOf(box) {
	const out = []
	for (let cx = Math.floor(box[0] / CELL); cx <= Math.floor(box[2] / CELL); cx++) for (let cy = Math.floor(box[1] / CELL); cy <= Math.floor(box[3] / CELL); cy++) out.push(cx * 100_000 + cy)
	return out
}
const keyOf = (p) => Math.floor(p[0] / CELL) * 100_000 + Math.floor(p[1] / CELL)
const boxOf = (pts, pad = 0) => pts.reduce((b, q) => [Math.min(b[0], q[0] - pad), Math.min(b[1], q[1] - pad), Math.max(b[2], q[0] + pad), Math.max(b[3], q[1] + pad)], [Infinity, Infinity, -Infinity, -Infinity])
/** Distance (m) from p to the segment a-b. */
function toSegment(p, a, b) {
	const d = [b[0] - a[0], b[1] - a[1]]
	const l2 = d[0] * d[0] + d[1] * d[1]
	const s = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / l2)) : 0
	return Math.hypot(p[0] - a[0] - d[0] * s, p[1] - a[1] - d[1] * s)
}
/** Whether p is inside polygon `poly` (even-odd). */
export function inside(p, poly) {
	let c = false
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [a, b] = [poly[i], poly[j]]
		if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c
	}
	return c
}
const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
const crosses = (a, b, c, d) => cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0
/** Whether two polygons (lists of points) meet: one's corner in the other, or edges crossing. */
export function meet(P, Q) {
	if (P.some((p) => inside(p, Q)) || Q.some((q) => inside(q, P))) return true
	for (let i = 0; i < P.length; i++) for (let j = 0; j < Q.length; j++) if (crosses(P[i], P[(i + 1) % P.length], Q[j], Q[(j + 1) % Q.length])) return true
	return false
}
/** A footprint rectangle's corners ({ o, f, r, a, b }). */
export const cornersOf = (q) => [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([sa, sb]) => [q.o[0] + q.f[0] * q.a * sa + q.r[0] * q.b * sb, q.o[1] + q.f[1] * q.a * sa + q.r[1] * q.b * sb])

/**
 * A building mapped as a roof (OpenStreetMap building=roof: a canopy over a forecourt, a fuel station or a bus stop) is
 * drawn as a slab this thick (m) under its top, open beneath (aircraft3d.js buildBuildings). What is lower than its
 * underside passes under it.
 */
export const CANOPY_M = 1.2

/**
 * The map's pavement, runways, stands and buildings, indexed for the checks: { onPavement(p), onRunway(p),
 * nearStand(p) (m to the nearest stand), building(polys, top) (the first building any of the polygons meets, or
 * undefined; with `top`, the height of what the polygons outline (m), a canopy it fits under is left out) }.
 */
export function field(airport) {
	const pave = new Map() // cell -> [{ a, b, half } segments | { poly }]
	const runway = new Map()
	const build = new Map()
	const put = (grid, box, thing) => {
		for (const k of cellsOf(box)) (grid.get(k) ?? grid.set(k, []).get(k)).push(thing)
	}
	const lines = (grid, line, half) => {
		for (let i = 1; i < line.length; i++) put(grid, boxOf([line[i - 1], line[i]], half), { a: line[i - 1], b: line[i], half })
	}
	const slack = LIMITS.pavementSlack
	for (const r of airport.runways ?? []) {
		lines(pave, r.line, r.width / 2 + slack)
		lines(runway, r.line, r.width / 2 + slack)
	}
	// Stopways carry no width: a runway's.
	const rw = airport.runways?.[0]?.width ?? 45
	for (const s of airport.stopways ?? []) lines(pave, s.line, rw / 2 + slack)
	for (const t of airport.taxiways ?? []) lines(pave, t.line, (t.width ?? 23) / 2 + slack)
	for (const a of airport.taxiPavements ?? []) put(pave, boxOf(a.poly), { poly: a.poly })
	for (const a of airport.aprons ?? []) put(pave, boxOf(a.poly, slack), { poly: a.poly })
	for (const s of airport.stands ?? []) put(pave, boxOf([s.pos], LIMITS.standM), { a: s.pos, b: s.pos, half: LIMITS.standM })
	for (const b of airport.buildings ?? []) put(build, boxOf(b.poly), { poly: b.poly, box: boxOf(b.poly), name: b.name ?? b.kind, under: b.kind === 'roof' ? b.h - CANOPY_M : 0 })
	const on = (grid, p) => (grid.get(keyOf(p)) ?? []).some((q) => (q.poly ? inside(p, q.poly) : toSegment(p, q.a, q.b) <= q.half))
	const stands = airport.stands ?? []
	return {
		onPavement: (p) => on(pave, p),
		onRunway: (p) => on(runway, p),
		nearStand: (p) => stands.reduce((m, s) => Math.min(m, Math.hypot(p[0] - s.pos[0], p[1] - s.pos[1])), Infinity),
		building(polys, top) {
			const box = boxOf(polys.flat())
			const seen = new Set()
			for (const k of cellsOf(box))
				for (const b of build.get(k) ?? []) {
					if (seen.has(b)) continue
					seen.add(b)
					if (b.box[0] > box[2] || b.box[2] < box[0] || b.box[1] > box[3] || b.box[3] < box[1]) continue
					if (top !== undefined && top <= b.under) continue
					if (polys.some((p) => meet(p, b.poly))) return b
				}
		},
	}
}

/** An aircraft's three wheels (nose, left main, right main) where it is drawn: from its nose wheel (x, y), facing hdg. */
export function wheels(it) {
	const s = size(it.type, it.cat)
	// Main gear apart: measured where airframes.js has it, else about 0.18 of the span (A320 7.6 of 35.8 m, 777 11 of 65).
	const track = AIRFRAMES[it.type]?.track ?? 0.18 * s.span
	const f = unit(it.hdg)
	const r = [f[1], -f[0]]
	const m = [it.x - f[0] * s.wheelbase, it.y - f[1] * s.wheelbase]
	return [[it.x, it.y], [m[0] - (r[0] * track) / 2, m[1] - (r[1] * track) / 2], [m[0] + (r[0] * track) / 2, m[1] + (r[1] * track) / 2]]
}

/**
 * The laws one aircraft breaks in a frame: `it` as drawn now ({ x, y, z, hdg, phase, type, cat, parked }), `was` as
 * drawn `dt` s before (undefined at its first frame), `f` from field(). Returns [{ law, why }], laws 1 to 4, 6 (rolling
 * backwards, pivots) and 8; laws 5 and 6's overlaps are between aircraft (pairs()).
 */
export function breaches(it, was, dt, f) {
	const out = []
	const L = LIMITS
	const ground = it.z < L.groundM
	const p = [it.x, it.y]
	const runway = f.onRunway(p)
	if (ground) {
		const off = wheels(it).filter((w) => !f.onPavement(w)).length
		if (off) out.push({ law: 1, why: `${off} of its wheels off pavement` })
		const hit = f.building(footprint(p, it.hdg, it.type, it.cat).map(cornersOf))
		if (hit) out.push({ law: 2, why: `in ${hit.name ?? 'a building'}` })
	}
	if (it.phase === 'pushback' && f.nearStand(p) > L.pushbackNearStand) out.push({ law: 4, why: 'pushed back far from any stand' })
	if (TAXIING.has(it.phase) && !f.onPavement(p)) out.push({ law: 4, why: `${it.phase} off pavement` })
	if (ON_RUNWAY.has(it.phase) && !runway) out.push({ law: 4, why: `${it.phase} off the runway` })
	if (ABOVE_GROUND.has(it.phase) && it.z < L.wheelsOffM) out.push({ law: 4, why: `${it.phase} on the ground` })
	if (!was || dt <= 0) return out
	const d = [it.x - was.x, it.y - was.y]
	const v = Math.hypot(d[0], d[1]) / dt
	const turn = Math.abs(angDiff(was.hdg, it.hdg)) / dt
	if (ground && was.z < L.groundM) {
		const limit = it.parked || it.phase === 'parked' ? L.parkedStill : it.phase === 'pushback' ? L.pushback : TAXIING.has(it.phase) || it.phase === 'on the ground' ? (runway ? L.taxiRunway : L.taxi) : Infinity
		if (v > limit) out.push({ law: 3, why: `${it.phase ?? 'drawn'} at ${Math.round(v * 3.6)} km/h` })
		const fw = unit(it.hdg)
		if (it.phase !== 'pushback' && (d[0] * fw[0] + d[1] * fw[1]) / dt < -L.backwards) out.push({ law: 6, kind: 'backwards', why: `rolling backwards at ${Math.round(v * 3.6)} km/h` })
		if (turn > L.pivotTurn && v < L.pivotSpeed) out.push({ law: 6, kind: 'pivot', why: `turning ${Math.round(turn)} °/s at ${v.toFixed(1)} m/s` })
	}
	// In the air, or coming down to the ground or leaving it in this frame: how fast its height changes.
	if (!ground || was.z >= L.groundM) {
		const vz = (it.z - was.z) / dt
		if (Math.abs(vz) > L.climb) out.push({ law: 8, why: `${vz > 0 ? 'climbing' : 'sinking'} ${Math.round(Math.abs(vz))} m/s` })
		if (it.z > L.turnAboveM && was.z > L.turnAboveM && turn > L.turn) out.push({ law: 8, why: `turning ${turn.toFixed(1)} °/s` })
	}
	return out
}

/**
 * Laws 5 and 6 between aircraft in one frame: `items` as drawn ({ id, hex, x, y, z, hdg, type, cat, parked }),
 * `speed(id)` m/s. Returns { duplicates: [hex], runway: [[idA, idB]], overlapping: [[idA, idB]] }: an address drawn as
 * two aircraft; two on a runway within LIMITS.runwayPair, either faster than LIMITS.runwayPairSpeed; two on the ground
 * whose footprints overlap (by more than 1 m, as tools/replay.mjs counts).
 */
export function pairs(items, f, speed) {
	const L = LIMITS
	const byHex = new Map()
	for (const it of items) if (it.hex) byHex.set(it.hex, (byHex.get(it.hex) ?? 0) + 1)
	const duplicates = [...byHex].filter(([, n]) => n > 1).map(([h]) => h)
	const ground = items.filter((it) => it.z < L.groundM)
	const onRw = ground.filter((it) => f.onRunway([it.x, it.y]))
	const runway = []
	for (let i = 0; i < onRw.length; i++)
		for (let j = i + 1; j < onRw.length; j++) {
			const [a, b] = [onRw[i], onRw[j]]
			if (Math.hypot(a.x - b.x, a.y - b.y) < L.runwayPair && Math.max(speed(a.id), speed(b.id)) > L.runwayPairSpeed) runway.push([a.id, b.id].sort())
		}
	const overlapping = []
	const fp = ground.map((it) => footprint([it.x, it.y], it.hdg, it.type, it.cat))
	for (let i = 0; i < ground.length; i++)
		for (let j = i + 1; j < ground.length; j++) {
			const [a, b] = [ground[i], ground[j]]
			if (Math.hypot(a.x - b.x, a.y - b.y) > 160 || !overlap(fp[i], fp[j])) continue
			overlapping.push([a.id, b.id].sort())
		}
	return { duplicates, runway, overlapping }
}
