"""Airport statistics from what the tracker sees: landings, take-offs, stand arrivals and departures.

`Stats.observe` runs after every tracker update and compares each aircraft with how it was last time:

* landing: airborne and low, then on the ground (or parked by the tracker after falling silent on short final),
  near a runway; the end used comes from the direction of travel ("09R" when landing eastbound on 09R/27L);
* take-off: on the ground, then airborne near a runway; or first heard climbing away low over a runway's
  extended centreline (BLR's ground coverage is thin, so many departures are never heard on the ground);
* on-stand / off-stand: the tracker's `stand` appearing (heard standing on it, not parked by guess) or clearing.

Events are kept for 24 h and saved to data/stats.json (best effort). Everything shown is in the airport's local time.
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import pathlib
import statistics
import time
from datetime import datetime, timedelta, timezone

from . import airlines
from .geo import AP, FIELD_ELEV_M, HOME, angle_diff

log = logging.getLogger("blr-radar.stats")

TZ = timezone(timedelta(minutes=AP.tz["offset_min"]))  # the airport's local time; every day and hour here is in it
KEEP_S = 24 * 3600
REPEAT_S = 20 * 60  # one landing / take-off per aircraft in this long
LOW_AGL_M = 600  # last airborne report this low before a landing counts
CLIMB_AGL_M = 450  # first heard climbing below this, over a runway: took off just now
RUNWAY_HALF_W_M = 250
FINAL_M = 9000  # extended centreline counted this far beyond each threshold
GROUND_MARGIN_M = 500
TAXI_MAX_S = 60 * 60
SAVE_EVERY_S = 60
FORGET_S = 30 * 60  # previous state of an aircraft not heard for this long is dropped
BOARD_ROWS = 15
WIDE_MODELS = {"b787.glb", "a330.glb", "a350.glb", "b777.glb", "a380.glb"}


def runway_end(lon: float, lat: float, track: float, on_ground: bool = False, site=None) -> str | None:
    """The runway end in use by an aircraft here, moving along `track`: "09L", "27R" ... or None if not on one."""
    site = site or HOME
    e, n = site.to_enu(lon, lat)
    best = None
    for key, r in site.runways.items():
        w, u, hdg_a, ln = site.runway_axis(key)
        dx, dy = e - w[0], n - w[1]
        s = dx * u[0] + dy * u[1]
        off = abs(dx * u[1] - dy * u[0])
        reach = GROUND_MARGIN_M if on_ground else FINAL_M
        if off > RUNWAY_HALF_W_M or s < -reach or s > ln + reach:
            continue
        d = abs(angle_diff(hdg_a, track))
        end = r["ends"][0] if d < 35 else r["ends"][1] if d > 145 else None
        if end and (best is None or off < best[0]):
            best = (off, end)
    return best[1] if best else None


def ist_hhmm(t: float | None, tz=TZ) -> str | None:
    return datetime.fromtimestamp(t, tz).strftime("%H:%M") if t else None


def ist_day_start(now: float, tz=TZ) -> float:
    d = datetime.fromtimestamp(now, tz)
    return d.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def ist_hour(t: float, tz=TZ) -> int:
    return datetime.fromtimestamp(t, tz).hour


def _info(callsign: str, typecode: str | None) -> dict:
    i = airlines.lookup(callsign, typecode)
    return {"airline": i["airline"], "code": i["airline_code"], "color": i["color"],
            "wide": i["model"] in WIDE_MODELS}


def make_event(kind: str, t: float, icao24: str, callsign: str, typecode: str | None, runway: str | None = None,
               stand: str | None = None, inferred: bool = False) -> dict:
    return {"kind": kind, "t": round(t, 1), "icao24": icao24, "callsign": callsign or icao24.upper(),
            "typecode": typecode, "runway": runway, "stand": stand, "inferred": inferred,
            **_info(callsign, typecode)}


def _state(a, parked: bool, site=None) -> dict:
    return {"on_ground": a.on_ground, "agl": a.alt_m - (site or HOME).elev, "lon": a.lon, "lat": a.lat,
            "track": a.track, "vr": a.vertical_rate, "v": a.velocity, "category": a.category,
            "stand": a.stand, "assumed": a.assumed, "parked": parked, "t": a.time_position,
            "callsign": a.callsign, "typecode": a.typecode}


class Stats:
    def __init__(self, path: str | pathlib.Path | None = None, site=None):
        self.site = site or HOME  # the airport whose movements these are (geo.Site)
        self.tz = self.site.tz
        self.path = pathlib.Path(path) if path else None
        self.events: list[dict] = []
        self.seen: dict[str, list[str]] = {}  # IST date -> flights seen that day (icao24/callsign)
        self.prev: dict[str, dict] = {}
        self._saved = 0.0
        self._dirty = False
        self._load()

    # ---------- detection ----------
    def _last(self, icao: str, kind: str) -> dict | None:
        return next((e for e in reversed(self.events) if e["icao24"] == icao and e["kind"] == kind), None)

    def _add(self, ev: dict):
        last = self._last(ev["icao24"], ev["kind"])
        if ev["kind"] in ("land", "takeoff") and last and ev["t"] - last["t"] < REPEAT_S:
            return
        self.events.append(ev)
        self._dirty = True

    def observe(self, tracker, now: float | None = None):
        now = now or time.time()
        cur = {k: _state(a, False, self.site) for k, a in tracker.aircraft.items()}
        cur.update({k: _state(a, True, self.site) for k, a in tracker.parked.items()})
        day = datetime.fromtimestamp(now, self.tz).date().isoformat()
        seen = self.seen.setdefault(day, [])
        seen_set = set(seen)
        for k, s in cur.items():
            if not s["parked"]:
                key = f"{k}/{s['callsign'] or '-'}"
                if key not in seen_set:
                    seen.append(key)
                    seen_set.add(key)
                    self._dirty = True
            p = self.prev.get(k)
            self._detect(k, p, s, now)
        for k in [k for k, p in self.prev.items() if k not in cur and now - p["t"] > FORGET_S]:
            del self.prev[k]
        self.prev.update(cur)
        self.prune(now)
        self.save(now)

    def _detect(self, k: str, p: dict | None, s: dict, now: float):
        cs, tc = s["callsign"], s["typecode"]
        t = s["t"] or now
        airborne_before = p is not None and not p["on_ground"] and not p["parked"]
        # landing
        if airborne_before and p["agl"] < LOW_AGL_M and (s["on_ground"] or s["parked"]):
            if s["parked"]:
                rw = runway_end(p["lon"], p["lat"], p["track"], site=self.site) if p["category"] == "arrival" else None
                t = p["t"]
            else:
                rw = runway_end(s["lon"], s["lat"], s["track"], on_ground=True, site=self.site) or \
                    runway_end(p["lon"], p["lat"], p["track"], site=self.site)
            if rw:
                self._add(make_event("land", t, k, cs, tc, rw, inferred=s["parked"]))
        # take-off
        if not s["on_ground"] and not s["parked"]:
            rw = None
            inferred = False
            if p is not None and p["on_ground"] and not p["parked"]:
                rw = runway_end(s["lon"], s["lat"], s["track"], site=self.site) or runway_end(p["lon"], p["lat"], p["track"], True, site=self.site)
            elif (s["category"] == "departure" and s["agl"] < CLIMB_AGL_M and s["vr"] > 0.5
                  and (p is None or p["agl"] < CLIMB_AGL_M)):
                rw = runway_end(s["lon"], s["lat"], s["track"], site=self.site)
                inferred = True
            if rw:
                self._add(make_event("takeoff", t, k, cs, tc, rw, inferred=inferred))
        # stands
        was_on = p is not None and p["stand"] and not (p["parked"] and p["assumed"])
        is_on = bool(s["stand"]) and not (s["parked"] and s["assumed"])
        if is_on and not (p is not None and p["stand"]):
            self._add(make_event("on", t if not s["parked"] else (s["t"] or now), k, cs, tc, stand=s["stand"]))
        elif was_on and not s["stand"] and not s["parked"]:
            self._add(make_event("off", t, k, cs, tc, stand=p["stand"]))

    # ---------- persistence ----------
    def prune(self, now: float):
        cut = now - KEEP_S
        if self.events and self.events[0]["t"] < cut:
            self.events = [e for e in self.events if e["t"] >= cut]
            self._dirty = True
        today = datetime.fromtimestamp(now, self.tz).date().isoformat()
        for d in [d for d in self.seen if d != today]:
            del self.seen[d]

    def _load(self):
        if not self.path or not self.path.exists():
            return
        try:
            body = json.loads(self.path.read_text())
            cut = time.time() - KEEP_S
            self.events = sorted((e for e in body.get("events", []) if isinstance(e, dict) and e.get("t", 0) >= cut
                                  and e.get("kind") in ("land", "takeoff", "on", "off")), key=lambda e: e["t"])
            self.seen = {d: list(v) for d, v in (body.get("seen") or {}).items() if isinstance(v, list)}
            log.info("restored %d airport events", len(self.events))
        except (OSError, ValueError, TypeError, AttributeError) as e:
            log.warning("could not read %s: %s", self.path, e)

    def save(self, now: float, force: bool = False):
        if not self.path or not self._dirty or (not force and now - self._saved < SAVE_EVERY_S):
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"events": self.events, "seen": self.seen}))
            tmp.replace(self.path)
            self._saved, self._dirty = now, False
        except OSError as e:
            log.warning("could not write %s: %s", self.path, e)

    def flights_seen(self, now: float) -> int:
        return len(self.seen.get(datetime.fromtimestamp(now, self.tz).date().isoformat(), []))


# ---------- summary (shared by live and demo) ----------
def taxi_times(events: list[dict]) -> tuple[list[float], list[float]]:
    """Minutes from landing to on-stand, and from off-stand to take-off, for each aircraft that did both."""
    tin, tout = [], []
    last: dict[str, dict] = {}
    for e in sorted(events, key=lambda e: e["t"]):
        k = e["icao24"]
        mine = last.setdefault(k, {})
        if e["kind"] == "on" and "land" in mine:
            dt = e["t"] - mine.pop("land")
            if 60 <= dt <= TAXI_MAX_S:
                tin.append(dt / 60)
        elif e["kind"] == "takeoff" and "off" in mine:
            dt = e["t"] - mine.pop("off")
            if 60 <= dt <= TAXI_MAX_S:
                tout.append(dt / 60)
        if e["kind"] in ("land", "off"):
            mine[e["kind"]] = e["t"]
    return tin, tout


def _median(xs: list[float]) -> float | None:
    return round(statistics.median(xs), 1) if xs else None


def _type_label(tc: str) -> str:
    return airlines.TYPES.get(tc, (None, tc))[1]


def phase_of(a: dict, events_by: dict[str, dict], site=None) -> str | None:
    """approach, landing, taxi-in, parked, taxi-out, take-off, climb; None for overflights."""
    mine = events_by.get(a["icao24"], {})
    land, off, to = (mine.get(k) for k in ("land", "off", "takeoff"))
    stopped = a.get("parked") or (a.get("stand") and a["velocity"] < 1)
    if a["on_ground"]:
        if stopped:
            return "parked"
        if off and (not land or off["t"] > land["t"]):
            return "take-off" if a["velocity"] > 30 else "taxi-out"
        if land or a["category"] == "arrival":
            return "landing" if a["velocity"] > 30 else "taxi-in"
        return "take-off" if a["velocity"] > 30 else "taxi-out"
    agl = a["agl_m"]
    if a["category"] == "arrival":
        return "landing" if agl < 150 and runway_end(a["lon"], a["lat"], a["track"], site=site) else "approach"
    if a["category"] == "departure":
        return "take-off" if agl < 300 else "climb"
    return None


ARRIVING = {"approach", "landing", "taxi-in", "parked"}


def _event_fits(ph: str, a: dict, ev: dict, now: float) -> bool:
    """Is this landing / take-off the one the aircraft is on now?"""
    age = now - ev["t"]
    if ph in ("taxi-in", "parked") or (ph == "landing" and a["on_ground"]):
        return 0 <= age < (3 * 3600 if ph == "parked" else 45 * 60)
    if ph in ("take-off", "climb"):
        return 0 <= age < 30 * 60
    return False
DEPARTING = {"taxi-out", "take-off", "climb"}


def board(aircraft: list[dict], events: list[dict], now: float, place_of, site=None) -> dict:
    tz = (site or HOME).tz
    """Arrivals and departures, newest first: those on the picture now, then recent ones that have left it."""
    events_by: dict[str, dict] = {}
    for e in events:
        events_by.setdefault(e["icao24"], {})[e["kind"]] = e
    rows = {"arrivals": {}, "departures": {}}
    for a in aircraft:
        ph = phase_of(a, events_by, site)
        mine = events_by.get(a["icao24"], {})
        if ph is None:
            continue
        if ph == "parked" and not (mine.get("land") and now - mine["land"]["t"] < 3 * 3600):
            continue  # standing since before we watched: not on today's board
        side = "arrivals" if ph in ARRIVING else "departures"
        ev = mine.get("land" if side == "arrivals" else "takeoff")
        if ev and not _event_fits(ph, a, ev, now):
            ev = None  # from an earlier flight of this aircraft
        rows[side][a["icao24"]] = {
            "icao24": a["icao24"], "callsign": a["callsign"], "airline": a.get("airline"), "color": a.get("color"),
            "typecode": a.get("typecode"), "phase": ph, "stand": a.get("stand") or (ev or {}).get("stand"),
            "time": ist_hhmm(ev["t"], tz) if ev else None, "_t": ev["t"] if ev else now + 1 - a.get("agl_m", 0) / 1e5,
            "category": "arrival" if side == "arrivals" else "departure", "live": True,
        }
    for e in reversed(events):
        if e["kind"] not in ("land", "takeoff") or now - e["t"] > 3 * 3600:
            continue
        side = "arrivals" if e["kind"] == "land" else "departures"
        if e["icao24"] in rows[side] or len(rows[side]) >= BOARD_ROWS * 2:
            continue
        on = events_by.get(e["icao24"], {}).get("on")
        rows[side][e["icao24"]] = {
            "icao24": e["icao24"], "callsign": e["callsign"], "airline": e["airline"], "color": e["color"],
            "typecode": e["typecode"], "phase": ("parked" if on and on["t"] >= e["t"] else "taxi-in") if side == "arrivals" else "climb",
            "stand": on["stand"] if on and on["t"] >= e["t"] and side == "arrivals" else None,
            "time": ist_hhmm(e["t"], tz), "_t": e["t"], "category": "arrival" if side == "arrivals" else "departure",
            "live": False,
        }
    out = {}
    for side, d in rows.items():
        lst = sorted(d.values(), key=lambda r: -r["_t"])[:BOARD_ROWS]
        for r in lst:
            place = place_of(r["callsign"], r["category"])
            r["from" if side == "arrivals" else "to"] = place
            del r["_t"], r["category"]
        out[side] = lst
    return out


def _top(counter: dict, n: int = 6) -> list:
    return sorted(counter.values(), key=lambda x: -x["count"])[:n]


def summary(events: list[dict], aircraft: list[dict], now: float, flights_seen: int, place_of, site=None) -> dict:
    tz = (site or HOME).tz
    events = sorted(events, key=lambda e: e["t"])
    moves = [e for e in events if e["kind"] in ("land", "takeoff")]
    hour_ago = now - 3600
    day0 = ist_day_start(now, tz)
    today = [e for e in moves if e["t"] >= day0]
    al: dict[str, dict] = {}
    ty: dict[str, dict] = {}
    for e in today:
        a = al.setdefault(e["airline"], {"name": e["airline"], "code": e["code"], "color": e["color"], "count": 0})
        a["count"] += 1
        if e.get("typecode"):
            t = ty.setdefault(e["typecode"], {"typecode": e["typecode"], "label": _type_label(e["typecode"]), "count": 0})
            t["count"] += 1
    hourly = [0] * 24
    for e in moves:
        if e["t"] > now - KEEP_S:
            hourly[ist_hour(e["t"], tz)] += 1
    today_hours = [0] * 24
    for e in today:
        today_hours[ist_hour(e["t"], tz)] += 1
    busiest = max(range(24), key=lambda h: (today_hours[h], -h)) if today else None
    tin, tout = taxi_times(events)
    last_land = next((e for e in reversed(moves) if e["kind"] == "land"), None)
    last_to = next((e for e in reversed(moves) if e["kind"] == "takeoff"), None)
    flying = [a for a in aircraft if not a["on_ground"] and not a.get("parked")]
    hi = max(flying, key=lambda a: a["alt_ft"], default=None)
    fast = max(flying, key=lambda a: a["speed_kt"], default=None)
    return {
        "server_time": now,
        "last_hour": {"landed": sum(1 for e in moves if e["t"] >= hour_ago and e["kind"] == "land"),
                      "took_off": sum(1 for e in moves if e["t"] >= hour_ago and e["kind"] == "takeoff")},
        "today": {
            "landed": sum(1 for e in today if e["kind"] == "land"),
            "took_off": sum(1 for e in today if e["kind"] == "takeoff"),
            "flights_seen": flights_seen,
            "airlines": _top(al), "types": _top(ty),
            "widebodies": sum(1 for e in today if e.get("wide")),
            "busiest_hour": {"hour": busiest, "movements": today_hours[busiest]} if busiest is not None else None,
        },
        "taxi_min": {"in_median": _median(tin), "out_median": _median(tout), "in_n": len(tin), "out_n": len(tout)},
        "runways": {
            "landing": {"end": last_land["runway"], "last_seen": ist_hhmm(last_land["t"], tz),
                        "age_s": round(now - last_land["t"])} if last_land else None,
            "departing": {"end": last_to["runway"], "last_seen": ist_hhmm(last_to["t"], tz),
                          "age_s": round(now - last_to["t"])} if last_to else None,
        },
        "hourly": hourly,
        "hour_now": ist_hour(now, tz),
        "records": {
            "highest": {"callsign": hi["callsign"], "icao24": hi["icao24"], "ft": hi["alt_ft"]} if hi else None,
            "fastest": {"callsign": fast["callsign"], "icao24": fast["icao24"], "kt": fast["speed_kt"]} if fast else None,
        },
        "board": board(aircraft, events, now, place_of, site),
    }


# ---------- demo ----------
# Movements through the IST day at BLR, as a share of the demo sky's full rate (about 46 an hour): quiet only from
# about 01:00 to 05:00, some 35 an hour at the peaks.
DIURNAL = [0.4, 0.26, 0.19, 0.19, 0.26, 0.45, 0.64, 0.71, 0.75, 0.68, 0.6, 0.56,
           0.52, 0.52, 0.56, 0.6, 0.64, 0.68, 0.75, 0.75, 0.71, 0.68, 0.6, 0.52]
RECENT_S = 1800  # demo events this recent are the flights the demo sky shows; older ones are a mix like BLR's


def _demo_identity(n_hash: float) -> tuple[str, str, str]:
    """(icao24, callsign, typecode) for an older demo movement, drawn from the parked fleet's airline mix."""
    from .demo import PARKED_FLEET
    code, tc = PARKED_FLEET[int(n_hash * len(PARKED_FLEET)) % len(PARKED_FLEET)]
    num = 100 + int(n_hash * 1e6) % 6900
    return f"8b{int(n_hash * 0xFFFF):04x}", f"{code}{num}", tc


