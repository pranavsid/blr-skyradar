// The words of the panel and of the flight card (docs/CARDS.md): plain functions of what the page knows, shared by the
// page and test/cards.mjs, so that what a card's face may say is checked without a browser. A card's face answers who,
// where to or from, what it is doing and what kind of aircraft it is; what is about our data's limits goes under
// Details (the card) or About the data (the panel).
import { livery, flightNumber } from './types.js'

/** Full names of the types seen at Bengaluru and some others, for the face; the ICAO code itself is under Details. */
export const TYPE_NAMES = {
	A19N: 'Airbus A319neo', A319: 'Airbus A319', A20N: 'Airbus A320neo', A320: 'Airbus A320', A21N: 'Airbus A321neo', A321: 'Airbus A321',
	B737: 'Boeing 737-700', B738: 'Boeing 737-800', B739: 'Boeing 737-900', B38M: 'Boeing 737 MAX 8', B39M: 'Boeing 737 MAX 9',
	B752: 'Boeing 757-200', B763: 'Boeing 767-300', B772: 'Boeing 777-200', B77L: 'Boeing 777-200LR', B77W: 'Boeing 777-300ER',
	B788: 'Boeing 787-8', B789: 'Boeing 787-9', B78X: 'Boeing 787-10', B744: 'Boeing 747-400', B748: 'Boeing 747-8',
	A306: 'Airbus A300-600', A332: 'Airbus A330-200', A333: 'Airbus A330-300', A339: 'Airbus A330-900neo', A343: 'Airbus A340-300',
	A359: 'Airbus A350-900', A35K: 'Airbus A350-1000', A388: 'Airbus A380',
	AT72: 'ATR 72', AT75: 'ATR 72-500', AT76: 'ATR 72-600', DH8D: 'De Havilland Dash 8-400',
	E190: 'Embraer 190', E195: 'Embraer 195', E290: 'Embraer 190-E2', E295: 'Embraer 195-E2', E75L: 'Embraer 175',
	CRJ7: 'Bombardier CRJ700', CRJ9: 'Bombardier CRJ900', BCS1: 'Airbus A220-100', BCS3: 'Airbus A220-300',
	C208: 'Cessna Caravan', B350: 'Beechcraft King Air 350', PC12: 'Pilatus PC-12', E35L: 'Embraer Legacy 600', GLF6: 'Gulfstream G650',
	GL7T: 'Bombardier Global 7500', CL60: 'Bombardier Challenger 600', C56X: 'Cessna Citation Excel', C68A: 'Cessna Citation Latitude',
	F2TH: 'Dassault Falcon 2000', F900: 'Dassault Falcon 900', G280: 'Gulfstream G280', IL76: 'Ilyushin Il-76', AN32: 'Antonov An-32',
	D228: 'Dornier 228', A748: 'Hawker Siddeley 748', HT40: 'HAL HTT-40',
	B429: 'Bell 429', EC35: 'Airbus H135', EC45: 'Airbus H145', AS65: 'Airbus Dauphin', ALH: 'HAL Dhruv',
}
/** Business jets: with no airline, one of these is "Private jet". */
const BIZJETS = new Set(['E35L', 'E55P', 'GLF4', 'GLF5', 'GLF6', 'GL5T', 'GL7T', 'GLEX', 'G280', 'CL30', 'CL35', 'CL60', 'C25B', 'C56X', 'C68A', 'C700', 'F2TH', 'F900', 'FA7X', 'FA8X', 'LJ45', 'H25B', 'PC24'])

