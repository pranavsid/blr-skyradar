/* Diorama scene for the BLR radar: time-of-day palettes, a warm OpenFreeMap basemap, the airport
 * drawn from OpenStreetMap (the airport's map, /api/airport/map), a cloud "island" around the field and aircraft
 * navigation lights. Exposes window.Scene; static/app.js does the flying.
 *
 * Inspired by the diorama feel of Tiny SFO (tinysfo.com). No code or artwork is copied from it:
 * every colour, shape and texture here is generated from OSM data and code in this file.
 */
(() => {
  'use strict';
  const {SolidPolygonLayer, PolygonLayer, PathLayer, ScatterplotLayer, ColumnLayer, PathStyleExtension} = deck;
  const D2R = Math.PI / 180;
  const R = 6371008.8;
  const mLat = R * D2R;
  const mLon = (lat) => R * D2R * Math.cos(lat * D2R);
  const off = (lon, lat, e, n) => [lon + e / mLon(lat), lat + n / mLat];
  const hex = (h, a = 255) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), a];

  // ---------------------------------------------------------------- palettes
  // day: soft paper-model colours; dusk and night: warm ground under a blue cast, lights on
  const PALETTES = {
    day: {
      land: '#ddd5c2', grass: '#c3cba3', wood: '#a9b88f', resid: '#d6cdb8', water: '#86b4c9', waterLine: '#79a7bd',
      road: '#f6f1e6', roadMajor: '#fffaf0', casing: '#c1b7a3', rail: '#a89e8c', building: '#cfc6b4', label: '#5b5348', halo: '#f4efe4',
      apron: '#cdc4b4', taxiway: '#8e939b', taxiLine: '#e0b12f', runway: '#5c6169', mark: '#ffffff',
      terminal: '#ddd6c9', airBuilding: '#d2c9b8', jet: '#b8bcc2', tower: '#e9e5de',
      ils: [100, 116, 139, 120], ilsActive: [37, 99, 235, 230], ring: [91, 83, 72, 60], rwyLabel: [70, 64, 56, 230],
      cloud: '#f5f7fa', cloudShade: '#d6dde6', cloudAlpha: 0.94,
      planeLabel: [40, 44, 52, 255], planeHalo: [255, 255, 255, 230],
      lights: false, ambient: 2.6, sun: 3.0, sunColor: [255, 248, 236], fill: 1.4, fillColor: [205, 220, 255],
    },
    dusk: {
      land: '#968677', grass: '#838a6a', wood: '#6f7a5d', resid: '#8e7f73', water: '#4f7089', waterLine: '#48677f',
      road: '#bcab9b', roadMajor: '#cdb9a5', casing: '#76695e', rail: '#6b6058', building: '#a19790', label: '#efe6dc', halo: '#5a4f47',
      apron: '#a39182', taxiway: '#575b69', taxiLine: '#d5a53a', runway: '#474a56', mark: '#f1f1f1',
      terminal: '#c5bfba', airBuilding: '#aaa29b', jet: '#8f939c', tower: '#cfc9c2',
      ils: [214, 211, 209, 90], ilsActive: [125, 211, 252, 230], ring: [255, 255, 255, 40], rwyLabel: [245, 240, 232, 220],
      cloud: '#a7a9bb', cloudShade: '#878aa1', cloudAlpha: 0.93,
      planeLabel: [250, 250, 252, 255], planeHalo: [40, 36, 48, 220],
      lights: true, ambient: 2.1, sun: 2.2, sunColor: [255, 196, 150], fill: 1.3, fillColor: [170, 180, 255],
    },
    night: {
      // lifted for legibility: the field reads clearly at night, with runways dark against a lighter apron
      land: '#5e5852', grass: '#525a47', wood: '#46503c', resid: '#5b544e', water: '#2a4659', waterLine: '#26404f',
      road: '#857a70', roadMajor: '#978a7c', casing: '#463e39', rail: '#6d645c', building: '#716b66', label: '#e6ded4', halo: '#2b2622',
      apron: '#786d64', taxiway: '#474b56', taxiLine: '#e0b54a', runway: '#30333b', mark: '#f0f0f0',
      terminal: '#9a96a0', airBuilding: '#7a7573', jet: '#7d818a', tower: '#a09aa0',
      ils: [170, 185, 205, 95], ilsActive: [125, 211, 252, 235], ring: [255, 255, 255, 40], rwyLabel: [245, 245, 248, 235],
      cloud: '#5d6577', cloudShade: '#454c5c', cloudAlpha: 0.9,
      planeLabel: [248, 250, 252, 255], planeHalo: [16, 18, 26, 235],
      lights: true, ambient: 2.0, sun: 1.6, sunColor: [200, 212, 255], fill: 1.3, fillColor: [160, 175, 235],
    },
  };

  /** 'day' | 'dusk' | 'night' from the local time at the airport (its UTC offset is in the airport record). */
  function timeOfDay(date = new Date()) {
    const h = ((date.getUTCHours() + date.getUTCMinutes() / 60 + window.AIRPORT.tz.offset_min / 60) % 24 + 24) % 24;
    if (h >= 6.75 && h < 17.75) return 'day';
    if ((h >= 5.75 && h < 6.75) || (h >= 17.75 && h < 19)) return 'dusk';
    return 'night';
  }

  // ---------------------------------------------------------------- basemap (OpenFreeMap vector tiles)
  function basemapStyle(p) {
    const line = (id, filter, color, w, extra = {}) => ({
      id, type: 'line', source: 'omt', 'source-layer': 'transportation', filter,
      layout: {'line-cap': 'round', 'line-join': 'round'},
      paint: {'line-color': color, 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 9, w[0], 13, w[1], 16, w[2], 18, w[3] ?? w[2] * 2, 20, w[4] ?? w[2] * 6], ...extra},
    });
    const major = ['match', ['get', 'class'], ['motorway', 'trunk', 'primary'], true, false];
    const minor = ['match', ['get', 'class'], ['secondary', 'tertiary', 'minor', 'service'], true, false];
    return {
      version: 8,
      glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
      sources: {omt: {type: 'vector', url: 'https://tiles.openfreemap.org/planet',
        attribution: '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'}},
      layers: [
        {id: 'background', type: 'background', paint: {'background-color': p.land}},
        {id: 'landcover-grass', type: 'fill', source: 'omt', 'source-layer': 'landcover',
          filter: ['match', ['get', 'class'], ['grass', 'farmland', 'wetland'], true, false], paint: {'fill-color': p.grass, 'fill-opacity': 0.7}},
        {id: 'landcover-wood', type: 'fill', source: 'omt', 'source-layer': 'landcover',
          filter: ['==', ['get', 'class'], 'wood'], paint: {'fill-color': p.wood, 'fill-opacity': 0.8}},
        {id: 'landuse-resid', type: 'fill', source: 'omt', 'source-layer': 'landuse',
          filter: ['match', ['get', 'class'], ['residential', 'suburb', 'neighbourhood', 'commercial', 'industrial'], true, false],
          paint: {'fill-color': p.resid, 'fill-opacity': 0.8}},
        {id: 'park', type: 'fill', source: 'omt', 'source-layer': 'park', paint: {'fill-color': p.grass, 'fill-opacity': 0.6}},
        {id: 'aerodrome', type: 'fill', source: 'omt', 'source-layer': 'aeroway',
          filter: ['==', ['get', 'class'], 'aerodrome'], paint: {'fill-color': p.grass, 'fill-opacity': 0.55}},
        {id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: {'fill-color': p.water}},
        {id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', paint: {'line-color': p.waterLine, 'line-width': 1.2}},
        line('road-minor', minor, p.road, [0.4, 1.4, 6, 11, 38]),
        line('road-major-casing', major, p.casing, [1.6, 4.5, 16, 30, 96]),
        line('road-major', major, p.roadMajor, [1, 3, 12, 25, 84]),
        line('rail', ['==', ['get', 'class'], 'rail'], p.rail, [0.6, 1.2, 2.5], {'line-dasharray': [3, 2]}),
        {id: 'building', type: 'fill-extrusion', source: 'omt', 'source-layer': 'building', minzoom: 13,
          paint: {'fill-extrusion-color': p.building, 'fill-extrusion-opacity': 0.85,
            'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6]}},
        {id: 'place', type: 'symbol', source: 'omt', 'source-layer': 'place',
          filter: ['match', ['get', 'class'], ['city', 'town', 'village', 'suburb'], true, false],
          layout: {'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']], 'text-font': ['Noto Sans Italic'],
            'text-size': ['match', ['get', 'class'], 'city', 14, 'town', 12, 11], 'text-letter-spacing': 0.04},
          paint: {'text-color': p.label, 'text-halo-color': p.halo, 'text-halo-width': 1.4, 'text-opacity': 0.85}},
      ],
    };
  }

  // ---------------------------------------------------------------- airport from OSM
  let OSM = null;
  let OSM_LIGHTS = null;
  let GROUND = null;
  // the airport's map: {airport: OSM geometry, roads: OSM roads, grade}, built by tools/build_airport.py
  const mapData = (window.AIRPORT.map_url ? fetch(window.AIRPORT.map_url).then((r) => (r.ok ? r.json() : null)) : Promise.resolve(null)).catch(() => null);
  const ready = mapData.then((m) => m && m.airport).then((j) => { if (!j) return; try { OSM_LIGHTS = buildLights(j); GROUND = buildGround(j); OSM = j; } catch (e) { console.warn('airport map', e); } }).catch(() => null);

  function along(path, stepM, cb) {
    let carry = 0;
    for (let i = 1; i < path.length; i++) {
      const [a, b] = [path[i - 1], path[i]];
      const e = (b[0] - a[0]) * mLon(a[1]), n = (b[1] - a[1]) * mLat;
      const len = Math.hypot(e, n);
      let d = carry;
      for (; d < len; d += stepM) cb(a[0] + (b[0] - a[0]) * d / len, a[1] + (b[1] - a[1]) * d / len);
      carry = d - len; // distance still to walk into the next segment
    }
  }

  /** Taxiway centreline lights (green), precomputed once: too many to rebuild per frame. */
  function buildLights(j) {
    const taxi = [];
    for (const t of j.taxiways) along(t.path, 32, (lon, lat) => taxi.length < 6000 && taxi.push([lon, lat]));
    const jets = j.jet_bridges.map((b) => ({path: b.path.map((q) => [q[0], q[1], 4.5])}));
    return {taxi, jets};
  }

  /** Markings and lights for the two runways (thresholds from app.js RUNWAYS). */
  function runwayDetail(runways, widthM) {
    const lines = [];      // {path, w}
    const dashes = [];     // centreline paths
    const edge = [], thr = [], end = [], appr = [];
    for (const r of runways) {
      const [w, e] = [r.w, r.e];
      const lat0 = (w[1] + e[1]) / 2;
      const de = (e[0] - w[0]) * mLon(lat0), dn = (e[1] - w[1]) * mLat;
      const len = Math.hypot(de, dn);
      const ux = de / len, uy = dn / len, px = -uy, py = ux;
      const P = (s, t) => off(w[0], w[1], ux * s + px * t, uy * s + py * t); // s along from west end, t left of centre
      dashes.push([P(60, 0), P(len - 60, 0)]);
      for (const [s0, dir] of [[0, 1], [len, -1]]) {
        // piano keys: 6 stripes each side of the centreline
        for (let k = 0; k < 6; k++) {
          for (const side of [1, -1]) {
            const t = side * (3 + k * 3.4);
            lines.push({path: [P(s0 + dir * 6, t), P(s0 + dir * 36, t)], w: 1.8});
          }
        }
        // aiming point blocks at 400 m
        for (const side of [1, -1]) lines.push({path: [P(s0 + dir * 400, side * 9), P(s0 + dir * 460, side * 9)], w: 9});
        // touchdown zone pairs
        for (const d of [150, 300, 600, 750]) {
          for (const side of [1, -1]) lines.push({path: [P(s0 + dir * d, side * 7), P(s0 + dir * (d + 22), side * 7)], w: 1.8});
        }
        // approach lights: 900 m centre row, crossbar at 300 m
        for (let d = 60; d <= 900; d += 30) appr.push(P(s0 - dir * d, 0));
        for (let t = -15; t <= 15; t += 3) appr.push(P(s0 - dir * 300, t));
      }
      for (let s = 0; s <= len; s += 60) { edge.push(P(s, widthM / 2 + 1.5)); edge.push(P(s, -widthM / 2 - 1.5)); }
      for (let t = -widthM / 2; t <= widthM / 2; t += 3) { thr.push(P(-1, t)); thr.push(P(len + 1, t)); end.push(P(1, t)); end.push(P(len - 1, t)); }
    }
    return {lines, dashes, edge, thr, end, appr};
  }
  let RWY = null;

  function airportLayers(p, runways, widthM, t, zoom = 13) {
    const L = [];
    if (OSM) {
      L.push(new SolidPolygonLayer({id: 'osm-aprons', data: OSM.aprons, getPolygon: (d) => d, getFillColor: hex(p.apron)}));
      L.push(new SolidPolygonLayer({id: 'osm-taxi-areas', data: OSM.taxiway_areas, getPolygon: (d) => d, getFillColor: hex(p.taxiway)}));
      L.push(new PathLayer({id: 'osm-taxiways', data: OSM.taxiways, getPath: (d) => d.path, getColor: hex(p.taxiway),
        widthUnits: 'meters', getWidth: 21, widthMinPixels: 1.2, jointRounded: true, capRounded: true}));
      L.push(new PathLayer({id: 'osm-taxi-lines', data: OSM.taxiways, getPath: (d) => d.path, getColor: hex(p.taxiLine, 210),
        widthUnits: 'meters', getWidth: 0.9, widthMinPixels: 0.6, jointRounded: true}));
    }
    // runways: asphalt, white markings
    RWY = RWY || runwayDetail(runways, widthM);
    L.push(new PathLayer({id: 'rwy-asphalt', data: runways, getPath: (r) => [r.w, r.e], getColor: hex(p.runway),
      widthUnits: 'meters', getWidth: widthM, widthMinPixels: 2, capRounded: false}));
    L.push(new PathLayer({id: 'rwy-marks', data: RWY.lines, getPath: (d) => d.path, getColor: hex(p.mark, 235),
      widthUnits: 'meters', getWidth: (d) => d.w, widthMinPixels: 0.5}));
    L.push(new PathLayer({id: 'rwy-centre', data: RWY.dashes, getPath: (d) => d, getColor: hex(p.mark, 230),
      widthUnits: 'meters', getWidth: 0.9, widthMinPixels: 0.6, getDashArray: [33, 22], dashJustified: false,
      extensions: [new PathStyleExtension({dash: true})]}));

    if (OSM) {
      // toy-like blocks: matte, a clear split between roof, sunny and shady walls, and an ink line on every edge
      // (drawn only from zoom 15, where the edges are far enough apart to read as outlines)
      // diffuse is solved per palette so a sunlit roof lands just under white instead of clipping (day light is strong)
      const amb = 0.18, toon = {ambient: amb, diffuse: Math.max(0.12, Math.min(0.55, (0.95 - amb * p.ambient) / (p.sun * 0.8 + p.fill * 0.45))),
        shininess: 0, specularColor: [0, 0, 0]};
      const edges = zoom >= 15, ink = (c) => hex(c).slice(0, 3).map((v) => Math.round(v * (p.lights ? 0.42 : 0.38))).concat(edges ? Math.round(255 * Math.min(1, (zoom - 15) / 1.2)) : 0);
      L.push(new PolygonLayer({id: 'osm-buildings', data: OSM.buildings, getPolygon: (d) => d.poly, extruded: true,
        getElevation: (d) => d.h, getFillColor: hex(p.airBuilding), stroked: false, material: toon,
        wireframe: edges, getLineColor: ink(p.airBuilding), updateTriggers: {getLineColor: [p.airBuilding, Math.round(zoom * 10)]}}));
      L.push(new PolygonLayer({id: 'osm-terminals', data: OSM.terminals, getPolygon: (d) => d.poly, extruded: true,
        getElevation: (d) => d.h, getFillColor: hex(p.terminal), stroked: false, material: toon,
        wireframe: edges, getLineColor: ink(p.terminal), updateTriggers: {getLineColor: [p.terminal, Math.round(zoom * 10)]}}));
      L.push(new PathLayer({id: 'osm-jet-bridges', data: OSM_LIGHTS.jets, getPath: (d) => d.path, getColor: hex(p.jet),
        widthUnits: 'meters', getWidth: 3.2, widthMinPixels: 1, billboard: false}));
      if (OSM.tower) {
        L.push(new ColumnLayer({id: 'osm-tower', data: [OSM.tower], getPosition: (d) => d.pos, getElevation: (d) => d.h,
          radius: 5, diskResolution: 10, extruded: true, getFillColor: hex(p.tower)}));
        L.push(new ColumnLayer({id: 'osm-tower-cab', data: [OSM.tower], getPosition: (d) => [d.pos[0], d.pos[1], d.h],
          getElevation: 7, radius: 10, diskResolution: 10, extruded: true, getFillColor: hex(p.lights ? '#f6e7b0' : '#9fb3c8')}));
      }
    }
    if (p.lights) {
      // light points shrink when zoomed out so they read as dots, not solid lines
      const k = Math.min(1, Math.max(0.35, (zoom - 12) / 3));
      const glow = (id, data, color, r) => new ScatterplotLayer({id, data, getPosition: (d) => d, radiusUnits: 'pixels',
        getRadius: r * k, getFillColor: color, radiusMinPixels: 0.5, updateTriggers: {getRadius: k}});
      if (OSM_LIGHTS && zoom > 13.6) L.push(glow('l-taxi', OSM_LIGHTS.taxi, [74, 222, 128, 190], 1.1));
      L.push(glow('l-edge', RWY.edge, [255, 247, 220, 230], 1.4));
      L.push(glow('l-thr', RWY.thr, [74, 222, 128, 240], 1.5));
      L.push(glow('l-end', RWY.end, [248, 80, 80, 240], 1.5));
      // approach lights: a running "rabbit" strobe sweeping toward each threshold twice a second
      const phase = (t * 2) % 1;
      L.push(new ScatterplotLayer({id: 'l-appr', data: RWY.appr, getPosition: (d) => d, radiusUnits: 'pixels',
        getRadius: (d, {index}) => (Math.abs(((index % 29) / 29) - (1 - phase)) < 0.05 ? 3.2 : 1.4),
        getFillColor: [255, 250, 235, 235], updateTriggers: {getRadius: Math.floor(phase * 20)}}));
    }
    return L;
  }

  // ---------------------------------------------------------------- aircraft navigation lights
  // measured from the normalised models (tools/paint_zones.py prints them)
  const SPAN = {a320: 33.3, a321: 33.9, b737: 35.8, b787: 59.6, a330: 58.8, a350: 64.5, b777: 60.3, a380: 79.8, atr: 27.1, bizjet: 23.7, fallback: 34};
  const LEN = {a320: 37.6, a321: 44.5, b737: 39.5, b787: 56.7, a330: 62.5, a350: 66.8, b777: 73.9, a380: 72.7, atr: 27.2, bizjet: 22, fallback: 37.6};

  function navLights(planes, scale, t, zOf, p) {
    const pts = [];
    const beacon = (t % 1.0) < 0.12;
    const strobe = (t % 1.3) < 0.06 || ((t % 1.3) > 0.16 && (t % 1.3) < 0.22);
    for (const pl of planes) {
      if (pl.parked) continue; // shut down on its stand
      const m = (pl.model || 'a320.glb').replace('.glb', '');
      const sc = pl.k || scale;
      const span = (pl.dims ? pl.dims[1] : SPAN[m] || 34) * sc, len = (pl.dims ? pl.dims[0] : LEN[m] || 37) * sc;
      const h = pl.disp.track * D2R, ch = Math.cos(h), sh = Math.sin(h);
      const at = (x, y, zz) => { const [lon, lat] = off(pl.disp.lon, pl.disp.lat, x * ch + y * sh, -x * sh + y * ch); return [lon, lat, zOf(pl.disp.alt) + zz * sc]; };
      const wy = -0.08 * len;
      pts.push({pos: at(-span / 2, wy, 4), c: [255, 64, 64, 255]});
      pts.push({pos: at(span / 2, wy, 4), c: [64, 255, 130, 255]});
      pts.push({pos: at(0, -len / 2, 6), c: [255, 255, 255, 220]});
      if (beacon) pts.push({pos: at(0, 0, 7), c: [255, 40, 40, 255], big: 1});
      if (strobe) { pts.push({pos: at(-span / 2, wy, 4), c: [255, 255, 255, 255], big: 1}); pts.push({pos: at(span / 2, wy, 4), c: [255, 255, 255, 255], big: 1}); }
    }
    const glowA = p.lights ? 90 : 0;
    const L = [new ScatterplotLayer({id: 'nav-core', data: pts, getPosition: (d) => d.pos, radiusUnits: 'pixels',
      getRadius: (d) => (d.big ? 1.8 : 1.2), getFillColor: (d) => d.c, updateTriggers: {getPosition: t, getRadius: t, getFillColor: t}})];
    if (glowA) {
      L.unshift(new ScatterplotLayer({id: 'nav-glow', data: pts, getPosition: (d) => d.pos, radiusUnits: 'pixels',
        getRadius: (d) => (d.big ? 4.5 : 3), getFillColor: (d) => [d.c[0], d.c[1], d.c[2], d.big ? 80 : glowA * 0.7],
        updateTriggers: {getPosition: t, getRadius: t, getFillColor: t}}));
    }
    return L;
  }

  // ---------------------------------------------------------------- ground handling
  // Taxiway and runway centrelines as metre segments in a 60 m grid, so a taxiing plane can be
  // placed on the nearest line (ADS-B ground positions wander 10-20 m, enough to put a jet on grass).
  const G0 = window.AIRPORT.arp;
  const CELL = 60;
  const toM = (lon, lat) => [(lon - G0[0]) * mLon(G0[1]), (lat - G0[1]) * mLat];
  const toLL = (e, n) => [G0[0] + e / mLon(G0[1]), G0[1] + n / mLat];

  function buildGround(j) {
    const grid = new Map();
    const add = (path) => {
      for (let i = 1; i < path.length; i++) {
        const a = toM(...path[i - 1]), b = toM(...path[i]);
        const seg = [a[0], a[1], b[0], b[1]];
        const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
        const [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
        for (let cx = Math.floor((x0 - 30) / CELL); cx <= Math.floor((x1 + 30) / CELL); cx++) {
          for (let cy = Math.floor((y0 - 30) / CELL); cy <= Math.floor((y1 + 30) / CELL); cy++) {
            const k = `${cx},${cy}`;
            if (!grid.has(k)) grid.set(k, []);
            grid.get(k).push(seg);
          }
        }
      }
    };
    for (const t of j.taxiways || []) add(t.path);
    for (const r of j.runways || []) add(r.path);
    return grid;
  }

  /** Nearest centreline point within maxM whose direction is within 40 deg of the plane's track:
   * {lon, lat, track} with the line's heading, or null (stands, grass, crossing at a junction). */
  function snapGround(lon, lat, track, maxM = 30) {
    if (!GROUND) return null;
    const [e, n] = toM(lon, lat);
    const segs = GROUND.get(`${Math.floor(e / CELL)},${Math.floor(n / CELL)}`);
    if (!segs) return null;
    let best = null, bd = maxM;
    for (const [ax, ay, bx, by] of segs) {
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      if (L2 < 1e-6) continue;
      const u = Math.max(0, Math.min(1, ((e - ax) * dx + (n - ay) * dy) / L2));
      const px = ax + u * dx, py = ay + u * dy;
      const d = Math.hypot(e - px, n - py);
      if (d >= bd) continue;
      let h = Math.atan2(dx, dy) / D2R;
      let diff = ((h - track + 540) % 360) - 180;
      if (Math.abs(diff) > 90) { h += 180; diff = ((h - track + 540) % 360) - 180; } // taxiing the other way
      if (Math.abs(diff) > 40) continue;
      bd = d;
      best = {e: px, n: py, track: (h + 360) % 360};
    }
    if (!best) return null;
    const [slon, slat] = toLL(best.e, best.n);
    return {lon: slon, lat: slat, track: best.track, dist: bd};
  }

  /** Plan-view silhouette in metres (x right, y nose), from fuselage length and wingspan. */
  function planform(len, span) {
    const f = 0.052 * len, w = span / 2, t = Math.max(0.17 * span, 2.2 * f);
    const half = [[0, 0.5], [f * 0.7 / len, 0.47], [f / len, 0.42], [f / len, 0.13], [w / len, -0.08], [w / len, -0.13],
      [f / len, -0.04], [0.8 * f / len, -0.36], [t / len, -0.44], [t / len, -0.48], [0.3 * f / len, -0.47], [0, -0.5]]
      .map(([x, y]) => [x * len, y * len]);
    return half.concat(half.slice(1, -1).reverse().map(([x, y]) => [-x, y]));
  }
  const PLAN = {};

  /** Soft silhouettes on the ground under aircraft below ~600 m, cast away from the sun and
   * fading with height. sun is the light direction [east, north, up] the lighting effect uses. */
  function shadowLayer(planes, scale, zOf, p, sun, t) {
    const k = [sun[0] / -sun[2], sun[1] / -sun[2]];
    const base = p.lights ? (p.sun < 1.5 ? 26 : 40) : 64;
    const data = [];
    for (const pl of planes) {
      const agl = zOf(pl.disp.alt);
      if (agl > 600) continue;
      const m = pl.dims ? `${pl.dims[0].toFixed(1)}x${pl.dims[1].toFixed(1)}` : (pl.model || 'a320.glb').replace('.glb', '');
      if (!PLAN[m]) PLAN[m] = pl.dims ? planform(pl.dims[0], pl.dims[1]) : planform(LEN[m] || 37.6, SPAN[m] || 34);
      const h = pl.disp.track * D2R, ch = Math.cos(h), sh = Math.sin(h);
      const sc = pl.k || scale;
      const hgt = agl + 4 * sc; // wings and fuselage sit ~4 m up even with the wheels down
      const de = hgt * k[0], dn = hgt * k[1];
      const poly = PLAN[m].map(([x0, y0]) => { const x = x0 * sc, y = y0 * sc;
        return off(pl.disp.lon, pl.disp.lat, de + x * ch + y * sh, dn - x * sh + y * ch); });
      data.push({poly, a: Math.round(base * Math.max(0, 1 - agl / 600) ** 1.5)});
    }
    return new SolidPolygonLayer({
      id: 'plane-shadows', data, getPolygon: (d) => d.poly, getFillColor: (d) => [20, 24, 32, d.a],
      // drawn flat on the ground (pulled just above it), behind buildings, and never hides a plane
      parameters: {depthWriteEnabled: false, depthCompare: 'less-equal', depthBias: -4, depthBiasSlopeScale: -4},
      updateTriggers: {getPolygon: t, getFillColor: t},
    });
  }

  // ---------------------------------------------------------------- cloud island
  /** Tileable fractal value noise, painted as a soft cloud texture once at start-up. */
  function cloudTexture(base, shade, size = 256) {
    const rnd = (() => { let s = 7; return () => ((s = (s * 16807) % 2147483647) / 2147483647); })();
    const octave = (cells) => { const g = Array.from({length: cells * cells}, rnd); return (x, y) => {
      const fx = x * cells, fy = y * cells, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
      const v = (i, j) => g[((j % cells + cells) % cells) * cells + ((i % cells + cells) % cells)];
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
      return (v(x0, y0) * (1 - sx) + v(x0 + 1, y0) * sx) * (1 - sy) + (v(x0, y0 + 1) * (1 - sx) + v(x0 + 1, y0 + 1) * sx) * sy;
    }; };
    const oct = [[4, 0.5], [8, 0.25], [16, 0.15], [32, 0.1]].map(([c, a]) => [octave(c), a]);
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(size, size);
    const b = hex(base), s = hex(shade);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let n = 0;
        for (const [f, a] of oct) n += f(x / size, y / size) * a;
        const k = Math.min(1, Math.max(0, (n - 0.3) * 1.9)); // 0 = shade (valleys), 1 = lit tops
        const i = (y * size + x) * 4;
        for (let c = 0; c < 3; c++) img.data[i + c] = s[c] + (b[c] - s[c]) * k;
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return cv;
  }

  function createClouds(map, center, radiusM) {
    const cv = document.createElement('canvas');
    cv.className = 'cloud-layer';
    map.getCanvasContainer().insertAdjacentElement('afterend', cv);
    const ctx = cv.getContext('2d');
    let tex = null, pattern = null, texKey = '', enabled = true, alpha = 0.92, lastDraw = 0, dirty = true;
    // irregular shoreline: radius wobbles with a few fixed harmonics
    const ring = [];
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * 2 * Math.PI;
      const k = 1 + 0.11 * Math.sin(3 * a + 0.7) + 0.06 * Math.sin(5 * a + 2.1) + 0.04 * Math.sin(9 * a + 4.0) + 0.025 * Math.sin(17 * a + 1.3);
      ring.push([Math.sin(a) * radiusM * k, Math.cos(a) * radiusM * k]);
    }
    const resize = () => {
      const c = map.getCanvas(), dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      cv.width = Math.round(c.clientWidth * dpr); cv.height = Math.round(c.clientHeight * dpr);
      cv.style.width = `${c.clientWidth}px`; cv.style.height = `${c.clientHeight}px`;
      dirty = true;
    };
    resize();
    map.on('resize', resize);
    map.on('move', () => { dirty = true; });

    function setPalette(p) {
      const key = p.cloud + p.cloudShade;
      if (key !== texKey) { tex = cloudTexture(p.cloud, p.cloudShade); pattern = ctx.createPattern(tex, 'repeat'); texKey = key; }
      alpha = p.cloudAlpha; dirty = true;
    }
    function hole(scale) {
      ctx.beginPath();
      ring.forEach(([e, n], i) => {
        const [lon, lat] = off(center[0], center[1], e * scale, n * scale);
        const q = map.project([lon, lat]);
        if (i) ctx.lineTo(q.x * dprX, q.y * dprY); else ctx.moveTo(q.x * dprX, q.y * dprY);
      });
      ctx.closePath();
      ctx.fill();
    }
    let dprX = 1, dprY = 1;
    function draw(nowMs) {
      if (!enabled) { if (cv.style.display !== 'none') cv.style.display = 'none'; return; }
      cv.style.display = '';
      if (!dirty && nowMs - lastDraw < 120) return; // slow drift needs ~8 fps, camera moves redraw at once
      lastDraw = nowMs; dirty = false;
      const c = map.getCanvas();
      dprX = cv.width / c.clientWidth; dprY = cv.height / c.clientHeight;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, cv.width, cv.height);
      if (!pattern) return;
      // Close in over the island the ring is out of sight, and with the camera tilted part of it falls behind the
      // camera, where map.project() no longer gives a usable outline: the hole then misses the screen and the cloud
      // sheet covers the whole map. So the clouds fade out between zoom 14.2 and 15 while the camera is over the island.
      const mc = map.getCenter();
      const de = (mc.lng - center[0]) * 111320 * Math.cos(center[1] * D2R), dn = (mc.lat - center[1]) * 111320;
      const inside = Math.hypot(de, dn) < 0.8 * radiusM;
      const fade = inside ? Math.min(1, Math.max(0, (15 - map.getZoom()) / 0.8)) : 1;
      if (fade <= 0) return;
      // the texture is pinned to the ground (moves and scales with the map) and drifts slowly
      const o = map.project(center), zs = 2 ** (map.getZoom() - 12.3);
      const drift = (nowMs / 1000) * 6;
      pattern.setTransform(new DOMMatrix().translate(o.x * dprX + drift, o.y * dprY + drift * 0.4).scale(2.2 * zs * dprX)
        .rotate(-map.getBearing()));
      ctx.globalAlpha = alpha * fade;
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, cv.width, cv.height);
      // soft edge: carve the hole in 12 slightly larger, faint steps
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000';
      const steps = 12;
      for (let i = 0; i < steps; i++) { ctx.globalAlpha = 1 / (steps - i); hole(1.18 - (i / steps) * 0.3); }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }
    return {draw, setPalette, set enabled(v) { enabled = v; dirty = true; }, get enabled() { return enabled; }};
  }

  window.Scene = {PALETTES, timeOfDay, basemapStyle, airportLayers, navLights, shadowLayer, snapGround, createClouds, ready, mapData, get osm() { return OSM; }};
})();
