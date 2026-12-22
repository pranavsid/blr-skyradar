"""Per-aircraft state, rolling 3D trails, and derived telemetry (AGL, pitch, bank, category)."""
from __future__ import annotations

import json
import logging
import math
import pathlib
import time
from collections import deque
from dataclasses import dataclass, field

from . import airlines, stands
from .airport import FLOW_ALIGN_DEG
from .geo import AP, ARP, FIELD_ELEV_M, HOME, G, RUNWAYS, angle_diff, distance_m

log = logging.getLogger("tracker")

TRAIL_POINTS = 40
PRUNE_AFTER_S = 180
GROUND_HOLD_MS = 3.0  # on the ground below this speed (m/s), the last good track is kept
STALE_POSITION_S = 60  # hide (but keep tracking) aircraft whose last position is older than this
# Feeds often send ground positions with no track, or with a stale one (the heading it taxied onto the runway with),
# so a jet rolling down the runway was drawn heading off across the grass. When the aircraft has moved this far
# since its last report, the direction it moved is its track: always when no track came with the report, and on
# the ground also when the reported track is more than GROUND_TRACK_DISAGREE_DEG off it.
MOVED_TRACK_M = 40.0
GROUND_TRACK_DISAGREE_DEG = 45.0

# Parking (after Tiny BLR, src/world.mjs): ground coverage at BLR is thin and a parked aircraft usually stops
# transmitting, so an aircraft that falls silent on the airfield, or just after touching down, is put on a stand and
# kept there until it is heard again.
STAND_NEAR_M = 45  # an aircraft standing this close to a stand is on it
STAND_SNAP_M = 30  # and is drawn squared up on it from this close (a taxilane often passes ~40 m in front)
APRON_M = 150  # a departure last heard this near a stand had not left the apron
STAND_CLEAR_M = 30  # a stand is taken if a parked aircraft stands this close to it (neighbouring stands overlap)
AIRFIELD_M = 4500  # silent on the ground within this of the ARP: parked
LANDED_AGL_M = 150  # silent below this, inbound and within LANDED_M of the ARP: taken to have landed
LANDED_M = 7000
SEEN_PARKED_S = 16 * 3600  # seen standing on its stand: long enough for a night stop
ASSUMED_PARKED_S = {"narrow": 3 * 3600, "wide": 6 * 3600}  # put on a stand by guess: one turnaround
WIDE_MODELS = {"b787.glb", "a330.glb", "a350.glb", "b777.glb", "a380.glb"}

# OpenSky state vector indices
I_ICAO, I_CS, I_COUNTRY, I_TPOS, I_LAST, I_LON, I_LAT, I_BARO, I_GND, I_VEL, I_TRK, I_VR, _, I_GEO, I_SQK = range(15)


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


# OpenSky geo_altitude is GNSS height above the WGS84 ellipsoid. Around BLR the
# geoid (mean sea level) sits roughly 86 m below the ellipsoid (EGM96, approximate),
# so raw GPS heights read ~86 m low. Barometric altitude is what ATC and flight
# trackers display, so prefer it and only fall back to corrected GPS height.
GEOID_UNDULATION_M = -86.0


def msl_altitude(baro: float | None, geo: float | None) -> float | None:
    if baro is not None:
        return float(baro)
    if geo is not None:
        return float(geo) - GEOID_UNDULATION_M
    return None


