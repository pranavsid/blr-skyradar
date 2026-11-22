"""Callsign prefix -> airline, livery colour and likely aircraft model."""

# (airline name, livery hex, model file, model label)
AIRLINES: dict[str, tuple[str, str, str, str]] = {
    "IGO": ("IndiGo", "#1d4ed8", "a320.glb", "Airbus A320neo family"),
    "AIC": ("Air India", "#dc2626", "b787.glb", "Boeing 787 Dreamliner"),
    "AKJ": ("Akasa Air", "#ea580c", "b737.glb", "Boeing 737 MAX 8"),
    "UAE": ("Emirates", "#d97706", "a380.glb", "Airbus A380-800"),
    "DLH": ("Lufthansa", "#eab308", "a350.glb", "Airbus A350-900"),
    # Extra carriers seen regularly at BLR (not required, but avoids "Unknown")
    "AXB": ("Air India Express", "#f97316", "b737.glb", "Boeing 737-8"),
    "IAD": ("Air India Express", "#f97316", "a320.glb", "Airbus A320neo"),
    "SEJ": ("SpiceJet", "#e11d48", "b737.glb", "Boeing 737"),
    "VTI": ("Vistara", "#7c3aed", "a320.glb", "Airbus A320neo"),
    "QTR": ("Qatar Airways", "#7f1d1d", "b787.glb", "Boeing 787"),
    "SIA": ("Singapore Airlines", "#1e3a8a", "a350.glb", "Airbus A350-900"),
    "ETD": ("Etihad Airways", "#a16207", "b787.glb", "Boeing 787"),
    "BAW": ("British Airways", "#1e40af", "b787.glb", "Boeing 787"),
    "AFR": ("Air France", "#1d4ed8", "b787.glb", "Boeing 787"),
    "KLM": ("KLM", "#0ea5e9", "b787.glb", "Boeing 787"),
    "THA": ("Thai Airways", "#6d28d9", "a350.glb", "Airbus A350-900"),
    "MAS": ("Malaysia Airlines", "#1e3a8a", "a320.glb", "Airbus A330/A320"),
    "ALK": ("SriLankan Airlines", "#1e40af", "a320.glb", "Airbus A320/A330"),
    "FDB": ("flydubai", "#0284c7", "b737.glb", "Boeing 737 MAX"),
    "OMA": ("Oman Air", "#a16207", "b737.glb", "Boeing 737"),
    "LLR": ("Alliance Air", "#b91c1c", "a320.glb", "ATR 72 (A320 proxy)"),
    "QFA": ("Qantas", "#dc2626", "b787.glb", "Boeing 787-9"),
    "CPA": ("Cathay Pacific", "#0f766e", "a350.glb", "Airbus A350-900"),
    "BDA": ("Blue Dart Aviation", "#1e3a8a", "b737.glb", "Boeing 737 Freighter"),
}

DEFAULT = ("Unknown operator", "#94a3b8", "a320.glb", "Narrow-body (A320 proxy)")

# ICAO aircraft type (reported by ADSB.lol) -> (model file, label). Beats the callsign guess.
_A320 = "a320.glb"; _B737 = "b737.glb"; _B787 = "b787.glb"; _A350 = "a350.glb"; _A380 = "a380.glb"
TYPES: dict[str, tuple[str, str]] = {
    "A318": (_A320, "Airbus A318"), "A319": (_A320, "Airbus A319"), "A320": (_A320, "Airbus A320"),
    "A321": (_A320, "Airbus A321"), "A19N": (_A320, "Airbus A319neo"), "A20N": (_A320, "Airbus A320neo"),
    "A21N": (_A320, "Airbus A321neo"),
    "B735": (_B737, "Boeing 737-500"), "B736": (_B737, "Boeing 737-600"), "B737": (_B737, "Boeing 737-700"),
    "B738": (_B737, "Boeing 737-800"), "B739": (_B737, "Boeing 737-900"), "B37M": (_B737, "Boeing 737 MAX 7"),
    "B38M": (_B737, "Boeing 737 MAX 8"), "B39M": (_B737, "Boeing 737 MAX 9"),
    "B788": (_B787, "Boeing 787-8"), "B789": (_B787, "Boeing 787-9"), "B78X": (_B787, "Boeing 787-10"),
    "B772": (_B787, "Boeing 777-200 (787 model)"), "B77L": (_B787, "Boeing 777-200LR (787 model)"),
    "B773": (_B787, "Boeing 777-300 (787 model)"), "B77W": (_B787, "Boeing 777-300ER (787 model)"),
    "B744": (_B787, "Boeing 747-400 (787 model)"), "B748": (_B787, "Boeing 747-8 (787 model)"),
    "B763": (_B787, "Boeing 767-300 (787 model)"),
    "A359": (_A350, "Airbus A350-900"), "A35K": (_A350, "Airbus A350-1000"),
    "A332": (_A350, "Airbus A330-200 (A350 model)"), "A333": (_A350, "Airbus A330-300 (A350 model)"),
    "A339": (_A350, "Airbus A330-900neo (A350 model)"), "A343": (_A350, "Airbus A340-300 (A350 model)"),
    "A388": (_A380, "Airbus A380-800"),
    "AT72": (_A320, "ATR 72 (A320 model)"), "AT75": (_A320, "ATR 72-500 (A320 model)"),
    "AT76": (_A320, "ATR 72-600 (A320 model)"), "DH8D": (_A320, "Dash 8 Q400 (A320 model)"),
}


def lookup(callsign: str | None, typecode: str | None = None) -> dict:
    info = _lookup_callsign(callsign)
    t = (typecode or "").strip().upper()
    if t in TYPES:
        info["model"], info["model_label"] = TYPES[t]
    return info


def _lookup_callsign(callsign: str | None) -> dict:
    cs = (callsign or "").strip().upper()
    prefix = cs[:3] if len(cs) >= 3 and cs[:3].isalpha() else ""
    name, color, model, label = AIRLINES.get(prefix, DEFAULT)
    if cs.startswith("VT") and len(cs) == 5 and cs.isalpha():
        # Indian registration used as callsign (VT-xxx): private, charter or GA
        return {"airline_code": "", "airline": f"Private / GA (VT-{cs[2:]})", "color": "#a3a3a3",
                "model": "a320.glb", "model_label": "Business / GA aircraft (A320 proxy)"}
    if prefix and prefix not in AIRLINES:
        name = f"Operator {prefix}"
    return {"airline_code": prefix, "airline": name, "color": color, "model": model, "model_label": label}