/** Each phase in one sentence (docs/CARDS.md §4.3), from what is known; a clause with nothing known is dropped. */
export const PHASE_SENTENCES = {
	approach: ({ rw, km }) => `On approach${rw ? ` to runway ${rw}` : ''}${km ? `, about ${km} km out` : ''}.`,
	final: ({ rw }) => (rw ? `About to land on ${rw}.` : 'About to land.'),
	landing: ({ rw }) => `Just landed${rw ? ` on ${rw}` : ''}, slowing down.`,
	'taxi-in': ({ stand }) => (stand ? `Taxiing to stand ${stand} after landing.` : 'Taxiing to the terminal.'),
	// (With its turnaround at work, that is said after where and since when it stands.)
	parked: ({ stand, since, servicing }) => `Parked${stand ? ` at stand ${stand}` : ''}${since ? ` since ${since}` : ''}${servicing ? ', being unloaded and refuelled' : ''}.`,
	pushback: ({ stand }) => `Being pushed back${stand ? ` from stand ${stand}` : ''}.`,
	'taxi-out': ({ rw }) => `Taxiing to ${rw ? `runway ${rw}` : 'the runway'} for take-off.`,
	// Waiting to enter only at the holding point, or in the line behind it (waitingFor); held anywhere else, it is on its way.
	holding: ({ rw, place, atHold }) => (place ? `Waiting to take off, ${ORDINALS[place - 1] ?? `number ${place}`} in line${rw ? ` for ${rw}` : ''}.` : atHold ? `Waiting to enter ${rw ?? 'the runway'}.` : `On its way to ${rw ? `runway ${rw}` : 'the runway'}.`),
	'lined up': ({ rw }) => `Lined up on ${rw ?? 'the runway'}, about to go.`,
	'take-off': ({ rw }) => `Taking off${rw ? ` from ${rw}` : ''}.`,
	climb: ({ rw }) => `Climbing away after take-off${rw ? ` from ${rw}` : ''}.`,
	overflight: ({ height }) => `Passing over${height ? ` at ${height}` : ''}, not landing here.`,
	// What the page says before the model has given an aircraft a phase (public/app.js phaseAt).
	'on the ground': () => 'On the ground.',
	'in the air': () => 'Flying near the airport.',
	// Fading out or in, where the model found no lawful way between where it was drawn and where it was heard (docs/LAWS.md §3).
	lost: () => 'We lost track of it for a minute.',
}
/** Below this ground speed (m/s, about 110 km/h) a reported speed is not one an aircraft flies at. */
const FLYING_MS = 30
const DEPARTING = new Set(['pushback', 'taxi-out', 'holding', 'lined up', 'take-off', 'climb'])
const ARRIVING = new Set(['approach', 'final', 'landing', 'taxi-in'])
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth']
/**
 * When a parked aircraft's turnaround is at work, as public/models.js draws it: its belt loader sets off 20 s and its
 * fuel dispenser 60 s after the aircraft parks, each up to 90 s on its way (SERVICE_DUE_S, SERVICE_WAY_S), so both are
 * at work this long after it parks (ms); and its vehicles have all driven off before the pushback (the last gone
 * PUSH_CLEAR_S, 20 s, before it, the first a minute or so earlier), so none is said to be at work this close to it (s).
 */
const SERVICE_FROM_MS = 150_000
const SERVICE_UNTIL_S = 120

/** How near (m) a holding aircraft with no runway in its plan must be to a runway's end to be taken as waiting for it. */
const HOLD_NEAR_M = 800
/** A departure's plan stops it this far (m) beyond a runway's edge: src/world.mjs onPavement's 14 m and HOLD_SHORT_M, 20 m. */
const PLAN_HOLD_M = 34
/** Within this (m) of where the plan stops, or of a holding position marked on the map (airport.holds), it is at the
 * holding point: its position is its middle, up to half its length behind the line. */
const AT_HOLD_M = 40
/** Those behind it are planned QUEUE_M (60 m, src/world.mjs) apart, and heard up to about twice that: one standing within
 * this (m) of one in the line is in it. */
const IN_LINE_M = 120

/** How far (m) `p` is from runway `r`'s centre line, when it is beside the runway (as onPavement looks), else Infinity. */
function across(p, r) {
	const [a, b] = [r.ends[0].pos, r.ends[1].pos]
	const len = Math.hypot(b[0] - a[0], b[1] - a[1])
	const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len]
	const rel = [p[0] - a[0], p[1] - a[1]]
	const along = rel[0] * u[0] + rel[1] * u[1]
	return along > -60 && along < len + 60 ? Math.abs(rel[0] * u[1] - rel[1] * u[0]) : Infinity
}

