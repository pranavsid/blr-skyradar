// Home panel: title, live pill and IST clock, the live line, the weather line, a strip of airport stats, and rows
// that open (Flights board, About the data, Credits). Self-contained: it reads /api/stats (30 s) and /api/weather
// (5 min), and the traffic answers app.js announces with the `radar-traffic` event. After each weather fetch it
// announces `radar-weather` (and sets window.Weather) for the weather overlay and the 3D scene.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const STATS_MS = 30_000;
  const WEATHER_MS = 5 * 60_000;
  const params = new URLSearchParams(location.search);
  const wxForce = params.get('wx');
  const state = {traffic: null, trafficAt: 0, stats: null, weather: null, tab: 'arrivals', lastEventAt: 0};

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);
  const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-IN'));

  function currentMode() {
    const t = state.traffic;
    if (t) return t.source === 'demo' ? 'demo' : 'live';
    if (params.get('mode') === 'demo' || $('modeToggle')?.checked) return 'demo';
    return 'live';
  }

  // ---------------------------------------------------------------- clock
  const clockFmt = new Intl.DateTimeFormat('en-GB', {timeZone: window.AIRPORT.tz.name, hour: '2-digit', minute: '2-digit', hour12: false});
  function tickClock() { $('pClock').textContent = `${clockFmt.format(new Date())} ${window.AIRPORT.tz.label}`; }
  tickClock();
  setInterval(tickClock, 10_000);

  // ---------------------------------------------------------------- collapse
  const hud = $('hud');
  const narrow = window.matchMedia('(max-width: 720px)');
  function setCollapsed(c) {
    hud.classList.toggle('collapsed', c);
    $('pCollapse').setAttribute('aria-expanded', String(!c));
    $('pCollapse').setAttribute('aria-label', c ? 'Open panel' : 'Collapse panel');
  }
  setCollapsed(narrow.matches || params.get('panel') === 'closed');
  $('pCollapse').addEventListener('click', () => setCollapsed(!hud.classList.contains('collapsed')));
  $('pMore').addEventListener('click', (e) => {
    e.preventDefault();
    setCollapsed(false);
    $('rowCredits').open = true;
    $('rowCredits').scrollIntoView({block: 'nearest', behavior: 'smooth'});
  });

  // ---------------------------------------------------------------- traffic: live line and pill
  const isParked = (a) => a.parked || (a.on_ground && a.stand && a.velocity < 1);

  function liveLine(resp, st) {
    if (!resp.aircraft.length) return 'No aircraft on the map just now.';
    const parked = resp.aircraft.filter(isParked).length;
    const moving = resp.aircraft.length - parked;
    const fresh = (r) => (r && r.age_s != null && r.age_s < 30 * 60 ? r.end : null);
    const arr = fresh(st?.runways?.landing);
    const dep = fresh(st?.runways?.departing);
    const dir = resp.flow?.direction;
    const runways = arr && dep ? (arr === dep ? `Landing and taking off on ${arr}` : `Landing on ${arr}, taking off from ${dep}`)
      : arr ? `Landing on ${arr}` : dep ? `Taking off from ${dep}`
      : dir ? `Likely landing and taking off towards the ${towards(dir)}` : null;
    const count = `${moving} aircraft moving${parked ? `, ${parked} parked` : ''}`;
    return `${[runways, count].filter(Boolean).join(' · ')}.`;
  }

  /** 'east' for the flow group whose key is `dir` ('09' at BLR), from the airport record. */
  function towards(dir) {
    const g = (window.AIRPORT.flow_groups || []).find((x) => x.key === dir);
    return g ? g.word.replace(/bound$/, '') : `runway ${dir}`;
  }

  function renderTraffic() {
    const resp = state.traffic;
    if (!resp) return;
    const demo = resp.source === 'demo';
    const err = $('sourceDot')?.classList.contains('err');
    $('pLive').className = `p-live${err ? ' err' : demo ? ' demo' : ''}`;
    $('pLiveText').textContent = `${demo ? 'Demo' : 'Live'} · ${resp.count}`;
    const vw = resp.viewers || {};
    const el = $('pViewers');
    if (el && vw.here) {
      const site = vw.site > vw.here ? ` · ${vw.site} on site` : '';
      el.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>${vw.here}`;
      el.setAttribute('aria-label', `${vw.here} watching${site}`);
      el.title = `${vw.here} open tab${vw.here === 1 ? '' : 's'} on this airport${site ? `, ${vw.site} on the whole site` : ''} (last 45 s)`;
      el.classList.remove('hidden');
    } else if (el) el.classList.add('hidden');
    $('pLiveLine').textContent = liveLine(resp, state.stats);
  }

  function onTraffic(resp) {
    if (!resp || !Array.isArray(resp.aircraft)) return;
    const before = state.traffic ? currentMode() : null;
    state.traffic = resp;
    renderTraffic();
    renderAbout();
    renderBoard();
    if (before !== null && currentMode() !== before) { fetchStats(); fetchWeather(); }
  }
  window.addEventListener('radar-traffic', (e) => { state.lastEventAt = Date.now(); onTraffic(e.detail); });
  // Until app.js announces its answers, read the one it keeps (window.__radar.state.lastResponse).
  setInterval(() => {
    if (Date.now() - state.lastEventAt < 60_000) return;
    const r = window.__radar?.state?.lastResponse;
    if (r && r !== state.traffic) onTraffic(r);
  }, 2000);
  new MutationObserver(renderTraffic).observe($('sourceDot'), {attributes: true, attributeFilter: ['class']});

  // ---------------------------------------------------------------- fetching
  async function getJson(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const r = await fetch(url, {cache: 'no-store', signal: ctrl.signal});
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- stats
  async function fetchStats() {
    const mode = currentMode();
    try {
      const s = await getJson(`/api/stats?mode=${mode}&ap=${window.AIRPORT.icao}`);
      if (mode !== currentMode()) return;
      state.stats = s;
      renderStats();
      renderTraffic();
    } catch (err) { /* keep what is shown; the next poll tries again */ }
  }

  function sparkline(hourly, hourNow) {
    // oldest hour on the left, the current one at the right
    const order = Array.from({length: 24}, (_, i) => (hourNow + 1 + i) % 24);
    const vals = order.map((h) => hourly[h] || 0);
    const max = Math.max(1, ...vals);
    const peak = vals.indexOf(Math.max(...vals));
    const w = 240 / 24;
    $('pSpark').innerHTML = vals.map((v, i) => {
      const h = Math.max(1.5, (v / max) * 32);
      const cls = i === 23 ? 'now' : i === peak && v > 0 ? 'peak' : '';
      return `<rect class="${cls}" x="${(i * w + 1).toFixed(1)}" y="${(34 - h).toFixed(1)}" width="${(w - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="1"><title>${String(order[i]).padStart(2, '0')}:00 ${window.AIRPORT.tz.label} · ${v}</title></rect>`;
    }).join('');
    $('pSparkFrom').textContent = `${String(order[0]).padStart(2, '0')}:00`;
  }

  function renderStats() {
    const s = state.stats;
    if (!s) return;
    $('pLastHour').innerHTML = `${s.last_hour.landed} <small>landed</small> · ${s.last_hour.took_off} <small>took off</small>`;
    const t = s.taxi_min || {};
    $('pTaxi').innerHTML = t.in_median == null && t.out_median == null ? '<small>not enough seen yet</small>'
      : `in ${t.in_median == null ? '–' : Math.round(t.in_median)} · out ${t.out_median == null ? '–' : Math.round(t.out_median)} <small>min</small>`;
    sparkline(s.hourly || [], s.hour_now ?? new Date().getHours());
    const today = s.today || {};
    $('pToday').textContent = `${fmt((today.landed || 0) + (today.took_off || 0))} today`;
    const bh = today.busiest_hour;
    $('pBusiest').textContent = bh && bh.movements ? `busiest today ${String(bh.hour).padStart(2, '0')}:00 (${bh.movements})` : '';
    const al = today.airlines || [];
    const top = Math.max(1, ...al.map((a) => a.count));
    $('pAirlines').innerHTML = al.length ? al.map((a) => `<div class="p-bar"><span title="${esc(a.name)}">${esc(a.name)}</span>`
      + `<span class="b"><i style="width:${((a.count / top) * 100).toFixed(0)}%;background:${esc(a.color)}"></i></span><span>${a.count}</span></div>`).join('')
      : '<span class="p-empty">No landings or take-offs seen yet today.</span>';
    const r = s.records || {};
    $('pHigh').innerHTML = r.highest ? `${esc(r.highest.callsign)} <small>${fmt(r.highest.ft)} ft</small>` : '–';
    $('pFast').innerHTML = r.fastest ? `${esc(r.fastest.callsign)} <small>${fmt(r.fastest.kt)} kt</small>` : '–';
    renderBoard();
    renderAbout();
  }

  // ---------------------------------------------------------------- flights board
  const PHASE = {approach: 'On approach', landing: 'Landing', 'taxi-in': 'Taxiing in', parked: 'Parked',
    'taxi-out': 'Taxiing out', 'take-off': 'Taking off', climb: 'Climbing'};
  function renderBoard() {
    const rows = state.stats?.board?.[state.tab] || [];
    const onMap = new Set((state.traffic?.aircraft || []).map((a) => a.icao24));
    const where = state.tab === 'arrivals' ? 'from' : 'to';
    $('pBoard').innerHTML = rows.length ? rows.map((r) => {
      const live = onMap.has(r.icao24);
      const phase = live || r.phase === 'parked' ? (PHASE[r.phase] || r.phase || '') : (state.tab === 'arrivals' ? 'Landed' : 'Departed');
      const stand = r.stand && r.phase === 'parked' ? ` ${esc(r.stand)}` : '';
      const place = r[where] ? `${where} ${esc(r[where])}` : esc(r.typecode || '');
      return `<li class="${live ? 'clickable' : 'gone'}" data-icao="${esc(r.icao24)}" title="${esc(r.airline || '')}${r.typecode ? ` · ${esc(r.typecode)}` : ''}">`
        + `<span class="c" style="background:${esc(r.color || '#94a3b8')}"></span><span class="cs">${esc(r.callsign)}</span>`
        + `<span class="pl">${place}</span><span class="ph">${esc(phase)}${stand}</span><span class="t">${esc(r.time || '')}</span></li>`;
    }).join('') : `<li><span></span><span class="pl" style="grid-column: 2 / -1">No ${state.tab} seen yet.</span></li>`;
  }
  document.querySelectorAll('.p-tabs button').forEach((b) => b.addEventListener('click', () => {
    state.tab = b.dataset.tab;
    document.querySelectorAll('.p-tabs button').forEach((x) => {
      x.classList.toggle('active', x === b);
      x.setAttribute('aria-selected', String(x === b));
    });
    renderBoard();
  }));
  $('pBoard').addEventListener('click', (e) => {
    const li = e.target.closest('li.clickable');
    if (li && typeof window.__radar?.select === 'function') window.__radar.select(li.dataset.icao);
  });

  // ---------------------------------------------------------------- weather
  async function fetchWeather() {
    const q = new URLSearchParams({mode: currentMode(), ap: window.AIRPORT.icao});
    if (wxForce) q.set('wx', wxForce);
    try {
      const w = await getJson(`/api/weather?${q}`);
      state.weather = w;
      window.Weather = w;
      window.dispatchEvent(new CustomEvent('radar-weather', {detail: w}));
      $('pWxLine').textContent = w.line ? `${w.line}${w.forced ? ` (showing ${w.forced})` : ''}` : 'No weather report just now.';
      $('pMetar').textContent = w.raw || '';
      renderAbout();
    } catch (err) {
      if (!state.weather) $('pWxLine').textContent = 'No weather report just now.';
    }
  }

  // ---------------------------------------------------------------- about the data
  function renderAbout() {
    const t = state.traffic;
    const s = state.stats;
    const w = state.weather;
    const facts = [];
    let text = 'Connecting to the flight data.';
    if (t) {
      const ls = t.live_status || {};
      const demo = t.source === 'demo';
      const names = [];
      if (!demo && window.AIRPORT.home && ls.last_success_age_s != null && ls.last_success_age_s < 75) names.push(t.source === 'opensky' ? 'OpenSky' : 'ADSB.lol');
      if (!demo) for (const ex of Object.values(ls.extra_sources || {})) if (ex.ok) names.push(ex.label);
      const ages = t.aircraft.filter((a) => !a.parked).map((a) => t.server_time - a.time_position).filter((x) => x >= 0).sort((a, b) => a - b);
      const median = ages.length ? Math.round(ages[Math.floor(ages.length / 2)]) : null;
      text = demo
        ? `This is the built-in simulation${t.fallback_reason ? `, shown because live data is unavailable (${t.fallback_reason})` : ''}. Its aircraft fly a fixed east-flow pattern, and the stats are worked out from it.`
        : `Positions are real ADS-B reports from ${names.join(', ') || 'the live feeds'}, merged by transponder address. They reach the map a few seconds after they are sent${median != null ? ` (median ${median} s)` : ''}. An aircraft that goes quiet on the airfield is kept on a stand until it is heard again. Landings, take-offs and taxi times are counted by this server while it watches.`;
      facts.push(['Sources', demo ? 'Simulation' : names.join(', ') || 'none answering']);
      if (median != null) facts.push(['Position age', `median ${median} s`]);
      if (!demo && ls.rate_limit_remaining) facts.push(['OpenSky credits', ls.rate_limit_remaining]);
      facts.push(['Poll interval', `${t.poll_interval_s} s`]);
    }
    if (s) {
      facts.push(['Today', `${fmt(s.today.landed)} landed, ${fmt(s.today.took_off)} took off, ${fmt(s.today.flights_seen)} flights seen, ${fmt(s.today.widebodies)} wide-body movements`]);
      const tm = s.taxi_min || {};
      if (tm.in_n || tm.out_n) facts.push(['Taxi times from', `${tm.in_n || 0} arrivals, ${tm.out_n || 0} departures (24 h)`]);
    }
    if (w) {
      const src = w.sources || {};
      const wx = [];
      const age = (x, name) => `${name} ${x.ok ? `${Math.round((x.age_s || 0) / 60)} min ago` : x.error || 'not answering'}`;
      if (src.metar) wx.push(age(src.metar, 'METAR'));
      if (src.open_meteo) wx.push(age(src.open_meteo, 'Open-Meteo'));
      facts.push(['Weather', w.demo ? 'fixed demo weather' : wx.join(', ') || '–']);
      if (w.vis_m != null) facts.push(['Visibility', w.vis_m >= 10000 ? '10 km or more' : `${fmt(w.vis_m)} m`]);
      if (w.qnh) facts.push(['QNH', `${w.qnh} hPa`]);
    }
    $('pAbout').textContent = text;
    $('pFacts').innerHTML = facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  }

  // the demo flies the home airport only: elsewhere there is no switch to it
  if (!window.AIRPORT.home) $('modeToggle')?.closest('.switch')?.classList.add('hidden');
  fetchStats();
  fetchWeather();
  setInterval(fetchStats, STATS_MS);
  setInterval(fetchWeather, WEATHER_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) fetchStats(); });
})();
