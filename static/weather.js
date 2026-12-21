// Weather over the map, from the `radar-weather` event (static/panel.js, /api/weather): haze, mist and fog by
// visibility (thicker over the field), rain streaks and a wet darkening, lightning in a thunderstorm, and cloud
// shadows drifting with the wind, fixed to the ground. After Tiny BLR's public/weather.js (GPL-2.0+).
// Clear weather costs nothing: the canvas is emptied and no frame loop runs. `?wx=FG` (+RA, TSRA, BKN ...) is passed
// through to /api/weather by panel.js.
(() => {
  'use strict';
  const canvas = document.getElementById('wxCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const FIELD = window.AIRPORT.arp;
  const CLEAR_M = 8000; // visibility from which the air is clear
  const FOG_ALPHA = 0.72;
  const FIELD_FOG_M = 3500; // fog lies thickest within this of the field
  const RAIN_DROPS = 700;
  const RAIN_LEN_PX = 20;
  const RAIN_SPEED = 1.5; // screen heights per second
  const WET = 0.14;
  const SHADOWS = 34;
  const SHADOW_M = [380, 900];
  const SHADOW_ALPHA = 0.2;
  const DRIFT_PER_KT = 0.5; // m/s of drift per knot of wind
  const WRAP_M = 4500;
  const SHADOW_STEP_MS = 500; // cloud shadows alone move slowly: redraw twice a second, not every frame

  let w = null; // drawing numbers
  let raf = 0;
  let shadowTimer = 0;
  let W = 0, H = 0, dpr = 1;

  function seeded(seed) {
    let a = seed >>> 0 || 1;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const rnd = seeded(5);
  const drops = Array.from({length: RAIN_DROPS}, () => ({x: rnd(), y: rnd(), k: 0.6 + rnd() * 0.8}));
  const clouds = Array.from({length: SHADOWS}, () => ({
    x: (rnd() - 0.5) * 2 * WRAP_M, y: (rnd() - 0.5) * 2 * WRAP_M,
    r: SHADOW_M[0] + rnd() * (SHADOW_M[1] - SHADOW_M[0]), e: 0.55 + rnd() * 0.4, k: rnd(),
  }));

  function fromReport(m) {
    const codes = m.wx || [];
    const has = (re) => codes.some((c) => re.test(c));
    const vis = m.vis_m ?? 10000;
    const haze = Math.max(0, Math.min(1, (CLEAR_M - vis) / (CLEAR_M - 300)));
    const rainCode = codes.find((c) => /RA|DZ|TS|SH/.test(c));
    let rain = !rainCode ? 0 : rainCode.startsWith('+') ? 1 : rainCode.startsWith('-') || /DZ/.test(rainCode) ? 0.35 : 0.65;
    if (!rainCode && m.rain_mm != null && m.rain_mm >= 0.1 && !m.forced) rain = m.rain_mm < 1 ? 0.35 : m.rain_mm < 4 ? 0.65 : 1;
    const cover = Math.max(m.cover || 0, rain ? 0.8 : 0);
    const wind = m.wind || {};
    return {haze, fog: has(/FG/), rain, storm: has(/TS/), cover,
      wind: {dir: wind.dir ?? 270, kt: wind.kt ?? (rain ? 12 : 6)}};
  }

  const radar = () => window.__radar;
  const night = () => ({night: 1, dusk: 0.5}[document.body.dataset.tod] ?? 0);

  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = canvas.clientWidth;
    H = canvas.clientHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // metres east / north of the field to lon / lat
  const K = Math.cos((FIELD[1] * Math.PI) / 180);
  const lonlat = (e, n) => [FIELD[0] + (e / (6371008.8 * K)) * (180 / Math.PI), FIELD[1] + (n / 6371008.8) * (180 / Math.PI)];

  function draw(ts) {
    if (!w) return;
    ctx.clearRect(0, 0, W, H);
    const map = radar()?.map;
    const t = ts / 1000;
    const nt = night();
    const to = ((((w.wind.dir + 180) % 360) * Math.PI) / 180);
    const dir = [Math.sin(to), Math.cos(to)];
    if (map && w.cover > 0.05 && nt < 0.6) {
      const drift = w.wind.kt * DRIFT_PER_KT * t;
      const wrap = (a) => ((((a + WRAP_M) % (2 * WRAP_M)) + 2 * WRAP_M) % (2 * WRAP_M)) - WRAP_M;
      const n = Math.round(SHADOWS * w.cover);
      for (const c of clouds.slice(0, n)) {
        const x = wrap(c.x + dir[0] * drift);
        const y = wrap(c.y + dir[1] * drift);
        const p = map.project(lonlat(x, y));
        const pe = map.project(lonlat(x + c.r, y));
        const pn = map.project(lonlat(x, y + c.r * c.e));
        const rx = Math.hypot(pe.x - p.x, pe.y - p.y);
        const ry = Math.hypot(pn.x - p.x, pn.y - p.y);
        if (!isFinite(rx) || !isFinite(ry) || rx < 0.5) continue;
        if (p.x < -rx || p.x > W + rx || p.y < -ry || p.y > H + ry) continue;
        const a = SHADOW_ALPHA * (0.6 + 0.4 * c.k) * (1 - nt) * Math.min(1, 0.5 + w.cover);
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(Math.atan2(pe.y - p.y, pe.x - p.x));
        ctx.scale(1, ry / rx);
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
        g.addColorStop(0, `rgba(20,28,40,${a})`);
        g.addColorStop(0.6, `rgba(20,28,40,${a * 0.7})`);
        g.addColorStop(1, 'rgba(20,28,40,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(0, 0, rx, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
    if (w.rain > 0) {
      ctx.fillStyle = `rgba(40,55,80,${WET * (0.5 + 0.5 * w.rain)})`;
      ctx.fillRect(0, 0, W, H);
    }
    if (w.haze > 0.01) {
      const a = FOG_ALPHA * w.haze ** 1.3;
      const c = [226, 228, 230].map((d, i) => Math.round(d * (1 - nt) + [52, 60, 82][i] * nt)).join(',');
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, `rgba(${c},${Math.min(0.95, a * 1.2)})`);
      g.addColorStop(1, `rgba(${c},${a * 0.7})`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
      if (map) { // thickest over the field: fog banks sit in the low ground around the runways
        const p = map.project(FIELD);
        const pe = map.project(lonlat(FIELD_FOG_M, 0));
        const r = Math.max(60, Math.hypot(pe.x - p.x, pe.y - p.y));
        const fg = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
        fg.addColorStop(0, `rgba(${c},${Math.min(0.6, a * 0.6)})`);
        fg.addColorStop(1, `rgba(${c},0)`);
        ctx.fillStyle = fg;
        ctx.fillRect(0, 0, W, H);
      }
    }
    if (w.rain > 0) {
      const n = Math.round(RAIN_DROPS * w.rain * Math.min(1.5, (W * H) / (1400 * 900)));
      const bearing = ((map?.getBearing?.() || 0) * Math.PI) / 180;
      const across = dir[0] * Math.cos(bearing) - dir[1] * Math.sin(bearing);
      const slant = across * Math.min(0.6, w.wind.kt / 30);
      ctx.strokeStyle = nt > 0.5 ? 'rgba(180,195,220,0.35)' : 'rgba(235,240,248,0.5)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const d = drops[i % RAIN_DROPS];
        const fall = (d.y + t * RAIN_SPEED * d.k + (i >= RAIN_DROPS ? 0.5 : 0)) % 1;
        const x = (((d.x + slant * fall) % 1) + 1) % 1 * (W + 60) - 30;
        const y = fall * (H + RAIN_LEN_PX) - RAIN_LEN_PX;
        ctx.moveTo(x, y);
        ctx.lineTo(x + slant * RAIN_LEN_PX, y + RAIN_LEN_PX * d.k);
      }
      ctx.stroke();
    }
    if (w.storm) { // now and then, a quick double flash
      const cycle = t % 9.3;
      const flash = cycle < 0.08 ? 0.45 : cycle > 0.16 && cycle < 0.22 ? 0.3 : 0;
      if (flash) {
        ctx.fillStyle = `rgba(235,240,255,${flash})`;
        ctx.fillRect(0, 0, W, H);
      }
    }
  }

  function loop(ts) {
    draw(ts);
    raf = requestAnimationFrame(loop);
  }

  function schedule() {
    cancelAnimationFrame(raf);
    clearInterval(shadowTimer);
    raf = shadowTimer = 0;
    if (!w) return;
    const animated = w.rain > 0 || w.storm;
    const shadows = w.cover > 0.05;
    const still = w.haze > 0.01;
    if (!animated && !shadows && !still) {
      ctx.clearRect(0, 0, W, H);
      canvas.style.display = 'none';
      return;
    }
    canvas.style.display = '';
    resize();
    if (animated) raf = requestAnimationFrame(loop);
    else if (shadows) { draw(performance.now()); shadowTimer = setInterval(() => draw(performance.now()), SHADOW_STEP_MS); }
    else draw(performance.now());
  }

  // redraw on map moves only when nothing else is redrawing it every frame
  function onMove() { if (w && !raf && canvas.style.display !== 'none') draw(performance.now()); }
  let hooked = false;
  function hookMap() {
    const map = radar()?.map;
    if (hooked || !map) return;
    hooked = true;
    map.on('move', onMove);
    map.on('resize', () => { resize(); onMove(); });
  }

  window.addEventListener('resize', () => { resize(); onMove(); });
  window.addEventListener('radar-weather', (e) => {
    hookMap();
    w = e.detail ? fromReport(e.detail) : null;
    window.WeatherDraw = w;
    schedule();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancelAnimationFrame(raf); clearInterval(shadowTimer); raf = shadowTimer = 0; } else schedule();
  });
  canvas.style.display = 'none';
  resize();
  if (window.Weather) window.dispatchEvent(new CustomEvent('radar-weather', {detail: window.Weather}));
})();