def _h(*parts) -> float:
    return int(hashlib.sha1("/".join(map(str, parts)).encode()).hexdigest()[:8], 16) / 0xFFFFFFFF


def demo_events(now: float) -> list[dict]:
    """The demo sky's last 24 h, worked out from its flights' cycles (no simulation needed)."""
    from . import demo

    out = []
    for i, f in enumerate(demo.FLIGHTS):
        pts, times = demo._compiled(i)
        ground = [p[2] <= FIELD_ELEV_M + 0.5 for p in pts]
        if ground[0]:
            kind = "takeoff"
            tau = next((times[j] for j, g in enumerate(ground) if not g), None)
        else:
            kind = "land"
            tau = next((times[j] for j, g in enumerate(ground) if g), None)
        if tau is None:
            continue  # overflight
        rwy = _demo_runway(f)
        tc = demo.DEMO_INFO.get(f["callsign"], (None,))[0]
        P = demo._period(i)
        # tau is reached when (t + phase * P) % P == tau
        base = tau - f["phase"] * P
        n0 = math.floor((now - KEEP_S - base) / P)
        n1 = math.floor((now - base) / P)
        for n in range(n0, n1 + 1):
            t = base + n * P
            if t < now - KEEP_S or t > now:
                continue
            recent = now - t <= RECENT_S
            if not recent and _h(f["callsign"], n) > DIURNAL[ist_hour(t)]:
                continue  # thinned to BLR's day; the last half hour is kept as the sky shows it
            icao, cs, typ = (f["icao24"], f["callsign"], tc) if recent else _demo_identity(_h("id", f["callsign"], n))
            out.append(make_event(kind, t, icao, cs, typ, rwy))
            if recent:
                continue
            taxi = (5 + 7 * _h("in", f["callsign"], n)) if kind == "land" else (9 + 9 * _h("out", f["callsign"], n))
            if kind == "land" and t + taxi * 60 <= now:
                out.append(make_event("on", t + taxi * 60, icao, cs, typ, stand=None))
            elif kind == "takeoff":
                out.append(make_event("off", t - taxi * 60, icao, cs, typ, stand=None))
    out.sort(key=lambda e: e["t"])
    return out


DEMO_TRACK = float(AP.flow_groups()[0]["heading"])  # the demo flies the first flow group (east flow at BLR)


def _demo_runway(f: dict) -> str:
    """The runway the demo flight uses: where its path meets the ground, flying the demo's heading."""
    from .geo import from_enu
    for p in f["path"]:
        if p[2] <= FIELD_ELEV_M + 0.5 and (rw := runway_end(*from_enu(p[0], p[1]), DEMO_TRACK, on_ground=True)):
            return rw
    return AP.runway_ends()[0]["id"]


def demo_flights_seen(now: float) -> int:
    from . import demo
    day0 = ist_day_start(now)
    n = 0
    for i, f in enumerate(demo.FLIGHTS):
        P = demo._period(i)
        n += max(1, round((now - day0) / P * sum(DIURNAL) / 24))
    n += round((now - day0) / 3600 * 6)  # overflights and others that neither land nor take off
    return n
