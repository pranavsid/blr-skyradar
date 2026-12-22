"""Weather at the airport for the panel and the weather overlay.

The METAR (aviationweather.gov, public domain) is the word on everything shown; Open-Meteo's model estimate
(CC BY 4.0) only fills in what a METAR does not say: rain in mm and cloud cover when no cloud group is reported.
Both are polled only while someone has the page open.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from datetime import datetime, timedelta, timezone

import httpx

from .geo import AP

log = logging.getLogger("blr-radar.weather")

STATION = AP.weather["metar_station"]
METAR_BASE = "https://aviationweather.gov/api/data/metar?ids={}&format=raw"
METEO_BASE = ("https://api.open-meteo.com/v1/forecast?latitude={}&longitude={}"
             "&current=temperature_2m,precipitation,rain,cloud_cover,wind_speed_10m,wind_direction_10m"
             "&wind_speed_unit=kn")
METAR_URL = METAR_BASE.format(STATION)  # the home airport's (kept for code that only runs there)
METEO_URL = METEO_BASE.format(AP.weather["lat"], AP.weather["lon"])
METAR_EVERY_S = 600
METEO_EVERY_S = 900
RETRY_S = 120  # after a failed fetch
TIMEOUT = httpx.Timeout(10.0, connect=5.0)
_SLACK = timedelta(hours=2)  # a report stamped a little ahead of our clock

COVER = {"FEW": 0.2, "SCT": 0.45, "BKN": 0.75, "OVC": 1.0, "VV": 1.0}
_WIND = re.compile(r"^(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS|KMH)$")
_WIND_VAR = re.compile(r"^\d{3}V\d{3}$")
_VIS = re.compile(r"^(\d{4})(NDV)?$")
_VIS_DIR = re.compile(r"^\d{4}(N|NE|E|SE|S|SW|W|NW)$")
_VIS_SM = re.compile(r"^(?:(\d+) )?(\d+)(?:/(\d+))?SM$")
_RVR = re.compile(r"^R\d{2}[LCR]?/")
_WX = re.compile(r"^(\+|-|VC)?(MI|BC|PR|DR|BL|SH|TS|FZ)?((?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|BR|FG|FU|VA|DU|SA|HZ|PY|PO|SQ|FC|SS|DS)*)$")
_CLOUD = re.compile(r"^(FEW|SCT|BKN|OVC)(\d{3}|///)(CB|TCU|///)?$|^VV(\d{3}|///)$")
_TEMP = re.compile(r"^(M?\d{2})/(M?\d{2})?$")
_QNH = re.compile(r"^([QA])(\d{4})$")
_TIME = re.compile(r"^(\d{2})(\d{2})(\d{2})Z$")
_TREND = {"NOSIG", "TEMPO", "BECMG", "RMK"}
_NO_CLOUD = {"NSC", "SKC", "CLR", "NCD"}


def _temp(s: str) -> int:
    return -int(s[1:]) if s.startswith("M") else int(s)


def _report_time(day: int, hh: int, mm: int, now: datetime) -> str | None:
    """DDHHMMZ to ISO UTC, in this month or (just after a month turns) the one before."""
    y, m = now.year, now.month
    for _ in range(2):
        try:
            t = datetime(y, m, day, hh, mm, tzinfo=timezone.utc)
        except ValueError:
            t = None
        if t and t <= now.replace(microsecond=0) + _SLACK:
            return t.isoformat().replace("+00:00", "Z")
        y, m = (y, m - 1) if m > 1 else (y - 1, 12)
    return None



def parse_metar(raw: str, now: datetime | None = None) -> dict:
    """One METAR line to {raw, time, temp, dew, wind, vis_m, wx, cloud, cover, qnh}. Unknown parts are None."""
    now = now or datetime.now(timezone.utc)
    out = {"raw": raw.strip(), "station": None, "time": None, "temp": None, "dew": None,
           "wind": {"dir": None, "kt": None, "gust": None}, "vis_m": None, "wx": [], "cloud": [],
           "cover": None, "cavok": False, "qnh": None}
    tokens = raw.split()
    if tokens and tokens[0] in ("METAR", "SPECI"):
        tokens = tokens[1:]
    if tokens and re.fullmatch(r"[A-Z]{4}", tokens[0]):
        out["station"] = tokens.pop(0)
    clouds_said = False
    i = 0
    while i < len(tokens):
        t = tokens[i]
        i += 1
        if t in _TREND:
            break
        if t in ("AUTO", "COR", "NIL"):
            continue
        if m := _TIME.match(t):
            out["time"] = _report_time(int(m[1]), int(m[2]), int(m[3]), now)
            continue
        if t in ("00000KT", "00000MPS"):
            out["wind"] = {"dir": None, "kt": 0, "gust": None}
            continue
        if m := _WIND.match(t):
            k = {"KT": 1.0, "MPS": 1.943844, "KMH": 0.539957}[m[4]]
            out["wind"] = {"dir": None if m[1] == "VRB" else int(m[1]), "kt": round(int(m[2]) * k),
                           "gust": round(int(m[3]) * k) if m[3] else None}
            continue
        if _WIND_VAR.match(t) or _VIS_DIR.match(t) or _RVR.match(t):
            continue
        if t == "CAVOK":
            out.update(cavok=True, vis_m=10000)
            clouds_said = True
            continue
        if out["vis_m"] is None and (m := _VIS.match(t)):
            out["vis_m"] = 10000 if m[1] == "9999" else int(m[1])
            continue
        if out["vis_m"] is None and re.fullmatch(r"\d+", t) and i < len(tokens) and _VIS_SM.match(f"{t} {tokens[i]}"):
            t = f"{t} {tokens[i]}"  # "1 1/2SM"
            i += 1
        if out["vis_m"] is None and (m := _VIS_SM.match(t)):
            miles = int(m[1] or 0) + (int(m[2]) / int(m[3]) if m[3] else int(m[2]))
            out["vis_m"] = min(10000, round(miles * 1609.344))
            continue
        if t in _NO_CLOUD:
            clouds_said = True
            continue
        if m := _CLOUD.match(t):
            out["cloud"].append(t)
            clouds_said = True
            continue
        if m := _TEMP.match(t):
            out["temp"] = _temp(m[1])
            out["dew"] = _temp(m[2]) if m[2] else None
            continue
        if m := _QNH.match(t):
            out["qnh"] = int(m[2]) if m[1] == "Q" else round(int(m[2]) / 100 * 33.8639)
            continue
        if t.startswith("RE") or t.startswith("WS"):
            continue  # recent weather, wind shear: not what is happening now
        if (m := _WX.match(t)) and (m[2] or m[3]) and t not in ("", "+", "-"):
            out["wx"].append(t)
    if out["cloud"]:
        out["cover"] = max(COVER[c[:2] if c.startswith("VV") else c[:3]] for c in out["cloud"])
    elif clouds_said:
        out["cover"] = 0.0
    return out


def parse_meteo(body: dict) -> dict | None:
    cur = body.get("current") if isinstance(body, dict) else None
    if not isinstance(cur, dict):
        return None

    def num(k):
        v = cur.get(k)
        return float(v) if isinstance(v, (int, float)) else None

    return {"time": cur.get("time"), "temp": num("temperature_2m"), "rain_mm": num("rain"),
            "precip_mm": num("precipitation"), "cloud_cover": num("cloud_cover"),
            "wind_kt": num("wind_speed_10m"), "wind_dir": num("wind_direction_10m")}


SKY = {"TS": "thunderstorm", "SH": "showers", "FG": "fog", "BR": "mist", "HZ": "haze", "RA": "rain",
       "DZ": "drizzle", "FU": "smoke", "DU": "dust", "SA": "sand", "SQ": "squalls"}
COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"]


def _sky_words(code: str) -> str:
    words = [v for k, v in SKY.items() if k in code]
    if "SH" in code and "RA" in code:
        words = [w for w in words if w != "rain"]
    if not words:
        return ""
    lead = "heavy " if code.startswith("+") else "light " if code.startswith("-") else "nearby " if code.startswith("VC") else ""
    return lead + " and ".join(words)


def weather_line(w: dict) -> str | None:
    """'22°, some cloud, fresh wind from the east.' after Tiny BLR's weatherLine."""
    if not w or (w.get("temp") is None and not w.get("raw")):
        return None
    sky = [s for s in (_sky_words(c) for c in w.get("wx") or []) if s]
    clouds = w.get("cloud") or []
    if sky:
        sky_text = ", ".join(dict.fromkeys(sky))
    elif any(c.startswith(("BKN", "OVC", "VV")) for c in clouds):
        sky_text = "cloudy"
    elif clouds:
        sky_text = "some cloud"
    elif (w.get("cover") or 0) >= 0.7:
        sky_text = "cloudy"
    elif (w.get("cover") or 0) >= 0.2:
        sky_text = "some cloud"
    else:
        sky_text = "clear"
    wind = w.get("wind") or {}
    kt = wind.get("kt") or 0
    strength = None if kt < 2 else "light wind" if kt < 10 else "fresh wind" if kt < 20 else "strong wind"
    if not strength:
        wind_text = "no wind"
    elif wind.get("dir") is None:
        wind_text = f"{strength}, changing direction"
    else:
        wind_text = f"{strength} from the {COMPASS[round(wind['dir'] / 45) % 8]}"
    if wind.get("gust") and strength:
        wind_text += f", gusting {wind['gust']} kt"
    parts = [f"{w['temp']}°" if w.get("temp") is not None else None, sky_text, wind_text]
    return ", ".join(p for p in parts if p) + "."


