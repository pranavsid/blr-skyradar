// Aircraft sizes and airline colours, shared by the server (for stand spacing) and the page (for drawing).
import { AIRFRAMES } from './airframes.js'

/**
 * [wingspan, length] in metres by ICAO type, for the types not measured in airframes.js (which holds the rest: a type
 * is in one table or the other, never both). Read them through `size()`.
 */
export const DIMS = {
	A19N: [35.8, 33.8], A319: [35.8, 33.8],
	B39M: [35.9, 42.2],
	B78X: [60.1, 68.3], A306: [44.8, 54.1],
	A339: [64, 63.7], A343: [60.3, 63.7], A388: [79.8, 72.7],
	AT72: [27.05, 27.17], AT75: [27.05, 27.17], DH8D: [28.4, 32.8],
	E190: [28.7, 36.2], E195: [28.7, 38.7], E290: [33.7, 36.2], E295: [35.1, 41.5],
	CRJ7: [23.2, 32.5], CRJ9: [24.9, 36.4], BCS1: [35.1, 35], BCS3: [35.1, 38.7],
	C208: [15.9, 11.5], B350: [17.7, 14.2], PC12: [16.3, 14.4], E35L: [21.2, 26.3], GLF6: [30.4, 30.4], GL7T: [31.7, 33.9],
	CL60: [19.6, 20.9], C56X: [17, 16], C68A: [22, 19], F2TH: [19.3, 20.2], F900: [19.3, 20.2], IL76: [50.5, 46.6],
	// Dimensions from the ICAO Doc 8643 listings (doc8643.com); the HTT-40 from HAL's product page.
	AN32: [29.2, 23.8], D228: [17, 16.6], A748: [30, 20.4], GA5C: [26.7, 28.2], HT40: [11, 10.06],
	// An unmanned aircraft of no stated type: drawn small, not to any real size.
	DRON: [14, 8],
}
/** The same by ADS-B emitter category, for types not listed. */
export const CATEGORY_DIMS = { A1: [11, 9], A2: [20, 20], A3: [35.8, 38], A4: [38, 47], A5: [62, 65], A7: [12, 13] }
export const QUADS = new Set(['A388', 'B744', 'B748', 'A343', 'IL76'])
export const PROPS = new Set(['AT72', 'AT75', 'AT76', 'DH8D', 'C208', 'B350', 'PC12', 'AN32', 'D228', 'A748', 'HT40'])
/**
 * Propeller aircraft laid out unlike the ATR (high wing, T-tail, a propeller on each wing): a low wing, a tailplane on
 * the fuselage, one propeller in the nose, and how many blades each propeller has.
 */
export const LAYOUT = {
	AN32: { lowTail: true, blades: 4 },
	D228: { lowTail: true, blades: 4 },
	A748: { lowWing: true, lowTail: true, blades: 4 },
	HT40: { lowWing: true, lowTail: true, noseProp: true, blades: 4 },
	C208: { noseProp: true, lowTail: true, blades: 3 },
	PC12: { lowWing: true, noseProp: true, blades: 4 },
}
/** Types with upturned wingtips: sharklets, blended and split winglets, and the A350's curved tips. */
export const WINGLETS = new Set(['GA5C', 'A19N', 'A20N', 'A21N', 'B738', 'B739', 'B38M', 'B39M', 'B752', 'B763', 'A359', 'A35K', 'A332', 'A333', 'A339', 'A343', 'E290', 'E295', 'CRJ7', 'CRJ9', 'E35L', 'GLF6', 'GL7T', 'CL60', 'C56X', 'C68A'])

/**
 * An aircraft's size: the one place the server (stands, footprints, queues), the replay and the page (the drawn model,
 * its wheels) read it from. Measured in airframes.js where the type is there, else from DIMS, else by its ADS-B
 * category. { span, length, noseGear: nose tip to nose wheel, wheelbase: nose wheel to main wheels, measured }, metres;
 * where airframes.js gives no gear, by class proportions (a turboprop's nose wheel 10 % of its length back and its main
 * wheels 40 % behind that; a jet's 12 %, and 34 %, or 38 % on a widebody).
 */
export function size(type, category) {
	const a = AIRFRAMES[type]
	const [span, length] = a?.S ? [a.S, a.L] : DIMS[type] ?? CATEGORY_DIMS[category] ?? CATEGORY_DIMS.A3
	const prop = PROPS.has(type)
	return {
		span, length, measured: !!a?.S,
		noseGear: a?.noseGear ?? (prop ? 0.1 : 0.12) * length,
		wheelbase: a?.base ?? (prop ? 0.4 : span > 44 ? 0.38 : 0.34) * length,
	}
}
/** Whether a type's size is known (in either table), not taken from its category. */
export const known = (type) => !!(AIRFRAMES[type]?.S || DIMS[type])
/** [wingspan, length], metres, as `size()` has them. */
export const dims = (type, category) => {
	const s = size(type, category)
	return [s.span, s.length]
}

/**
 * Airlines by ICAO callsign prefix: IATA code, name and paint (fin, fuselage, belly, engine cowls, winglets, titles and
 * where they stand), and the mark on the fin. The four that are 82 % of BLR's traffic are described from memory of
 * their present schemes (docs/MODELS.md §6.2); no photograph was traced.
 */
