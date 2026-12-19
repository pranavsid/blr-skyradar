// Times are in seconds. Only a known path gives an arrival estimate. The time the server
// woke up says nothing about when an aircraft will report, even if the feeds are healthy.
export function visitState({ issue, connected, flights, waitS, gathering, behind }) {
	if (issue) return { key: 'retry', label: connected ? 'Updating' : 'Retrying', title: 'Waiting for updates', detail: issue }
	if (!connected) return { key: 'asking', label: 'Connecting', title: 'Connecting to the airport', detail: 'You can explore the map while we check for flights.' }
	if (flights) {
		const minutes = Math.round(behind / 60)
		return {
			key: 'live', label: 'Live · ' + flights, title: flights === 1 ? 'Your first plane is here' : 'Aircraft are on the map',
			detail: minutes ? 'The map runs about ' + minutes + (minutes === 1 ? ' minute' : ' minutes') + ' behind real time to keep flights moving smoothly.' : 'Select a plane to see its route or follow its journey.',
		}
	}
	if (Number.isFinite(waitS) && waitS > 0) {
		const seconds = Math.ceil(waitS)
		const clock = [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':')
		return { key: 'waiting', label: '~' + clock, clock, seconds, title: 'First flight in about', detail: 'Flights appear one by one as we receive their positions. You can explore the map now.' }
	}
	if (gathering) return { key: 'gathering', label: 'Gathering', title: 'Gathering flight positions', detail: 'This can take a couple of minutes. Explore the airport while we listen for real flights.' }
	return { key: 'quiet', label: 'Listening', title: 'No active flights in view', detail: 'We’re listening for aircraft near Bengaluru. New flights will appear automatically.' }
}

// A parked or invisible aircraft cannot end the wait. A visitor exploring another part
// of the map can still jump to an aircraft anywhere within the airport scene.
export function activeFlights(items, inArea) {
	return items.filter((it) => !it.parked && it.phase !== 'parked' && (it.fade ?? 1) * (it.shown ?? 1) >= 0.5 && inArea(it.x, it.y))
}

// When a track starts beyond the clouds, use its first point inside the scene.
// A path already in progress may be hidden by separation or a skipped stretch.
// Don't extrapolate an arrival from it or treat a parked aircraft as a flight.
export function nextFlight(entries, drawnS, inArea, fadeAt) {
	let first = Infinity
	for (const { ac } of entries) {
		if (!ac.path?.length) continue
		const [start, x0, y0] = ac.path[0]
		if (start >= first || (start <= drawnS && inArea(x0, y0))) continue
		for (const [t, x, y] of ac.path) {
			if (t <= drawnS) continue
			if (t >= first) break
			if (inArea(x, y) && fadeAt(ac.skips, t) >= 0.5) {
				first = t
				break
			}
		}
	}
	return Number.isFinite(first) ? Math.ceil(first - drawnS) : undefined
}
