"""How many people are watching, per airport and on the whole site.

Each open page sends a random tab id (`v=`) with its /api/traffic poll. A tab counts as a viewer of an
airport while it has polled that airport in the last ACTIVE_S. Only the random id and a time are kept, in
memory: no IP address, no name, nothing written to disk, so the count starts from 0 after a restart.
"""
from __future__ import annotations

import re
import time

ACTIVE_S = 45.0  # pages poll every 15 s: three missed polls and the tab no longer counts
MAX_TABS = 5000  # a flood of made-up ids cannot grow memory past this
ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,40}$")


class Viewers:
    def __init__(self, active_s: float = ACTIVE_S, max_tabs: int = MAX_TABS):
        self.active_s, self.max_tabs = active_s, max_tabs
        self.seen: dict[str, tuple[str, float]] = {}  # tab id -> (airport ICAO, last poll)

    def touch(self, tab: str | None, icao: str, now: float | None = None) -> None:
        if not tab or not ID_RE.match(tab):
            return
        now = now or time.time()
        if tab not in self.seen and len(self.seen) >= self.max_tabs:
            self.prune(now)
            if len(self.seen) >= self.max_tabs:
                return
        self.seen[tab] = (icao, now)

    def prune(self, now: float | None = None) -> None:
        cut = (now or time.time()) - self.active_s
        for k in [k for k, (_, t) in self.seen.items() if t < cut]:
            del self.seen[k]

    def counts(self, icao: str, now: float | None = None) -> dict:
        self.prune(now)
        here = sum(1 for a, _ in self.seen.values() if a == icao)
        return {"here": here, "site": len(self.seen)}