def merge(metar: dict | None, meteo: dict | None, station: str = STATION) -> dict:
    """The /api/weather answer: the METAR, with Open-Meteo filling what it leaves out."""
    m = dict(metar) if metar else {"raw": None, "station": station, "time": None, "temp": None, "dew": None,
                                    "wind": {"dir": None, "kt": None, "gust": None}, "vis_m": None, "wx": [],
                                    "cloud": [], "cover": None, "cavok": False, "qnh": None}
    m["wind"] = dict(m["wind"])
    m["rain_mm"] = meteo.get("rain_mm") if meteo else None
    if m.get("cover") is None or (not m["cloud"] and meteo and meteo.get("cloud_cover") is not None):
        m["cover"] = round(meteo["cloud_cover"] / 100, 2) if meteo and meteo.get("cloud_cover") is not None else (m.get("cover") or 0.0)
    if m.get("temp") is None and meteo and meteo.get("temp") is not None:
        m["temp"] = round(meteo["temp"])
    if m["wind"].get("kt") is None and meteo and meteo.get("wind_kt") is not None:
        m["wind"] = {"dir": round(meteo["wind_dir"]) if meteo.get("wind_dir") is not None else None,
                     "kt": round(meteo["wind_kt"]), "gust": None}
    if m.get("vis_m") is None:
        m["vis_m"] = 10000
    m["meteo"] = meteo
    return m


