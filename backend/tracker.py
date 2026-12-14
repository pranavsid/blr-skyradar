"""Per-aircraft state, rolling 3D trails, and derived telemetry (AGL, pitch, bank, category)."""
from __future__ import annotations

import math
import time
from collections import deque
from dataclasses import dataclass, field

from . import airlines
from .geo import ARP, FIELD_ELEV_M, G, RUNWAYS, angle_diff, bearing_deg, distance_m, runway_axis

TRAIL_POINTS = 40
PRUNE_AFTER_S = 180
GROUND_HOLD_MS = 3.0  # on the ground below this speed (m/s), the last good track is kept
STALE_POSITION_S = 60  # hide (but keep tracking) aircraft whose last position is older than this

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
        """Arrival / departure / overflight heuristic around VOBL, sticky once decided."""
        agl = self.alt_m - FIELD_ELEV_M
        dist = distance_m(self.lon, self.lat, *ARP)
        to_apt = bearing_deg(self.lon, self.lat, *ARP)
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
        agl = max(0.0, self.alt_m - FIELD_ELEV_M)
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
        }


class Tracker:
    def __init__(self):
        self.aircraft: dict[str, Aircraft] = {}

    def ingest(self, states: list[list], now: float | None = None):
        now = now or time.time()
        for s in states or []:
            if s[I_LON] is None or s[I_LAT] is None:
                continue
            icao = s[I_ICAO]
            ac = self.aircraft.get(icao) or Aircraft(icao24=icao)
            tpos = float(s[I_TPOS] or s[I_LAST] or now)
            if ac.trail_t and tpos <= ac.trail_t[-1]:
                ac.last_seen = now  # same position report polled twice; keep attitude as is
                continue
            prev_track = ac.track if ac.trail else None
            prev_t = ac.time_position if ac.trail else None

            on_ground = bool(s[I_GND])
            geo, baro = s[I_GEO], s[I_BARO]
            alt = msl_altitude(baro, geo)
            if on_ground:
                alt = FIELD_ELEV_M
            elif alt is None:
                alt = ac.alt_m  # keep last known altitude
            else:
                alt = max(alt, FIELD_ELEV_M)  # never draw an airborne aircraft underground
            ac.callsign = (s[I_CS] or "").strip()
            ac.origin_country = s[I_COUNTRY] or ""
            ac.lon, ac.lat = float(s[I_LON]), float(s[I_LAT])
            ac.alt_m = float(alt)
            ac.geo_alt_m, ac.baro_alt_m = geo, baro
            ac.velocity = float(s[I_VEL] or 0.0)
            if not (on_ground and ac.velocity < GROUND_HOLD_MS and ac.trail):
                # a standing or creeping aircraft reports noise as track: keep the heading it had
                ac.track = float(s[I_TRK] if s[I_TRK] is not None else ac.track)
            ac.vertical_rate = float(s[I_VR] or 0.0)
            ac.on_ground = on_ground
            ac.squawk = s[I_SQK]
            ac.time_position = tpos
            ac.last_seen = now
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
            self.aircraft[icao] = ac
        self.prune(now)

    def prune(self, now: float):
        for k in [k for k, a in self.aircraft.items() if now - a.last_seen > PRUNE_AFTER_S]:
            del self.aircraft[k]

    def snapshot(self, now: float | None = None) -> list[dict]:
        now = now or time.time()
        return [a.to_dict() for a in self.aircraft.values() if now - a.time_position <= STALE_POSITION_S]


def runway_flow(aircraft: list[dict]) -> dict:
    """Infer the active runway direction from low, nearby traffic aligned with the runways."""
    _, _, hdg09, _ = runway_axis("09L/27R")
    votes = {"09": 0.0, "27": 0.0}
    for a in aircraft:
        if a["agl_m"] > 1500 or a["velocity"] < 30:
            continue
        if distance_m(a["lon"], a["lat"], *ARP) > 25000:
            continue
        d09 = abs(angle_diff(hdg09, a["track"]))
        d27 = abs(angle_diff((hdg09 + 180) % 360, a["track"]))
        w = 1.0 + (1500 - a["agl_m"]) / 1500
        if d09 < 25:
            votes["09"] += w
        elif d27 < 25:
            votes["27"] += w
    if votes["09"] == votes["27"] == 0:
        return {"direction": None, "label": "No runway-aligned traffic", "runways": []}
    d = "09" if votes["09"] >= votes["27"] else "27"
    rws = ["09L", "09R"] if d == "09" else ["27R", "27L"]
    return {
        "direction": d,
        "label": f"Runway {rws[0]} / {rws[1]} ({'eastbound' if d == '09' else 'westbound'} ops)",
        "runways": rws,
        "confidence": round(max(votes.values()) / (sum(votes.values()) or 1), 2),
    }


__all__ = ["Aircraft", "Tracker", "runway_flow", "RUNWAYS", "TRAIL_POINTS"]
