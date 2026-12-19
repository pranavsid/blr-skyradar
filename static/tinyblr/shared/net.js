// How the page asks the server, again and again, without ever asking too often (docs/LAUNCH.md §3): one loop per kind
// of answer, never two asks of it at once, nothing while the tab is hidden, and after a failure a wait that grows, with
// a little chance in it so that many pages turned away together do not all come back together. Shared, so that
// test/net.mjs can run it in Node on a clock of its own.

/**
 * After a failure, the first wait (ms); it doubles with each failure in a row, up to MAX_MS: 2, 4, 8, 16, 32, then 60
 * s. Short at first, since a page's first minute matters most; never the home copy's 2.5 s for ever.
 */
export const FIRST_MS = 2000
export const MAX_MS = 60_000
/** Each wait after a failure is longer by up to this share, at random. */
export const JITTER = 0.25
/** An ask not answered in this long (ms) is given up and counts as a failure. */
export const TIMEOUT_MS = 15_000

/**
 * The wait (ms) before asking again after `failures` (1 or more) failures in a row: FIRST_MS doubling up to MAX_MS,
 * never less than the server's Retry-After (`retryAfterS`, in s), plus up to JITTER of it at random.
 */
export function retryDelay(failures, retryAfterS, random = Math.random) {
	const backoff = Math.min(MAX_MS, FIRST_MS * 2 ** Math.max(0, failures - 1))
	const wait = Math.max(backoff, (Number(retryAfterS) || 0) * 1000)
	return Math.round(wait * (1 + JITTER * random()))
}

/**
 * Asks for JSON at `url`, giving up after TIMEOUT_MS. Never throws: { ok, status, body, retryAfterS, error }. `ok` only
 * for a 2xx whose body is JSON that `valid` accepts; an error answer's own words are not shown. `first`: a fetch already
 * made (a promise of a Response, or of an Error), used instead of asking again. `clock`: { setTimeout, clearTimeout }.
 */
export async function getJson(url, { valid = () => true, first, timeoutMs = TIMEOUT_MS, fetchFn = (...a) => fetch(...a), clock = globalThis } = {}) {
	const abort = typeof AbortController === 'function' ? new AbortController() : undefined
	let timer
	const late = new Promise((r) => (timer = clock.setTimeout(() => (abort?.abort(), r({ ok: false, status: 0, error: 'timeout' })), timeoutMs)))
	const asked = (async () => {
		try {
			const res = await (first ?? fetchFn(url, { cache: 'no-store', signal: abort?.signal }))
			if (res instanceof Error) throw res
			const retryAfterS = Number(res.headers?.get?.('Retry-After')) || undefined
			let body
			try {
				body = await res.json()
			} catch {
				return { ok: false, status: res.status, retryAfterS, error: 'not JSON' }
			}
			if (!res.ok) return { ok: false, status: res.status, retryAfterS, error: `HTTP ${res.status}` }
			if (!valid(body)) return { ok: false, status: res.status, error: 'unexpected answer' }
			return { ok: true, status: res.status, body }
		} catch (e) {
			return { ok: false, status: 0, error: e?.name === 'AbortError' ? 'timeout' : 'network' }
		}
	})()
	try {
		return await Promise.race([asked, late])
	} finally {
		clock.clearTimeout(timer)
	}
}

/**
 * A loop that runs `run` (async, resolving to { ok, retryAfterS }) now and again: `every()` ms after a success, after
 * a failure as retryDelay says. Only one run at a time; none while `hidden()` or not `active()`. `kick()` runs it now if
 * it is due (else when it falls due): call it when the tab comes back into view, or the panel it feeds is opened, and
 * it never asks sooner than it would have. `failures` is how many have failed in a row (0 after a success).
 * `clock`: { now, setTimeout, clearTimeout }, for tests.
 */
export function createPoller({ run, every, hidden = () => false, active = () => true, random = Math.random, clock = globalThis }) {
	const now = () => (clock.now ? clock.now() : Date.now())
	const p = { failures: 0, dueAt: 0, running: false, timer: undefined, last: undefined }
	const stopTimer = () => {
		if (p.timer !== undefined) clock.clearTimeout(p.timer)
		p.timer = undefined
	}
	const arm = () => {
		stopTimer()
		if (hidden() || !active() || p.running) return
		// Due already: at once, not through a timer (a page on a clock of its own, tools/harness/overlaps.mjs, runs
		// timers only as it steps).
		if (p.dueAt <= now()) go()
		else p.timer = clock.setTimeout(go, p.dueAt - now())
	}
	async function go() {
		p.timer = undefined
		if (p.running || hidden() || !active()) return
		p.running = true
		let r
		try {
			r = await run()
		} catch (e) {
			console.error(e)
			r = { ok: false }
		}
		p.running = false
		p.last = r
		p.failures = r?.ok ? 0 : p.failures + 1
		p.dueAt = now() + (r?.ok ? every() : retryDelay(p.failures, r?.retryAfterS, random))
		arm()
	}
	p.kick = arm
	p.stop = stopTimer
	return p
}