/**
 * Where a holding aircraft `it` waits (docs/CARDS.md §4.3), from what the page draws (`items`, each { ac, phase, x, y })
 * and the map (`airport`: runways, holds): { rw: the runway end it waits for (its plan's, else the nearest end within
 * HOLD_NEAR_M; held elsewhere, only its plan's), atHold: at the holding point, or in the line of those holding behind it, place: its place in that line
 * when there are two or more }. At the holding point is where the model's plan stops a departure (PLAN_HOLD_M beyond
 * the runway's edge) or a holding position the map marks for that runway, where those heard waiting stand.
 */
export function waitingFor(it, items, airport) {
	const ends = airport.runways.flatMap((r) => r.ends.map((e) => ({ e, r })))
	const endOf = (o) => (o.ac.rw ? ends.find(({ e }) => e.id === o.ac.rw) : ends.map((n) => ({ ...n, d: Math.hypot(o.x - n.e.pos[0], o.y - n.e.pos[1]) })).filter((n) => n.d < HOLD_NEAR_M).sort((a, b) => a.d - b.d)[0])
	const mine = endOf(it)
	if (!mine) return {}
	const { r } = mine
	// The map's holding positions for this runway: those nearer its centre line than any other's.
	const holds = (airport.holds ?? []).filter((h) => {
		const d = airport.runways.map((q) => across(h.pos, q))
		return Math.min(...d) < 400 && airport.runways[d.indexOf(Math.min(...d))] === r
	})
	const at = (o) => across([o.x, o.y], r) < r.width / 2 + PLAN_HOLD_M + AT_HOLD_M || holds.some((h) => Math.hypot(o.x - h.pos[0], o.y - h.pos[1]) < AT_HOLD_M)
	const waiting = items.filter((o) => o.phase === 'holding' && endOf(o)?.e === mine.e)
	const line = waiting.filter(at)
	// The line grows back from the holding point, one standing near enough behind another at a time.
	let grew = true
	while (grew) {
		grew = false
		for (const o of waiting) {
			if (line.includes(o) || !line.some((q) => Math.hypot(o.x - q.x, o.y - q.y) < IN_LINE_M)) continue
			line.push(o)
			grew = true
		}
	}
	// Held anywhere else, the runway is named only when its plan has one: the nearest end may not be the one it is for.
	if (!line.includes(it)) return it.ac.rw ? { rw: mine.e.id, atHold: false } : { atHold: false }
	if (line.length < 2) return { rw: mine.e.id, atHold: true }
	// First in line is the one nearest the runway; the rest by how far they stand behind it.
	const first = line.reduce((a, o) => (across([o.x, o.y], r) < across([a.x, a.y], r) ? o : a))
	const behind = (o) => Math.hypot(o.x - first.x, o.y - first.y)
	return { rw: mine.e.id, atHold: true, place: 1 + line.filter((o) => behind(o) < behind(it)).length }
}

