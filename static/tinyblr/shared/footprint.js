// The ground an aircraft covers, for keeping aircraft apart: on stands (the server, src/world.mjs) and while taxiing
// (the page, public/separation.js).
import { size } from './types.js'
import { unit } from './geo.js'

/**
 * The ground an aircraft covers, roughly: its fuselage and its wing as two rectangles, from where its nose wheel is
 * (`p`, metres) and the way it faces (`hdg`, degrees). Each is { o: middle, f: forward, r: right, a: half length,
 * b: half width }. Its length, span and how far its nose is ahead of its nose wheel as `size()` has them; the wing's
 * middle 30% of the length behind the nose wheel (the A320's and 737's proportion).
 */
export function footprint(p, hdg, type, cat) {
	const { span, length: len, noseGear } = size(type, cat)
	const f = unit(hdg)
	const r = [f[1], -f[0]]
	const at = (c) => [p[0] + f[0] * c, p[1] + f[1] * c]
	return [
		{ o: at(noseGear - len / 2), f, r, a: len / 2, b: Math.max(1.5, len * 0.055) },
		{ o: at(-len * 0.3), f, r, a: Math.max(1.5, len * 0.1), b: span / 2 },
	]
}
/** Whether two footprints overlap by more than `slack` metres (a separating-axis test of each pair of rectangles). */
export function overlap(A, B, slack = 1) {
	const dot = (u, v) => u[0] * v[0] + u[1] * v[1]
	const reach = (q, ax) => Math.abs(q.a * dot(q.f, ax)) + Math.abs(q.b * dot(q.r, ax))
	return A.some((a) => B.some((b) => [a.f, a.r, b.f, b.r].every((ax) => reach(a, ax) + reach(b, ax) - Math.abs(dot([b.o[0] - a.o[0], b.o[1] - a.o[1]], ax)) > slack)))
}
