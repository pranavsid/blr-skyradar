# Plan: open any airport (India first, then the world)

Status: 21 Dec 2026. Phase 1 merged (PR #1). Phase 2 built: 97 Indian airport maps (44 full, 53 basic), 4.9 MB gzipped.

## Goal
A search box that opens any airport by name, city, IATA or ICAO code (`BOM`, `Chennai`, `VIDP`) and shows the
same toy diorama we have for BLR: runways, taxiways, aprons, terminals, stands, roads, live aircraft, weather.
Shareable by URL (`/?ap=BOM`). BLR stays the default.

## Where we are
Everything is built for one airport. The BLR values are written into the code in about 15 places:
- backend/geo.py: ARP, field elevation, 70 km feed box, the two runways' end points
- backend/tracker.py: runway-flow guess hard-wired to "09L/27R" and "09"/"27"
- backend/weather.py: METAR station VOBL, Open-Meteo lat/lon
- backend/routes.py: HOME = VOBL; backend/demo.py: a BLR-only simulated schedule; backend/buses.py: BMTC
- static/app.js: VOBL centre, 915 m elevation, runways, island radius 3,900 m, initial camera
- static/scene.js, ground3d.js, weather.js: BLR centre points
- static/airport.json (208 KB) and roads.json (570 KB): baked once by tools/fetch_airport.py and
  tools/fetch_roads.py from a fixed BLR bounding box

## Data sources (checked 21 Dec)
- **Airport list and runways: OurAirports** (public domain, daily CSV). 3,269 scheduled large and medium
  airports worldwide, 2,901 with runway end coordinates. India: 120 scheduled airports, 105 with runway ends.
  VOBL matches our hand-entered runways (09L/27R, 09R/27L, 13,123 ft).
- **Airport geometry: OpenStreetMap via Overpass**, the same query fetch_airport.py runs today, centred on the
  airport instead of a fixed box. Detail varies: BOM and DEL are rich; small airports may have runways only.
- **Live aircraft: ADSB.lol point query** (`/v2/point/lat/lon/radius`) works anywhere. adsb.fi and
  airplanes.live have the same API with no key (about 1 request a second per IP).
- **Weather:** aviationweather.gov METAR takes any ICAO code; Open-Meteo takes any lat/lon.

## The one hard constraint: flight API quota
One watched airport costs 120 ADSB.lol calls an hour (30 s polls). The keyed allowance is roughly 1,000 a day
(estimate from Tiny BLR's code), so about 8 viewer-hours a day across ALL airports. A world feature cannot run
on that alone. Plan:
- BLR keeps ADSB.lol as primary. Other airports use adsb.fi / airplanes.live first, ADSB.lol as fallback.
- Poll an airport only while someone is watching it (as today), shared by all its viewers.
- Cap concurrently live airports (start at 5). Past the cap, show "busy, try again" or a 60 s poll.

## Phases

### Phase 0: decide hosting order (blocker)
Multi-airport maps naturally onto Cloudflare: one Durable Object per airport (`idFromName("VOBL")`), which is
exactly Tiny BLR's `Field` object. On Render it means juggling N pollers in one Python process with a sleeping
free tier and ephemeral disk (built maps lost on every restart).
**Recommendation:** do phases 1 to 2 on the current stack (they are hosting-neutral), then the Cloudflare port
with airports built in from the start, then phases 4 to 6 on Cloudflare.

### Phase 1: one airport config instead of constants (1 session)
- A single airport record: icao, iata, name, city, arp, elevation, runways (both ends, heading, width),
  feed radius, island radius, initial camera (bearing along the main runway).
- Backend reads it per request; frontend gets it from `/api/airport?ap=VOBL` before building the scene.
- Runway flow generalised to any runway set: vote per runway end, not "09 vs 27".
- Island radius from the aerodrome's size (runway extent + margin) instead of 3,900 m.
- Done when: BLR looks and behaves exactly as now (screenshot diff, same tests), with zero BLR literals outside
  the BLR record.

### Phase 2: build pipeline for any airport (1 to 2 sessions)
- `tools/build_airport.py ICAO`: OurAirports record + Overpass geometry + roads, in one output per airport
  (`airports/VOBL.json.gz`). Reuses fetch_airport.py and fetch_roads.py logic with the box derived from the
  airport.
- Quality grade per airport: full (terminals, stands, taxiways), basic (runways, aprons), minimal (runways from
  OurAirports only). The scene fills gaps: a generic terminal block, no stands.
- Pre-build India's 120 scheduled airports. Estimate 30 to 80 MB raw, 5 to 10 MB gzipped: fine as static files.
- Review: a contact sheet of 20 Indian airports to check how they look.

### Phase 3: Cloudflare port with airports built in (3 to 4 sessions)
The port we already planned, but `Field` keyed by ICAO. Each object polls only its airport, only while watched,
and stops a minute after the last viewer. Static files and airport maps on Workers assets (India) and R2
(world, built on demand). Removes Render, so the keep-warm Worker is retired.

### Phase 4: search UI (1 session)
- Airport index (`airports-index.json`, about 3,300 rows, roughly 150 KB gzipped): code, name, city,
  country, grade.
- Search box in the panel header: type-ahead on IATA, ICAO, city and name, India ranked first, recent
  airports remembered.
- `/?ap=BOM` deep link; switching airports rebuilds the scene without a page reload.
- Works on phone width (the panel already collapses).

### Phase 5: BLR-only features made optional (half a session)
BMTC buses, the BLR demo schedule and Tiny BLR landmarks show at BLR only. Demo mode for other airports
generates a simple schedule from their runways, or is hidden at first.

### Phase 6: the world (1 to 2 sessions)
Any of the 3,269 airports. First visit builds the map on demand (30 to 90 s with a "building the map" state),
stored in R2, so every later visit is instant. Rebuild monthly. Liveries: unknown airlines get a neutral livery
in their colour instead of a missing model.

## Risks
- Overpass is a shared free service: slow at times, so cache builds and never build on the request path twice.
- OSM gaps at small airports: the quality grade sets expectations; minimal still shows runways and live traffic.
- Quota: the cap and the keyless feeds above. Measure real usage in phase 3 before opening the world.
- Very large airports (DEL, DXB, ATL) mean bigger files and more aircraft: test frame rate on a phone.

## Decisions needed from Pranav
1. Order: phases 1 and 2 now, then the Cloudflare port (recommended), or search on Render first?
2. Scope of "world": every scheduled airport on demand, or a curated list (top 200)?
3. Concurrency cap: OK to show "busy" past 5 live airports at once?
