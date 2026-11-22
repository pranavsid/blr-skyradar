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
    "LLR": ("Alliance Air", "#b91c1c", "atr.glb", "ATR 72-600"),
    "QFA": ("Qantas", "#dc2626", "b787.glb", "Boeing 787-9"),
    "CPA": ("Cathay Pacific", "#0f766e", "a350.glb", "Airbus A350-900"),
    "BDA": ("Blue Dart Aviation", "#1e3a8a", "b737.glb", "Boeing 737 Freighter"),
}

DEFAULT = ("Unknown operator", "#94a3b8", "a320.glb", "Narrow-body (A320 proxy)")

# ICAO aircraft type (reported by ADSB.lol) -> (model file, label). Beats the callsign guess.
_A320, _A321, _B737, _B787 = "a320.glb", "a321.glb", "b737.glb", "b787.glb"
_A330, _A350, _B777, _A380 = "a330.glb", "a350.glb", "b777.glb", "a380.glb"
_ATR, _BIZ = "atr.glb", "bizjet.glb"
TYPES: dict[str, tuple[str, str]] = {
    "A318": (_A320, "Airbus A318"), "A319": (_A320, "Airbus A319"), "A320": (_A320, "Airbus A320"),
    "A19N": (_A320, "Airbus A319neo"), "A20N": (_A320, "Airbus A320neo"),
    "A321": (_A321, "Airbus A321"), "A21N": (_A321, "Airbus A321neo"),
    "B735": (_B737, "Boeing 737-500"), "B736": (_B737, "Boeing 737-600"), "B737": (_B737, "Boeing 737-700"),
    "B738": (_B737, "Boeing 737-800"), "B739": (_B737, "Boeing 737-900"), "B37M": (_B737, "Boeing 737 MAX 7"),
    "B38M": (_B737, "Boeing 737 MAX 8"), "B39M": (_B737, "Boeing 737 MAX 9"),
    "B788": (_B787, "Boeing 787-8"), "B789": (_B787, "Boeing 787-9"), "B78X": (_B787, "Boeing 787-10"),
    "B763": (_B787, "Boeing 767-300 (787 model)"),
    "B772": (_B777, "Boeing 777-200"), "B77L": (_B777, "Boeing 777-200LR"), "B773": (_B777, "Boeing 777-300"),
    "B77W": (_B777, "Boeing 777-300ER"), "B744": (_B777, "Boeing 747-400 (777 model)"),
    "B748": (_B777, "Boeing 747-8 (777 model)"),
    "A332": (_A330, "Airbus A330-200"), "A333": (_A330, "Airbus A330-300"), "A339": (_A330, "Airbus A330-900neo"),
    "A343": (_A330, "Airbus A340-300 (A330 model)"),
    "A359": (_A350, "Airbus A350-900"), "A35K": (_A350, "Airbus A350-1000"),
    "A388": (_A380, "Airbus A380-800"),
    "AT72": (_ATR, "ATR 72"), "AT75": (_ATR, "ATR 72-500"), "AT76": (_ATR, "ATR 72-600"),
    "AT45": (_ATR, "ATR 42-500"), "AT46": (_ATR, "ATR 42-600"), "DH8D": (_ATR, "Dash 8 Q400 (ATR model)"),
    "C68A": (_BIZ, "Cessna Citation Latitude"), "C680": (_BIZ, "Cessna Citation Sovereign"),
    "C56X": (_BIZ, "Cessna Citation Excel"), "C750": (_BIZ, "Cessna Citation X"),
    "C25A": (_BIZ, "Cessna Citation CJ2"), "C25B": (_BIZ, "Cessna Citation CJ3"),
    "C510": (_BIZ, "Cessna Citation Mustang"), "E55P": (_BIZ, "Embraer Phenom 300"),
    "E550": (_BIZ, "Embraer Praetor 600"), "LJ45": (_BIZ, "Learjet 45"), "LJ60": (_BIZ, "Learjet 60"),
    "H25B": (_BIZ, "Hawker 800"), "F2TH": (_BIZ, "Dassault Falcon 2000"), "FA7X": (_BIZ, "Dassault Falcon 7X"),
    "CL30": (_BIZ, "Bombardier Challenger 300"), "CL35": (_BIZ, "Bombardier Challenger 350"),
    "CL60": (_BIZ, "Bombardier Challenger 604"), "GLF4": (_BIZ, "Gulfstream IV"),
    "GLF5": (_BIZ, "Gulfstream V"), "GLF6": (_BIZ, "Gulfstream G650"), "GL5T": (_BIZ, "Bombardier Global 5000"),
    "GLEX": (_BIZ, "Bombardier Global Express"), "PC12": (_BIZ, "Pilatus PC-12"), "B350": (_BIZ, "King Air 350"),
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
                "model": "bizjet.glb", "model_label": "Business / GA aircraft"}
    if prefix and prefix not in AIRLINES:
        name = f"Operator {prefix}"
    return {"airline_code": prefix, "airline": name, "color": color, "model": model, "model_label": label}
