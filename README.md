# BLR 3D Flight Radar (VOBL)

Real-time 3D flight radar for **Kempegowda International Airport, Bengaluru (BLR / VOBL)**.
Live ADS-B data from the [OpenSky Network](https://opensky-network.org) or [ADSB.lol](https://www.adsb.lol), true 3D `.glb` aircraft
miniatures, altitude-coloured 3D trails, and a built-in traffic simulator for when live data is
unavailable. One FastAPI service serves both the API and the frontend, so it deploys to Render as
a single Web Service.

![stack](https://img.shields.io/badge/FastAPI-Python%203.11-0ea5e9) ![stack](https://img.shields.io/badge/MapLibre%20GL-4.7-10b981) ![stack](https://img.shields.io/badge/deck.gl-9.1-f59e0b)

## Features

- **Live OpenSky feed** for the BLR box (`12.75–13.65 N, 77.25–78.15 E`), polled every 15 s in a
  background task. Optional OAuth2 client credentials with automatic token refresh; falls back to
  anonymous access. Honours HTTP 429 and `X-Rate-Limit-Retry-After-Seconds`.
- **ADSB.lol failover**: OpenSky blocks cloud hosts (Render included), so with `LIVE_SOURCE=auto`
  the backend switches to [ADSB.lol](https://www.adsb.lol/docs/open-data/api) (every 30 s, optional
  `ADSBLOL_API_KEY`) when OpenSky is unreachable or rate limited, and re-tries OpenSky every 30 min.
  The hosted Blueprint sets `LIVE_SOURCE=adsblol`. ADSB.lol also reports aircraft type,
  registration and bank angle, so the 3D model follows the real type (an Air India Express A320
  gets the A320 model, not the 737 its callsign suggests).
- **Merged extra feeds**: [adsb.fi](https://adsb.fi) every 6 s (no key, `ADSBFI_ENABLED=0` turns
  it off) and [FlyItalyADSB](https://flyitalyadsb.com/data/api/) every 10 s when `FLYITALYADSB_KEY`
  is set, merged with the primary feed by transponder address so the newest report always wins.
  More reports means less guessing between them. The HUD lists which feeds are answering.
- **Enrichment**: rolling 40-point 3D trail per aircraft, AGL from the 915 m field elevation,
  pitch (`atan2(vertical_rate, velocity)`, clamped -6° to +15°), bank from the heading change
  between updates (coordinated-turn formula), and arrival / departure / overflight classification.
- **Airline lookup** from the callsign prefix: IndiGo, Air India, Akasa, Emirates, Lufthansa (as
  specified) plus other carriers common at BLR. Unknown prefixes use the A320 model.
- **Demo mode**: 12 simulated flights in an east-flow (09L/09R) configuration, including an
  Emirates A380 that is always on final for 09R. Activates automatically when OpenSky is
  unreachable or rate-limited, or on demand with `?mode=demo`.
- **Diorama look** (inspired by [Tiny SFO](https://tinysfo.com)): a custom warm basemap on
  [OpenFreeMap](https://openfreemap.org) vector tiles, the airport drawn from baked OpenStreetMap
  data (aprons, taxiways with yellow centrelines, extruded terminals and buildings, jet bridges,
  the tower), runways with piano keys, aiming points and touchdown zones, and a drifting cloud
  ring that frames the field as an "island". Both runways keep their 15 km extended centrelines
  (the active arrival ends highlight) and 10 km range rings.
- **Time of day**: day, dusk and night palettes follow IST automatically. At dusk and night the
  runway edge, threshold, end and approach lights switch on (with a running strobe on the
  approach), taxiway lights appear when zoomed in, and the aircraft nav lights, beacon and
  strobes glow. The "Light" button cycles auto / day / dusk / night (`?tod=night` forces one);
  the cloud ring is off by default; the "Clouds" button or `?clouds=on` shows it.
- **3D aircraft**: built in the browser by [Tiny BLR](https://github.com/notacp/tiny-blr)'s
  aircraft builder (`static/tinyblr/`, vendored unmodified): 23 airframes traced from the
  manufacturers' airport-planning drawings, each in its airline's paint (IndiGo, Air India, Akasa,
  Air India Express, Emirates and others; unknown airlines fly white with their colour on the tail).
  `static/tinymodels.js` turns each type and airline into a glTF once and deck.gl's
  `ScenegraphLayer` draws it. Flying aircraft are scaled with zoom (about 64 px at city zoom, easing
  to true size by zoom 16). `?models=fr24` switches back to the ten Flightradar24 models painted by
  `static/liveries.js`, which are also the fallback if the builder fails to load.
- **Parked aircraft**: an aircraft heard standing on a stand (within 45 m of one of the 194 OSM
  stands, under 3 m/s) is drawn squared up on it, nose wheel on the stop mark and nose in. When it
  then goes quiet (most do: transponders are switched off at the gate) it stays drawn there for up
  to 16 h, or until it is heard again or another aircraft is heard on that stand. An arrival that
  goes quiet on the airfield or in the last 150 m of its approach is put on the nearest free stand
  for one turnaround (3 h, widebodies 6 h), marked "assumed" on its card. Parked aircraft are kept
  in `PARKED_FILE` (default `data/parked.json`) across restarts (on Render's free plan the disk is
  wiped when the service sleeps, so the apron starts empty after a cold start), drawn small (about 14 px) when
  zoomed out so the apron does not pile up, and counted under the "On stand" pill. The rules follow
  Tiny BLR's `src/world.mjs`.
- **60 FPS dead reckoning**: between polls, aircraft move along their track at ground speed
  (following their turn rate), and corrections blend in over about 0.7 s when new data arrives.
- **3D trails**: deck.gl `PathLayer` with per-vertex colour by MSL altitude:
  green below 1,500 m, amber 1,500–4,500 m, cyan above 4,500 m.
- **HUD**: aircraft count, inferred runway flow, Live/Demo switch, filter pills, and a
  click-to-follow card (callsign, airline, model, ft AGL and MSL, knots, ft/min) with a
  "Follow plane" camera lock. Dragging the map releases the lock; Esc closes the card.
- **Route strip** on the card: origin and destination (IATA code and city) from
  [VRS standing data](https://github.com/vradarserver/standing-data) (CC0, served by adsb.lol). For
  multi-stop flights the leg that touches BLR is shown. [adsbdb](https://www.adsbdb.com) is an opt-in
  second source (`ROUTES_ADSBDB=1`; its routes may not be republished without permission), with a great-circle progress bar and
  "NM to go". BLR is inferred as the destination for arrivals and the origin for departures when
  the database has no route, and a database route that contradicts what the radar sees is flagged
  as "likely stale".

## Airport record

Everything specific to one airport lives in `backend/airports/<ICAO>.json` (ARP, elevation, runways with both
ends and width, feed radius and box, METAR station, time zone, island radius, camera, terminal point).
`GET /api/airport?ap=VOBL` serves it (no `ap`: the airport this server watches, set with `AIRPORT_ICAO`, else the
first record). The frontend loads it in `static/boot.js` before any script runs and reads `window.AIRPORT`.
Runway flow votes per runway end and groups ends that are used together, so any runway layout works.

### Building more airports

`tools/build_airport.py` builds an airport's record and its map (`backend/airports/<ICAO>.map.json.gz`: OSM
geometry and roads, with a quality grade) from OurAirports and OpenStreetMap:

```bash
python tools/build_airport.py VABB              # one airport
python tools/build_airport.py --country IN      # every scheduled large/medium airport in India (97 today)
```

Overpass answers are cached in `data/build-cache/`, so a stopped run resumes. Any built airport opens with
`/?ap=VABB`, live: its own reader (`backend/fields.py`) polls adsb.fi every 10 s while someone watches,
with its own stats and weather, and stops 5 min after the last viewer. At most `MAX_LIVE_FIELDS` (5) such
airports run at once; past that the page says the server is busy. ADSB.lol stays the home airport's feed: other
airports use it only when adsb.fi fails, at most `FIELD_ADSBLOL_PER_DAY` (200) calls a day. `AIRPLANESLIVE_KEY`
adds airplanes.live. The demo and BMTC buses stay at the home airport (VOBL).

`AIRLABS_KEY` (free plan, 1,000 calls a month) tops up thin airports: when adsb.fi shows fewer than 5 aircraft
at a watched airport, it asks AirLabs at most every 90 s, and all airports together at most `AIRLABS_PER_DAY`
(30) times a day. Each answer also gives every flight's route, used by the route strip.

## Project layout

```
backend/
  main.py        FastAPI app: OpenSky / ADSB.lol poller, failover, OAuth2, 429 backoff, /api/traffic
  adsblol.py     ADSB.lol client: converts its records to OpenSky-style state vectors
  tracker.py     per-aircraft state, 40-point trails, AGL / pitch / bank / category, runway flow
  demo.py        deterministic 12-flight VOBL simulator, plus 24 aircraft parked on stands
  stands.py      the stands from static/airport.json, each with the heading a parked aircraft faces
  airlines.py    callsign prefix -> airline, livery colour; ICAO type -> 3D model
  routes.py      adsbdb callsign -> route lookup with caching, dedup and an upstream budget
  geo.py         VOBL geometry (runways, field elevation, bbox) and geodesy helpers
  weather.py     VOBL METAR (aviationweather.gov) + Open-Meteo current conditions, parser, plain line
  stats.py       landing / take-off / on-stand / off-stand events, rolling 24 h, data/stats.json
  buses.py       BMTC Vayu Vajra (airport) bus positions around KIA
  bmtc_routes.json  BMTC airport route ids -> names (from tools/fetch_bmtc_routes.py)
static/
  index.html, app.js, styles.css   single-page MapLibre + deck.gl frontend
  scene.js       diorama layer: palettes, basemap style, airport, runway lights, nav lights, clouds
  tinymodels.js  Tiny BLR's aircraft builder -> in-memory glTF per type and airline
  tinyblr/       vendored from github.com/notacp/tiny-blr (GPL-2.0-or-later, see tinyblr/LICENSE, NOTICE)
  liveries.js    airline code -> zone colours (body, belly, tail, engine, winglet)
  panel.js, panel.css  home panel: live line, weather line, stats strip, flights board, about, credits
  weather.js     weather overlay on #wxCanvas: haze / fog veil, rain, lightning, cloud shadows
  roads.json     simplified OSM roads around KIA for the bus layer (from tools/fetch_roads.py)
  airport.json   VOBL aprons, taxiways, terminals, buildings, jet bridges, stands (from OSM)
  models/        a320, a321, b737, b787, a330, a350, b777, a380, atr, bizjet .glb (+ fallback.glb),
                 see ATTRIBUTION.md
tools/prepare_models.py   downloads and normalises the .glb models (already done; output committed).
                          Needs Node (npx) for gltf-pipeline and gltf-transform; run with
                          `uv run --with numpy --with pillow python tools/prepare_models.py [slot ...]`
tools/paint_zones.py      splits each model into livery zones in place (already done; output committed).
                          `uv run --with numpy python tools/paint_zones.py [slot ...] [--dry-run]
                          [--preview DIR]`; run after prepare_models.py, already-zoned files are skipped
tools/fetch_airport.py    rebuilds static/airport.json from the Overpass API
                          (`python3 tools/fetch_airport.py`, or `--from-file raw.json`)
tools/fetch_roads.py      rebuilds static/roads.json from the Overpass API (`python3 tools/fetch_roads.py`)
tools/fetch_bmtc_routes.py  rebuilds backend/bmtc_routes.json from the BMTC GTFS
tests/test_backend.py     offline tests (OAuth, 429, fallback, trails, demo, API)
tests/test_weather_stats_buses.py  METAR parsing, stats events and taxi medians, bus filtering
render.yaml, requirements.txt
```

## Run locally

```bash
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn backend.main:app --reload --port 8000
# open http://localhost:8000        (live, auto-falls back to demo)
# open http://localhost:8000/?mode=demo
```

Optional OpenSky credentials:

```bash
export OPENSKY_CLIENT_ID=your-client-id
export OPENSKY_CLIENT_SECRET=your-client-secret
```

Force a live source (default `auto`), for example to test what Render will show:

```bash
export LIVE_SOURCE=adsblol          # or opensky
export ADSBLOL_API_KEY=your-key     # optional
```

Run the tests: `pip install pytest && pytest -q`

## Deploy to Render

1. **Create a GitHub repo** (empty, no README) at https://github.com/new, for example `blr-3d-flight-radar`.
2. **Push this folder:**
   ```bash
   cd blr-radar
   git init -b main            # skip if already a git repo
   git add .
   git commit -m "BLR 3D flight radar"
   git remote add origin https://github.com/<your-user>/blr-3d-flight-radar.git
   git push -u origin main
   ```
3. **Create the service on Render:** Dashboard → **New** → **Blueprint** → connect the GitHub repo.
   Render reads `render.yaml` and creates the `blr-3d-flight-radar` Python web service
   (build `pip install -r requirements.txt`, start `uvicorn backend.main:app --host 0.0.0.0 --port $PORT`,
   health check `/healthz`).
4. **Keys:** Render prompts for the values marked `sync: false`:
   - `ADSBLOL_API_KEY`: paste your free key from https://www.adsb.lol/mmb. This is the one that
     matters on Render, because OpenSky blocks Render's servers.
   - `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET`: leave blank on Render (unused while
     `LIVE_SOURCE=adsblol`). Locally they give you OpenSky's higher allowance.

   You can change them later under the service's **Environment** tab. An anonymous ADSB.lol key
   expires after 30 days; replace it there when it does.
5. Click **Apply**. The first build takes 1–2 minutes; the app is then live at
   `https://blr-3d-flight-radar.onrender.com` (or similar). Every push to `main` redeploys.

Prefer not to use a Blueprint? **New → Web Service**, pick the repo, Runtime *Python 3*, and paste
the build and start commands above.

## OpenSky limits (read this before going live)

- OpenSky charges API credits per request; this bounding box (0.81 sq deg) costs the minimum per
  call. Anonymous users get a small daily allowance (about 400 credits), registered API clients
  get more (about 4,000). Check the current numbers in the
  [OpenSky REST API docs](https://openskynetwork.github.io/opensky-api/rest.html).
- One request every 15 s is 5,760 requests per day, which is more than either allowance. To
  stretch credits, the backend **stops polling after `IDLE_PAUSE_S` (default 300 s) without any
  browser polling `/api/traffic`** and resumes on the next page view. Set `IDLE_PAUSE_S=0` to poll
  continuously.
- When credits run out OpenSky answers 429; the backend waits for the
  `X-Rate-Limit-Retry-After-Seconds` period and serves demo traffic meanwhile, with a banner
  saying why. The remaining-credit count from `X-Rate-Limit-Remaining` shows in the HUD.
- **OpenSky blocks cloud providers.** Its API docs say it may block AWS and other hyperscalers,
  and connections from Render time out (`OpenSky unreachable: ConnectTimeout`). Credentials do not
  help. That is why the hosted app uses ADSB.lol.

## ADSB.lol limits

- No key: 500 requests/day **per IP**. Render's free plan shares outbound IPs between apps, so
  use a key. Anonymous key (30 days): 500/day; free "adhoc" key on request: 1,000/day; feeder
  key: 7,200/day. The window resets at 00:00 UTC. Details:
  [ADSB.lol API docs](https://www.adsb.lol/docs/open-data/api).
- At the default 30 s interval, 1,000 requests cover about 8 hours of viewing per day; the idle
  pause applies here too. Over quota, ADSB.lol answers 429 with `Retry-After` and the app shows
  demo traffic until it resets.
- Data is ODbL 1.0: keep the ADSB.lol credit visible (it is in the map attribution).
- Render's free plan sleeps after inactivity; the first request after a sleep takes ~30–60 s.

## API

`GET /api/traffic?mode=live|demo` (default `live`)

```jsonc
{
  "source": "opensky",              // "adsblol" or "demo"
  "requested_mode": "live",
  "fallback_reason": null,          // e.g. "Rate limited by OpenSky (429), retrying in 120 s"
  "count": 9,
  "flow": {"direction": "09", "label": "Runway 09L / 09R (eastbound ops)", "runways": ["09L","09R"]},
  "live_status": {"auth": "anonymous", "rate_limit_remaining": "358", "backoff_s": 0, ...},
  "aircraft": [{
    "icao24": "800a51", "callsign": "IGO512", "airline": "IndiGo", "color": "#1d4ed8",
    "model": "a320.glb", "lon": 77.61, "lat": 13.20, "alt_m": 1520, "agl_m": 605, "agl_ft": 1985,
    "speed_kt": 146, "track": 90.4, "vertical_rate_fpm": -689, "pitch": -2.7, "roll": 0.0,
    "turn_rate": 0.0, "category": "arrival", "trail": [[lon, lat, alt_m], ...]   // up to 40
  }]
}
```

`GET /api/route?callsign=UAE568&mode=live|demo`

```jsonc
{
  "found": true,
  "origin": {"icao": "OMDB", "iata": "DXB", "city": "Dubai", "name": "Dubai International", "lat": 25.25, "lon": 55.36},
  "destination": {"icao": "VOBL", "iata": "BLR", "city": "Bengaluru", ...},
  "plausible": true,        // false if the route does not touch VOBL the way the radar sees it
  "source": "adsbdb",       // or "demo"
  "error": null             // e.g. "Not on the radar" for callsigns not currently tracked
}
```

Only callsigns currently on the radar are looked up (400 for malformed ones). Results are cached
12 h, misses 1 h, upstream errors 2 min, with at most 30 upstream calls a minute.

`GET /healthz` returns poller status.

`GET /api/weather?mode=live|demo&wx=FG` (`wx` forces a condition for testing: `FG`, `BR`, `+RA`,
`TSRA`, `BKN`, ...; demo mode returns fixed pleasant weather)

```jsonc
{
  "raw": "METAR VOBL 191400Z 08010KT 6000 FEW012 22/14 Q1020 NOSIG", "time": "2026-12-19T14:00:00Z",
  "temp": 22, "dew": 14, "wind": {"dir": 80, "kt": 10, "gust": null},   // dir null = variable / calm
  "vis_m": 6000, "wx": [], "cloud": ["FEW012"], "cover": 0.2, "cavok": false, "qnh": 1020,
  "rain_mm": 0.0, "meteo": {...},                     // Open-Meteo current values
  "sources": {"metar": {"ok": true, "age_s": 459, "error": null}, "open_meteo": {...}},
  "line": "22°, some cloud, fresh wind from the east."
}
```

The METAR is fetched every 10 min and Open-Meteo every 15 min, only while someone is polling
`/api/traffic`. CAVOK, 9999, NSC / SKC / NCD, VRB and calm winds, gusts, RVR groups and trend
groups are handled; Open-Meteo fills cloud cover, temperature and wind when the METAR lacks them.

`GET /api/stats?mode=live|demo`

```jsonc
{
  "last_hour": {"landed": 20, "took_off": 17},
  "today": {"landed": 319, "took_off": 206, "flights_seen": 770, "widebodies": 123,
            "airlines": [{"name": "IndiGo", "code": "IGO", "color": "#1d4ed8", "count": 240}],  // top 6
            "types": [{"typecode": "A20N", "label": "Airbus A320neo", "count": 185}],                  // top 6
            "busiest_hour": {"hour": 9, "movements": 36}},
  "taxi_min": {"in_median": 8.7, "out_median": 14.2, "in_n": 370, "out_n": 239},
  "runways": {"landing": {"end": "09R", "last_seen": "20:26", "age_s": 219}, "departing": {...}},
  "hourly": [12, 8, ...],          // 24 movement counts by IST hour, oldest first, last = this hour
  "hour_now": 20,
  "records": {"highest": {"callsign": "IGO2031", "icao24": "800a31", "ft": 37008},
              "fastest": {"callsign": "IGO2031", "icao24": "800a31", "kt": 470}},
  "board": {"arrivals": [{"icao24": "896174", "callsign": "UAE568", "airline": "Emirates",
                          "color": "#d97706", "typecode": "A388", "from": "Dubai",
                          "phase": "approach", "stand": null, "time": null, "live": true}],
            "departures": [...]},  // max 15 each, newest first; from / to only for cached routes
  "server_time": 1797692466.2, "source": "demo"
}
```

The tracker calls a listener after each poll; `backend/stats.py` turns state changes into events
(touchdown, lift-off, parked on a stand, left a stand), keeps 24 h of them in `data/stats.json`
(`STATS_FILE` to move it) and counts by IST day and hour. An arrival that goes quiet low on the
field and is parked by the tracker counts as a landing; an aircraft first heard climbing out
low over a runway counts as a take-off. Taxi times are the stand-to-runway and runway-to-stand
gaps; they need a few hours of live data before they show. Demo mode returns plausible numbers
built from the demo schedule.

`GET /api/buses` (`?all=1` includes non-airport buses in the box)

```jsonc
{"time": 1797692357.0, "source_ok": true,
 "buses": [{"id": "bus1017fe567f", "lon": 77.71371, "lat": 13.19862, "bearing": 123.0,
            "speed_ms": null, "t": 1797692317, "route": "KIA-8H", "route_id": "BMTC:91282a0cba13",
            "airport": true}]}
```

Positions come from BMTC's live feed via reclaim.city, every 60 s while the page is open, inside
lon 77.66-77.76, lat 13.15-13.25. Ids are salted hashes, not registrations (they change when the
server restarts). Fixes older than 10 min are dropped. If the feed is down the list is empty with
`source_ok: false`, logged once.

## Implementation notes

- **Altitude reference.** The basemap is flat, so the app treats the map surface as the 915 m
  field elevation and draws every aircraft and trail at `MSL altitude - 915 m`. Using raw MSL
  would float aircraft on the runway 915 m above it. The surrounding plateau is within about
  ±50 m of the field, so this is accurate in the TMA. Telemetry and trail colours use true MSL.
- **Altitude source.** OpenSky gives two altitudes: `baro_altitude` (pressure altitude, what ATC
  and flight trackers show) and `geo_altitude` (GNSS height above the WGS84 ellipsoid). Around
  BLR the geoid sits roughly 86 m below the ellipsoid, so raw GNSS height reads about 86 m low
  and can put aircraft on short final underground. The tracker prefers barometric altitude, falls
  back to GNSS height plus the geoid correction (`GEOID_UNDULATION_M` in `backend/tracker.py`),
  and never draws an airborne aircraft below the field. Barometric altitude is referenced to
  1013.25 hPa, so expect a few tens of metres of error on days far from standard pressure.
- **Model orientation.** The source models use different axes and units. `tools/prepare_models.py`
  wraps each one in a root node so the nose points +Y (north), the fin +Z, the size is the real
  fuselage length in metres, and the wheels sit at z = 0. deck.gl composes orientation as
  `Rz(yaw) · Ry(slot 0) · Rx(slot 2)`, so for a north-facing model the call is
  `getOrientation: [roll, -true_track, pitch]`: the same physical pitch / heading / bank as
  `[pitch, -true_track, roll]` on a deck.gl nose-east model.
- **Liveries.** `tools/paint_zones.py` sorts each model's triangles into zones by geometry
  (tail = fin above the crown in the rear 30 %, belly = lower fuselage, engine = nacelle-shaped or
  nacelle-named parts, winglet = raised outer span) and gives each zone its own material
  (`<name>#<zone>`), without growing the file. The frontend fetches each .glb once and, per
  airline, hands deck.gl a copy of the glTF JSON with those materials' `baseColorFactor` set. Each
  model and livery pair still gets its own GPU buffers, so a pair with no aircraft for five
  minutes is dropped and its memory freed. Unknown carriers get a white jet with the backend's
  airline colour on the fin.
- **On the ground.** A standing or creeping aircraft (under 3 m/s) reports noise as its track, so
  both the tracker and the frontend keep the heading it arrived with. Taxiing aircraft are pulled
  onto the nearest OSM taxiway or runway centreline (fully within 20 m, blending out by 30 m, only
  if the line runs within 40 degrees of the track) and turned to the line's heading. A jet that
  stops on a taxiway stays on the line; one first seen parked is left where it is. Every
  aircraft below 600 m casts a flat silhouette shadow away from the sun, fading with height.
- **Follow camera.** MapLibre's camera height is fixed by zoom and pitch, so the follow lock
  limits zoom to keep the camera well above the aircraft (low aircraft at true scale, climb-outs
  from further out) and aims at the ground point that puts the aircraft at screen centre.
- **Runway flow** is inferred from aircraft below 1,500 m AGL within 25 km that are aligned with
  the runways; it reads "No runway-aligned traffic" when there is no evidence.

## Credits

- ADS-B data: [The OpenSky Network](https://opensky-network.org) (follow their terms of use) and
  [ADSB.lol](https://www.adsb.lol) (ODbL 1.0).
- Aircraft models and liveries: built by the aircraft builder of
  [Tiny BLR](https://github.com/notacp/tiny-blr) by notacp, GPL-2.0-or-later, vendored in
  `static/tinyblr/` (with three.js, MIT). The parking rules follow its `src/world.mjs`.
- Alternative models (`?models=fr24`): [Flightradar24/fr24-3d-models](https://github.com/Flightradar24/fr24-3d-models),
  GPL-2.0 (modified: see `static/models/ATTRIBUTION.md`). Fallback: Cesium_Air from CesiumJS.
- Routes: [VRS standing data](https://github.com/vradarserver/standing-data) (CC0) via adsb.lol;
  optionally [adsbdb](https://www.adsbdb.com).
- Extra ADS-B: [adsb.fi](https://adsb.fi), [FlyItalyADSB](https://flyitalyadsb.com).
- Basemap: [OpenFreeMap](https://openfreemap.org), © [OpenMapTiles](https://openmaptiles.org),
  © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
- Airport geometry (`static/airport.json`) and roads (`static/roads.json`): © OpenStreetMap
  contributors, ODbL 1.0.
- Weather: METAR from [aviationweather.gov](https://aviationweather.gov) (NOAA, US public
  domain); current conditions from [Open-Meteo](https://open-meteo.com) (CC BY 4.0, attribution
  required).
- Buses: BMTC live positions via [reclaim.city](https://reclaim.city) (no licence stated);
  route names from [Vonter/bmtc-gtfs](https://github.com/Vonter/bmtc-gtfs) (ODbL).
- Visual style inspired by [Tiny SFO](https://tinysfo.com) by Eliot Hertenstein. No code or
  artwork from it is used.
- Runway coordinates are approximate and for visualisation only. Not for navigation.
