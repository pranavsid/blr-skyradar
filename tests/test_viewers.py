"""Viewer count: open tabs per airport (backend/viewers.py) and in /api/traffic."""
import os
import sys

os.environ.setdefault("DISABLE_POLLER", "1")
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from fastapi.testclient import TestClient  # noqa: E402

from backend import fields, main, viewers  # noqa: E402


def test_counts_tabs_per_airport_and_forgets_closed_ones():
    w = viewers.Viewers(active_s=45)
    w.touch("tab-aaaaaaaa", "VOBL", now=100)
    w.touch("tab-bbbbbbbb", "VOBL", now=110)
    w.touch("tab-cccccccc", "VABB", now=120)
    w.touch("tab-aaaaaaaa", "VOBL", now=130)  # same tab again: still one
    assert w.counts("VOBL", now=130) == {"here": 2, "site": 3}
    assert w.counts("VOBL", now=160) == {"here": 1, "site": 2}  # bbbb last seen at 110
    w.touch("tab-cccccccc", "VOBL", now=161)  # moved to BLR
    assert w.counts("VABB", now=161) == {"here": 0, "site": 2}


def test_rejects_bad_ids_and_caps_memory():
    w = viewers.Viewers(max_tabs=2)
    for bad in (None, "", "x", "<script>alert(1)</script>", "a" * 41):
        w.touch(bad, "VOBL", now=1)
    assert not w.seen
    for i in range(5):
        w.touch(f"tab-{i:08d}", "VOBL", now=1)
    assert len(w.seen) == 2


def test_api_traffic_reports_viewers(monkeypatch):
    monkeypatch.setattr(main, "watching", viewers.Viewers())
    monkeypatch.setattr(main, "pool", fields.Pool(start=False))
    c = TestClient(main.app)
    c.get("/api/traffic?mode=demo&v=tab-11111111")
    r = c.get("/api/traffic?mode=demo&v=tab-22222222").json()
    assert r["viewers"] == {"here": 2, "site": 2}
    r = c.get("/api/traffic?ap=VABB&v=tab-33333333").json()
    assert r["viewers"] == {"here": 1, "site": 3}
    assert c.get("/api/traffic?mode=demo").json()["viewers"]["here"] == 2  # no id: not counted
    assert c.get("/healthz").json()["viewers"] == 3
