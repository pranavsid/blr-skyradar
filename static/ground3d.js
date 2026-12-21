// Life on the ground round the aircraft: the turnaround on each stand, BMTC's airport buses where they really are,
// and traffic that is made up (apron buses, ops cars and baggage tractors airside; cars on the roads round the
// terminal) so the airport looks worked. Drawn by fleet3d.js with the Tiny BLR vehicle models (notacp/tiny-blr,
// GPL-2.0-or-later); the turnaround's choreography follows its public/shared turnaround spots (aircraft3d.js
// buildService). Roads: the airport's map (Scene.mapData), © OpenStreetMap contributors (ODbL).
// This file is a derived work of Tiny BLR, distributed under the same licence (GPL-2.0-or-later).
(function () {
  const D2R = Math.PI / 180;
  const M_LAT = 111320;
  const mLon = (lat) => 111320 * Math.cos(lat * D2R);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return ((h >>> 0) % 100000) / 100000; };
  const TERMINAL = window.AIRPORT.scene.terminal;
  const LANDSIDE_KINDS = new Set(['trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link', 'tertiary', 'tertiary_link']);

  // ------------------------------------------------------------------ turnaround
  // Order as aircraft3d.js SERVICE: gpu, belt, tug (the baggage train), fuel, catering, belt2, stairs, bus.
  // Windows are fractions of the turnaround: unloading and deboarding first, then fuel and catering, then loading
  // and boarding, and the pushback tug at the end.
  const WINDOWS = [
    [[0.02, 0.97]], // ground power
    [[0.05, 0.88]], // forward belt loader
    [[0.08, 0.32], [0.5, 0.86]], // baggage train: off, then on
    [[0.3, 0.6]], // fuel
    [[0.24, 0.55]], // catering
    [[0.07, 0.85]], // rear loader (widebodies)
    [[0.02, 0.9]], // stairs (remote stands)
    [[0.04, 0.18], [0.66, 0.84]], // apron bus: deboarding, boarding (remote stands)
  ];
  const IN_S = 45, OUT_S = 30;
  let bridged = null; // stand ref -> true when a jet bridge reaches it

  function standBridges() {
    const j = window.Scene && Scene.osm;
    if (!j) return null;
    const ends = [];
    for (const b of j.jet_bridges || []) for (const q of [b.path[0], b.path[b.path.length - 1]]) ends.push(q);
    const out = new Map();
    for (const s of j.stands || []) {
      const [lon, lat] = s.pos;
      let near = Infinity;
      for (const q of ends) near = Math.min(near, Math.hypot((q[0] - lon) * mLon(lat), (q[1] - lat) * M_LAT));
      out.set(s.ref, near < 55);
    }
    return out;
  }

  /** The turnaround for a parked plane at `nowS`: { crew: [8 values, 0 away to 1 at work], tug }. */
  function turnaround(p, nowS, L) {
    if (!bridged) bridged = standBridges();
    const wide = (L || 38) > 52;
    const T = (wide ? 80 : 40) * 60;
    const h = hash(p.icao24 || p.callsign || '');
    const gap = (15 + 60 * h) * 60; // then stands quiet until its next flight
    let e;
    if (p.parked_since && !p.parked_assumed) e = nowS - p.parked_since;
    else e = (nowS + h * 7919) % (T + gap); // first seen already parked: somewhere in a turn, by its own clock
    if (e > T + gap) e %= T + gap;
    const remote = p.stand ? !(bridged && bridged.get(p.stand)) : false;
    const crew = WINDOWS.map((ws, v) => {
      if (v === 5 && !wide) return 0;
      if (v >= 6 && !remote) return 0;
      let on = 0;
      for (const [a, b] of ws) {
        const s0 = a * T, s1 = b * T;
        if (e < s0 || e > s1) continue;
        // drives in and sets to work over IN_S, stops work and drives off over OUT_S (fleet3d.js pose)
        on = Math.max(on, Math.min(clamp((e - s0) / IN_S, 0, 1), clamp((s1 - e) / OUT_S, 0, 1)));
      }
      return on;
    });
    const tug = (e > 0.95 * T && e < T + 60) || (p.velocity || 0) > 0.3;
    return {crew, tug};
  }

  // ------------------------------------------------------------------ road network
  let net = null; // {ways: [{path:[[x,y]], len:[cum m], oneway, side}], at: Map(vertexKey -> [[way, index]]), grid}
  const ORIGIN = TERMINAL;
  const toM = (lon, lat) => [(lon - ORIGIN[0]) * mLon(ORIGIN[1]), (lat - ORIGIN[1]) * M_LAT];
  const toLL = (x, y) => [ORIGIN[0] + x / mLon(ORIGIN[1]), ORIGIN[1] + y / M_LAT];
  const vkey = (q) => `${Math.round(q[0] * 2)},${Math.round(q[1] * 2)}`; // half-metre cells
  const CELL = 80;

  function inside(pt, poly) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [x1, y1] = poly[j], [x2, y2] = poly[i];
      if ((y1 > pt[1]) !== (y2 > pt[1]) && pt[0] < x1 + ((pt[1] - y1) * (x2 - x1)) / (y2 - y1)) c = !c;
    }
    return c;
  }

  /**
   * OpenStreetMap has no airside road along most of the terminal frontage, where apron vehicles actually run (the
   * head-of-stand road): one is laid through the jet bridges' roots, 8 m out from the building, as [[lon, lat]] paths.
   */
  function headOfStand(j) {
    const terms = (j.terminals || []).map((t) => t.poly.map((q) => toM(q[0], q[1])));
    const distTo = (q) => {
      let d = Infinity;
      for (const poly of terms) for (let i = 1; i < poly.length; i++) {
        const a = poly[i - 1], b = poly[i], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1;
        const t = clamp(((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2, 0, 1);
        d = Math.min(d, Math.hypot(q[0] - a[0] - dx * t, q[1] - a[1] - dy * t));
      }
      return d;
    };
    const pts = [];
    for (const b of j.jet_bridges || []) {
      const p = b.path.map((q) => toM(q[0], q[1]));
      let root = p[0], tip = p[p.length - 1];
      if (distTo(tip) < distTo(root)) [root, tip] = [tip, root];
      const dx = tip[0] - root[0], dy = tip[1] - root[1], l = Math.hypot(dx, dy) || 1;
      pts.push([root[0] + (dx / l) * 8, root[1] + (dy / l) * 8]);
    }
    // chain the roots, nearest next, into roads; a gap of more than 160 m starts another
    const left = pts.slice().sort((a, b) => a[0] - b[0]);
    const chains = [];
    while (left.length) {
      const chain = [left.shift()];
      for (;;) {
        const end = chain[chain.length - 1];
        let bi = -1, bd = 160;
        left.forEach((q, i) => { const d = Math.hypot(q[0] - end[0], q[1] - end[1]); if (d < bd) { bd = d; bi = i; } });
        if (bi < 0) break;
        chain.push(left.splice(bi, 1)[0]);
      }
      if (chain.length > 1) chains.push(chain);
    }
    return chains.map((c) => c.map((q) => toLL(q[0], q[1])));
  }

  function buildNet(roads, aprons, extra) {
    roads = roads.concat(extra.map((path, i) => ({id: -1 - i, kind: 'service', oneway: false, path, airside: true})));
    const ways = [];
    const at = new Map();
    const grid = new Map();
    for (const r of roads) {
      const lonlat = r.path;
      const airside = r.airside || (r.kind === 'service' && lonlat.some((q) => aprons.some((a) => inside(q, a))));
      const near = lonlat.some((q) => Math.hypot((q[0] - TERMINAL[0]) * mLon(TERMINAL[1]), (q[1] - TERMINAL[1]) * M_LAT) < 5500);
      const side = airside ? 'air' : LANDSIDE_KINDS.has(r.kind) && near ? 'land' : r.kind === 'service' || !near ? null : 'minor';
      if (!side) continue;
      const path = lonlat.map((q) => toM(q[0], q[1]));
      const len = [0];
      for (let i = 1; i < path.length; i++) len.push(len[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
      if (len[len.length - 1] < 5) continue;
      const w = ways.length;
      ways.push({path, len, oneway: r.oneway, side, kind: r.kind, front: !!r.airside});
      path.forEach((q, i) => {
        const k = vkey(q);
        if (!at.has(k)) at.set(k, []);
        at.get(k).push([w, i]);
        if (i) {
          const a = path[i - 1];
          for (let cx = Math.floor(Math.min(a[0], q[0]) / CELL); cx <= Math.floor(Math.max(a[0], q[0]) / CELL); cx++)
            for (let cy = Math.floor(Math.min(a[1], q[1]) / CELL); cy <= Math.floor(Math.max(a[1], q[1]) / CELL); cy++) {
              const gk = `${cx},${cy}`;
              if (!grid.has(gk)) grid.set(gk, []);
              grid.get(gk).push([w, i]);
            }
        }
      });
    }
    return {ways, at, grid};
  }

  /** Nearest point on a drivable road within maxM of metre point q: {x, y, hdg (deg)} or null. */
  function snap(q, maxM) {
    let best = null, bd = maxM;
    const cx = Math.floor(q[0] / CELL), cy = Math.floor(q[1] / CELL);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      for (const [w, k] of net.grid.get(`${cx + i},${cy + j}`) || []) {
        const a = net.ways[w].path[k - 1], b = net.ways[w].path[k];
        const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1;
        const t = clamp(((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2, 0, 1);
        const x = a[0] + dx * t, y = a[1] + dy * t, d = Math.hypot(q[0] - x, q[1] - y);
        if (d < bd) { bd = d; best = {x, y, hdg: Math.atan2(dx, dy) / D2R}; }
      }
    }
    return best;
  }

  // ------------------------------------------------------------------ made-up traffic
  const AIRSIDE = [['apron_bus', 10], ['ops_car', 6], ['baggage_tractor', 14], ['fuel_dispenser', 3], ['catering_truck', 3], ['tug', 4]];
  const CARS = ['car_swift', 'car_dzire', 'car_creta', 'car_innova', 'car_saloon'];
  const LEN = {baggage_cart: 3, apron_bus: 13.5, ops_car: 4.5, baggage_tractor: 3.2, fuel_dispenser: 8, catering_truck: 9, tug: 6, car_swift: 3.9, car_dzire: 4, car_creta: 4.3, car_innova: 4.7, car_saloon: 4.6, city_bus: 12, bus_volvo_8400: 12, bus_tata_starbus_ev: 12, bus_switch_eiv12: 12};
  const movers = [];
  let rnd = 12345;
  const rand = () => ((rnd = (Math.imul(rnd, 1103515245) + 12345) >>> 0) / 4294967296);

  function place(m, side) {
    const pool = net.ways.map((w, i) => [w, i]).filter(([w]) => w.side === side);
    if (!pool.length) return false;
    // longer roads get more traffic, up to a point; the terminal frontage most of all
    const weight = (w) => Math.min(1200, w.len[w.len.length - 1]) * (w.front ? 5 : 1);
    const total = pool.reduce((s, [w]) => s + weight(w), 0);
    let r = rand() * total;
    for (const [w, i] of pool) {
      r -= weight(w);
      if (r <= 0) { m.w = i; m.s = rand() * w.len[w.len.length - 1]; m.dir = w.oneway || rand() < 0.5 ? 1 : -1; return true; }
    }
    return false;
  }

  function spawn() {
    for (const [veh, n] of AIRSIDE) for (let i = 0; i < n; i++) {
      const m = {veh, side: 'air', speed: veh === 'tug' || veh === 'fuel_dispenser' ? 5 : 7 + rand() * 2, carts: veh === 'baggage_tractor' ? 2 + Math.floor(rand() * 3) : 0};
      if (place(m, 'air')) movers.push(m);
    }
    for (let i = 0; i < 70; i++) {
      const m = {veh: CARS[i % CARS.length], side: 'land', speed: 11 + rand() * 7};
      if (place(m, 'land')) movers.push(m);
    }
  }

  /** Moves mover m `ds` metres along its road, turning onto a joining road (of the same side) at a junction. */
  function advance(m, ds) {
    let guard = 0;
    while (ds > 0 && guard++ < 8) {
      const w = net.ways[m.w], end = w.len[w.len.length - 1];
      const target = m.dir > 0 ? end : 0;
      const room = Math.abs(target - m.s);
      if (ds < room) { m.s += ds * m.dir; return; }
      ds -= room;
      m.s = target;
      // at the end of this way: carry on along another that meets it here, else turn round
      const q = w.path[m.dir > 0 ? w.path.length - 1 : 0];
      const opts = (net.at.get(vkey(q)) || []).filter(([o, i]) => o !== m.w && net.ways[o].side === m.side && !(net.ways[o].oneway && i === net.ways[o].path.length - 1));
      if (opts.length) {
        const [o, i] = opts[Math.floor(rand() * opts.length)];
        const ow = net.ways[o];
        m.w = o;
        m.dir = ow.oneway ? 1 : i === 0 ? 1 : i === ow.path.length - 1 ? -1 : rand() < 0.5 ? 1 : -1;
        m.s = ow.len[i];
      } else if (!w.oneway) m.dir = -m.dir;
      else { place(m, m.side); return; }
    }
  }

  /** Where mover m is: metres, heading, driving on the left. */
  function poseOf(w, s, dir) {
    let i = 1;
    while (i < w.len.length - 1 && w.len[i] < s) i++;
    const a = w.path[i - 1], b = w.path[i];
    const t = clamp((s - w.len[i - 1]) / (w.len[i] - w.len[i - 1] || 1), 0, 1);
    let dx = b[0] - a[0], dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    dx /= l; dy /= l;
    if (dir < 0) { dx = -dx; dy = -dy; }
    const lane = w.oneway ? 0 : 1.9; // keep left
    return {x: a[0] + (b[0] - a[0]) * t - dy * lane, y: a[1] + (b[1] - a[1]) * t + dx * lane, hdg: Math.atan2(dx, dy) / D2R};
  }

  // ------------------------------------------------------------------ BMTC buses
  const buses = new Map(); // id -> {from:[x,y], to:[x,y], at, hdg, route, veh}
  let busFetch = -Infinity;
  async function pollBuses(mode) {
    try {
      const r = await fetch(`/api/buses?mode=${mode || 'live'}`, {cache: 'no-store'});
      if (!r.ok) return;
      const j = await r.json();
      const seen = new Set();
      const t = performance.now();
      for (const b of j.buses || []) {
        seen.add(b.id);
        const q = toM(b.lon, b.lat);
        const old = buses.get(b.id);
        const kia = /^KIA/i.test(b.route || '');
        const h = hash(b.id);
        const veh = kia ? (h < 0.75 ? 'bus_volvo_8400' : 'bus_switch_eiv12') : h < 0.6 ? 'city_bus' : 'bus_tata_starbus_ev';
        if (old) Object.assign(old, {from: old.cur || old.to, to: q, at: t, bearing: b.bearing, route: b.route});
        else buses.set(b.id, {from: q, to: q, cur: q, at: t, hdg: b.bearing ?? 0, bearing: b.bearing, route: b.route, veh, airport: b.airport});
      }
      for (const k of [...buses.keys()]) if (!seen.has(k)) buses.delete(k);
    } catch (e) { /* the bus feed is optional */ }
  }

  // ------------------------------------------------------------------ per frame
  let lastT = 0;
  let loading = null;
  function load() {
    if (loading) return;
    loading = Promise.all([Scene.mapData.then((m) => (m && m.roads) || {roads: []}), Scene.ready]).then(([roads]) => {
      const j = Scene.osm || {};
      net = buildNet(roads.roads || [], j.aprons || [], headOfStand(j));
      spawn();
    }).catch((e) => console.warn('ground3d: no roads', e));
  }

  /**
   * The vehicles to draw this frame, as fleet3d items. `ppmAt(lon, lat)` is CSS pixels per metre there; `mode` is the
   * radar's data mode, for the bus feed.
   */
  function items(ppmAt, mode) {
    load();
    const t = performance.now();
    const dt = lastT ? clamp((t - lastT) / 1000, 0, 0.25) : 0;
    lastT = t;
    if (window.AIRPORT.watched && t - busFetch > 30000) { busFetch = t; pollBuses(mode); }
    const out = [];
    if (!net) return out;
    const add = (veh, x, y, hdg, minPx, cap, extra) => {
      const [lon, lat] = toLL(x, y);
      const ppm = ppmAt(lon, lat);
      if (!ppm) return;
      const L = LEN[veh] || 5;
      const k = clamp(minPx / (L * ppm), 1, cap);
      if (L * ppm * k < 3) return; // smaller than a few pixels: noise
      out.push({key: `veh|${veh}`, veh, lon, lat, z: 0, track: hdg, pitch: 0, roll: 0, k, L, ppm, hl: 0, lit: 1, ...extra});
    };
    for (const m of movers) {
      advance(m, m.speed * dt);
      const w = net.ways[m.w];
      const ps = poseOf(w, m.s, m.dir);
      m.hdg = m.hdg === undefined ? ps.hdg : m.hdg + (((ps.hdg - m.hdg + 540) % 360) - 180) * Math.min(1, dt * 6);
      add(m.veh, ps.x, ps.y, m.hdg, 0, m.side === 'air' ? 1.6 : 1.3);
      // a baggage tractor's carts follow it along the road, 3.6 m apart
      for (let c = 1; c <= m.carts; c++) {
        const sc = m.s - m.dir * (0.6 + 3.6 * c);
        if (sc < 0 || sc > w.len[w.len.length - 1]) break;
        const pc = poseOf(w, sc, m.dir);
        add('baggage_cart', pc.x, pc.y, pc.hdg, 0, 1.6);
      }
    }
    for (const b of buses.values()) {
      // a steady glide across the whole 30 s between bus polls, so buses never stop and start between reports
      const k = clamp((t - b.at) / 30000, 0, 1), e = k;
      let q = [b.from[0] + (b.to[0] - b.from[0]) * e, b.from[1] + (b.to[1] - b.from[1]) * e];
      const sn = snap(q, 25);
      let hdg = b.bearing ?? b.hdg;
      const moved = Math.hypot(b.to[0] - b.from[0], b.to[1] - b.from[1]);
      if (sn) {
        q = [sn.x, sn.y];
        // the road's direction, the way the bus is going
        const want = moved > 3 ? Math.atan2(b.to[0] - b.from[0], b.to[1] - b.from[1]) / D2R : hdg;
        hdg = Math.abs(((sn.hdg - want + 540) % 360) - 180) < 90 ? sn.hdg : sn.hdg + 180;
        q = [q[0] - Math.cos(hdg * D2R) * 1.9, q[1] + Math.sin(hdg * D2R) * 1.9]; // keep left
      }
      b.hdg = b.hdg + (((hdg - b.hdg + 540) % 360) - 180) * Math.min(1, dt * 3);
      b.cur = q;
      add(b.veh, q[0], q[1], b.hdg, 16, 12, {bus: b});
    }
    return out;
  }

  window.Ground3D = {turnaround, items, get buses() { return buses; }, get net() { return net; }, get movers() { return movers; }};
})();