@dataclass
class Aircraft:
    icao24: str
    callsign: str = ""
    origin_country: str = ""
    source: str = ""  # the feed of the latest position ("airlabs" for the slow top-up feed)
    lon: float = 0.0
    lat: float = 0.0
    alt_m: float = FIELD_ELEV_M  # geometric MSL (falls back to baro)
    baro_alt_m: float | None = None
    geo_alt_m: float | None = None
    velocity: float = 0.0  # m/s ground speed
    track: float = 0.0  # deg true
    vertical_rate: float = 0.0  # m/s
    on_ground: bool = False
    squawk: str | None = None
    typecode: str | None = None  # ICAO type, e.g. A21N (ADSB.lol only)
    registration: str | None = None
    time_position: float = 0.0
    last_seen: float = 0.0
    pitch: float = 0.0
    roll: float = 0.0
    turn_rate: float = 0.0  # deg/s, + = right turn
    category: str = "overflight"
    trail: deque = field(default_factory=lambda: deque(maxlen=TRAIL_POINTS))
    trail_t: deque = field(default_factory=lambda: deque(maxlen=TRAIL_POINTS))
    site: object = field(default=None, repr=False, compare=False)  # geo.Site it is tracked at; None = HOME

    def __post_init__(self):
        if self.site is not None and self.alt_m == FIELD_ELEV_M:
            self.alt_m = self.site.elev  # on the ground at its own airport until heard
    stand: str | None = None  # stand ref when parked, or when heard standing on one
    parked_since: float | None = None  # set when parked on a stand without being heard
    parked_until: float | None = None
    assumed: bool = False  # parked by guess (not heard stopping on its stand)

    # ---------- derived values ----------
    def update_attitude(self, prev_track: float | None, prev_t: float | None):
        if self.on_ground or self.velocity < 1:
            self.pitch = 0.0
        else:
            self.pitch = clamp(math.degrees(math.atan2(self.vertical_rate, self.velocity)), -6.0, 15.0)

        if self.on_ground or prev_track is None or prev_t is None or self.time_position <= prev_t:
            # decay towards wings-level when we have no fresh heading delta
            self.roll *= 0.5
            self.turn_rate *= 0.5
            if self.on_ground:
                self.roll = self.turn_rate = 0.0
            return
        dt = self.time_position - prev_t
        rate = angle_diff(prev_track, self.track) / dt  # deg/s
        rate = clamp(rate, -6.0, 6.0)
        # Coordinated turn: tan(bank) = v * omega / g
        bank = math.degrees(math.atan(self.velocity * math.radians(rate) / G))
        bank = clamp(bank, -35.0, 35.0)
        self.turn_rate = 0.5 * self.turn_rate + 0.5 * rate
        self.roll = 0.5 * self.roll + 0.5 * bank

    def classify(self):
        """Arrival / departure / overflight heuristic around the airport, sticky once decided."""
        site = self.site or HOME
        agl = self.alt_m - site.elev
        dist = site.distance_m(self.lon, self.lat, *site.arp)
        to_apt = site.bearing_deg(self.lon, self.lat, *site.arp)
        inbound = abs(angle_diff(self.track, to_apt)) < 75
        vr = self.vertical_rate
        prev = self.category
        if self.on_ground:
            self.category = "arrival" if prev == "arrival" else "departure"
            return
        if agl > 7000 and abs(vr) < 5:
            self.category = "overflight"
            return
        if agl < 6000 and dist < 80000:
            if vr < -1.0 and inbound:
                self.category = "arrival"
            elif vr > 1.0 and not inbound:
                self.category = "departure"
            elif vr > 1.0 and dist < 15000:
                self.category = "departure"
            elif prev in ("arrival", "departure"):
                pass  # level segment, keep what we had
            elif agl < 2500 and dist < 30000:
                self.category = "arrival" if inbound else "departure"
            else:
                self.category = "overflight"
            return
        if prev not in ("arrival", "departure"):
            self.category = "overflight"

    def to_dict(self) -> dict:
        info = airlines.lookup(self.callsign, self.typecode)
        agl = max(0.0, self.alt_m - (self.site or HOME).elev)
        return {
            "icao24": self.icao24,
            "callsign": self.callsign or self.icao24.upper(),
            "origin_country": self.origin_country,
            **info,
            "lon": round(self.lon, 6),
            "lat": round(self.lat, 6),
            "alt_m": round(self.alt_m, 1),
            "baro_alt_m": None if self.baro_alt_m is None else round(self.baro_alt_m, 1),
            "agl_m": round(agl, 1),
            "alt_ft": round(self.alt_m * 3.28084),
            "agl_ft": round(agl * 3.28084),
            "velocity": round(self.velocity, 2),
            "speed_kt": round(self.velocity * 1.943844),
            "track": round(self.track, 2),
            "vertical_rate": round(self.vertical_rate, 2),
            "vertical_rate_fpm": round(self.vertical_rate * 196.850394),
            "on_ground": self.on_ground,
            "squawk": self.squawk,
            "typecode": self.typecode,
            "registration": self.registration,
            "pitch": round(self.pitch, 2),
            "roll": round(self.roll, 2),
            "turn_rate": round(self.turn_rate, 3),
            "category": self.category,
            "time_position": self.time_position,
            "last_seen": self.last_seen,
            "trail": [[round(x, 6), round(y, 6), round(z, 1)] for x, y, z in self.trail],
            "trail_t": list(self.trail_t),
            "stand": self.stand,
            "parked": self.parked_since is not None,
            "parked_assumed": self.assumed,
            "parked_since": self.parked_since,
        }

    PERSIST = ("icao24", "callsign", "origin_country", "typecode", "registration", "category", "stand",
               "parked_since", "parked_until", "assumed")

    def to_record(self) -> dict:
        return {k: getattr(self, k) for k in self.PERSIST}


