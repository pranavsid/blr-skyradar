// docs/LAWS.md §3, the skip, as the page draws it: where the model found no lawful way from where an aircraft was drawn
// to where it was heard, it fades out where it rests and fades in where it was heard (src/world.mjs splice). Each skip
// sent with an aircraft is [from, to] in server seconds: faded out over FADE_S from `from`, not drawn until `to`, faded
// in over FADE_S from `to` (`to` null: not heard again yet). Used by the page (public/app.js) and tools/replay.mjs.

/** Seconds a fade takes, out or in (src/world.mjs SKIP_FADE_MS). */
export const FADE_S = 1

/** How much of the aircraft is drawn at `t` (s), 0 to 1, by its `skips`. */
export function fadeAt(skips, t) {
	let f = 1
	for (const [a, b] of skips ?? []) {
		if (t < a) continue
		if (b !== null && t >= b) {
			f = Math.min(f, Math.min(1, (t - b) / FADE_S))
			continue
		}
		f = Math.min(f, Math.max(0, 1 - (t - a) / FADE_S))
	}
	return f
}

/** Whether the aircraft came back from a skip between `was` and `t` (s): it is drawn from afresh there, not carried on. */
export const cameBack = (skips, was, t) => was !== undefined && (skips ?? []).some(([, b]) => b !== null && was < b && t >= b)