const hhmm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })
/** A time of day at Bengaluru, 13:41. */
export const hm = (ms) => hhmm.format(ms)
const thousands = (n) => n.toLocaleString('en-GB')
/** A span of seconds as people say it: 40 s, 12 min, 3 h 5 min. */
export const ago = (s) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`)

/**
 * VTIFR -> VT-IFR. shortcut: a one-letter national prefix only for the countries listed and four letters after it,
 * else two characters before letters; anything else (N-numbers, military serials) as it is. Upgrade with a prefix table
 * if foreign registrations read wrong.
 */
export function withHyphen(reg) {
	if (!reg || reg.includes('-')) return reg
	if ('BCDFGIM'.includes(reg[0]) && /^[A-Z]{4}$/.test(reg.slice(1))) return `${reg[0]}-${reg.slice(1)}`
	return /^[A-Z0-9]{2}[A-Z]{2,4}$/.test(reg) ? `${reg.slice(0, 2)}-${reg.slice(2)}` : reg
}

/** A place on a route as people name it: Bengaluru for BLR (the databases say Bangalore), else its city. */
const placeName = (pl) => pl && (pl.code === 'BLR' ? 'Bengaluru' : pl.city ?? pl.name ?? pl.code)

/** The flight number as a passenger knows it, "6E 6035", or undefined: never a callsign such as IGO749P. */
export function passengerNumber(ac) {
	const n = ac.flight?.flight ?? ac.route?.flight ?? flightNumber(ac.callsign)
	const m = /^([A-Z0-9]{2})\s?(\d{1,4})$/.exec(n ?? '')
	return m ? `${m[1]} ${m[2]}` : undefined
}

/** The airline's name, short where the livery table has it (IndiGo, not IndiGo Airlines); with no flight, its owner's. */
export const airlineName = (ac) => livery(ac.callsign, passengerNumber(ac)?.slice(0, 2)).name ?? ac.flight?.airline ?? ac.route?.airline ?? livery(ac.aircraft?.airline).name

/**
 * The flight card (docs/CARDS.md §4): `it` is what the page draws ({ ac: the server's word on it, phase, z: height
 * above the field (m), speed (m/s), parked: the server's parked entry when it is one }); `k` is what the page adds:
 * { rw: the runway it waits for when its plan has none, now: the time drawn (ms), heardNow: the time now (ms; the
 * hosted page draws well behind it), year, hosted, watching (ms, when the model began listening, if under an hour
 * ago), km (to the runway on approach), atHold and place (holding: waitingFor), pushIn (parked: s to its pushback, when
 * the page knows it), known ({ route, aircraft } remembered from when it moved), feed (name of the source last heard
 * from) }. Returns { stripe, who, route, sub, doing, arrived, plane, numbers, journey, title, details: [[name, value]],
 * data }: the face is who to journey in that order, each left out when there is nothing true to say.
 */
export function flightCard(it, k) {
	const p = it.parked
	const ac = p ? { ...it.ac, ...k.known } : it.ac
	const f = ac.flight
	// A route is known only with both ends named (a recording may keep only which end is Bengaluru: tools/fixtures).
	const rt = ac.route?.from?.code && ac.route.to?.code ? ac.route : undefined
	const seen = (p ? p.obs : ac.seen) ?? {}
	// Which way it is going: its phase says so where it can (the server's role for one first heard on the ground can lag
	// behind), else the role.
	const role = DEPARTING.has(it.phase) ? 'dep' : ARRIVING.has(it.phase) ? 'arr' : it.phase === 'overflight' ? 'over' : p ? p.role : ac.role
	const phase = it.phase
	const number = passengerNumber(ac)
	const airline = airlineName(ac)
	const reg = withHyphen(ac.reg ?? ac.aircraft?.reg)
	const name = TYPE_NAMES[ac.type] ?? ac.aircraft?.model
	const jet = BIZJETS.has(ac.type)
	// Standing on a stand having arrived, or parked and no longer heard: the parked card (§4.4), with no route headline.
	const atRest = p || (phase === 'parked' && role !== 'dep')
	// At rest the flight is over: the airline alone, and the aircraft as the headline.
	const who = airline ? (atRest ? airline : [airline, number].filter(Boolean).join(' ')) : reg ?? ac.callsign ?? 'Unidentified aircraft'
	let route
	if (f) route = f.kind === 'arr' ? `${f.city ?? f.place} → Bengaluru` : `Bengaluru → ${f.city ?? f.place}`
	else if (rt?.from && rt.to) route = rt.via ? `${placeName(rt.from)} → Bengaluru → ${placeName(rt.to)}` : `${placeName(rt.from)} → ${placeName(rt.to)}`
	let sub
	let whoLine = who
	if (!airline) route = jet ? 'Private jet' : route ?? { A1: 'Light aircraft', A7: 'Helicopter' }[ac.cat]
	else if (!route && !atRest) {
		// With no route, the airline and the aircraft are the headline, and what is not known is said under it; the
		// flight number, when it is one, stays above.
		route = [airline, reg].filter(Boolean).join(' · ')
		whoLine = number
		sub = role === 'dep' ? 'Destination not known' : role === 'arr' ? 'Origin not known' : undefined
	}
	// The parked card's headline: the aircraft itself, where the route was the flight's.
	if (atRest && airline) route = reg
	const arrivedFrom = role === 'arr' && (f?.kind === 'arr' ? f.city ?? f.place : rt?.to?.code === 'BLR' ? placeName(rt.from) : undefined)
	const arrived = atRest && arrivedFrom ? `Arrived from ${arrivedFrom}${number ? ` as ${number}` : ''}.` : undefined

	const flying = it.z > 3
	// Heights to 10 m near the ground, 50 m below a kilometre, 100 m above.
	const height = (m) => `${thousands(m < 100 ? Math.max(10, Math.round(m / 10) * 10) : m < 1000 ? Math.round(m / 50) * 50 : Math.round(m / 100) * 100)} m`
	const quiet = ac.heard ? Math.max(0, Math.round(((k.heardNow ?? k.now) - ac.heard) / 1000)) : undefined
	const fresh = quiet !== undefined && quiet < 20
	// Heard just now, the speed reported. Else on the ground the speed drawn; in the air the last reported while it is a
	// flying speed (the drawing can hurry to catch up, or still be on a plan from the ground), else the speed drawn.
	const lastReported = flying && !fresh && ac.gs >= FLYING_MS
	const gs = fresh || lastReported ? ac.gs : it.speed
	const kmh = Math.round((gs * 3.6) / 5) * 5
	const since = atRest ? (p ? (p.assumed ? undefined : p.since) : seen.onb) : undefined
	// Its turnaround at work: by the time since it parked (unknown: a while ago), not too near its pushback.
	const parkedAt = p ? p.since : seen.onb
	const servicing = phase === 'parked' && !(k.now - parkedAt < SERVICE_FROM_MS) && !(k.pushIn < SERVICE_UNTIL_S)
	const sentence = it.fade < 1 ? PHASE_SENTENCES.lost : PHASE_SENTENCES[phase] ?? PHASE_SENTENCES[flying ? 'in the air' : 'on the ground']
	const doing = sentence({ rw: ac.rw ?? k.rw, km: k.km, stand: ac.stand, since: since && hm(since), servicing, place: k.place, atHold: k.atHold, height: flying && height(it.z) })

	const age = ac.aircraft?.built ? k.year - ac.aircraft.built : undefined
	const plane = [name, [route, whoLine].some((l) => reg && l?.includes(reg)) ? undefined : reg, age === undefined ? undefined : age < 1 ? 'new this year' : age === 1 ? 'a year old' : `${age} years old`].filter(Boolean).join(' · ') || undefined
	// Two numbers at most: in the air speed and height, moving on the ground speed alone, standing none.
	// (Passing over, its height is in the sentence already.)
	const waiting = ['holding', 'lined up'].includes(phase)
	const numbers = atRest || waiting || kmh < (flying ? 5 : 10) ? undefined : flying && phase !== 'overflight' ? `${thousands(kmh)} km/h · ${height(it.z)} up` : `${thousands(kmh)} km/h`

	// The journey: only the steps that have a time, and only what has happened.
	const ms = f?.ms ?? {}
	const done = (t) => t && t <= k.now
	const steps = f?.kind === 'arr' ? [[`Left ${f.city ?? f.place}`, ms.tfo], ['Landed', ms.lan], ['At the stand', ms.onb]]
		: f?.kind === 'dep' ? [['Left the stand', ms.aobt], ['Took off', ms.atot]]
		: role === 'dep' ? [['Left the stand', seen.aobt], ['Took off', seen.atot]]
		: role === 'arr' ? [['Landed', seen.lan], ['At the stand', seen.onb]]
		: []
	const journey = atRest ? undefined : steps.filter(([, t]) => done(t)).map(([n, t]) => `${n} ${hm(t)}`).join(' · ') || undefined

	// Details (§4.2): the codes, the figures in knots and feet, and one plain sentence about what we saw of it.
	const kt = Math.round(gs / 0.5144)
	const taxiMin = (a, b) => (a && b ? `${Math.round((b - a) / 60_000)} min` : undefined)
	const taxi = f ? (f.kind === 'arr' ? taxiMin(ms.lan, ms.onb) : taxiMin(ms.aobt, ms.atot)) : role === 'arr' ? taxiMin(seen.lan, seen.onb) : taxiMin(seen.aobt, seen.atot)
	const details = [
		ac.callsign && ['Callsign', ac.callsign],
		reg && ['Registration', reg],
		ac.type && ['Type code', ac.type],
		ac.aircraft?.model && ['Model', [ac.aircraft.model, ac.aircraft.built && `built ${ac.aircraft.built}`].filter(Boolean).join(', ')],
		ac.aircraft?.operator && ac.aircraft.operator !== airline && ['Operator', ac.aircraft.operator],
		ac.hex && ['Transponder', ac.hex],
		f && ['Scheduled', hm(f.sched) + (f.est && Math.abs(f.est - f.sched) > 60_000 ? `, now ${hm(f.est)}` : '')],
		f?.status && ['Status', f.status],
		f && (f.terminal || f.gate || f.belt) && [f.kind === 'arr' ? 'Arrives at' : 'Leaves from', [f.terminal, f.gate && `gate ${f.gate}`, f.belt && `belt ${f.belt}`].filter(Boolean).join(', ')],
		rt?.from && rt.to && ['Route', `${rt.from.code} → ${rt.to.code}${rt.via ? ', calls here on the way' : ''}${rt.src ? ` (${rt.src === 'vrs' ? 'VRS' : rt.src})` : ''}`],
		ac.stand && ['Stand', ac.standGuessed ? `${ac.stand} (our guess)` : ac.stand],
		ac.rw && ['Runway', ac.rw],
		!atRest && !flying && ['taxi-in', 'taxi-out', 'holding', 'pushback'].includes(phase) && ac.via?.length && ['Taxi route', ac.via.join(' ')],
		taxi && [role === 'arr' ? 'Taxi in took' : 'Taxi out took', taxi],
		!atRest && flying && ['Height', `${thousands(Math.round(it.z / 0.3048 / 50) * 50)} ft above the field`],
		!atRest && !(flying && kt === 0) && ['Speed', `${kt} kt${lastReported ? ', last reported' : ''}`],
	].filter(Boolean)
	return { stripe: livery(ac.callsign, number?.slice(0, 2)).tail, who: whoLine, route, sub, doing, arrived, plane, numbers, journey, title: number ?? who, details, data: dataLine(it, ac, seen, role, quiet, k) }
}

/** The face's lines in order, for the page and the test. */
export const faceLines = (c) => [c.who, c.route, c.sub, c.doing, c.arrived, c.plane, c.numbers, c.journey].filter(Boolean)

/**
 * The one sentence under Details about what we saw of it (docs/CARDS.md §4.2, docs/ROUTES.md §3.2): when it was last
 * heard and from where, what the picture does since, and, once, what was not seen and why.
 */
function dataLine(it, ac, seen, role, quiet, k) {
	const out = []
	if (it.parked) out.push(it.parked.assumed ? 'Its stand is our guess from the way it was taxiing; it was not seen to stop there.' : 'Last seen standing on this stand; it has not been heard since.')
	else if (quiet === undefined) out.push('Placed from the airport’s own times; no receiver picks it up yet.')
	else {
		out.push(`Last position ${ago(quiet)} ago, from ${k.feed ?? 'a receiver network'}.`)
		if (quiet >= 25) out.push(k.hosted ? (it.z > 3 ? 'It is drawn straight on from there, briefly.' : 'It is drawn only as far as where it was last heard.') : it.phase === 'holding' ? 'It is shown waiting where it was last sure to be.' : 'Since then it is drawn along the way it was expected to go.')
	}
	// What was not seen: a departure first heard after leaving its stand (or flying), an arrival first heard on the ground.
	const first = seen.first
	const where = first && (/^(stand|runway|taxiway)/.test(first.where) ? `on ${first.where}` : first.where)
	const missedPush = role === 'dep' && !seen.aobt && (seen.atot || (!it.parked && !['parked', 'pushback'].includes(it.phase)))
	const missedTakeoff = role === 'dep' && !seen.atot && it.z > 3
	const missedLanding = role === 'arr' && !seen.lan && it.z < 3 && (seen.onb || !it.parked)
	const missed = missedPush ? (missedTakeoff ? 'leave its stand or take off' : 'leave its stand') : missedLanding ? 'land' : undefined
	if (missed && first) {
		const why = k.watching && first.t - k.watching < 90_000 ? `this model only began watching at ${hm(k.watching)}` : 'no receiver heard it before then'
		out.push(`First seen at ${hm(first.t)}, already ${where}, so we did not see it ${missed}: ${why}.`)
	}
	return out.join(' ')
}

/** How far behind the picture is, as people say it (docs/CARDS.md §3): a few seconds, about a minute, about two minutes. */
export function delayPhrase(s) {
	if (s <= 30) return 'a few seconds'
	const n = Math.round(s / 60)
	return n <= 1 ? 'about a minute' : `about ${['two', 'three', 'four', 'five', 'six'][n - 2] ?? n} minutes`
}

export const welcome = (delayS) => `A small live model of Bengaluru airport. The aircraft are real, shown ${delayPhrase(delayS)} after they happen. Click one to see where it’s going.`

/**
 * The panel's live line: the runways in use and how many aircraft move and stand. `runways` is the server's
 * { dir, arr, dep } with each in use only when fresh; `parked` 0 leaves the parked half out (none heard yet is not
 * none there). `waitS`: the hosted page is still gathering, aircraft appear in this many seconds. `gatherS`: the model
 * has only just started following the airport, and nothing is drawn yet: the time drawn reaches that start in this
 * many seconds (both from the answer's own times, never guessed). `none`: nothing at all to draw.
 */
export function liveLine({ arr, dep, dir, moving, parked, waitS, gatherS, none }) {
	if (gatherS) return `Gathering positions: the map catches up in about ${gatherS} s.`
	if (none) return 'No aircraft on the map just now.'
	if (waitS) return `Catching up: aircraft appear in about ${waitS} s.`
	const runways = arr && dep ? (arr === dep ? `Landing and taking off on ${arr}` : `Landing on ${arr}, taking off from ${dep}`) : arr ? `Landing on ${arr}` : dep ? `Taking off from ${dep}` : dir ? `Likely landing and taking off towards the ${dir === '27' ? 'west' : 'east'}` : undefined
	const count = `${moving} aircraft moving${parked ? `, ${parked} parked` : ''}`
	return `${[runways, count].filter(Boolean).join(' · ')}.`
}

const SKY = { BR: 'mist', FG: 'fog', HZ: 'haze', RA: 'rain', DZ: 'drizzle', TS: 'thunderstorm', SH: 'showers', FU: 'smoke', DU: 'dust' }
const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west']
/** The weather in one line from the airport's report: "27°, clear, light wind from the east." Undefined with none. */
export function weatherLine(m) {
	if (!m?.raw) return undefined
	const wx = (m.wx ?? []).map((c) => Object.entries(SKY).filter(([code]) => c.includes(code)).map(([, v]) => v).join(' ')).filter(Boolean)
	const sky = wx.length ? wx.join(', ') : m.cloud?.some((c) => /BKN|OVC/.test(c)) ? 'cloudy' : m.cloud?.length ? 'some cloud' : 'clear'
	const kt = m.wind?.kt ?? 0
	const strength = kt < 2 ? undefined : kt < 10 ? 'light wind' : kt < 20 ? 'fresh wind' : 'strong wind'
	const wind = !strength ? 'no wind' : m.wind.dir === undefined ? `${strength}, changing direction` : `${strength} from the ${COMPASS[Math.round(m.wind.dir / 45) % 8]}`
	return `${[m.temp !== undefined && `${m.temp}°`, sky, wind].filter(Boolean).join(', ')}.`
}

/**
 * The panel's line when the page itself cannot reach the model (docs/LAUNCH.md §4), else undefined: `failures` in a row
 * of its last asks, the last one's HTTP `status` (429: turned away for asking too often) and `error` (net.js getJson),
 * `retryS` until it asks again, `ageS` since the last good answer (undefined: none yet).
 */
export function linkLine({ failures, status, error, retryS, ageS }) {
	if (!failures) return undefined
	const again = retryS > 0 ? `Trying again in ${retryS} s.` : 'Trying again now.'
	// A 429 that is not the Worker's own JSON is Cloudflare's: the free plan's day is used up (docs/LAUNCH.md §6).
	if (status === 429 && error === 'not JSON') return `The site has used today’s free allowance; positions come back by 05:30 IST. ${again}`
	if (status === 429) return `Too many requests from this network just now. ${again}`
	if (ageS === undefined) return `Can’t reach the airport model yet. ${again}`
	if (ageS >= 60) return `Positions last came ${ageS < 120 ? 'a minute' : `${Math.floor(ageS / 60)} minutes`} ago. ${again}`
	return `Lost touch with the model. ${again}`
}

/**
 * The one plain line on the panel's face when positions stop (docs/CARDS.md §3): adsb.lol's allowance spent, or every
 * position source failing. Undefined while they come in. `feeds` is the server's word on each source.
 */
export function troubleLine(feeds) {
	const pos = ['adsbLol', 'adsbFi', 'flyItaly'].map((n) => feeds?.[n]).filter((f) => f && !f.off)
	if (!pos.length || pos.some((f) => f.ok)) return undefined
	const until = /(\d\d:\d\d)/.exec(pos.find((f) => f.spent)?.error ?? '')?.[1]
	return until ? `Positions are paused until ${until}.` : 'Positions are not coming in just now; trying again.'
}

/**
 * What the other things drawn are and what they do (docs/CARDS.md §4.4): a click on one opens a card of these two
 * lines. By the kind public/models.js things() gives it (thingKind).
 */
export const THINGS = {
	gpu: ['Ground power unit', 'Powers the aircraft while its engines are off.'],
	belt: ['Belt loader', 'Lifts bags into the hold.'],
	tractor: ['Baggage tractor', 'Tows carts of bags between the terminal and the aircraft.'],
	fuel: ['Fuel dispenser', 'Pumps fuel from pipes under the apron into the wings.'],
	catering: ['Catering truck', 'Raises its box to a door to load meals and drinks.'],
	stairs: ['Passenger stairs', 'Steps up to the door where there is no jet bridge.'],
	apronbus: ['Apron bus', 'Carries passengers between the terminal and aircraft parked away from it.'],
	pushtug: ['Pushback tug', 'Pushes the aircraft backwards off its stand.'],
	marshaller: ['Marshaller', 'Guides the aircraft onto its stand with hand signals.'],
	walker: ['Wing walker', 'Watches the wing tips while the aircraft is pushed back.'],
	ops: ['Operations car', 'Drives round the apron and taxiways checking that all is clear.'],
	car: ['Car', 'On the roads to and from the terminals.'],
	cab: ['Taxi', 'Brings passengers to the terminals and takes them home.'],
	coach: ['Bus', 'A BMTC bus, drawn where it reported a few minutes ago.'],
	bridge: ['Jet bridge', 'A covered walkway that reaches from the terminal to the aircraft door.'],
	tower: ['Control tower', 'Air traffic controllers here clear each aircraft to taxi, take off and land.'],
	firestation: ['Fire station', 'Rescue and fire crews, ready for every take-off and landing.'],
	firetender: ['Fire tender', 'Races to any part of the runways in an emergency.'],
	statue: ['Statue of Prosperity', 'Kempegowda, who founded Bengaluru, in bronze, 33 m tall.'],
}
/** Kinds drawn under another name: the turnaround's (public/aircraft3d.js SERVICE) and the traffic's (public/traffic.js). */
const SAME = { turnaround: { tug: 'tractor', belt2: 'belt', bus: 'apronbus' }, traffic: { bus: 'coach' } }
/** The THINGS entry for a kind drawn as `from` ('turnaround', 'traffic' or neither). */
export const thingKind = (kind, from) => SAME[from]?.[kind] ?? kind
/** The two lines of a thing's card, { name, does }, or undefined for a kind with no entry. */
export const thingCard = (kind) => THINGS[kind] && { name: THINGS[kind][0], does: THINGS[kind][1] }
