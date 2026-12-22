// Airport search box in the panel header: type a city, a name or a code (IATA or ICAO) and pick an airport;
// the page reopens at /?ap=ICAO. The list comes from /api/airports (every airport that has a map), fetched
// once on first focus. Recently opened airports are kept in localStorage and shown when the box is empty.
(() => {
  'use strict';
  const input = document.getElementById('apSearch');
  const list = document.getElementById('apResults');
  if (!input || !list) return;
  const RECENT_KEY = 'radar.recentAirports';
  const MAX_SHOWN = 8;
  let airports = null;
  let loading = null;
  let shown = [];
  let active = -1;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);
  const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  function load() {
    loading = loading || fetch('/api/airports').then((r) => r.json()).then((j) => {
      airports = (j.airports || []).map((a) => ({...a, _city: fold(a.city), _name: fold(a.name), _words: fold(`${a.city} ${a.name}`).split(/[^a-z0-9]+/)}));
    }).catch(() => { loading = null; });
    return loading;
  }

  function recent() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); } catch (e) { return []; }
  }
  function remember(icao) {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify([icao, ...recent().filter((x) => x !== icao)].slice(0, 5))); } catch (e) { /* private mode */ }
  }

  /** Lower is better; null = no match. Codes first, then city, then words of the name. */
  function score(a, q) {
    const Q = q.toUpperCase();
    if (a.iata === Q || a.icao === Q) return 0;
    if (q.length >= 2 && (a.iata.startsWith(Q) || a.icao.startsWith(Q))) return 1;
    if (a._city.startsWith(q)) return 2;
    if (a._words.some((w) => w.startsWith(q))) return 3;
    if (q.length >= 3 && (a._city.includes(q) || a._name.includes(q))) return 4;
    return null;
  }

  function search(q) {
    q = fold(q.trim());
    if (!q) {
      const byIcao = new Map(airports.map((a) => [a.icao, a]));
      const rec = recent().map((i) => byIcao.get(i)).filter(Boolean);
      const home = airports.filter((a) => a.home && !rec.includes(a));
      return [...rec, ...home].slice(0, MAX_SHOWN);
    }
    const terms = q.split(/\s+/);
    return airports
      .map((a) => ({a, s: terms.reduce((m, t) => { const s = score(a, t); return m === null || s === null ? null : Math.max(m, s); }, 0)}))
      .filter((x) => x.s !== null)
      .sort((x, y) => x.s - y.s || (y.a.home - x.a.home) || x.a.city.localeCompare(y.a.city))
      .slice(0, MAX_SHOWN)
      .map((x) => x.a);
  }

  function render() {
    shown = airports ? search(input.value) : [];
    active = shown.length ? 0 : -1;
    const here = window.AIRPORT && window.AIRPORT.icao;
    list.innerHTML = shown.length
      ? shown.map((a, i) => `<li role="option" id="ap-opt-${i}" data-icao="${esc(a.icao)}" aria-selected="${i === active}">
          <span class="code">${esc(a.iata)}</span>
          <span class="what">${esc(a.city)} <small>· ${esc(a.short_name || a.name)} · ${esc(a.icao)}</small></span>
          ${a.icao === here ? '<span class="tag">open</span>' : a.home ? '<span class="tag">home</span>' : ''}</li>`).join('')
      : `<li class="empty">${airports ? 'No airport matches. Try a city or a 3-letter code.' : 'Loading airports…'}</li>`;
    open(true);
  }

  function open(on) {
    list.classList.toggle('hidden', !on);
    input.setAttribute('aria-expanded', String(on));
  }

  function move(d) {
    if (!shown.length) return;
    active = (active + d + shown.length) % shown.length;
    list.querySelectorAll('li[role="option"]').forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    input.setAttribute('aria-activedescendant', `ap-opt-${active}`);
    list.querySelector(`#ap-opt-${active}`)?.scrollIntoView({block: 'nearest'});
  }

  function go(icao) {
    if (!icao) return;
    remember(icao);
    const u = new URL(location.href);
    u.searchParams.set('ap', icao);
    u.searchParams.delete('mode'); // the demo flies the home airport only
    location.assign(u.toString());
  }

  input.addEventListener('focus', () => { load().then(render); render(); });
  input.addEventListener('input', () => { if (airports) render(); else load().then(render); });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep Esc and other keys away from the map's handlers
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); go(shown[active]?.icao); }
    else if (e.key === 'Escape') { open(false); input.blur(); }
  });
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('li[data-icao]');
    if (li) { e.preventDefault(); go(li.dataset.icao); }
  });
  input.addEventListener('blur', () => setTimeout(() => open(false), 120));
  // "/" focuses the box, as on many sites
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== input && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')) {
      e.preventDefault();
      input.focus();
    }
  });
})();
