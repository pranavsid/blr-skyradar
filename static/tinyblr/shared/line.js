// The line an aircraft is drawn along, and where it is on it at any moment. Used by the server, which lays the
// line, and by the page, which draws from it, so that both mean exactly the same curve.
//
// A line is points [t, x, y, z, vx, vy, vz, heading?]: a time, a place in metres, and the velocity there in m/s.
// Between two points the aircraft follows the one cubic that leaves the first and reaches the second with the
// velocities given. Each stretch depends on its own two ends only, so a line can be cut at any moment, with the
// place and velocity it has there, and everything before the cut stays exactly as it was.

const wrap = (d) => ((((d % 360) + 540) % 360) - 180)

/**
 * Where the line is at time `t`: { p: [x, y, z], vel: [vx, vy, vz], v: speed over the ground, dir: unit vector of
 * travel (absent when standing), h: the heading the line states there, if it states one }. Held at its ends.
 * `perSecond` is how many of the line's time units make a second (1000 on the server, 1 on the page).
 */
export function at(path, t, perSecond = 1000) {
	const n = path.length
	const hold = (q) => ({ p: [q[1], q[2], q[3]], vel: [0, 0, 0], v: 0, h: q[7] ?? undefined })
	if (t < path[0][0] || n === 1) return hold(path[0])
	if (t > path[n - 1][0]) return hold(path[n - 1])
	let lo = 0
	let hi = n - 1
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1
		if (path[mid][0] <= t) lo = mid
		else hi = mid
	}
	const a = path[lo]
	const b = path[hi]
	const T = (b[0] - a[0]) / perSecond
	const s = (t - a[0]) / (b[0] - a[0])
	const s2 = s * s
	const s3 = s2 * s
	const p = [0, 0, 0]
	const vel = [0, 0, 0]
	for (let i = 0; i < 3; i++) {
		const pa = a[i + 1]
		const pb = b[i + 1]
		const ma = (a[i + 4] ?? 0) * T
		const mb = (b[i + 4] ?? 0) * T
		p[i] = (2 * s3 - 3 * s2 + 1) * pa + (s3 - 2 * s2 + s) * ma + (-2 * s3 + 3 * s2) * pb + (s3 - s2) * mb
		vel[i] = ((6 * s2 - 6 * s) * pa + (3 * s2 - 4 * s + 1) * ma + (-6 * s2 + 6 * s) * pb + (3 * s2 - 2 * s) * mb) / T
	}
	if (p[2] < 0) p[2] = 0
	const v = Math.hypot(vel[0], vel[1])
	const out = { p, vel, v }
	if (v > 0.3) out.dir = [vel[0] / v, vel[1] / v]
	const ha = a[7] ?? undefined
	const hb = b[7] ?? undefined
	// A heading stated at both ends is swung from one to the other, starting and ending gently, as a tug does it.
	if (ha !== undefined && hb !== undefined) out.h = ha + wrap(hb - ha) * (s2 * (3 - 2 * s))
	else if (Math.hypot(b[1] - a[1], b[2] - a[2]) < 1) out.h = hb ?? ha
	return out
}