class Tracker:
    def __init__(self, parked_file: str | pathlib.Path | None = None, stand_list: list | None = None, site=None):
        self.site = site or HOME  # the airport this tracker follows (geo.Site)
        self.stale_s = STALE_POSITION_S  # positions older than this are hidden (longer where a slow feed tops up)
        self.aircraft: dict[str, Aircraft] = {}
        self.parked: dict[str, Aircraft] = {}  # icao24 -> aircraft left on a stand, not heard since
        self.stands = stands.load(site=self.site) if stand_list is None else stand_list
        self.by_ref = {s.ref: s for s in self.stands}
        self.parked_file = pathlib.Path(parked_file) if parked_file else None
        self._saved = 0.0
        self._dirty = False
        self.listeners: list = []  # fn(tracker, now) after each update; read-only observers (backend/stats.py)
        self._load_parked()

    # ---------- stands ----------
    def nearest_stand(self, lon: float, lat: float, max_m: float = STAND_NEAR_M):
        e, n = self.site.to_enu(lon, lat)
        best = min(self.stands, key=lambda s: (s.e - e) ** 2 + (s.n - n) ** 2, default=None)
        if best and math.hypot(best.e - e, best.n - n) <= max_m:
            return best
        return None

    def _taken(self, s, skip: str | None = None) -> bool:
        for k, a in list(self.parked.items()) + [(k, a) for k, a in self.aircraft.items() if a.stand]:
            if k == skip or not a.stand:
                continue
            o = self.by_ref.get(a.stand)
            if o and (o.ref == s.ref or math.hypot(o.e - s.e, o.n - s.n) < STAND_CLEAR_M):
                return True
        return False

    def free_stand(self, lon: float, lat: float, skip: str | None = None):
        e, n = self.site.to_enu(lon, lat)
        for s in sorted(self.stands, key=lambda s: (s.e - e) ** 2 + (s.n - n) ** 2):
            if not self._taken(s, skip):
                return s
        return None

    def _put_on(self, ac: Aircraft, s, since: float, assumed: bool):
        ac.stand = s.ref
        ac.lon, ac.lat = s.lonlat
        ac.alt_m = self.site.elev
        ac.track = s.heading
        ac.velocity = ac.vertical_rate = ac.pitch = ac.roll = ac.turn_rate = 0.0
        ac.on_ground = True
        ac.trail.clear()
        ac.trail_t.clear()
        ac.parked_since = since
        ac.assumed = assumed
        wide = airlines.lookup(ac.callsign, ac.typecode).get("model") in WIDE_MODELS
        ac.parked_until = since + (ASSUMED_PARKED_S["wide" if wide else "narrow"] if assumed else SEEN_PARKED_S)
        self.parked[ac.icao24] = ac
        self._dirty = True

    def park_silent(self, now: float):
        """Puts aircraft that fell silent on the airfield, or just after landing, on a stand."""
        for k, a in list(self.aircraft.items()):
            if now - a.time_position <= self.stale_s or not a.trail:
                continue
            if now - a.last_seen > PRUNE_AFTER_S:
                continue  # long gone (the poller was paused): prune drops it, it is not parked now
            dist = self.site.distance_m(a.lon, a.lat, *self.site.arp)
            agl = a.alt_m - self.site.elev
            landed = not a.on_ground and a.category == "arrival" and agl < LANDED_AGL_M and dist < LANDED_M
            if not (a.on_ground and dist < AIRFIELD_M) and not landed:
                continue
            on = a.stand and self.by_ref.get(a.stand)
            seen = bool(on) and a.on_ground and a.velocity < GROUND_HOLD_MS
            if not seen and a.category == "departure" and not self.nearest_stand(a.lon, a.lat, APRON_M):
                continue  # quiet while taxiing out or holding: still on its way, prune drops it
            s = on if seen else self.free_stand(a.lon, a.lat, skip=k)
            del self.aircraft[k]
            if s:
                self._put_on(a, s, a.time_position, assumed=not seen)

    def evict(self, ac: Aircraft):
        """Heard standing on a stand: whatever was thought parked on it (or beside it) is not there."""
        s = self.by_ref.get(ac.stand)
        for k, p in list(self.parked.items()):
            o = self.by_ref.get(p.stand)
            if k != ac.icao24 and o and math.hypot(o.e - s.e, o.n - s.n) < STAND_CLEAR_M:
                del self.parked[k]
                self._dirty = True

    def _load_parked(self):
        if not self.parked_file or not self.parked_file.exists():
            return
        try:
            now = time.time()
            records = json.loads(self.parked_file.read_text())
            for r in records if isinstance(records, list) else []:
                if not isinstance(r, dict) or not r.get("icao24"):
                    continue
                s = self.by_ref.get(r.get("stand"))
                if not s or (r.get("parked_until") or 0) < now or self._taken(s):
                    continue
                ac = Aircraft(icao24=r["icao24"], site=self.site)
                for k in Aircraft.PERSIST:
                    if k in r:
                        setattr(ac, k, r[k])
                since, until = ac.parked_since, ac.parked_until
                self._put_on(ac, s, since or now, ac.assumed)
                ac.parked_until = until or ac.parked_until
            log.info("restored %d parked aircraft", len(self.parked))
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
            log.warning("could not read %s: %s", self.parked_file, e)
        self._dirty = False

    def save_parked(self, now: float, force: bool = False):
        if not self.parked_file or not self._dirty or (not force and now - self._saved < 30):
            return
        try:
            self.parked_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.parked_file.with_suffix(".tmp")
            tmp.write_text(json.dumps([a.to_record() for a in self.parked.values()]))
            tmp.replace(self.parked_file)
            self._saved, self._dirty = now, False
        except OSError as e:
            log.warning("could not write %s: %s", self.parked_file, e)

    def ingest(self, states: list[list], now: float | None = None, source: str = ""):
        now = now or time.time()
        for s in states or []:
            if s[I_LON] is None or s[I_LAT] is None:
                continue
            icao = s[I_ICAO]
            ac = self.aircraft.get(icao)
            if ac is None and icao in self.parked:
                # heard again: no longer parked by guess; it may start a new flight from here
                ac = self.parked.pop(icao)
                ac.parked_since = ac.parked_until = None
                ac.assumed = False
                ac.stand = None
                self._dirty = True
            ac = ac or Aircraft(icao24=icao, site=self.site)
            tpos = float(s[I_TPOS] or s[I_LAST] or now)
            if ac.trail_t and tpos <= ac.trail_t[-1]:
                ac.last_seen = now  # same position report polled twice; keep attitude as is
                continue
            prev_track = ac.track if ac.trail else None
            prev_t = ac.time_position if ac.trail else None
            prev_pos = (ac.lon, ac.lat) if ac.trail else None

            on_ground = bool(s[I_GND])
            geo, baro = s[I_GEO], s[I_BARO]
            alt = msl_altitude(baro, geo)
            if on_ground:
                alt = self.site.elev
            elif alt is None:
                alt = ac.alt_m  # keep last known altitude
            else:
                alt = max(alt, self.site.elev)  # never draw an airborne aircraft underground
            # ADS-B's 6-bit character set pads with "@", and some feeds pass an unset callsign on as "@@@@@@@@";
            # an empty one keeps what another feed already gave
            cs = (s[I_CS] or "").replace("@", "").strip()
            if cs or not ac.callsign:
                ac.callsign = cs
            ac.origin_country = s[I_COUNTRY] or ""
            ac.lon, ac.lat = float(s[I_LON]), float(s[I_LAT])
            ac.alt_m = float(alt)
            ac.geo_alt_m, ac.baro_alt_m = geo, baro
            ac.velocity = float(s[I_VEL] or 0.0)
            if not (on_ground and ac.velocity < GROUND_HOLD_MS and ac.trail):
                # a standing or creeping aircraft reports noise as track: keep the heading it had
                ac.track = float(s[I_TRK] if s[I_TRK] is not None else ac.track)
                if prev_pos and self.site.distance_m(*prev_pos, ac.lon, ac.lat) >= MOVED_TRACK_M:
                    moved = self.site.bearing_deg(*prev_pos, ac.lon, ac.lat)
                    if s[I_TRK] is None or (on_ground and abs(angle_diff(moved, ac.track)) > GROUND_TRACK_DISAGREE_DEG):
                        ac.track = moved
            ac.vertical_rate = float(s[I_VR] or 0.0)
            ac.on_ground = on_ground
            ac.squawk = s[I_SQK]
            ac.time_position = tpos
            ac.last_seen = now
            ac.source = source
            extra = s[18] if len(s) > 18 and isinstance(s[18], dict) else {}
            ac.typecode = extra.get("type") or ac.typecode
            ac.registration = extra.get("reg") or ac.registration
            ac.update_attitude(prev_track, prev_t)
            if extra.get("roll") is not None and not on_ground:
                ac.roll = clamp(extra["roll"], -35.0, 35.0)  # measured bank beats the estimate
            ac.classify()
            if not ac.trail_t or ac.time_position > ac.trail_t[-1]:
                ac.trail.append((ac.lon, ac.lat, ac.alt_m))
                ac.trail_t.append(ac.time_position)
            # standing on a stand: say which, and clear whatever was thought parked there. Within the snap
            # distance and all but stopped, not merely near: a taxilane passes ~40 m in front of the stands
            s = self.nearest_stand(ac.lon, ac.lat, STAND_SNAP_M) if on_ground and ac.velocity < 1.0 else None
            ac.stand = s.ref if s else None
            self.aircraft[icao] = ac
            if s:
                self.evict(ac)
        self.park_silent(now)
        self.prune(now)
        self.save_parked(now)
        for fn in self.listeners:
            try:
                fn(self, now)
            except Exception:  # an observer must never break tracking
                log.exception("tracker listener failed")

    def prune(self, now: float):
        for k in [k for k, a in self.aircraft.items() if now - a.last_seen > PRUNE_AFTER_S]:
            del self.aircraft[k]
        for k in [k for k, a in self.parked.items() if (a.parked_until or 0) < now]:
            del self.parked[k]
            self._dirty = True

    def snapshot(self, now: float | None = None) -> list[dict]:
        now = now or time.time()
        out = []
        for a in self.aircraft.values():
            if now - a.time_position > self.stale_s:
                continue
            d = a.to_dict()
            s = a.stand and self.by_ref.get(a.stand)
            if s and a.velocity < 1.0 and self.site.distance_m(a.lon, a.lat, *s.lonlat) <= STAND_SNAP_M:
                # standing on its stand: drawn squared up on it, nose in
                d["lon"], d["lat"] = (round(v, 6) for v in s.lonlat)
                d["track"] = s.heading
            out.append(d)
        for a in self.parked.values():
            d = a.to_dict()
            d["time_position"] = d["last_seen"] = now  # standing still: always current
            out.append(d)
        return out


