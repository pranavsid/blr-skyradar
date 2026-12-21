# Handover: BLR 3D Flight Radar, "open any airport" build

Prepared 21 Dec 2026 for a new agent crew. Owner: Pranav Siddharth (product owner, approves pushes and scope).
Read this first, then `docs/PLAN-airport-search.md` (the build plan), then `README.md` (features, run, deploy).

## 1. What this is
A real-time 3D flight radar for Bengaluru airport (BLR / VOBL), drawn as a toy diorama (inspired by tinysfo.com).
- Live: https://blr-3d-flight-radar.onrender.com (Render free tier, Singapore). Deployed commit 0cb5379.
- Code: GitHub `pranavsid/blr-skyradar` (public repo, owned by Pranav). Branches `main` and `diorama` are identical.
- Stack: one FastAPI service (Python 3.11) serves the API and a static frontend
  (MapLibre GL 4.7 + deck.gl 9.1 + three.js, no build step, plain ES files in `static/`).

## 2. The task you are picking up
Add a search box that opens any airport (India first, then the world) with the same diorama, live aircraft and
weather. Full plan with phases, data sources and risks: `docs/PLAN-airport-search.md`.

Decisions still open with Pranav (ask before going past phase 2):
1. Order. Recommended: phase 1 (airport config) and phase 2 (build pipeline) on the current stack, then the
   Cloudflare port (phase 3), then search UI. The alternative is search on Render first.
2. World scope: every scheduled airport (3,269) built on demand, or a curated top 200.
3. Concurrency cap: OK to show "busy" past 5 airports live at once.

Phase 1 is safe to start without these answers. It is a pure refactor: BLR must look and behave exactly as now.

## 3. Repo map (about 5,700 lines of our own code)
```
backend/   main.py (FastAPI app, pollers, failover, endpoints)   tracker.py (per-aircraft state, trails, runway flow,
           parking)   adsblol.py (ADSB.lol client)   geo.py (VOBL geometry, geodesy)   weather.py (METAR + Open-Meteo)
           stats.py (landing/take-off events, 24 h)   stands.py (stands from airport.json)   routes.py (origin/dest)
           airlines.py (callsign -> airline, type -> model)   demo.py (BLR traffic simulator)   buses.py (BMTC buses)
static/    index.html, app.js (main loop, deck layers, HUD)   scene.js (diorama: palettes, basemap, airport, lights,
           clouds)   fleet3d.js (three.js toon aircraft drawn on deck's GL context)   tinymodels.js + tinyblr/ (vendored
           aircraft builder, GPL-2.0+)   motion.js (gear, flaps, flare)   ground3d.js (turnaround crews, buses, cars)
           effects.js (light pools, tyre smoke, contrails)   weather.js (fog/rain overlay)   panel.js (home panel)
           airport.json (OSM airport geometry, 208 KB)   roads.json (OSM roads, 570 KB)   models/ (FR24 .glb fallback)
tools/     fetch_airport.py, fetch_roads.py (Overpass -> static JSON, BLR box today), fetch_bmtc_routes.py,
           prepare_models.py, paint_zones.py (one-off model prep, output committed)
tests/     47 offline pytest tests
keepwarm/  Cloudflare cron Worker that pings /healthz every 10 min so Render never sleeps
docs/      this file, PLAN-airport-search.md
```
Endpoints: `/api/traffic` (aircraft, ~30 s fresh), `/api/route`, `/api/stats`, `/api/weather`, `/api/buses`, `/healthz`.
URL switches for testing: `?mode=demo` (simulated traffic, no network), `?tod=day|dusk|night`, `?clouds=off`,
`?wx=FG` (force weather), `?models=fr24` (old models). Debug hook in the browser: `window.__radar`
(`.state.planes`, `.state.drawn`, `.map`).

## 4. Run and test
```bash
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn backend.main:app --port 8765          # http://localhost:8765/?mode=demo works with no keys
pip install pytest && pytest -q                # expect 47 passed
```
With `uv`: `uv run --with-requirements requirements.txt --with pytest pytest -q`.
`DISABLE_POLLER=1` stops background polling (tests set it).

## 5. Where BLR is hardcoded (phase 1 target list)
| File | What |
|---|---|
| backend/geo.py:4-10 | ARP (77.706, 13.198), FIELD_ELEV_M 915, BBOX (70 km feed box), RUNWAYS 09L/27R, 09R/27L |
| backend/tracker.py:113, 410, 427 | arrival/departure heuristic around VOBL; runway flow hard-wired to "09"/"27" ends |
| backend/stats.py:45, 449 | runway-end detection and demo runway pick assume 09L/09R |
| backend/weather.py:19-20, 200, 241, 276 | METAR station VOBL, Open-Meteo lat/lon, demo METAR |
| backend/routes.py:35-39 | HOME = "VOBL" and its record |
| backend/main.py:414 | airport info returned to the client |
| backend/adsblol.py:21-23 | feed URLs built from geo.ARP at import time (ADSB.lol, adsb.fi, FlyItalyADSB) |
| backend/demo.py | whole simulator is BLR-specific (09L/27R paths, VOBL schedule) |
| backend/buses.py, static/ground3d.js:255+ | BMTC buses (BLR only) |
| static/app.js:15-22, 299-375, 890 | VOBL centre, FIELD_ELEV_M, INITIAL_VIEW, ISLAND_RADIUS_M 3900, RUNWAYS, HOME_AP, "Landed at BLR" |
| static/scene.js:266 | G0 centre |
| static/ground3d.js:13 | TERMINAL point |
| static/weather.js:11 | FIELD point |
| tools/fetch_airport.py, fetch_roads.py | fixed BLR bounding box |
Find more with: `rg -n "VOBL|13\.19|77\.70|915|09L|27R" backend static/*.js tools`.

