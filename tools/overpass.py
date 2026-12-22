"""Ask the public Overpass API a question, politely: one request at a time, backing off when it is busy.

urllib gets 502s from Overpass where curl does not, and overpass-api.de answers 406 without a User-Agent,
so this shells out to curl. Answers can be cached on disk (one file per key) so a long build can resume.
"""
from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import time

MIRRORS = ["https://overpass-api.de/api/interpreter", "https://overpass.openstreetmap.fr/api/interpreter",
           "https://overpass.private.coffee/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]
USER_AGENT = "blr-3d-radar/2.0 (github.com/pranavsid/blr-skyradar tools/build_airport.py)"
BACKOFF_S = [15, 30, 60, 120, 240, 480]  # waits between rounds of all mirrors
MIN_GAP_S = 5.0  # between any two requests from this process
_last = [0.0]


def _ask(url: str, query: str, timeout_s: int) -> dict | None:
    wait = MIN_GAP_S - (time.time() - _last[0])
    if wait > 0:
        time.sleep(wait)
    _last[0] = time.time()
    r = subprocess.run(["curl", "-sS", "-m", str(timeout_s), "-A", USER_AGENT, "--data-urlencode", f"data={query}", url],
                       capture_output=True, text=True)
    body = r.stdout.lstrip()
    if r.returncode == 0 and body.startswith("{"):
        try:
            d = json.loads(body)
        except ValueError:
            d = None
        if d is not None and "elements" in d and not d.get("remark", "").startswith(("runtime error", "Query timed out")):
            return d
        print(f"  {url}: {str((d or {}).get('remark', 'bad JSON'))[:120]}", file=sys.stderr)
        return None
    print(f"  {url}: failed ({r.returncode}) {(r.stderr or body)[:100]!r}", file=sys.stderr)
    return None


def query(q: str, cache: pathlib.Path | None = None, timeout_s: int = 200) -> dict:
    """The answer to Overpass QL `q`, from `cache` when it is there. Raises RuntimeError when every try fails."""
    if cache and cache.is_file():
        return json.loads(cache.read_text(encoding="utf-8"))
    for wait in [0, *BACKOFF_S]:
        if wait:
            print(f"  Overpass busy, waiting {wait} s", file=sys.stderr)
            time.sleep(wait)
        for url in MIRRORS:
            d = _ask(url, q, timeout_s)
            if d is not None:
                if cache:
                    cache.parent.mkdir(parents=True, exist_ok=True)
                    cache.write_text(json.dumps(d, separators=(",", ":")), encoding="utf-8")
                return d
    raise RuntimeError("all Overpass mirrors failed")
