// One view and one summary at first hide (or 30 minutes). No identifiers, flight data,
// error text or referrer strings in either report. Nothing here gates rendering.
export function channel(referrer) {
	if (!referrer) return 'direct'
	try {
		const host = new URL(referrer).hostname
		if (/(^|\.)(x\.com|t\.co|twitter\.com|instagram\.com|facebook\.com|whatsapp\.com|reddit\.com|linkedin\.com)$/.test(host))
			return 'social'
		if (/(^|\.)(google\.(com|co\.in|in)|bing\.com|duckduckgo\.com)$/.test(host)) return 'search'
	} catch {}
	return 'other'
}

export function measure() {
	const choice = document.getElementById('count-visits')
	if (!choice || location.hostname !== 'tiny-blr.notacp.workers.dev') return
	document.getElementById('privacy').hidden = false
	const badge = document.getElementById('watchers')
	let nextPulse,
		expiry,
		lastPulse = -Infinity,
		generation = 0
	const hide = () => {
		generation++
		clearTimeout(nextPulse)
		clearTimeout(expiry)
		if (badge) badge.hidden = true
	}
	const blocked = navigator.globalPrivacyControl || navigator.doNotTrack === '1'
	let disabled = !!blocked
	try {
		disabled ||= localStorage.getItem('blr-opt-out') === '1'
	} catch {}
	choice.checked = !disabled
	choice.disabled = !!blocked
	choice.onchange = () => {
		disabled = !choice.checked
		if (disabled) hide()
		try {
			if (disabled) {
				localStorage.setItem('blr-opt-out', '1')
				localStorage.removeItem('blr-day')
			} else localStorage.removeItem('blr-opt-out')
		} catch {}
	}
	if (disabled) return
	let started,
		ended = false,
		map = -1,
		flight = -1,
		moving = -1,
		follows = 0,
		actions = 0,
		error = 0
	const elapsed = () => Math.min(1800, Math.round((performance.now() - started) / 1000))
	const send = async (values) => {
		if (disabled) return
		try {
			return await fetch('/api/visit', {
				method: 'POST',
				body: JSON.stringify(values),
				keepalive: true,
				credentials: 'omit',
				referrerPolicy: 'no-referrer',
				redirect: 'error',
				mode: 'same-origin',
				signal: AbortSignal.timeout(10000),
			})
		} catch {}
	}
	// Returning to a tab must not count it again until its previous check-in has expired.
	function pulse(open) {
		if (document.hidden || disabled) return
		clearTimeout(nextPulse)
		const remaining = 61000 - (performance.now() - lastPulse)
		if (remaining > 0) {
			nextPulse = setTimeout(pulse, remaining)
			return
		}
		lastPulse = performance.now()
		nextPulse = setTimeout(pulse, 61000)
		const current = ++generation
		send(open ?? ['pulse'])
			.then(async (r) => {
				const n = r?.ok ? (await r.json()).watching : null
				if (!badge || current !== generation || document.hidden || disabled) return
				badge.hidden = true
				if (!Number.isInteger(n) || n < 2 || n > 100) return
				const label = (n === 100 ? '99+' : n) + ' watching'
				document.getElementById('watcher-count').textContent = label
				badge.setAttribute('aria-label', label + ' · estimated from active tabs in the last minute')
				badge.hidden = false
				clearTimeout(expiry)
				expiry = setTimeout(() => {
					badge.hidden = true
				}, 72000)
			})
			.catch(() => {
				if (badge && current === generation) badge.hidden = true
			})
	}
	function start() {
		if (document.hidden || disabled) return
		if (started !== undefined) return pulse()
		started = background ? performance.now() : 0
		let first = 2
		try {
			const day = new Date().toISOString().slice(0, 10)
			first = Number(localStorage.getItem('blr-day') !== day)
			localStorage.setItem('blr-day', day)
		} catch {
			first = 2
		}
		pulse(['open', matchMedia('(max-width: 760px)').matches ? 'phone' : 'desktop', channel(document.referrer), first])
		setTimeout(summary, 1800000)
	}
	function end() {
		hide()
		summary()
	}
	function summary() {
		if (ended || started === undefined) return
		ended = true
		send(['end', elapsed(), map, flight, moving, follows, actions, error])
	}
	const background = document.hidden
	document.addEventListener('visibilitychange', () => (document.hidden ? end() : start()))
	window.addEventListener('pagehide', end)
	window.addEventListener('error', () => {
		error = 1
	})
	window.addEventListener('unhandledrejection', () => {
		error = 1
	})
	start()
	return (event) => {
		if (ended || disabled || started === undefined) return
		if (event === 'ready' && map < 0) map = elapsed()
		if (event === 'flight' && map >= 0 && flight < 0) flight = elapsed()
		if (event === 'moving' && flight >= 0 && moving < 0) moving = elapsed()
		if (event === 'follow') follows = Math.min(50, follows + 1)
		if (event === 'action') actions = Math.min(100, actions + 1)
		if (event === 'failure') error = 1
	}
}
