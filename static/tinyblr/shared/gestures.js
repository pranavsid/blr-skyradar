// What fingers on the map mean, worked out from the browser's own list of the touches now down.
//
// The page hands over the whole list on every touch event (`set`), so there is no count of fingers to keep in step:
// a finger whose lift the browser never reported (it happens on phones: the system takes a swipe, a palm rests, a
// call comes in) is simply absent from the next list. (The map once counted pointer events instead; one lost lift
// left a finger "down" for good, and every later pinch was three fingers, which did nothing.)
//
// One finger slides the map and, lifted while moving, throws it. Two fingers slide it and zoom it as they spread;
// more than two count as the first two. A tap, a double tap (closer) and a two-finger tap (farther) are told from
// slides by how far the fingers went from where they came down, not by how much they trembled on the way. A second
// tap held down and slid zooms under one thumb. Nothing here touches the page: it is tried in test/gestures.mjs.
// Window pixels and milliseconds throughout.

/** A finger that ends within this far (px) of where it came down has tapped; one that goes farther has slid. */
export const TAP_SLOP_PX = 10
/** A second tap counts within this long (ms) of the first and within this far (px) of it. */
export const TAP_AGAIN_MS = 350
export const TAP_AGAIN_PX = 40
/** The one-thumb zoom: sliding this far (px) zooms e (2.7) times. Down is closer and up is farther, as in Google Maps. */
export const SLIDE_PX = 130
/** Two fingers down and up again within this long (ms), neither the gap between them nor their middle changed by more than this (px), are a two-finger tap. */
export const TWO_TAP_MS = 400
export const TWO_TAP_PX = 14
/** A finger lifted while moving faster than GLIDE_MIN (px/ms), its last move no longer ago than GLIDE_FRESH_MS, throws the map, never faster than GLIDE_MAX. */
export const GLIDE_MIN = 0.2
export const GLIDE_MAX = 4
export const GLIDE_FRESH_MS = 60
/** The throw's speed is the finger's over this long (ms) before it lifted. */
const TRAIL_MS = 100
/** Two fingers closer together than this (px) do not zoom (their gap is mostly noise), and no one event zooms by more than this. */
const PAIR_MIN_PX = 12
const ZOOM_STEP_MAX = 2.5

const far = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)

/**
 * A reader of fingers. `on` is what it tells, each optional:
 *   begin(): a finger has come down (stop whatever was moving the view by itself);
 *   pan(dx, dy): slide the map with the fingers by this much;
 *   zoom(x, y, k): zoom `k` times about window point (x, y);
 *   tap(x, y), doubleTap(x, y), twoFingerTap(x, y);
 *   thrown(vx, vy): the map let go while moving, at this speed (px/ms).
 * Returns { set(list, t, { lifted, cancelled }), down() }.
 */
