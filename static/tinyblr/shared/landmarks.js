// Landmarks the map's data does not shape, authored by hand (HANDOFF §4.3). Each shape was worked out by looking at
// freely licensed photographs on Wikimedia Commons (not traced, and not used as image-model input); positions and
// heights are from OpenStreetMap.
import { toXY } from './geo.js'

/**
 * The Statue of Prosperity (Nadaprabhu Kempegowda), bronze, 33 m to the top of the raised sword with its pedestal
 * (OSM node 10162630425). Its facing is not in the data: it is turned to face the map's viewer.
 */
export const STATUE = { name: 'Statue of Prosperity', at: toXY(13.1992131, 77.6822729), h: 33, faces: 352 }

/** The air traffic control tower's name in the map (OSM way 313650893, 65 m to the top of its mast). */
export const ATC_TOWER = 'Bangalore Air Traffic Control Tower'

/** Terminal 2, "the terminal in a garden": its name in the map. */
export const T2 = 'Terminal 2'

/** Adds the landmarks that have no building in the map: the statue, as a small footprint for shadows and clearance. */
export function addLandmarks(airport) {
	if (airport.buildings.some((b) => b.kind === 'statue')) return airport
	const [x, y] = STATUE.at
	const s = 3.5
	airport.buildings.push({ kind: 'statue', name: STATUE.name, h: STATUE.h, poly: [[x - s, y - s], [x + s, y - s], [x + s, y + s], [x - s, y + s]] })
	return airport
}

/** The fire station's name in the map, and its tenders: how many, how far apart (m), how far out from its wall their middles are (m). */
export const FIRE_STATION = /Rescue and Fire/i
export const FIRE_TENDERS = { count: 2, apart: 14, out: 12 }
/** The map's opening view looks this way up the screen (degrees from north; view.js), and the tenders stand turned this far from it (degrees). */
const VIEW_UP = 172
const TENDER_TURN = 35

/**
 * Where the fire tenders stand: before the fire station's long wall that faces the nearer runway, each turned
 * TENDER_TURN from the line of the opening view, nose towards the viewer and away from the wall, so that the cab and
 * one side with its wheels show. Returns { spots: [{ at: [x, y], f: [x, y] the way it points }], pad: the concrete
 * they stand on, a ring of four corners } in map metres, or undefined where the map has no such building.
 */
export function fireStand(airport) {
	const station = (airport.buildings ?? []).find((b) => FIRE_STATION.test(b.name ?? ''))
	if (!station) return undefined
	const ring = station.poly
	const n = ring.length - 1
	const mid = ring.slice(0, -1).reduce((a, p) => [a[0] + p[0] / n, a[1] + p[1] / n], [0, 0])
	const far = (a) => Math.hypot(a[0] - mid[0], a[1] - mid[1])
	const runway = (airport.runways ?? []).map((r) => r.line[r.line.length >> 1]).sort((a, b) => far(a) - far(b))[0] ?? [mid[0], mid[1] + 1]
	// Its walls, longest first; of the two long ones, the one on the runway's side.
	const walls = ring.slice(0, -1).map((a, i) => ({ a, b: ring[i + 1], len: Math.hypot(ring[i + 1][0] - a[0], ring[i + 1][1] - a[1]) })).sort((x, y) => y.len - x.len)
	const facing = (w) => ((w.a[0] + w.b[0]) / 2 - mid[0]) * (runway[0] - mid[0]) + ((w.a[1] + w.b[1]) / 2 - mid[1]) * (runway[1] - mid[1])
	const wall = walls.slice(0, 2).sort((x, y) => facing(y) - facing(x))[0]
	const along = [(wall.b[0] - wall.a[0]) / wall.len, (wall.b[1] - wall.a[1]) / wall.len]
	const centre = [(wall.a[0] + wall.b[0]) / 2, (wall.a[1] + wall.b[1]) / 2]
	let out = [-along[1], along[0]]
	if (out[0] * (centre[0] - mid[0]) + out[1] * (centre[1] - mid[1]) < 0) out = [-out[0], -out[1]]
	// Towards the viewer is down the screen; of the two turns from it, the one that points more away from the wall.
	const D = Math.PI / 180
	const f = [1, -1].map((side) => [-Math.sin((VIEW_UP + side * TENDER_TURN) * D), -Math.cos((VIEW_UP + side * TENDER_TURN) * D)]).sort((a, b) => b[0] * out[0] + b[1] * out[1] - (a[0] * out[0] + a[1] * out[1]))[0]
	const at = (side, o) => [centre[0] + along[0] * side + out[0] * o, centre[1] + along[1] * side + out[1] * o]
	const half = ((FIRE_TENDERS.count - 1) / 2) * FIRE_TENDERS.apart
	return {
		spots: Array.from({ length: FIRE_TENDERS.count }, (_, k) => ({ at: at(k * FIRE_TENDERS.apart - half, FIRE_TENDERS.out), f })),
		pad: [at(-half - 10, 1), at(half + 10, 1), at(half + 10, FIRE_TENDERS.out + 10), at(-half - 10, FIRE_TENDERS.out + 10)],
	}
}
