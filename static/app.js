/* BLR / VOBL 3D Flight Radar: MapLibre GL + deck.gl
 *
 * Altitude reference: the basemap is a flat plane, so it is treated as field elevation
 * (915 m MSL, which matches the Bengaluru plateau within ~50 m). Every 3D position is drawn at
 * z = MSL altitude - 915 m. Without this, aircraft on the runway would float 915 m above it.
 * Telemetry and trail colours still use true MSL altitude.
 */
(() => {
  'use strict';

  const {MapboxOverlay, ScenegraphLayer, PathLayer, GeoJsonLayer, TextLayer, LineLayer,
         ScatterplotLayer, PathStyleExtension, LightingEffect, AmbientLight, DirectionalLight} = deck;

  // ------------------------------------------------------------------ constants
  const AP = window.AIRPORT; // the airport record from /api/airport (static/boot.js)
  const ARP = {lon: AP.arp[0], lat: AP.arp[1]};
  const FIELD_ELEV_M = AP.elevation_m;
  const POLL_MS = 15000;
  // diorama framing: the cloud island fills the view, runways run corner to corner
  const INITIAL_VIEW = {...AP.scene.camera};
  const ISLAND_RADIUS_M = AP.scene.island_radius_m;
  const RUNWAYS = AP.runways.map((r) => ({
    name: r.name, w: [r.ends[0].lon, r.ends[0].lat], e: [r.ends[1].lon, r.ends[1].lat], ends: r.ends.map((x) => x.id),
  }));
  const RUNWAY_WIDTH_M = AP.runways[0].width_m; // Scene.airportLayers draws every runway at one width
  const ILS_LEN_M = AP.scene.ils_length_m;
  const MODELS = ['a320', 'a321', 'b737', 'b787', 'a330', 'a350', 'b777', 'a380', 'atr', 'bizjet'];
  const BAND = {
    low: [16, 185, 129],   // < 1,500 m MSL
    mid: [245, 158, 11],   // 1,500 - 4,500 m
    high: [6, 182, 212],   // > 4,500 m
  };
  const CAT_LABEL = {arrival: 'Arrival', departure: 'Departure', overflight: 'Overflight'};
  // left on a stand and not heard since (backend/tracker.py park_silent) or standing on one now
  const catOf = (p) => (p.parked ? 'parked' : p.category);

  // ------------------------------------------------------------------ state
  const params = new URLSearchParams(location.search);
  const state = {
    mode: params.get('mode') === 'demo' && window.AIRPORT.home ? 'demo' : 'live', // the demo flies the home airport only
    filter: 'all',
    planes: new Map(),      // icao24 -> plane record
    selected: null,
    follow: true,
    labels: true,
    clockOffset: 0,         // server_time - client_time (s)
    lastFetch: 0,
    lastResponse: null,
    modelOverride: {},      // model -> 'fallback' if a .glb failed to load
    // built-in-code models (static/tinymodels.js) unless ?models=fr24; 'wait' until the module has loaded
    tiny: params.get('models') === 'fr24' ? 'off' : window.TinyModels ? 'on' : 'wait',
    // the toon-shaded three.js aircraft (static/fleet3d.js) drawn into deck's context; 'off' falls back to deck models
    fleet: params.get('models') === 'fr24' || params.get('fleet') === 'off' ? 'off' : window.Fleet3D ? 'on' : 'wait',
    drawn: [],              // this frame's aircraft for fleet3d.js: {key, type, paint, lon, lat, z, track, pitch, roll, k, ...}
    routes: new Map(),      // 'mode:callsign' -> {t, pending, data} from /api/route
    modelsSeen: new Map(),  // 'model|livery' -> {key, painted, fetch, last}: a layer is only created once a plane needs it
    pendingFly: false,
    hover: null,
    tod: ['day', 'dusk', 'night'].includes(params.get('tod')) ? params.get('tod') : 'auto', // lighting override
    clouds: params.get('clouds') === 'on', // off unless asked for (?clouds=on or the Clouds button)
  };
  const palName = () => (state.tod === 'auto' ? Scene.timeOfDay() : state.tod);
  let PAL = Scene.PALETTES[palName()];

  // ------------------------------------------------------------------ geo helpers
  const R = 6371008.8;
  const D2R = Math.PI / 180;
  /** lon/lat moved e, n metres. */
  const offLL = (lon, lat, e, n) => ({lon: lon + e / (111320 * Math.cos(lat * D2R)), lat: lat + n / 110540});
  const mPerDegLat = R * D2R;
  const mPerDegLon = (lat) => R * D2R * Math.cos(lat * D2R);
  const now = () => Date.now() / 1000 + state.clockOffset;

  function offsetLL(lon, lat, eastM, northM) {
    return [lon + eastM / mPerDegLon(lat), lat + northM / mPerDegLat];
  }
  function distM(lon1, lat1, lon2, lat2) {
    const e = (lon2 - lon1) * mPerDegLon((lat1 + lat2) / 2);
    const n = (lat2 - lat1) * mPerDegLat;
    return Math.hypot(e, n);
  }
  function angDiff(a, b) { return ((b - a + 540) % 360) - 180; }
  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function tint(hex, amount = 0.42) {
    const c = hexToRgb(hex);
    return c.map((v) => Math.round(255 * (1 - amount) + v * amount));
  }
  function bandColor(altMsl) {
    return altMsl < 1500 ? BAND.low : altMsl < 4500 ? BAND.mid : BAND.high;
  }
  const z = (altMsl) => Math.max(0, altMsl - FIELD_ELEV_M);

  // ------------------------------------------------------------------ static airport geometry
  function runwayGeometry() {
    const features = [];
    const ils = [];
    const labels = [];
    for (const r of RUNWAYS) {
      const [w, e] = [r.w, r.e]; // first end -> second end
      const lat0 = (w[1] + e[1]) / 2;
      const de = (e[0] - w[0]) * mPerDegLon(lat0);
      const dn = (e[1] - w[1]) * mPerDegLat;
      const len = Math.hypot(de, dn);
      const ux = de / len, uy = dn / len;           // first end -> second end unit
      const px = -uy * RUNWAY_WIDTH_M / 2, py = ux * RUNWAY_WIDTH_M / 2; // half-width normal
      const poly = [
        offsetLL(w[0], w[1], px, py), offsetLL(e[0], e[1], px, py),
        offsetLL(e[0], e[1], -px, -py), offsetLL(w[0], w[1], -px, -py),
      ];
      poly.push(poly[0]);
      features.push({type: 'Feature', properties: {kind: 'runway', name: r.name},
        geometry: {type: 'Polygon', coordinates: [poly]}});
      features.push({type: 'Feature', properties: {kind: 'centerline'},
        geometry: {type: 'LineString', coordinates: [w, e]}});
      // threshold bars
      for (const t of [w, e]) {
        features.push({type: 'Feature', properties: {kind: 'threshold'},
          geometry: {type: 'LineString', coordinates: [offsetLL(t[0], t[1], px, py), offsetLL(t[0], t[1], -px, -py)]}});
      }
      // extended ILS centrelines: each end's approach comes from behind its threshold
      ils.push({end: r.ends[0], path: [offsetLL(w[0], w[1], -ux * ILS_LEN_M, -uy * ILS_LEN_M), w]});
      ils.push({end: r.ends[1], path: [offsetLL(e[0], e[1], ux * ILS_LEN_M, uy * ILS_LEN_M), e]});
      labels.push({text: r.ends[0], pos: offsetLL(w[0], w[1], -ux * 350, -uy * 350)});
      labels.push({text: r.ends[1], pos: offsetLL(e[0], e[1], ux * 350, uy * 350)});
    }
    // range rings
    const rings = AP.scene.ring_km.map((km) => {
      const path = [];
      for (let a = 0; a <= 360; a += 4) {
        path.push(offsetLL(ARP.lon, ARP.lat, Math.sin(a * D2R) * km * 1000, Math.cos(a * D2R) * km * 1000));
      }
      return {km, path};
    });
    rings.forEach((r) => labels.push({text: `${r.km} km`, pos: offsetLL(ARP.lon, ARP.lat, 0, -r.km * 1000), ring: true}));
    return {geojson: {type: 'FeatureCollection', features}, ils, labels, rings};
  }
  const AIRPORT = runwayGeometry();

  // ------------------------------------------------------------------ dead reckoning
  /** Advance a server state to time t along its track, using its turn rate for curves. */
  // On the ground aircraft turn and stop, so a ground report is carried forward for less time than an airborne one.
  const GROUND_PREDICT_S = 15;
  function predict(p, t) {
    const dt = Math.min(Math.max(t - p.t0, 0), p.on_ground ? GROUND_PREDICT_S : 45);
    const v = p.velocity || 0;
    const w = (p.turn_rate || 0) * D2R;
    const turnT = Math.min(dt, 20); // do not keep turning forever on stale data
    const h0 = p.track * D2R;
    let e, n, h;
    if (Math.abs(w) < 1e-4) {
      e = v * Math.sin(h0) * dt; n = v * Math.cos(h0) * dt; h = h0;
    } else {
      const h1 = h0 + w * turnT;
      e = (v / w) * (Math.cos(h0) - Math.cos(h1));
      n = (v / w) * (Math.sin(h1) - Math.sin(h0));
      const rest = dt - turnT;
      e += v * Math.sin(h1) * rest; n += v * Math.cos(h1) * rest; h = h1;
    }
    const [lon, lat] = offsetLL(p.lon, p.lat, e, n);
    let alt = p.alt_m + (p.on_ground ? 0 : (p.vertical_rate || 0) * dt);
    alt = Math.max(alt, FIELD_ELEV_M);
    return {lon, lat, alt, track: ((h / D2R) % 360 + 360) % 360};
  }

  /** Display position = prediction + a correction offset that decays after each new poll. */
  function displayState(p, t) {
    const pr = predict(p, t);
    const k = p.corr ? Math.exp(-(performance.now() - p.corr.at) / 700) : 0;
    if (k > 0.001) {
      pr.lon += p.corr.lon * k; pr.lat += p.corr.lat * k; pr.alt += p.corr.alt * k;
      pr.track = (pr.track + p.corr.track * k + 360) % 360;
      pr.pitch = p.pitch + p.corr.pitch * k;
      pr.roll = p.roll + p.corr.roll * k;
    } else {
      pr.pitch = p.pitch; pr.roll = p.roll;
    }
    return pr;
  }

  // ------------------------------------------------------------------ data ingest
  function ingest(resp) {
    const t = now();
    const seen = new Set();
    for (const a of resp.aircraft) {
      seen.add(a.icao24);
      const old = state.planes.get(a.icao24);
      const p = {...a, t0: a.time_position || resp.server_time};
      // a standing or creeping aircraft's reported track is noise: keep the heading it arrived with
      if (old && p.on_ground && (p.velocity || 0) < 3) p.track = old.track;
      if (old && old.disp) {
        const np = predict(p, t);
        const jump = distM(old.disp.lon, old.disp.lat, np.lon, np.lat);
        if (jump < 3000) {
          p.corr = {
            at: performance.now(),
            lon: old.disp.lon - np.lon, lat: old.disp.lat - np.lat, alt: old.disp.alt - np.alt,
            track: angDiff(np.track, old.disp.track),
            pitch: old.disp.pitch - a.pitch, roll: old.disp.roll - a.roll,
          };
        }
      }
      p.disp = old ? old.disp : null;
      state.planes.set(a.icao24, p);
    }
    for (const k of [...state.planes.keys()]) if (!seen.has(k)) state.planes.delete(k);
    if (state.selected && !state.planes.has(state.selected)) deselect();
  }

  // A random id for this tab, so the server can count open tabs (backend/viewers.py). Kept per tab only.
  const TAB_ID = (() => {
    try {
      let id = sessionStorage.getItem('radar.tab');
      if (!id) { id = Math.random().toString(36).slice(2, 12) + Date.now().toString(36); sessionStorage.setItem('radar.tab', id); }
      return id;
    } catch (e) { return Math.random().toString(36).slice(2, 12) + Date.now().toString(36); }
  })();
  async function poll() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const r = await fetch(`/api/traffic?mode=${state.mode}&ap=${AP.icao}&v=${TAB_ID}`, {signal: ctrl.signal, cache: 'no-store'});
      if (r.status === 503) { showBusy(await r.json().catch(() => ({}))); return; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const resp = await r.json();
      if (resp.requested_mode !== state.mode) return; // user switched mode while this was in flight
      state.clockOffset = resp.server_time - Date.now() / 1000;
      state.lastFetch = Date.now();
      state.lastResponse = resp;
      ingest(resp);
      if (window.Motion) Motion.sweep(now());
      updateHud(resp);
      window.dispatchEvent(new CustomEvent('radar-traffic', {detail: resp}));
    } catch (err) {
      setSource('err', `Backend unreachable (${err.message}). Retrying…`);
    } finally {
      clearTimeout(timer);
    }
  }
  /** The server already runs as many live airports as it allows: keep the map, say so, and keep asking. */
  function showBusy(body) {
    const d = body.detail || {};
    setSource('err', `Busy · ${(d.live || []).length} airports live right now · retrying`);
    const banner = $('fallbackBanner');
    banner.textContent = d.message || 'Too many airports are live right now. Trying again shortly.';
    banner.classList.remove('hidden');
  }
  let pollTimer = null;
  function schedulePolling() {
    clearInterval(pollTimer);
    poll();
    pollTimer = setInterval(poll, POLL_MS);
  }

  // ------------------------------------------------------------------ HUD
  const $ = (id) => document.getElementById(id);
  function setSource(kind, text) {
    $('sourceDot').className = `dot ${kind}`;
    $('sourceText').textContent = text;
  }
  function visible(p) { return state.filter === 'all' || catOf(p) === state.filter; }

  function updateHud(resp) {
    const counts = {all: 0, arrival: 0, departure: 0, overflight: 0, parked: 0};
    for (const a of resp.aircraft) { counts.all++; counts[catOf(a)] = (counts[catOf(a)] || 0) + 1; }
    document.querySelectorAll('[data-count]').forEach((el) => { el.textContent = counts[el.dataset.count] || 0; });
    $('count').textContent = resp.count - counts.parked; // flying or taxiing; parked ones have their own pill
    const f = resp.flow || {};
    $('flow').textContent = f.direction ? f.label : 'No runway-aligned traffic yet';
    $('modeToggle').checked = state.mode === 'demo';
    $('modeLabelLive').classList.toggle('on', state.mode === 'live');
    $('modeLabelDemo').classList.toggle('on', state.mode === 'demo');
    const ls = resp.live_status || {};
    const live = !['demo', 'none'].includes(resp.source);
    if (resp.source === 'none') {
      setSource('', `Connecting to live ADS-B for ${AP.iata}…`);
    } else if (live) {
      const primaryOk = ls.last_success_age_s != null && ls.last_success_age_s < 75;
      // at the home airport the primary feed is reported apart; elsewhere every feed is in extra_sources
      const names = primaryOk && AP.home ? [resp.source === 'opensky' ? 'OpenSky' : 'ADSB.lol'] : [];
      for (const ex of Object.values(ls.extra_sources || {})) if (ex.ok) names.push(ex.label);
      const credits = primaryOk && ls.rate_limit_remaining ? ` · ${ls.rate_limit_remaining} requests left today` : '';
      setSource('live', `Live ADS-B: ${names.join(' + ') || 'connecting'} · updated ${new Date().toLocaleTimeString()}${credits}`);
    } else {
      setSource('demo', `Demo simulation · ${AP.demo?.label || 'simulated traffic'} · updated ${new Date().toLocaleTimeString()}`);
    }
    const banner = $('fallbackBanner');
    if (resp.requested_mode === 'live' && resp.source === 'demo') {
      banner.textContent = `Live data unavailable: ${resp.fallback_reason || 'unknown'}. Showing the demo simulation until live data returns.`;
      banner.classList.remove('hidden');
    } else if (resp.source === 'none') {
      const limited = /429/.test(resp.fallback_reason || '');
      banner.textContent = limited
        ? `No live planes for ${AP.iata} yet: the free flight feeds are turning this server away (too many requests). Retrying every few seconds.`
        : `No live data for ${AP.iata} yet: ${resp.fallback_reason || 'waiting for the flight feed'}.`;
      banner.classList.remove('hidden');
    } else if (live && resp.count === 0) {
      banner.textContent = `The live feed reports no aircraft in the ${AP.iata} box right now.${AP.home ? ' Switch to Demo to see simulated traffic.' : ''}`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
    state.activeEnds = new Set((f.runways || []));
  }

  function fmt(n, digits = 0) { return n == null || Number.isNaN(n) ? '–' : n.toLocaleString('en-IN', {maximumFractionDigits: digits}); }

  function updateCard() {
    const p = state.selected && state.planes.get(state.selected);
    if (!p || !p.disp) return;
    const d = p.disp;
    const msl = d.alt;
    const agl = Math.max(0, msl - FIELD_ELEV_M);
    $('cCallsign').textContent = p.callsign;
    $('cAirline').textContent = p.airline + (p.airline_code ? ` · ${p.airline_code}` : '');
    $('cLivery').style.background = p.color;
    $('cModel').textContent = `${p.model_label} · 3D model: ${p.drawnAs || p.model.replace('.glb', '').toUpperCase()}`;
    $('cAgl').textContent = `${fmt(agl * 3.28084)} ft`;
    $('cMsl').textContent = `${fmt(msl * 3.28084)} ft · ${fmt(msl)} m`;
    $('cSpd').textContent = `${fmt(p.speed_kt)} kt`;
    const vs = p.vertical_rate_fpm;
    $('cVs').textContent = `${vs > 0 ? '+' : ''}${fmt(vs)} ft/min`;
    $('cTrk').textContent = `${fmt(d.track)}°`;
    $('cAtt').textContent = `${fmt(d.pitch, 1)}° / ${fmt(d.roll, 1)}°`;
    $('cDist').textContent = `${fmt(distM(d.lon, d.lat, ARP.lon, ARP.lat) / 1852, 1)} NM`;
    const since = p.parked_since ? ` since ${new Date(p.parked_since * 1000).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}` : '';
    $('cCat').textContent = p.parked ? `Parked on ${p.stand}${since}${p.parked_assumed ? ' (assumed)' : ''}`
      : p.stand ? `On ${p.stand}` : p.on_ground ? `${CAT_LABEL[p.category]} · on ground` : CAT_LABEL[p.category];
    $('cMeta').textContent = `ICAO ${p.icao24.toUpperCase()}${p.registration ? ' · ' + p.registration : ''}${p.typecode ? ' · ' + p.typecode : ''}${p.squawk ? ' · SQ ' + p.squawk : ''}`;
    renderRoute(p, d);
  }

  // ------------------------------------------------------------------ route strip (origin -> destination)
  const HOME_AP = {iata: AP.iata, icao: AP.icao, city: AP.city, name: AP.name, lat: ARP.lat, lon: ARP.lon};
  const ROUTE_RETRY_MS = 60000;
  const routeMode = () => (state.lastResponse && state.lastResponse.source === 'demo' ? 'demo' : 'live');

  /** Great-circle distance in NM (routes span continents, so the flat distM is not enough). */
  function gcNM(lon1, lat1, lon2, lat2) {
    const p1 = lat1 * D2R, p2 = lat2 * D2R, dp = p2 - p1, dl = (lon2 - lon1) * D2R;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return (2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)))) / 1852;
  }

  /** Cached /api/route lookup; final once found or known-unknown, retried after errors. */
  function ensureRoute(p) {
    const cs = (p.callsign || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{3,8}$/.test(cs)) return null;
    const key = `${routeMode()}:${cs}`;
    const r = state.routes.get(key);
    if (r && (r.pending || (r.data && (r.data.found || !r.data.error)) || Date.now() - r.t < ROUTE_RETRY_MS)) return r;
    const entry = {t: Date.now(), pending: true, data: r ? r.data : null};
    state.routes.set(key, entry);
    fetch(`/api/route?callsign=${encodeURIComponent(cs)}&mode=${routeMode()}&ap=${AP.icao}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { entry.data = data; })
      .catch(() => { entry.data = {found: false, error: 'Route lookup failed'}; })
      .finally(() => { entry.pending = false; entry.t = Date.now(); updateCard(); });
    return entry;
  }

  function setAp(el, ap, unknownLabel) {
    if (ap && ap.icao === AP.icao) ap = {...ap, city: HOME_AP.city};  // route databases still say "Bangalore"
    el.classList.toggle('unknown', !ap);
    el.querySelector('b').textContent = ap ? (ap.iata || ap.icao) : '?';
    el.querySelector('span').textContent = ap ? (ap.city || ap.name) : unknownLabel;
    el.title = ap ? `${ap.name}${ap.city ? ', ' + ap.city : ''}${ap.country ? ', ' + ap.country : ''} (${ap.icao})` : `${unknownLabel[0].toUpperCase()}${unknownLabel.slice(1)} not in the route database`;
  }

  function renderRoute(p, d) {
    const box = $('cRoute'), note = $('rNote');
    const entry = ensureRoute(p);
    const data = entry && entry.data;
    const found = !!(data && data.found);
    const disagrees = found && data.plausible === false;
    let o = found && !disagrees ? data.origin : null;
    let dst = found && !disagrees ? data.destination : null;
    // The radar already knows one end for BLR traffic, even when the database has no route.
    if (p.category === 'arrival') dst = dst || HOME_AP;
    if (p.category === 'departure') o = o || HOME_AP;
    if (!o && !dst) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    setAp($('rFrom'), o, 'origin');
    setAp($('rTo'), dst, 'destination');

    let f, text, full, warn = false;
    const dO = o && o.lat != null ? gcNM(d.lon, d.lat, o.lon, o.lat) : null;
    const dD = dst && dst.lat != null ? gcNM(d.lon, d.lat, dst.lon, dst.lat) : null;
    if (dO != null && dD != null) {
      f = dO / Math.max(dO + dD, 1e-6);
      text = `${fmt(dD)} NM to go`;
      full = `${fmt(dO)} NM flown · ${fmt(dD)} NM to go`;
    } else if (dD != null) {
      f = 0.82; text = `${fmt(dD)} NM to ${dst.iata || dst.icao}`;
    } else if (dO != null) {
      f = 0.18; text = `${fmt(dO)} NM from ${o.iata || o.icao}`;
    } else {
      f = 0.5; text = '';
    }
    if (p.on_ground && p.category === 'arrival' && dst && dst.icao === AP.icao) text = `Landed at ${AP.iata}`;
    else if (p.on_ground && p.category === 'departure' && o && o.icao === AP.icao) text = `On the ground at ${AP.iata}`;
    if (entry && entry.pending && !data) text = 'Looking up route…';
    else if (disagrees) {
      warn = true;
      text = `Database says ${data.origin.iata || data.origin.icao} → ${data.destination.iata || data.destination.icao}, likely stale`;
    } else if (data && data.error && !found) { warn = true; text = data.error; }
    f = Math.min(0.97, Math.max(0.03, f));
    $('rFill').style.width = `${(f * 100).toFixed(1)}%`;
    $('rPlane').style.left = `${(f * 100).toFixed(1)}%`;
    note.textContent = text;
    note.title = full && text.endsWith('to go') ? full : text;
    note.classList.toggle('warn', warn);
  }

  function select(icao) {
    state.selected = icao;
    setFollow(true);
    $('card').classList.remove('hidden');
    const p = state.planes.get(icao);
    if (p && p.disp) {
      state.pendingFly = true;
      const zoom = Math.min(Math.max(map.getZoom(), 12.6), maxFollowZoom(p.disp));
      map.flyTo({center: cameraTarget(p.disp), zoom, duration: 1200, essential: true});
      map.once('moveend', () => { state.pendingFly = false; });
    }
    updateCard();
  }
  function deselect() {
    state.selected = null;
    $('card').classList.add('hidden');
  }
  function setFollow(on) {
    state.follow = on;
    $('followToggle').checked = on;
  }

  // ------------------------------------------------------------------ map
  const map = new maplibregl.Map({
    container: 'map',
    style: Scene.basemapStyle(PAL),
    ...INITIAL_VIEW,
    maxPitch: 80,
    antialias: true,
    attributionControl: false,
  });
  map.addControl(new maplibregl.NavigationControl({visualizePitch: true}), 'bottom-right');
  map.addControl(new maplibregl.AttributionControl({
    compact: true,
    customAttribution: 'Airport: © OpenStreetMap (ODbL) · ADS-B: <a href="https://opensky-network.org" target="_blank" rel="noopener">The OpenSky Network</a>, <a href="https://www.adsb.lol" target="_blank" rel="noopener">ADSB.lol</a> (ODbL), <a href="https://adsb.fi" target="_blank" rel="noopener">adsb.fi</a>, <a href="https://flyitalyadsb.com" target="_blank" rel="noopener">FlyItalyADSB</a> · Routes: <a href="https://github.com/vradarserver/standing-data" target="_blank" rel="noopener">VRS standing data</a>, <a href="https://airlabs.co" target="_blank" rel="noopener">AirLabs</a> · Aircraft: <a href="https://github.com/notacp/tiny-blr" target="_blank" rel="noopener">Tiny BLR</a> (GPL-2.0+), <a href="https://github.com/Flightradar24/fr24-3d-models" target="_blank" rel="noopener">Flightradar24</a> (GPL-2.0)',
  }));

  const SUN_DIR = [-0.4, -0.6, -1]; // east, north, up: also casts the plane shadows
  const MODEL_IDLE_MS = 5 * 60 * 1000; // drop a model|livery layer after this long without planes
  const makeLighting = (p) => new LightingEffect({
    ambient: new AmbientLight({color: [255, 255, 255], intensity: p.ambient}),
    sun: new DirectionalLight({color: p.sunColor, intensity: p.sun, direction: SUN_DIR}),
    fill: new DirectionalLight({color: p.fillColor, intensity: p.fill, direction: [0.6, 0.5, -0.4]}),
  });
  const lighting = makeLighting(PAL);

  const overlay = new MapboxOverlay({
    interleaved: false,
    effects: [lighting],
    layers: [],
    getCursor: ({isHovering}) => (isHovering || state.hover ? 'pointer' : 'grab'),
    onAfterRender: (ctx) => drawFleet(ctx),
  });
  map.addControl(overlay);

  // user dragging the map releases the camera lock
  map.on('dragstart', () => { if (state.selected && state.follow) setFollow(false); });
  // the toon aircraft are not deck layers: hover and click find them on screen
  map.on('mousemove', (e) => {
    if (state.fleet !== 'on') return;
    const p = pickPlane(e.point.x, e.point.y);
    state.hover = p ? p.icao24 : null;
    showTooltip(p ? {object: p, x: e.point.x, y: e.point.y} : {});
  });
  map.on('click', (e) => {
    if (state.fleet !== 'on') return;
    const p = pickPlane(e.point.x, e.point.y);
    if (p) select(p.icao24);
  });

  // ------------------------------------------------------------------ layer building
  /** Grow miniatures when zoomed out (about 64 px for a 40 m jet at zoom 13.5 and below), easing to
   * true size by zoom 16 so jets on the apron keep their real footprint next to stands and taxiways. */
  function sizeScale() {
    const zoom = map.getZoom();
    const mpp = (40075016.686 * Math.cos(map.getCenter().lat * D2R)) / (512 * 2 ** zoom);
    const u = Math.min(1, Math.max(0, (16 - zoom) / 2.5));
    const w = u * u * (3 - 2 * u); // smoothstep
    return Math.min(90, Math.max(1, 1 + ((64 * mpp) / 40 - 1) * w));
  }
  /** Aircraft standing on stands grow far less (about 14 px for a 40 m jet, after Tiny BLR's 15 px floor):
   * stands are 50 to 80 m apart, so full-size miniatures would pile up on the apron. */
  function standScale(scale) {
    const mpp = (40075016.686 * Math.cos(map.getCenter().lat * D2R)) / (512 * 2 ** map.getZoom());
    return Math.min(scale, Math.max(1, (14 * mpp) / 40));
  }

  /** Highest zoom at which the camera is still ~3x the plane's height above the map. */
  function maxFollowZoom(d) {
    const ctc = (map.transform && map.transform.cameraToCenterDistance) || 1.5 * map.getCanvas().clientHeight;
    const need = 3 * z(d.alt) + 250;
    const zz = Math.log2((ctc * Math.cos(map.getPitch() * D2R) * 40075016.686 * Math.cos(d.lat * D2R)) / (512 * need));
    return Math.min(18, zz);
  }

  /** Ground point that puts an airborne plane at the screen centre under the current pitch. */
  function cameraTarget(d) {
    const h = z(d.alt) * Math.tan(map.getPitch() * D2R);
    const b = map.getBearing() * D2R;
    return offsetLL(d.lon, d.lat, Math.sin(b) * h, Math.cos(b) * h);
  }

  /** Fetch and parse each .glb once, however many livery layers use it. Explicit loadOptions make
   * deck's default fetch load directly instead of subscribing the first caller to later reloads. */
  const gltfCache = new Map();
  if (state.tiny === 'wait') {
    window.addEventListener('tinymodels-ready', () => { if (state.tiny === 'wait') state.tiny = 'on'; });
    // the module failed or is very slow: draw the bundled models instead
    setTimeout(() => { if (state.tiny === 'wait') { state.tiny = 'off'; console.warn('tinymodels.js not loaded, using bundled models'); } }, 6000);
  }
  if (state.fleet === 'wait') {
    window.addEventListener('fleet3d-ready', () => { if (state.fleet === 'wait') state.fleet = 'on'; });
    setTimeout(() => { if (state.fleet === 'wait') { state.fleet = 'off'; console.warn('fleet3d.js not loaded, using deck.gl models'); } }, 6000);
  }
  /** The toon aircraft, drawn after deck has drawn everything else, with deck's own viewport and depth buffer. */
  let fleet = null;
  const NIGHT = {day: 0, dusk: 0.55, night: 1};
  function drawFleet({gl}) {
    if (state.fleet !== 'on' || !gl) return;
    try {
      if (!fleet) fleet = Fleet3D.createFleet(gl);
      const vp = deckViewport();
      if (!vp) return;
      const ppmAt = (lon, lat) => pxPerM({lon, lat, alt: FIELD_ELEV_M}, vp);
      state.vehicles = window.Ground3D && state.vehiclesOn !== false ? Ground3D.items(ppmAt, state.mode) : [];
      state.fleetStats = fleet.draw(vp, state.drawn.concat(state.vehicles), {night: NIGHT[palShown] ?? 0, toSun: SUN_DIR.map((v) => -v)});
      if (state.drawn.length) $('loading').classList.add('hidden');
    } catch (e) {
      console.warn('fleet3d failed, using deck.gl models', e);
      state.fleet = 'off';
    }
  }
  // null until deck has laid out its first frame: getViewports() asserts on a deck with no view manager yet,
  // which happens on a slow load (the hosted site) when the animation loop starts first
  const deckViewport = () => {
    const d = overlay._deck;
    if (!d || !d.viewManager) return null;
    try { return d.getViewports()[0] || null; } catch (e) { return null; }
  };

  /** Aircraft stop shrinking on screen once zoomed out: a narrowbody stays at least this many CSS pixels long. */
  const REF_LEN_M = 40;
  const MIN_PX = {air: 60, ground: 32, stand: 18};
  /** CSS pixels per metre at the plane, across the screen (so pitch does not foreshorten it). */
  function pxPerM(d, vp) {
    if (!vp) return null;
    const b = map.getBearing() * D2R, zz = z(d.alt);
    const a = vp.project([d.lon, d.lat, zz]);
    const o = offLL(d.lon, d.lat, 50 * Math.cos(b), -50 * Math.sin(b));
    const c = vp.project([o.lon, o.lat, zz]);
    const v = Math.hypot(c[0] - a[0], c[1] - a[1]) / 50;
    return v > 0 && Number.isFinite(v) ? v : null;
  }
  /** A plane's drawing scale: true size when that is big enough, else grown to the floor for its phase.
   * Parked aircraft grow at most 1.6x: stands are 50 to 80 m apart and would pile up. */
  function planeScale(p, standing, ppm) {
    if (standing) return Math.min(1.6, Math.max(1, MIN_PX.stand / (REF_LEN_M * ppm)));
    const u = Math.min(1, z(p.disp.alt) / 300), w = u * u * (3 - 2 * u);
    const px = p.on_ground ? MIN_PX.ground : MIN_PX.ground + (MIN_PX.air - MIN_PX.ground) * w;
    return Math.min(400, Math.max(1, px / (REF_LEN_M * ppm)));
  }
  /** The plane under a screen point (CSS px), nearest first, within its drawn size. */
  function pickPlane(x, y) {
    const vp = deckViewport();
    if (!vp) return null;
    let best = null, bd = Infinity;
    for (const it of state.drawn) {
      const [sx, sy] = vp.project([it.lon, it.lat, it.z]);
      const r = Math.max(12, 0.5 * (it.L || REF_LEN_M) * it.k * (it.ppm || 0));
      const dd = Math.hypot(sx - x, sy - y);
      if (dd < r && dd < bd) { bd = dd; best = it.p; }
    }
    return best;
  }
  const deckFetch = deck.Layer.defaultProps.fetch.value;
  function loadGLTF(url, ctx) {
    if (!gltfCache.has(url)) {
      const pending = Promise.resolve(deckFetch(url, {...ctx, loadOptions: {...(ctx.loadOptions || {})}, signal: undefined}));
      pending.catch(() => gltfCache.delete(url));
      gltfCache.set(url, pending);
    }
    return gltfCache.get(url);
  }

  function buildLayers(planes, scale) {
    const sel = state.selected;
    const active = state.activeEnds || new Set();
    const layers = [];

    layers.push(...Scene.airportLayers(PAL, RUNWAYS, RUNWAY_WIDTH_M, now(), map.getZoom()));
    // shadows ignore depth, so draw them straight after the ground and under everything else
    layers.push(Scene.shadowLayer(planes, scale, z, PAL, SUN_DIR, state.frame));
    // contact shadows, light pools at night, tyre smoke and contrails (effects.js)
    const fx = window.Effects ? Effects.layers(planes, {t: now(), night: NIGHT[palShown] ?? 0, z}) : {ground: [], air: []};
    layers.push(...fx.ground);
    layers.push(new PathLayer({
      id: 'rings', data: AIRPORT.rings, getPath: (d) => d.path,
      getColor: PAL.ring, widthUnits: 'pixels', getWidth: 1, updateTriggers: {getColor: PAL},
    }));
    layers.push(new PathLayer({
      id: 'ils', data: AIRPORT.ils, getPath: (d) => d.path,
      getColor: (d) => (active.has(d.end) ? PAL.ilsActive : PAL.ils),
      widthUnits: 'pixels', getWidth: (d) => (active.has(d.end) ? 2 : 1.2),
      getDashArray: [6, 5], dashJustified: true, extensions: [new PathStyleExtension({dash: true})],
      updateTriggers: {getColor: [[...active].join(), PAL], getWidth: [...active].join()},
    }));
    layers.push(new TextLayer({
      id: 'airport-labels', data: AIRPORT.labels, getPosition: (d) => d.pos, getText: (d) => d.text,
      getSize: (d) => (d.ring ? 10 : 12), getColor: (d) => (d.ring ? PAL.ring.slice(0, 3).concat(150) : active.has(d.text) ? PAL.ilsActive : PAL.rwyLabel),
      fontFamily: 'ui-sans-serif, system-ui, sans-serif', fontWeight: 600, billboard: true,
      updateTriggers: {getColor: [[...active].join(), PAL]},
    }));

    // 3D trails, coloured per vertex by MSL altitude band
    layers.push(new PathLayer({
      id: 'trails', data: planes.filter((p) => p.trail.length > 0),
      getPath: (p) => [...p.trail.map((q) => [q[0], q[1], z(q[2])]), [p.disp.lon, p.disp.lat, z(p.disp.alt)]],
      getColor: (p) => {
        // diorama look: thin trails that fade out towards their oldest point
        const top = !sel ? 170 : p.icao24 === sel ? 255 : 50;
        const n = p.trail.length;
        const fade = (i) => Math.round(top * (0.12 + 0.88 * (i / n)));
        return [...p.trail.map((q, i) => [...bandColor(q[2]), fade(i)]), [...bandColor(p.disp.alt), top]];
      },
      getWidth: (p) => (p.icao24 === sel ? 4 : 1.6),
      widthUnits: 'pixels', billboard: true, jointRounded: true, capRounded: true,
      updateTriggers: {getPath: state.frame, getColor: [state.frame, sel], getWidth: sel},
    }));
    layers.push(...fx.air);

    // altitude drop line + ground shadow for the selected plane
    const s = sel && planes.find((p) => p.icao24 === sel);
    if (s) {
      layers.push(new LineLayer({
        id: 'drop', data: [s], getSourcePosition: (p) => [p.disp.lon, p.disp.lat, z(p.disp.alt)],
        getTargetPosition: (p) => [p.disp.lon, p.disp.lat, 0], getColor: [226, 232, 240, 120], getWidth: 1,
        updateTriggers: {getSourcePosition: state.frame, getTargetPosition: state.frame},
      }));
      layers.push(new ScatterplotLayer({
        // low planes get a silhouette shadow instead (Scene.shadowLayer)
        id: 'shadow', data: z(s.disp.alt) > 450 ? [s] : [],
        getPosition: (p) => [p.disp.lon, p.disp.lat, 0], radiusUnits: 'pixels',
        getRadius: 5, getFillColor: [226, 232, 240, 90], updateTriggers: {getPosition: state.frame},
      }));
    }

    // one ScenegraphLayer per model and livery: the .glb is fetched once, each airline gets a
    // repainted copy of its (small) JSON. Each layer still builds its own GPU buffers, so layers
    // with no planes for MODEL_IDLE_MS are dropped and deck.gl frees them
    const groups = new Map();
    state.drawn = [];
    for (const p of planes) {
      const m = (p.model || 'a320.glb').replace('.glb', '');
      let key = state.modelOverride[m] || (MODELS.includes(m) ? m : 'a320');
      let id, liv, kind;
      if (state.tiny === 'on' && !state.tinyFailed && key !== 'fallback') {
        // Tiny BLR's builder: the plane's own type in its airline's livery
        kind = TinyModels.kindOf(p, key);
        p.dims = [kind.L, kind.S];
        p.drawnAs = kind.type;
        p.noseX = kind.noseX;
        id = `t:${kind.key}`;
        if (state.fleet === 'on') {
          state.drawn.push(fleetItem(p, kind, sel));
          continue;
        }
      } else {
        if (state.tiny === 'wait' || state.fleet === 'wait') continue; // a moment while the builder loads
        liv = key === 'fallback' ? {key: 'tint'} : Liveries.forPlane(p);
        id = `${key}|${liv.key}`;
        p.dims = p.drawnAs = null;
        p.noseX = 0;
      }
      if (!groups.has(id)) groups.set(id, {key, liv, kind, data: []});
      groups.get(id).data.push(p);
    }
    const t = Date.now();
    for (const [id, {key, liv, kind}] of groups) {
      const seen = state.modelsSeen.get(id);
      if (seen) { seen.last = t; continue; }
      if (kind) {
        const fetch = (url, ctx) => TinyModels.url(kind).then((u) => loadGLTF(u, ctx));
        state.modelsSeen.set(id, {key, painted: true, tiny: true, fetch, url: `/models/built/${kind.key.replace('|', '-')}.glb`, last: t});
        continue;
      }
      const painted = liv.key !== 'tint';
      const fetch = painted ? (url, ctx) => loadGLTF(url, ctx).then((gltf) => Liveries.paint(gltf, liv.colors)) : undefined;
      state.modelsSeen.set(id, {key, painted, fetch, last: t});
    }
    for (const [id, m] of state.modelsSeen) if (t - m.last > MODEL_IDLE_MS) state.modelsSeen.delete(id);
    for (const [id, {key, painted, fetch, tiny, url}] of state.modelsSeen) {
      if (!tiny && state.modelOverride[key] && key !== 'fallback') continue;
      const data = groups.has(id) ? groups.get(id).data : [];
      layers.push(new ScenegraphLayer({
        id: `aircraft-${id}`,
        data,
        scenegraph: url || `/models/${key}.glb`,
        ...(fetch ? {fetch} : {}), // an explicit undefined would replace deck's default fetch
        visible: data.length > 0,
        pickable: true,
        autoHighlight: true,
        highlightColor: [255, 255, 255, 90],
        sizeScale: scale,
        getScale: (p) => { const r = (p.k || scale) / scale; return [r, r, r]; },
        _lighting: 'pbr',
        _animations: key === 'fallback' ? {'*': {speed: 1}} : undefined,
        getPosition: (p) => [p.disp.lon, p.disp.lat, z(p.disp.alt)],
        // Models are normalised with the nose on +Y and the fin on +Z (tools/prepare_models.py).
        // deck.gl builds R = Rz(slot1) * Ry(slot0) * Rx(slot2): with a north-facing nose, Rx is the
        // pitch axis and Ry the roll axis, so true [pitch, -track, roll] maps to [roll, -track, pitch].
        getOrientation: (p) => [p.disp.roll, -p.disp.track, p.disp.pitch],
        // painted models keep their livery; the animated fallback is still tinted by airline colour
        getColor: (p) => (painted ? (p.icao24 === sel ? [255, 255, 225, 255] : [255, 255, 255, 255]) : [...tint(p.color, p.icao24 === sel ? 0.6 : 0.42), 255]),
        onError: (err) => {
          if (tiny) {
            console.warn('Built model failed, using bundled models', err);
            state.tinyFailed = true;
            return;
          }
          if (key !== 'fallback' && !state.modelOverride[key]) {
            console.warn(`Model ${key}.glb failed, using fallback`, err);
            state.modelOverride[key] = 'fallback';
          }
        },
        onDataLoad: () => $('loading').classList.add('hidden'),
        onHover: (info) => showTooltip(info),
        onClick: (info) => info.object && select(info.object.icao24),
        updateTriggers: {getPosition: state.frame, getOrientation: state.frame, getScale: state.frame, getColor: sel},
      }));
    }

    layers.push(...Scene.navLights(planes, scale, now(), z, PAL));

    if (state.labels) {
      layers.push(new TextLayer({
        // parked aircraft are labelled once the stands are apart on screen
        id: 'callsigns', data: map.getZoom() >= 15.5 ? planes : planes.filter((p) => !p.parked || p.icao24 === sel),
        getPosition: (p) => [p.disp.lon, p.disp.lat, z(p.disp.alt)],
        getText: (p) => p.callsign, getSize: (p) => (p.icao24 === sel ? 13 : 11),
        getColor: PAL.planeLabel,
        // italic tags, like hand-lettered labels on a model ("italic 600" becomes part of the canvas font)
        getPixelOffset: [0, -24], fontFamily: 'ui-sans-serif, system-ui, sans-serif', fontWeight: 'italic 600',
        outlineWidth: 3, outlineColor: PAL.planeHalo, fontSettings: {sdf: true},
        updateTriggers: {getPosition: state.frame, getSize: sel},
      }));
    }
    return layers;
  }

  /** What fleet3d.js draws for a plane this frame. */
  function fleetItem(p, kind, sel) {
    const d = p.disp;
    p.len = kind.L;
    return {
      p, key: kind.key, type: kind.type, paint: kind.paint, L: kind.L, ppm: p.ppm,
      lon: d.lon, lat: d.lat, z: z(d.alt), track: d.track, pitch: d.pitch, roll: d.roll, k: p.k,
      hl: p.icao24 === sel ? 1 : p.icao24 === state.hover ? 0.6 : 0,
      lit: p.on_ground ? 1 : 0, gear: 1,
      ...(p.mo && {gear: p.mo.gear, steer: p.mo.steer, flaps: p.mo.flaps, spoilers: p.mo.spoilers, reverser: p.mo.reverser}),
      // the turnaround round a parked aircraft (ground3d.js), once it is big enough on screen to see
      ...(p.standing && window.Ground3D && kind.L * p.k * (p.ppm || 0) > 22 && Ground3D.turnaround(p, now(), kind.L)),
    };
  }

  function showTooltip(info) {
    const tip = $('tooltip');
    if (!info.object) { tip.classList.add('hidden'); return; }
    const p = info.object;
    tip.replaceChildren();
    const b = document.createElement('b');
    b.textContent = p.callsign;
    tip.append(b, ` · ${p.airline}`, document.createElement('br'),
      `${fmt(Math.max(0, p.disp.alt - FIELD_ELEV_M) * 3.28084)} ft AGL · ${fmt(p.speed_kt)} kt`);
    tip.style.left = `${info.x}px`;
    tip.style.top = `${info.y}px`;
    tip.classList.remove('hidden');
  }

  // ------------------------------------------------------------------ 60 FPS loop
  state.frame = 0;
  let lastCard = 0;
  let lastPalCheck = 0;
  let clouds = null;
  let palShown = palName();
  /** Switch basemap, airport, lights and clouds to the palette for the time of day (or the override). */
  function applyPalette(force = false, restyle = true) {
    const name = palName();
    if (!force && name === palShown) return;
    palShown = name;
    PAL = Scene.PALETTES[name];
    if (restyle) map.setStyle(Scene.basemapStyle(PAL));
    overlay.setProps({effects: [makeLighting(PAL)]});
    if (clouds) clouds.setPalette(PAL);
    document.body.dataset.tod = name;
    $('todBtn').textContent = `Light: ${state.tod === 'auto' ? `auto (${name})` : name}`;
  }
  /** Pull a taxiing plane onto the nearest taxiway or runway centreline (fully within 20 m,
   * blending out by 30 m so it never jumps) and turn it to the line's heading. */
  // returns whether the plane is (partly) on a centreline, so a jet that stops on a taxiway stays
  // there instead of jumping back to its raw position; it lets go by distance (e.g. onto a stand)
  function snapToCentreline(d) {
    const sn = Scene.snapGround(d.lon, d.lat, d.track, 30);
    if (!sn) return false;
    const w = Math.min(1, (30 - sn.dist) / 10);
    if (w <= 0) return false;
    d.lon += (sn.lon - d.lon) * w;
    d.lat += (sn.lat - d.lat) * w;
    d.track = (d.track + angDiff(d.track, sn.track) * w + 360) % 360;
    return true;
  }

  function frame(ts) {
    requestAnimationFrame(frame); // first, so one bad frame cannot stop the loop for good
    state.frame++;
    const t = now();
    const planes = [], scale = sizeScale(), onStand = standScale(scale), vp = deckViewport();
    for (const p of state.planes.values()) {
      p.disp = displayState(p, t);
      p.ppm = pxPerM(p.disp, vp);
      // on a stand the reported point is the stop mark, where the nose wheel stops (as in Tiny BLR):
      // models are built round the middle of the fuselage, so the body sits back from the mark
      const standing = p.parked || (p.stand && p.on_ground && (p.velocity || 0) < 1);
      p.standing = standing;
      p.k = p.ppm ? planeScale(p, standing, p.ppm) : standing ? onStand : scale;
      if (standing && p.noseX) {
        const b = p.noseX * p.k, h = p.disp.track * D2R;
        p.disp = {...p.disp, ...offLL(p.disp.lon, p.disp.lat, -b * Math.sin(h), -b * Math.cos(h))};
      }
      // attitude, wheels, flaps and the rest (motion.js); parked aircraft keep the defaults
      p.mo = !standing && window.Motion ? Motion.step(p, p.disp, z(p.disp.alt), t, p.len) : null;
      if (p.mo) p.disp = {...p.disp, pitch: p.mo.pitch};
      // only moving planes latch on, so aircraft first seen parked are never dragged off their stand
      if (p.on_ground && ((p.velocity || 0) > 1.5 || p.snapped)) p.snapped = snapToCentreline(p.disp);
      else p.snapped = false;
      if (visible(p) || p.icao24 === state.selected) planes.push(p);
    }
    overlay.setProps({layers: buildLayers(planes, scale)});
    if (clouds) clouds.draw(ts);
    if (ts - lastPalCheck > 30000) { lastPalCheck = ts; applyPalette(); }

    const s = state.selected && state.planes.get(state.selected);
    if (s && s.disp && state.follow && !state.pendingFly && !map.isZooming() && !map.isRotating()) {
      // MapLibre's camera sits at a fixed height above the map for a given zoom/pitch. Keep it
      // well above the followed plane (otherwise a 3,000 m climb-out would be above the camera),
      // so low aircraft can be followed at true scale and high ones from further out.
      const zMax = maxFollowZoom(s.disp);
      if (map.getZoom() > zMax + 0.01) map.jumpTo({zoom: map.getZoom() + (zMax - map.getZoom()) * 0.08});
      const c = map.getCenter();
      const [tl, tb] = cameraTarget(s.disp);
      const k = 0.12; // ease toward the plane so a fresh poll never jerks the camera
      map.jumpTo({center: [c.lng + (tl - c.lng) * k, c.lat + (tb - c.lat) * k]});
    }
    if (ts - lastCard > 200) { updateCard(); lastCard = ts; }
  }

  // ------------------------------------------------------------------ controls
  $('modeToggle').addEventListener('change', (e) => {
    state.mode = e.target.checked ? 'demo' : 'live';
    const u = new URL(location.href);
    if (state.mode === 'demo') u.searchParams.set('mode', 'demo'); else u.searchParams.delete('mode');
    history.replaceState(null, '', u);
    state.planes.clear();
    deselect();
    if (!AP.home) return; // the demo flies the home airport only
    setSource('', state.mode === 'demo' ? 'Starting demo simulation…' : 'Connecting to live ADS-B…');
    schedulePolling();
  });
  document.querySelectorAll('.pill').forEach((b) => b.addEventListener('click', () => {
    state.filter = b.dataset.filter;
    document.querySelectorAll('.pill').forEach((x) => x.classList.toggle('active', x === b));
  }));
  $('cClose').addEventListener('click', deselect);
  $('followToggle').addEventListener('change', (e) => {
    setFollow(e.target.checked);
    const p = state.selected && state.planes.get(state.selected);
    if (state.follow && p && p.disp) {
      state.pendingFly = true;
      map.easeTo({center: cameraTarget(p.disp), duration: 600});
      map.once('moveend', () => { state.pendingFly = false; });
    }
  });
  $('resetView').addEventListener('click', () => { setFollow(false); deselect(); map.flyTo({...INITIAL_VIEW, duration: 1200}); });
  $('toggleLabels').addEventListener('click', (e) => {
    state.labels = !state.labels;
    e.target.textContent = `Labels: ${state.labels ? 'on' : 'off'}`;
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') deselect(); });
  $('todBtn').addEventListener('click', () => {
    const order = ['auto', 'day', 'dusk', 'night'];
    state.tod = order[(order.indexOf(state.tod) + 1) % order.length];
    applyPalette(true);
  });
  $('toggleClouds').addEventListener('click', (e) => {
    state.clouds = !state.clouds;
    if (clouds) clouds.enabled = state.clouds;
    e.target.textContent = `Clouds: ${state.clouds ? 'on' : 'off'}`;
  });

  // expose a tiny debug handle (used by the automated smoke test)
  window.__radar = {state, map, select};

  map.on('load', () => {
    clouds = Scene.createClouds(map, [ARP.lon, ARP.lat], ISLAND_RADIUS_M);
    clouds.setPalette(PAL);
    clouds.enabled = state.clouds;
    $('toggleClouds').textContent = `Clouds: ${state.clouds ? 'on' : 'off'}`;
    applyPalette(true, false); // the map was created with this style already
    schedulePolling();
    requestAnimationFrame(frame);
  });
  setTimeout(() => $('loading').classList.add('hidden'), 8000);
})();