export function gestures(on = {}) {
	/** The fingers down as last told: [{ id, x, y }]. */
	let pts = []
	/** One finger down: where it came down (x0, y0) and when (t0), where it was last, the farthest it has been from where it came down, whether it is a second tap (`again`) and zooming, whether it is what a pair left behind (`left`), and its last moments as [t, x, y] (`trail`). */
	let one
	/** Two fingers (or more) down: the ids of the two read, their gap `d` and middle `m` as last seen and as first seen (d0, m0), since when (t0), the farthest either has changed, and whether they could still be a two-finger tap (`clean`). */
	let two
	/** The last tap: when and where. */
	let tapped

	const same = (list) => list.length === pts.length && list.every((p) => pts.some((q) => q.id === p.id))
	/** The two fingers of `list` that are read: those with the ids `ids` while they are down, else the first two. */
	const pairOf = (list, ids = [two?.a, two?.b]) => {
		const a = list.find((p) => p.id === ids[0]) ?? list.find((p) => p.id !== ids[1]) ?? list[0]
		const b = list.find((p) => p.id === ids[1] && p.id !== a.id) ?? list.find((p) => p.id !== a.id)
		return [a, b]
	}
	const measure = (a, b) => ({ d: far(a, b), m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } })

	function endOne(t, where) {
		const o = one
		one = undefined
		if (!o) return
		const p = where ?? o
		const reach = Math.max(o.reach, Math.hypot(p.x - o.x0, p.y - o.y0))
		const wasTapped = tapped
		tapped = undefined
		if (o.left || o.zooming) return
		if (reach <= TAP_SLOP_PX) {
			if (o.again && wasTapped) on.doubleTap?.(p.x, p.y)
			else {
				on.tap?.(p.x, p.y)
				tapped = { t, x: p.x, y: p.y }
			}
			return
		}
		if (o.again) return
		// Lifted while still moving: thrown at the speed it had over its last moments.
		const [t0, x0, y0] = o.trail[0]
		const ms = t - t0
		if (ms <= 0 || t - o.trail.at(-1)[0] > GLIDE_FRESH_MS) return
		const v = [(p.x - x0) / ms, (p.y - y0) / ms]
		const speed = Math.hypot(v[0], v[1])
		if (speed <= GLIDE_MIN) return
		const k = Math.min(1, GLIDE_MAX / speed)
		on.thrown?.(v[0] * k, v[1] * k)
	}

	function endTwo(t) {
		const w = two
		two = undefined
		if (w && w.clean && w.reach <= TWO_TAP_PX && t - w.t0 <= TWO_TAP_MS) on.twoFingerTap?.(w.m.x, w.m.y)
	}

	/** Takes up the fingers of `list` afresh, with nothing moved: what they do next is measured from here. */
	function seat(list, t, added) {
		if (list.length === 1) {
			const p = list[0]
			// Left behind by a pair, or come down as another lifted: it slides the map on, and its lift is no tap.
			const left = !added || pts.length > 0
			const again = !left && !!tapped && t - tapped.t <= TAP_AGAIN_MS && Math.hypot(p.x - tapped.x, p.y - tapped.y) <= TAP_AGAIN_PX
			if (!again) tapped = undefined
			one = { id: p.id, x0: p.x, y0: p.y, t0: t, x: p.x, y: p.y, reach: left ? Infinity : 0, again, zooming: false, left, trail: [[t, p.x, p.y]] }
		} else if (list.length >= 2) {
			// A pair is a possible two-finger tap only if it formed at once: from nothing, or from one finger that had
			// not slid, was no second tap and had only just come down.
			const first = one
			const clean = !two && (pts.length === 0 || (!!first && !first.left && !first.again && first.reach <= TAP_SLOP_PX))
			const t0 = clean && first ? first.t0 : t
			// (A third finger coming or going leaves the pair its two fingers, and is no tap.)
			const keep = two
			one = undefined
			tapped = undefined
			const [a, b] = pairOf(list, keep ? [keep.a, keep.b] : [])
			const now = measure(a, b)
			two = { a: a.id, b: b.id, ...now, d0: now.d, m0: now.m, t0: keep ? keep.t0 : t0, reach: keep ? Infinity : 0, clean: keep ? false : clean }
		}
	}

	function move(list, t) {
		if (one && list.length === 1) {
			const p = list[0]
			const dx = p.x - one.x
			const dy = p.y - one.y
			one.x = p.x
			one.y = p.y
			one.reach = Math.max(one.reach, Math.hypot(p.x - one.x0, p.y - one.y0))
			if (one.again) {
				// A second tap: nothing moves until it has plainly slid; from then on it zooms about where it came down.
				if (!one.zooming && one.reach > TAP_SLOP_PX) one.zooming = true
				else if (one.zooming && dy) on.zoom?.(one.x0, one.y0, Math.exp(dy / SLIDE_PX))
				return
			}
			if (dx || dy) on.pan?.(dx, dy)
			one.trail.push([t, p.x, p.y])
			while (one.trail.length > 2 && t - one.trail[0][0] > TRAIL_MS) one.trail.shift()
		} else if (two && list.length >= 2) {
			const [a, b] = pairOf(list)
			const now = measure(a, b)
			// The ground midway between the fingers stays under them: the map slides with the pair and zooms as they spread.
			const dx = now.m.x - two.m.x
			const dy = now.m.y - two.m.y
			if (dx || dy) on.pan?.(dx, dy)
			if (two.d >= PAIR_MIN_PX && now.d >= PAIR_MIN_PX && now.d !== two.d) on.zoom?.(now.m.x, now.m.y, Math.max(1 / ZOOM_STEP_MAX, Math.min(ZOOM_STEP_MAX, now.d / two.d)))
			two.d = now.d
			two.m = now.m
			two.reach = Math.max(two.reach, Math.abs(now.d - two.d0), far(now.m, two.m0))
		}
	}

	return {
		/**
		 * The fingers now down on the map are `list` ([{ id, x, y }], all of them, every time), at time `t` (ms).
		 * `lifted`: those that have just lifted, with where; `cancelled`: the browser took the touches away (no tap).
		 */
		set(list, t, { lifted = [], cancelled = false } = {}) {
			if (cancelled) {
				one = two = tapped = undefined
				if (list.length) seat(list, t, false)
				pts = list
				return
			}
			if (same(list)) move(list, t)
			else {
				const added = list.some((p) => !pts.some((q) => q.id === p.id))
				if (added) on.begin?.()
				const n = list.length
				// What the fingers that were down had been doing ends first; then those now down are taken up afresh.
				if (two && n < 2) endTwo(t)
				if (one && n === 0) endOne(t, lifted.find((p) => p.id === one.id))
				// (One finger gone as another came: no tap. One joined by a second: seat reads it, then drops it.)
				else if (one && n === 1) one = tapped = undefined
				if (n === 0) one = two = undefined
				else seat(list, t, added)
			}
			pts = list
		},
		/** How many fingers are down. */
		down: () => pts.length,
	}
}
