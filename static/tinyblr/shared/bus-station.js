// The airport's bus station as OpenStreetMap maps it (© OpenStreetMap contributors, ODbL): made by
// tools/data/bus-station.mjs on 2026-12-16, from way 393790443 and the stops round it. In the map's metres (x east, y north).
// paved: the station's paved area. canopies: its two roofs. lanes: its bus lanes ("Bus Route", one way, eastbound).
// bays: each a shelter and the stop position on the lane beside it, by the route that uses it (as BMTC's GTFS names
// the route without its dash: KIA-8C is KIA8C).
export const BUS_STATION = {
	paved: [[250.7,105.7],[243.5,79.5],[194.2,80],[90.8,81.2],[91.3,108.1]],
	canopies: [[[247.9,103.5],[247.9,100.6],[133.1,101.9],[133.1,104.9]],[[121.9,91.6],[243.4,90.4],[243.3,87.2],[121.8,88.4]]],
	lanes: [[[-35.3,73.4],[0.2,73.2],[94.6,72]],[[94.6,72],[120.6,95.9],[161.4,95.4],[176.6,95.2],[188,95]],[[94.6,72],[157,71.7],[165,73.9],[170.1,76.7],[179.8,78.5],[210.3,78],[224.4,77.8],[244.2,77.5],[274,75.8]],[[188,95],[211.5,94.6],[224.2,94.3],[237.8,94.1],[248.8,93.9],[253.4,93.2],[274.2,90.4]]],
	bays: [
		{"code":"KIA10","shelter":[224.3,99.7],"stop":[224.2,94.3]},
		{"code":"KIA15","shelter":[161.4,100.8],"stop":[161.4,95.4]},
		{"code":"KIA4A","shelter":[176.7,100.1],"stop":[176.6,95.2]},
		{"code":"KIA5","shelter":[211.6,99.7],"stop":[211.5,94.6]},
		{"code":"KIA7A","shelter":[194.7,87.3],"stop":[194.2,80]},
		{"code":"KIA8","shelter":[210,87],"stop":[210.3,78]},
		{"code":"KIA8C","shelter":[159.5,87],"stop":[159.1,73.2]},
		{"code":"KIA9","shelter":[224.4,86.3],"stop":[224.4,77.8]},
		{"code":"Mysore Flybus","shelter":[237.9,99.4],"stop":[237.8,94.1]},
	],
}
