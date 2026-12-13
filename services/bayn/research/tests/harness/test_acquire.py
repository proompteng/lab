import hashlib
import json
from collections import defaultdict
from dataclasses import replace
from itertools import pairwise

import httpx
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from bayn_research.harness.acquire import acquire, alpaca_rest, plan_batches


@given(st.integers(1, 40), st.sampled_from([1, 5]), st.sampled_from([None, 120]))
@settings(max_examples=25, deadline=None)
def test_maximal_batches_cover_every_session_once(n, minutes, window):
    symbols = [f"S{i}" for i in range(n)]
    plans = list(plan_batches(symbols, "2024-11-01", "2024-12-31", minutes=minutes, opening_minutes=window))
    sessions = defaultdict(list)
    for batch in plans:
        slots = sum(d.max_bars for d in batch.sessions)
        assert len(batch.symbols) <= 12
        assert slots * len(batch.symbols) <= 10000
        assert batch.request()["symbols"] == list(batch.symbols)
        for symbol in batch.symbols:
            sessions[symbol].extend(d.date for d in batch.sessions)
    assert list(sessions) == symbols
    assert all(days == sorted(set(days)) == sessions[symbols[0]] for days in sessions.values())
    assert len(sessions[symbols[0]]) == 41
    for current, following in pairwise(plans):
        if current.symbols == following.symbols:
            assert (sum(d.max_bars for d in current.sessions) + following.sessions[0].max_bars) * len(
                current.symbols
            ) > 10000


def test_exchange_schedule_not_last_available_print():
    (regular,) = plan_batches(["SPY"], "2026-07-02", "2026-07-03")
    assert len(regular.sessions) == 1
    assert regular.request()["end"] == "2026-07-02T19:59:59+00:00"
    (short,) = plan_batches(["SPY"], "2024-11-28", "2024-11-29")
    assert short.sessions[0].max_bars == 42
    assert short.request()["end"] == "2024-11-29T17:59:59+00:00"
    (dst,) = plan_batches(["SPY"], "2024-03-08", "2024-03-11", minutes=1, opening_minutes=120)
    assert [d.start for d in dst.sessions] == ["2024-03-08T14:30:00+00:00", "2024-03-11T13:30:00+00:00"]
    assert dst.request()["end"] == "2024-03-11T15:29:59+00:00"


def bar(t):
    return dict(t=t, o=100, h=101, l=99, c=101, v=5, vw=100.5)


def test_rest_retry_paging_filter_and_verified_resume(s3, monkeypatch):
    history = []
    delays = []
    monkeypatch.setattr("bayn_research.harness.acquire.time.sleep", delays.append)

    def transport(req):
        history.append(req)
        assert req.url.params["symbols"] == "SPY,QQQ"
        assert req.url.params["feed"] == "sip" and req.url.params["limit"] == "10000"
        if len(history) == 1:
            return httpx.Response(429, headers={"Retry-After": "3"})
        if "page_token" not in req.url.params:
            return httpx.Response(
                200,
                json={
                    "bars": {"QQQ": [bar("2024-11-29T14:30:00Z"), bar("2024-11-29T18:00:00Z")]},
                    "next_page_token": "p",
                },
            )
        assert req.url.params["page_token"] == "p"
        if len(history) == 3:
            raise httpx.ReadTimeout("slow")
        return httpx.Response(
            200,
            json={
                "bars": {
                    "SPY": [bar("2024-11-28T15:30:00Z"), bar("2024-11-29T12:00:00Z"), bar("2024-11-29T17:55:00Z")]
                },
                "next_page_token": None,
            },
        )

    plans = list(plan_batches(["SPY", "QQQ"], "2024-11-27", "2024-12-02"))
    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        (ref,) = acquire("run", plans, alpaca_rest(client))
    raw = s3.objects[ref.key]["Body"]
    assert hashlib.sha256(raw).hexdigest() == ref.sha256
    assert json.loads(raw)["bars"] == {
        "QQQ": [bar("2024-11-29T14:30:00+00:00")],
        "SPY": [bar("2024-11-29T17:55:00+00:00")],
    }
    assert len(history) == 4 and delays == [3, 1]
    assert acquire("run", plans, lambda _: pytest.fail("download repeated")) == [ref]
    assert s3.reads == [ref.key, ref.key]
    s3.objects[ref.key]["Body"] = b"mismatch"
    with pytest.raises(ValueError, match="SHA-256"):
        acquire("run", plans, lambda _: pytest.fail("corrupt data ignored"))


def test_retry_after_crash_skips_only_finished_windows(s3):
    plans = list(plan_batches([f"S{i}" for i in range(13)], "2024-11-29", "2024-12-02"))

    def interrupted(request):
        if request["symbols"] == ["S12"]:
            raise RuntimeError("crash")
        return {"bars": {"S0": [bar("2024-11-29T14:30:00Z")]}}

    with pytest.raises(RuntimeError, match="crash"):
        acquire("study", plans, interrupted, workers=1)
    fetched = []

    def resume(request):
        fetched.append(request["symbols"])
        return {"bars": {"S12": [bar("2024-11-29T14:30:00Z")]}}

    refs = acquire("study", plans, resume)
    assert len(refs) == 2 and fetched == [["S12"]]
    assert json.loads(s3.objects[refs[0].key]["Body"])["bars"]["S1"] == []


def test_reject_invalid_batches_and_readbacks(s3):
    (plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02")
    with pytest.raises(ValueError, match="oversized"):
        acquire("r", [replace(plan, symbols=tuple(f"S{i}" for i in range(13)))], lambda _: pytest.fail("over budget"))
    short, regular = plan.sessions
    for sessions in [
        (replace(short, max_bars=78), regular),
        (short, replace(regular, start=short.start)),
        (short, replace(regular, date="2024-12-01")),
    ]:
        invalid = replace(plan, sessions=sessions)
        with pytest.raises(ValueError, match="XNYS"):
            acquire("r", [plan, invalid], lambda _: pytest.fail("must validate all batches before fetching"))
    for page in [
        {"bars": {"SPY": [bar("2024-11-29T14:31:00Z")]}},
        {"bars": {"SPY": [bar("2024-11-29T14:30:00Z")] * 2}},
        {"bars": {"SPY": [bar("2024-11-29T14:30:00")]}},
        {"bars": {"SPY": [bar("2024-11-29T14:30:00Z")] * 10000}},
        {"bars": {}, "next_page_token": "same"},
    ]:
        with pytest.raises(ValueError):
            acquire("r", [plan], lambda _, result=page: result)
    assert not s3.objects
    s3.corrupt = True
    with pytest.raises(ValueError, match="SHA-256"):
        acquire("r", [plan], lambda _: {"bars": {"SPY": [bar("2024-11-29T14:30:00Z")]}})