_FORCED_VIS = (("FG", 400), ("BR", 3000), ("HZ", 4000), ("FU", 4000), ("DU", 4000), ("+", 2500),
               ("TS", 5000), ("RA", 5000), ("DZ", 5000))


def apply_override(w: dict, force: str) -> dict:
    """?wx=FG / +RA / TSRA / BKN: stands in for the METAR's weather and cloud, to look at the overlay."""
    codes = [c for c in re.split(r"[\s,]+", force.strip().upper()) if c][:8]
    codes = [c for c in codes if re.fullmatch(r"[A-Z+\-/0-9]{2,12}", c)]
    clouds = [c for c in codes if re.match(r"^(FEW|SCT|BKN|OVC|VV)", c)]
    wx = [c for c in codes if c not in clouds and c not in ("CAVOK", "CLR", "SKC")]
    out = {**w, "wind": dict(w.get("wind") or {}), "wx": wx, "cloud": clouds, "forced": " ".join(codes)}
    rain = next((c for c in wx if re.search(r"RA|DZ|TS", c)), None)
    out["vis_m"] = next((v for k, v in _FORCED_VIS if any(k in c for c in wx)), 10000)
    if "FG" in " ".join(wx):
        out["vis_m"] = 400
    cover = max([COVER[c[:2] if c.startswith("VV") else c[:3]] for c in clouds] or [0.0])
    out["cover"] = max(cover, 0.85 if rain else 0.0)
    out["rain_mm"] = 0.0 if not rain else 6.0 if rain.startswith("+") else 0.4 if rain.startswith("-") or "DZ" in rain else 2.0
    if rain and not out["wind"].get("kt"):
        out["wind"] = {"dir": out["wind"].get("dir") or 250, "kt": 14, "gust": None}
    return out


