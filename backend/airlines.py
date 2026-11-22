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


def lookup(callsign: str | None) -> dict:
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