def runway_flow(aircraft: list[dict], site=None) -> dict:
    """Infer the active runway direction from low, nearby traffic aligned with a runway end.

    Each aircraft votes for the runway end whose heading its track follows; ends used together (parallel
    runways, same direction) share one tally, and the busiest group is the flow.
    """
    ap, arp = (site.ap, site.arp) if site else (AP, ARP)
    dist = site.distance_m if site else distance_m
    ends = ap.runway_ends()
    groups = ap.flow_groups()
    group_of = {i: g for g in groups for i in g["ends"]}
    votes = {g["key"]: 0.0 for g in groups}
    for a in aircraft:
        if a["agl_m"] > 1500 or a["velocity"] < 30:
            continue
        if dist(a["lon"], a["lat"], *arp) > 25000:
            continue
        best = min(ends, key=lambda e: abs(angle_diff(e["heading"], a["track"])))
        if abs(angle_diff(best["heading"], a["track"])) < FLOW_ALIGN_DEG:
            votes[group_of[best["id"]]["key"]] += 1.0 + (1500 - a["agl_m"]) / 1500
    if not any(votes.values()):
        return {"direction": None, "label": "No runway-aligned traffic", "runways": []}
    g = max(groups, key=lambda g: votes[g["key"]])  # ties go to the first group in the record
    return {
        "direction": g["key"],
        "label": f"Runway {' / '.join(g['ends'])} ({g['word']} ops)",
        "runways": g["ends"],
        "confidence": round(votes[g["key"]] / sum(votes.values()), 2),
    }


__all__ = ["Aircraft", "Tracker", "runway_flow", "RUNWAYS", "TRAIL_POINTS"]