## 6. Data sources for the build
- Airport list and runways: OurAirports CSVs (public domain), https://ourairports.com/data/
  (`airports.csv`, `runways.csv`). Filter `type in (large_airport, medium_airport)` and `scheduled_service = yes`:
  3,269 worldwide, 2,901 with runway end coordinates; India 120, 105 with runway ends. VOBL matches our data.
- Geometry: OpenStreetMap via Overpass (the queries in tools/fetch_airport.py and fetch_roads.py). If Python's
  urllib gets 502 from Overpass, shell out to curl (it works); see fetch_airport.py.
- Live aircraft: ADSB.lol `/v2/point/{lat}/{lon}/{radius_nm}` works anywhere. adsb.fi (`/api/v2/lat/{lat}/lon/{lon}/dist/{nm}`)
  and airplanes.live offer the same kind of point query with no key, about 1 request/s per IP. URLs: backend/adsblol.py.
- Weather: aviationweather.gov METAR by any ICAO; Open-Meteo by any lat/lon.

## 7. Hard constraint: the flight-feed quota
One watched airport costs about 120 ADSB.lol calls an hour (30 s poll). The keyed ADSB.lol allowance is about
1,000 a day for ALL airports. The poller already stops after `IDLE_PAUSE_S` (300 s) with no browser on
`/api/traffic`. For multiple airports: poll only while watched, share one poller per airport across viewers,
use adsb.fi / airplanes.live first for non-BLR airports, and cap concurrently live airports.

## 8. Hosting and accounts (none of these credentials are in this bundle)
- Render service `blr-3d-flight-radar` (`render.yaml`). Every push to `main` auto-deploys. Env vars:
  `LIVE_SOURCE=adsblol`, `ADSBLOL_API_KEY` (secret, set in Render), `ADSBFI_ENABLED=1`, `FLYITALYADSB_KEY` (not yet set),
  `IDLE_PAUSE_S=300`. Optional `OPENSKY_CLIENT_ID/SECRET` (OpenSky blocks cloud hosts, so unused on Render),
  `ROUTES_ADSBDB=1` (off: licence).
- Render free tier: sleeps after idle (keep-warm Worker prevents it), and the disk is wiped on restart, so
  `data/parked.json` and `data/stats.json` reset. Built airport maps must not rely on that disk.
- Cloudflare: Pranav's account, workers.dev subdomain `spicemonu`. Worker `blr-radar-keepwarm` (keepwarm/, cron
  `*/10 * * * *`, `workers_dev = false` so it has no public URL). Ask Pranav for access before deploying anything.
- GitHub: ask Pranav for push access. Pushes need his OK.

## 9. Verification rules learned the hard way
- Check the deployed build, not just "deploy succeeded": compare the live `static/app.js` Last-Modified header
  with the push time. One Render deploy failed silently and needed an empty-commit redeploy.
- Test in real-GPU headed Chrome with CPU and network throttling. Headless swiftshader hid a bug where
  deck.gl's `getViewports()` asserted before its first layout on slow loads and killed the frame loop
  (no planes). Scripts in `qa/` of this bundle (see qa/README.md).
- onrender.com sits behind a Cloudflare bot challenge: polling it every 30 s gets 429. Poll at most every 2 min,
  or use GitHub deployment statuses.
- three.js `renderer.resetState()` turns blending off behind deck.gl's back; fleet3d.js re-enables BLEND/LEQUAL
  after each render. Keep that if you touch the render hook.
- deck.gl skips arrays mutated in place: pass a new array (`data.slice()`) plus `updateTriggers`.
- Feeds send `"@@@@@@@@"` callsigns; tracker strips the padding.

## 10. Licensing (do not break this)
- `static/tinyblr/` is vendored from github.com/notacp/tiny-blr (GPL-2.0-or-later, commit dee2e84), unmodified,
  with LICENSE and NOTICE. effects.js, ground3d.js and motion.js carry "derived from Tiny BLR" GPL notes.
- The repo has no top-level LICENSE yet. Open decision for Pranav; do not add one without asking.
- Do not copy Tiny SFO code or art. adsbdb routes may not be republished (hence off by default).
- OSM data is ODbL: keep the attribution in the panel credits for every airport you add.

## 11. Cloudflare port reference (phase 3)
`reference/tinyblr-worker/` in this bundle is Tiny BLR's Worker at dee2e84 (GPL-2.0+): `field.mjs` is a Durable
Object that polls one airport on an alarm only while watched, which is the pattern for one Durable Object per ICAO
(`idFromName("VOBL")`). Full upstream: https://github.com/notacp/tiny-blr.

## 12. Known open items (not part of this task unless asked)
- Per-frame Matrix4 allocations in fleet3d.js `pose()` (perf, low).
- Failed model kinds in tinymodels.js are never retried.
- Bus ids change on backend restart.
- fr24 model mode has no nose-wheel offset on stands.

## 13. Suggested first session
1. Run tests and `?mode=demo` locally; take reference screenshots of BLR (qa scripts, day and night, zoom 13, 17).
2. Phase 1: introduce `backend/airports/VOBL.json` (icao, iata, name, city, arp, elevation, runways with both ends,
   heading and width, feed radius, island radius, initial camera) and `/api/airport?ap=VOBL`; make the frontend
   fetch it before building the scene; generalise runway flow to vote per runway end.
3. Done when: zero BLR literals outside the VOBL record, 47+ tests pass, screenshots match the references.
4. Show Pranav the diff before pushing.
