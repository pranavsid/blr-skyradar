/** Version 3 keeps parking use and the mapped walls. Also keys the browser's cached map. */
export const MAP_VERSION = 3

// The model's yard furniture is illustrative. Leave the actual X-Plane vehicle
// starts and the diagonal runs to their nearest road nodes to service.js.
export const YARD = 840025691
export const YARD_LANES = [4, 43, 115, 149, 182]
export const YARD_BLOCKS = [[9, 38], [48, 110], [120, 144], [154, 177]]

// Local metres east and north from the yard's south-west corner. The slab
// follows the mapped footprint, even when a way's first point changes.
export function yardFrame(lot) {
	if (lot.osm !== YARD || lot.use !== 'ground-service') return
	const xs = lot.poly.map(([x]) => x)
	const ys = lot.poly.map(([, y]) => y)
	const x = Math.min(...xs), y = Math.min(...ys)
	const sx = (Math.max(...xs) - x) / 187, sy = (Math.max(...ys) - y) / 51
	if (Math.abs(sx - 1) > 0.05 || Math.abs(sy - 1) > 0.05) return
	return { x, y, sx, sy, at: (u, v) => [x + u * sx, y + v * sy] }
}

export function yardLamps(airport) {
	const yard = airport.parking?.map(yardFrame).find(Boolean)
	return yard ? [11, 46, 87, 119, 175].map((x) => yard.at(x, 48.5)) : []
}

// Keep clear of the diagonal routes from the middle bays to the apron.
export function yardEquipment(frame) {
	const list = []
	const put = (kind, x, y, angle = 0) => list.push({ kind, pos: frame.at(x, y), angle })
	for (const y of [31, 37, 43]) put('fuel_dispenser', 20, y)
	for (const x of [95, 101, 107]) put('gpu', x, 42)
	for (const x of [98, 102, 106]) put('container_dolly', x, 34)
	for (const x of [32, 36, 52]) put('baggage_tractor', x, 5)
	for (const y of [7, 13, 19]) {
		put('belt_loader', 131, y)
		put('belt_loader_boom', 131, y)
	}
	for (const y of [32, 38]) {
		put('baggage_tractor', 140, y)
		for (let i = 1; i <= 4; i++) put('baggage_cart', 140 - i * 4.35, y)
	}
	for (let i = 0; i < 5; i++) put('container_dolly', 123 + 4 * i, 44)
	for (const y of [8, 15]) put('apron_bus', 166, y, Math.PI)
	for (const x of [159, 165, 171]) put('tug', x, 43, -Math.PI / 2)
	return list
}

// A decorative verge on the road side of T2. This is scenery, kept out of
// airport.barriers and the movement graph. The mapped L-shaped wall is separate.
export const VERGE = [[1348, -197], [1348, -116], [1325, -102], [1298, -102], [1014, -128], [993, -204], [934, -245], [837, -245], [815, -288], [570, -286], [500, -262], [340, -267]]

export const ROAD_WIDTH = { motorway: 16, trunk: 14, primary: 12, secondary: 10, tertiary: 9, unclassified: 7, residential: 6, service: 5 }

function distanceTo(x, y, { a, dx, dy, length2 }) {
	const u = x - a[0], v = y - a[1]
	const t = Math.max(0, Math.min(1, (u * dx + v * dy) / length2))
	return Math.hypot(u - dx * t, v - dy * t)
}

// Cut openings at roads, including the service routes from the scenery pack.
// A short step and extra margin keep both end posts outside the lane.
export function boundaryRuns(airport) {
	const paths = []
	function add(line, half) {
		for (let i = 1; i < line.length; i++) {
			const a = line[i - 1], b = line[i]
			const dx = b[0] - a[0], dy = b[1] - a[1]
			paths.push({ a, b, dx, dy, half, length2: dx * dx + dy * dy || 1 })
		}
	}
	for (const road of airport.roads ?? []) add(road.line, (ROAD_WIDTH[road.cls] ?? 6) / 2)
	for (const { a, b } of airport.service?.roads ?? []) add([a, b], 4)
	for (const track of airport.rail ?? []) add(track, 4)
	const runs = []
	const lines = [...(airport.barriers ?? [])]
	if (lines.some((b) => b.osm === 1389717032)) lines.push({ line: VERGE, kind: 'verge' })
	for (const { line, kind } of lines) {
		for (let i = 1; i < line.length; i++) {
			const [x, y] = line[i - 1], [u, v] = line[i]
			const len = Math.hypot(u - x, v - y)
			if (!len) continue
			const dx = (u - x) / len, dy = (v - y) / len
			const margin = kind === 'verge' ? 4 : 2
			const near = paths.filter(({ a, b, half }) =>
				Math.max(a[0], b[0]) + half + margin >= Math.min(x, u) && Math.min(a[0], b[0]) - half - margin <= Math.max(x, u) &&
				Math.max(a[1], b[1]) + half + margin >= Math.min(y, v) && Math.min(a[1], b[1]) - half - margin <= Math.max(y, v))
			const n = near.length ? Math.ceil(len / 1.5) : 1
			let start = 0
			for (let j = 0; j <= n; j++) {
				const d = len * j / n, mid = len * (j + 0.5) / n
				if (j < n && !near.some((road) => distanceTo(x + dx * mid, y + dy * mid, road) < road.half + margin)) continue
				if (d - start > 0.5) runs.push({ kind, x: x + dx * start, y: y + dy * start, dx, dy, len: d - start })
				start = len * (j + 1) / n
			}
		}
	}
	return runs
}
