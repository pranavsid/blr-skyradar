// Loads the airport record (/api/airport) before anything is drawn, then starts the app's scripts.
// The record is the only place an airport's numbers live: scripts read window.AIRPORT, never constants.
// ?ap=ICAO asks for another airport's record; with no ap the server's own airport is used.
(async () => {
  'use strict';
  const q = new URLSearchParams(location.search).get('ap');
  let rec;
  try {
    const r = await fetch(`/api/airport${q ? `?ap=${encodeURIComponent(q)}` : ''}`);
    if (!r.ok) throw new Error(`airport record ${r.status}`);
    rec = await r.json();
  } catch (e) {
    const el = document.getElementById('loading');
    if (el) el.textContent = `Could not load the airport record (${e.message}). Reload to retry.`;
    throw e;
  }
  window.AIRPORT = rec;

  const text = {
    title: `${rec.iata} 3D Flight Radar`,
    subline: `${rec.short_name || rec.name} · ${rec.icao}`,
    tma: `aircraft in ${rec.iata} TMA`,
    from: `From ${rec.icao}`,
  };
  document.title = `${text.title} · ${rec.icao}`;
  document.querySelectorAll('[data-ap]').forEach((el) => { el.textContent = text[el.dataset.ap] ?? el.textContent; });
  const hud = document.getElementById('hud');
  if (hud) hud.setAttribute('aria-label', text.title);

  // Classic scripts fetch together and run in this order; the modules go last, as they did when parsed in the page.
  const add = (src, module) => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    if (module) s.type = 'module'; else s.async = false;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`could not load ${src}`));
    document.body.appendChild(s);
  });
  const classic = ['scene', 'liveries', 'motion', 'ground3d', 'effects', 'app', 'panel', 'weather'];
  // original order: scene, liveries, [tinymodels, fleet3d modules run after parsing], motion, ground3d, effects, app, panel, weather
  await Promise.all(classic.map((n) => add(`/${n}.js`)));
  add('/tinymodels.js', true);
  add('/fleet3d.js', true);
})();
