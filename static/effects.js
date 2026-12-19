// Small effects round the aircraft, after Tiny BLR (notacp/tiny-blr, GPL-2.0-or-later): pools of light on the ground
// under taxi and landing lights at night, puffs of tyre smoke where the wheels touch down, contrails behind aircraft
// at cruise height and a soft contact shadow under aircraft on the ground. All of it is deck.gl layers drawn in
// metres, so it scales with the aircraft (p.k is the size an aircraft is drawn at, 1 = true size).
// This file is a derived work of Tiny BLR, distributed under the same licence (GPL-2.0-or-later).
(() => {
  'use strict';
  const {SolidPolygonLayer, ScatterplotLayer, PathLayer} = deck;
  const D2R = Math.PI / 180;
  const POOL = [255, 236, 196];
  const SMOKE_LIFE_S = 3.2;
  const SMOKE_EVERY_S = 0.11;
  const SMOKE_FOR_S = 1.6; // how long after touchdown the tyres smoke
  const CONTRAIL_AGL_M = 7500;
  const CONTRAIL_LEN_M = 16000;
  const additive = {depthWriteEnabled: false, depthCompare: 'less-equal', depthBias: -4, depthBiasSlopeScale: -4,
    blend: true, blendColorOperation: 'add', blendColorSrcFactor: 'src-alpha', blendColorDstFactor: 'one',
    blendAlphaOperation: 'add', blendAlphaSrcFactor: 'zero', blendAlphaDstFactor: 'one'};
  const onGround = {depthWriteEnabled: false, depthCompare: 'less-equal', depthBias: -4, depthBiasSlopeScale: -4};

  const off = (lon, lat, e, n) => [lon + e / (111320 * Math.cos(lat * D2R)), lat + n / 111320];
  /** An ellipse on the ground, `fwd` metres ahead of (lon, lat) along heading h, radii along and across the track. */
  function ellipse(lon, lat, h, fwd, along, across, n = 24) {
    const sh = Math.sin(h), ch = Math.cos(h), pts = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 2 * Math.PI, x = fwd + along * Math.cos(a), y = across * Math.sin(a);
      pts.push(off(lon, lat, x * sh + y * ch, x * ch - y * sh));
    }
    return pts;
  }
  /** Soft-edged: the same shape three times, each smaller and adding a little more. */
  function soft(out, lon, lat, h, fwd, along, across, alpha) {
    for (const [s, a] of [[1, 0.22], [0.8, 0.24], [0.6, 0.26], [0.4, 0.28]]) out.push({poly: ellipse(lon, lat, h, fwd, along * s, across * s), a: alpha * a});
  }

  const puffs = [];
  const lastPuff = new Map();

  /**
   * planes: the tracker's records drawn this frame (disp, k, dims, mo, on_ground, velocity, standing, trail).
   * env: { t seconds, night 0..1, z(altMsl) -> metres above the field }. Returns { ground, air }: ground layers go
   * before the trails, air (contrails) after them.
   */
  function layers(planes, env) {
    const {t, night, z} = env;
    const pools = [], contact = [], trails = [];
    for (const p of planes) {
      const d = p.disp;
      if (!d) continue;
      const k = p.k || 1, L = (p.dims ? p.dims[0] : 38) * k, S = (p.dims ? p.dims[1] : 34) * k;
      const h = d.track * D2R, agl = z(d.alt), speed = p.velocity || 0;

      // contact shadow: a dark smudge right under the fuselage and the wing roots, whatever the sun is doing
      if (agl < 4) {
        soft(contact, d.lon, d.lat, h, 0, 0.5 * L, 0.075 * L, 110);
        soft(contact, d.lon, d.lat, h, -0.04 * L, 0.13 * L, 0.42 * S, 70);
      }

      // light pools: taxi lights moving on the ground, landing lights on the roll and on the last part of the approach
      if (night > 0.25 && !p.standing && k < 5) {
        // and only near true size: round an aircraft drawn several times too big they would flood the field
        const n = Math.min(1, (night - 0.25) / 0.5) * Math.min(1, Math.max(0, (5 - k) / 3));
        if (agl < 4 && speed > 1) {
          const fast = speed > 28; // landing lights on for the take-off and landing roll
          const reach = fast ? 1.6 : 1;
          soft(pools, d.lon, d.lat, h, 0.5 * L + 0.75 * L * reach, 0.8 * L * reach, 0.42 * L * (fast ? 1.15 : 1), 150 * n);
        } else if (agl >= 4 && agl < 110) {
          // the beams meet the ground ahead and below, spreading and fading with height
          const fwd = 0.5 * L + agl / Math.tan(9 * D2R), spread = 1 + agl / 50;
          soft(pools, d.lon, d.lat, h, fwd, 0.9 * L * spread, 0.4 * L * spread, 150 * n * (1 - agl / 110));
        }
      }

      // tyre smoke: puffs left behind the main wheels for a moment after touchdown
      if (p.mo && p.on_ground && p.mo.sinceTouch >= 0 && p.mo.sinceTouch < SMOKE_FOR_S && speed > 25) {
        const last = lastPuff.get(p.icao24) ?? -1e9;
        if (t - last >= SMOKE_EVERY_S) {
          lastPuff.set(p.icao24, t);
          for (const side of [-1, 1]) {
            const x = -0.06 * L, y = side * 0.11 * S;
            const sh = Math.sin(h), ch = Math.cos(h);
            puffs.push({pos: off(d.lon, d.lat, x * sh + y * ch, x * ch - y * sh), t0: t, k, j: Math.random()});
          }
        }
      }

      // contrails: the last stretch of the trail behind an aircraft at cruise height
      if (agl > CONTRAIL_AGL_M && p.trail && p.trail.length) {
        const pts = [[d.lon, d.lat, agl]];
        let run = 0;
        for (let i = p.trail.length - 1; i >= 0 && run < CONTRAIL_LEN_M; i--) {
          const q = p.trail[i], a = pts[pts.length - 1];
          run += Math.hypot((q[0] - a[0]) * 111320 * Math.cos(d.lat * D2R), (q[1] - a[1]) * 111320);
          pts.push([q[0], q[1], z(q[2])]);
        }
        // it starts a little behind the engines
        const gap = Math.min(0.9 * L, 1500);
        const sh = Math.sin(h), ch = Math.cos(h);
        pts[0] = [...off(d.lon, d.lat, -gap * sh, -gap * ch), agl];
        if (pts.length > 1) {
          // fades out over its own length (a short trail still trails off), and in over the first stretch
          const at = [0];
          for (let i = 1; i < pts.length; i++) at.push(at[i - 1] + Math.hypot((pts[i][0] - pts[i - 1][0]) * 111320 * Math.cos(d.lat * D2R), (pts[i][1] - pts[i - 1][1]) * 111320));
          const len = Math.max(at[at.length - 1], 1);
          const fade = at.map((s) => Math.min(1, 0.6 + s / (0.05 * len)) * Math.max(0, 1 - s / len) ** 1.2);
          trails.push({path: pts, fade});
        }
      }
    }

    // smoke ages: grows, rises a little and fades
    let live = 0;
    for (const f of puffs) if (t - f.t0 < SMOKE_LIFE_S) puffs[live++] = f;
    puffs.length = live;
    if (lastPuff.size > 200) lastPuff.clear();

    const out = [];
    out.push(new SolidPolygonLayer({id: 'fx-contact', data: contact, getPolygon: (o) => o.poly,
      getFillColor: (o) => [8, 10, 16, Math.round(o.a)], parameters: onGround}));
    if (pools.length) out.push(new SolidPolygonLayer({id: 'fx-pools', data: pools, getPolygon: (o) => o.poly,
      getFillColor: (o) => [...POOL, Math.round(o.a)], parameters: additive}));
    // contrails go over the trails: white behind the aircraft, thinning back into its altitude-coloured trail
    const air = [];
    if (trails.length) {
      const col = (o, top) => o.fade.map((f) => [255, 255, 255, Math.round(top * f)]);
      air.push(new PathLayer({id: 'fx-contrail-halo', data: trails, getPath: (o) => o.path, getColor: (o) => col(o, 70),
        getWidth: 260, widthUnits: 'meters', widthMinPixels: 6, widthMaxPixels: 22, billboard: true, capRounded: true,
        jointRounded: true, parameters: {depthWriteEnabled: false}}));
      air.push(new PathLayer({id: 'fx-contrail', data: trails, getPath: (o) => o.path, getColor: (o) => col(o, 245),
        getWidth: 90, widthUnits: 'meters', widthMinPixels: 2.5, widthMaxPixels: 8, billboard: true, capRounded: true,
        jointRounded: true, parameters: {depthWriteEnabled: false}}));
    }
    if (puffs.length) out.push(new ScatterplotLayer({id: 'fx-smoke', data: puffs.slice(),
      getPosition: (f) => { const u = (t - f.t0) / SMOKE_LIFE_S; return [f.pos[0], f.pos[1], (1 + 5 * u) * f.k]; },
      getRadius: (f) => { const u = (t - f.t0) / SMOKE_LIFE_S; return (1.6 + 7.5 * u ** 0.6 + 1.5 * f.j) * f.k; },
      getFillColor: (f) => { const u = (t - f.t0) / SMOKE_LIFE_S; return [236, 236, 238, Math.round(170 * (1 - u) ** 1.6)]; },
      radiusUnits: 'meters', radiusMinPixels: 1.5, billboard: true, stroked: false,
      updateTriggers: {getPosition: t, getRadius: t, getFillColor: t},
      parameters: {depthWriteEnabled: false}}));
    return {ground: out, air};
  }

  window.Effects = {layers, get puffs() { return puffs; }};
})();