export const AIRLINES = {
	IGO: { iata: '6E', name: 'IndiGo', tail: '#1b2a8a', belly: '#1b2a8a', engine: '#24358f', winglet: '#1b2a8a', art: 'dots', titleAt: 0.26, titleSize: 0.1 },
	AIC: { iata: 'AI', name: 'Air India', tail: '#c8102e', body: '#fbf8f1', belly: '#b01028', engine: '#c8102e', winglet: '#c8102e', art: 'vista', title: 'AIR INDIA', titleAt: 0.2, titleSize: 0.15 },
	AXB: { iata: 'IX', name: 'Air India Express', tail: '#f26b21', engine: '#f26b21', winglet: '#12a5a0', titleAt: 0.14, titleSize: 0.1 },
	AKJ: { iata: 'QP', name: 'Akasa Air', tail: '#ff6a13', text: '#5b2a86', engine: '#ff6a13', winglet: '#ff6a13', titleAt: 0.2, titleSize: 0.12 },
	SEJ: { iata: 'SG', name: 'SpiceJet', tail: '#d7212e', belly: '#f7b500' },
	LLR: { iata: '9I', name: 'Alliance Air', tail: '#e2231a' },
	SDG: { iata: 'S5', name: 'Star Air', tail: '#c0392b' },
	FLG: { iata: 'IC', name: 'Fly91', tail: '#0d5fa8' },
	BDA: { iata: 'BZ', name: 'Blue Dart', tail: '#0b3a8f', body: '#e8eef8' },
	UAE: { iata: 'EK', name: 'Emirates', tail: '#ffffff', text: '#d71921', art: 'flag' },
	QTR: { iata: 'QR', name: 'Qatar Airways', tail: '#5c0632', body: '#ecebe8' },
	ETD: { iata: 'EY', name: 'Etihad', tail: '#bd8b13', body: '#f3ead8' },
	SIA: { iata: 'SQ', name: 'Singapore Airlines', tail: '#1d2f6f', art: 'bird' },
	THA: { iata: 'TG', name: 'Thai Airways', tail: '#5b2d8c' },
	DLH: { iata: 'LH', name: 'Lufthansa', tail: '#0b1f4f' },
	BAW: { iata: 'BA', name: 'British Airways', tail: '#0b2b6b', belly: '#0b2b6b' },
	CPA: { iata: 'CX', name: 'Cathay Pacific', tail: '#0e6b62' },
	KLM: { iata: 'KL', name: 'KLM', tail: '#00a1de', body: '#bfe6f7' },
	AFR: { iata: 'AF', name: 'Air France', tail: '#0a2a66' },
	MAS: { iata: 'MH', name: 'Malaysia Airlines', tail: '#0b2e6f' },
	SVA: { iata: 'SV', name: 'Saudia', tail: '#0d6b3c', body: '#f1ead9' },
	GFA: { iata: 'GF', name: 'Gulf Air', tail: '#b08d57' },
	OMA: { iata: 'WY', name: 'Oman Air', tail: '#12a0a6' },
	KAC: { iata: 'KU', name: 'Kuwait Airways', tail: '#0b63b6' },
	ALK: { iata: 'UL', name: 'SriLankan', tail: '#b4122b' },
	ABY: { iata: 'G9', name: 'Air Arabia', tail: '#d7262d' },
	FDB: { iata: 'FZ', name: 'flydubai', tail: '#f58220', belly: '#0b63b6' },
	TGW: { iata: 'TR', name: 'Scoot', tail: '#ffd400', body: '#fff7c2' },
	MXD: { iata: 'OD', name: 'Batik Air Malaysia', tail: '#c8102e' },
	VJC: { iata: 'VJ', name: 'VietJet', tail: '#e31e25', belly: '#ffd400' },
	AIQ: { iata: 'FD', name: 'Thai AirAsia', tail: '#e31e25', body: '#e31e25' },
	JAL: { iata: 'JL', name: 'Japan Airlines', tail: '#c8102e' },
	ETH: { iata: 'ET', name: 'Ethiopian', tail: '#0f8a3c' },
	QFA: { iata: 'QF', name: 'Qantas', tail: '#e0001b' },
	VIR: { iata: 'VS', name: 'Virgin Atlantic', tail: '#c8102e' },
	THY: { iata: 'TK', name: 'Turkish Airlines', tail: '#c8102e' },
	FDX: { iata: 'FX', name: 'FedEx', tail: '#4d148c' },
}
const BY_IATA = Object.fromEntries(Object.entries(AIRLINES).map(([icao, a]) => [a.iata, { icao, ...a }]))
const PLAIN = { tail: '#6f7f95', body: '#ffffff' }

/** Paint for an aircraft, from its callsign (IGO478) or its flight number's airline code (6E). */
export function livery(callsign, iata) {
	const a = AIRLINES[(callsign ?? '').slice(0, 3)] ?? BY_IATA[iata] ?? PLAIN
	return { tail: a.tail, body: a.body ?? '#ffffff', belly: a.belly ?? '#d9dde3', engine: a.engine ?? '#c9d0d9', winglet: a.winglet, text: a.text, art: a.art, name: a.name, title: a.title, titleAt: a.titleAt, titleSize: a.titleSize }
}
/** IGO478 -> 6E478, or undefined when the airline is not known or the callsign is not a plain number. */
export function flightNumber(callsign) {
	const m = /^([A-Z]{3})0*(\d{1,4})$/.exec(callsign ?? '')
	const a = m && AIRLINES[m[1]]
	return a ? a.iata + m[2] : undefined
}