DEMO = {"raw": f"METAR {STATION} 000000Z 08008KT 9999 FEW030 SCT100 26/14 Q1016 NOSIG", "station": STATION, "time": None,
        "temp": 26, "dew": 14, "wind": {"dir": 80, "kt": 8, "gust": None}, "vis_m": 10000, "wx": [],
        "cloud": ["FEW030", "SCT100"], "cover": 0.45, "cavok": False, "qnh": 1016, "rain_mm": 0.0, "meteo": None}


class WeatherFeed:
    def __init__(self, active=lambda: True, ap=None):
        """Weather at `ap` (an airport.Airport; default the home airport), polled while `active()`."""
        self.active = active
        w = (ap or AP).weather
        self.station = w["metar_station"]
        self.metar_url = METAR_BASE.format(self.station)
        self.meteo_url = METEO_BASE.format(w["lat"], w["lon"])
        self.metar: dict | None = None
        self.meteo: dict | None = None
        self.metar_at = self.meteo_at = 0.0  # last success
        self.metar_try = self.meteo_try = 0.0
        self.metar_error: str | None = None
        self.meteo_error: str | None = None
        self._lock = asyncio.Lock()

    def due(self, now: float) -> tuple[bool, bool]:
        m = now - self.metar_try >= (METAR_EVERY_S if self.metar_at >= self.metar_try else RETRY_S)
        o = now - self.meteo_try >= (METEO_EVERY_S if self.meteo_at >= self.meteo_try else RETRY_S)
        return m, o

    async def refresh(self, client: httpx.AsyncClient, force: bool = False):
        async with self._lock:
            now = time.time()
            m_due, o_due = self.due(now)
            if m_due or (force and not self.metar):
                await self._fetch_metar(client, now)
            if o_due or (force and not self.meteo):
                await self._fetch_meteo(client, now)

    async def _fetch_metar(self, client: httpx.AsyncClient, now: float):
        self.metar_try = now
        try:
            r = await client.get(self.metar_url, timeout=TIMEOUT)
            r.raise_for_status()
            line = next((ln for ln in r.text.splitlines() if self.station in ln), "")
            if not line:
                raise ValueError(f"no {self.station} report")
            self.metar = parse_metar(line)
            self.metar_at, self.metar_error = time.time(), None
        except (httpx.HTTPError, ValueError) as e:
            if not self.metar_error:
                log.warning("METAR fetch failed: %s", e)
            self.metar_error = f"METAR: {type(e).__name__}"

    async def _fetch_meteo(self, client: httpx.AsyncClient, now: float):
        self.meteo_try = now
        try:
            r = await client.get(self.meteo_url, timeout=TIMEOUT)
            r.raise_for_status()
            self.meteo = parse_meteo(r.json())
            if not self.meteo:
                raise ValueError("no current block")
            self.meteo_at, self.meteo_error = time.time(), None
        except (httpx.HTTPError, ValueError) as e:
            if not self.meteo_error:
                log.warning("Open-Meteo fetch failed: %s", e)
            self.meteo_error = f"Open-Meteo: {type(e).__name__}"

    def current(self) -> dict:
        now = time.time()
        w = merge(self.metar, self.meteo, self.station)
        w["sources"] = {
            "metar": {"ok": bool(self.metar) and now - self.metar_at < 2 * METAR_EVERY_S + 60,
                      "age_s": round(now - self.metar_at) if self.metar_at else None, "error": self.metar_error},
            "open_meteo": {"ok": bool(self.meteo) and now - self.meteo_at < 2 * METEO_EVERY_S + 60,
                           "age_s": round(now - self.meteo_at) if self.meteo_at else None, "error": self.meteo_error},
        }
        return w

    async def run(self):
        async with httpx.AsyncClient(headers={"User-Agent": "blr-3d-radar/1.3"}) as client:
            while True:
                if self.active():
                    try:
                        await self.refresh(client)
                    except Exception:  # never let the poller die
                        log.exception("weather poll failed")
                await asyncio.sleep(30)


def respond(w: dict, force: str | None = None, demo: bool = False) -> dict:
    out = {**DEMO, "sources": {}, "demo": True} if demo else dict(w)
    if force:
        out = apply_override(out, force)
    out["line"] = weather_line(out)
    return out
