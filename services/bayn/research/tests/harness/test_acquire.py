import copy
import hashlib
import json
from collections import defaultdict
from dataclasses import asdict, replace
from datetime import UTC, date, datetime
from itertools import pairwise

import httpx
import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from bayn_research.harness._storage import canonical
from bayn_research.harness.acquire import Batch, MissingCoverageError, Session, acquire, alpaca_rest, plan_batches


@given(
    st.integers(1, 40),
    st.sampled_from([1, 5]),
    st.sampled_from([None, 120]),
    st.sampled_from(["iex", "sip"]),
    st.sampled_from(["raw", "all"]),
    st.sampled_from(["2022-06-08", "2024-12-31", "2026-12-11"]),
)
@settings(max_examples=25, deadline=None)
def test_maximal_batches_cover_every_session_once(n, minutes, window, feed, adjustment, symbol_asof):
    symbols = [f"S{i}" for i in range(n)]
    plans = list(
        plan_batches(
            symbols,
            "2024-11-01",
            "2024-12-31",
            feed=feed,
            symbol_asof=symbol_asof,
            minutes=minutes,
            opening_minutes=window,
            adjustment=adjustment,
        )
    )
    sessions = defaultdict(list)
    for batch in plans:
        slots = sum(d.max_bars for d in batch.sessions)
        assert len(batch.symbols) <= 12
        assert slots * len(batch.symbols) <= 10000
        assert batch.feed == feed
        assert batch.symbol_asof == symbol_asof
        assert batch.adjustment == adjustment
        req = batch.request()
        assert req["feed"] == feed
        assert req["asof"] == symbol_asof
        assert req["adjustment"] == adjustment
        assert req["symbols"] == list(batch.symbols)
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
    (regular,) = plan_batches(["SPY"], "2026-07-02", "2026-07-03", feed="sip", symbol_asof="2026-07-03")
    assert len(regular.sessions) == 1
    assert regular.request()["feed"] == "sip"
    assert regular.request()["asof"] == "2026-07-03"
    assert regular.request()["end"] == "2026-07-02T19:59:59+00:00"
    (short,) = plan_batches(["SPY"], "2024-11-28", "2024-11-29", feed="iex", symbol_asof="2024-11-29")
    assert short.sessions[0].max_bars == 42
    assert short.request()["feed"] == "iex"
    assert short.request()["asof"] == "2024-11-29"
    assert short.request()["end"] == "2024-11-29T17:59:59+00:00"
    (dst,) = plan_batches(
        ["SPY"], "2024-03-08", "2024-03-11", feed="iex", symbol_asof="2024-03-11", minutes=1, opening_minutes=120
    )
    assert [d.start for d in dst.sessions] == ["2024-03-08T14:30:00+00:00", "2024-03-11T13:30:00+00:00"]
    assert dst.request()["asof"] == "2024-03-11"
    assert dst.request()["end"] == "2024-03-11T15:29:59+00:00"


def bar(t, price=100):
    return dict(t=t, o=price, h=price + 1, l=price - 1, c=price + 1, v=5, vw=price + 0.5)


@pytest.mark.parametrize("feed", ["sip", "iex"])
def test_rest_retry_paging_filter_and_verified_resume(s3, monkeypatch, feed):
    history = []
    delays = []
    monkeypatch.setattr("bayn_research.harness.acquire.time.sleep", delays.append)

    def transport(req):
        history.append(req)
        assert req.url.params["symbols"] == "SPY,QQQ"
        assert req.url.params["asof"] == "2026-12-11"
        assert req.url.params["feed"] == feed and req.url.params["limit"] == "10000"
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

    plans = list(plan_batches(["SPY", "QQQ"], "2024-11-27", "2024-12-02", feed=feed, symbol_asof="2026-12-11"))
    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        (ref,) = acquire("run", plans, alpaca_rest(client))
    raw = s3.objects[ref.key]["Body"]
    assert hashlib.sha256(raw).hexdigest() == ref.sha256
    payload = json.loads(raw)
    assert payload["plan"]["request"]["feed"] == feed
    assert payload["plan"]["request"]["asof"] == "2026-12-11"
    assert payload["bars"] == {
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
    plans = list(
        plan_batches([f"S{i}" for i in range(13)], "2024-11-29", "2024-12-02", feed="iex", symbol_asof="2024-12-02")
    )

    def interrupted(request):
        assert request["feed"] == "iex"
        assert request["asof"] == "2024-12-02"
        if request["symbols"] == ["S12"]:
            raise RuntimeError("crash")
        return {"bars": {"S0": [bar("2024-11-29T14:30:00Z")]}}

    with pytest.raises(RuntimeError, match="crash"):
        acquire("study", plans, interrupted, workers=1)
    fetched = []

    def resume(request):
        assert request["feed"] == "iex"
        assert request["asof"] == "2024-12-02"
        fetched.append(request["symbols"])
        return {"bars": {"S12": [bar("2024-11-29T14:30:00Z")]}}

    refs = acquire("study", plans, resume)
    assert len(refs) == 2 and fetched == [["S12"]]
    assert json.loads(s3.objects[refs[0].key]["Body"])["bars"]["S1"] == []


def test_reject_invalid_batches_and_readbacks(s3):
    (plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof="2024-12-02")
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
        {"not_bars": {}},
        {"bars": []},
        {"bars": {"SPY": "not-a-list"}},
    ]:
        with pytest.raises(ValueError):
            acquire("r", [plan], lambda _, result=page: result)
    assert not s3.objects
    s3.corrupt = True
    with pytest.raises(ValueError, match="SHA-256"):
        acquire("r", [plan], lambda _: {"bars": {"SPY": [bar("2024-11-29T14:30:00Z")]}})


def test_invalid_or_missing_feed_fails_closed_before_transport(monkeypatch):
    class SpoofStr(str):
        pass

    with pytest.raises(TypeError, match="feed"):
        plan_batches(["SPY"], "2024-11-29", "2024-12-02", symbol_asof="2024-12-02")

    (sip_plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof="2024-12-02")
    (iex_plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="iex", symbol_asof="2024-12-02")

    monkeypatch.setattr("bayn_research.harness._storage.client", lambda: pytest.fail("storage must not open"))
    transport_calls = 0

    def fail_transport(_req):
        nonlocal transport_calls
        transport_calls += 1
        pytest.fail("transport must not run on invalid feed")

    with httpx.Client(transport=httpx.MockTransport(fail_transport)) as client:
        rest_fetch = alpaca_rest(client)
        base_request = sip_plan.request()
        with pytest.raises(ValueError, match="feed"):
            rest_fetch({k: v for k, v in base_request.items() if k != "feed"})

        for bad_feed in ("", "SIP", "IEX", "otc", "sip ", "iex\n", None, 123, SpoofStr("iex")):
            with pytest.raises(ValueError, match="feed"):
                plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed=bad_feed, symbol_asof="2024-12-02")
            invalid_batch = replace(sip_plan, feed=bad_feed)
            with pytest.raises(ValueError, match="feed"):
                invalid_batch.request()
            with pytest.raises(ValueError, match="feed"):
                acquire("r", [sip_plan, invalid_batch], lambda _: pytest.fail("must reject invalid feed before fetch"))
            with pytest.raises(ValueError, match="feed"):
                rest_fetch({**base_request, "feed": bad_feed})

    with pytest.raises(ValueError, match="one feed"):
        acquire("r", [sip_plan, iex_plan], lambda _: pytest.fail("must reject mixed feeds before fetch"))

    assert transport_calls == 0


def test_separate_checkpoint_identities_for_iex_and_sip_plans(s3):
    (sip_plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof="2024-12-02")
    (iex_plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="iex", symbol_asof="2024-12-02")

    sip_req = sip_plan.request()
    iex_req = iex_plan.request()
    assert {k: v for k, v in sip_req.items() if k != "feed"} == {k: v for k, v in iex_req.items() if k != "feed"}
    assert sip_req["feed"] == "sip" and iex_req["feed"] == "iex"
    assert sip_req["asof"] == "2024-12-02" and iex_req["asof"] == "2024-12-02"

    seen_feeds = []

    def transport(req):
        feed = req.url.params["feed"]
        assert req.url.params["asof"] == "2024-12-02"
        seen_feeds.append(feed)
        price = 100 if feed == "sip" else 101
        payload = {"bars": {"SPY": [bar("2024-11-29T14:30:00Z", price)]}, "next_page_token": None}
        return httpx.Response(200, json=payload)

    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        fetch = alpaca_rest(client)
        (sip_ref,) = acquire("shared-run", [sip_plan], fetch)
        (iex_ref,) = acquire("shared-run", [iex_plan], fetch)

    assert seen_feeds == ["sip", "iex"]
    assert sip_ref.uri != iex_ref.uri
    legacy_literal_asof_hash = "ad71f565a79d96b6e6a76aa10b1f2a73a04d61a9f01a02a63b4d97931c75a80f"
    expected_sip_hash = hashlib.sha256(
        canonical({"request": sip_req, "sessions": [asdict(s) for s in sip_plan.sessions]})
    ).hexdigest()
    assert sip_ref.key != f"bayn-research/acquisition/shared-run/{legacy_literal_asof_hash}.json"
    assert sip_ref.key == f"bayn-research/acquisition/shared-run/{expected_sip_hash}.json"
    assert len(s3.objects) == 2

    sip_payload = json.loads(s3.objects[sip_ref.key]["Body"])
    iex_payload = json.loads(s3.objects[iex_ref.key]["Body"])
    assert sip_payload["plan"]["request"]["feed"] == "sip"
    assert iex_payload["plan"]["request"]["feed"] == "iex"
    assert sip_payload["plan"]["request"]["asof"] == "2024-12-02"
    assert iex_payload["plan"]["request"]["asof"] == "2024-12-02"
    assert sip_payload["bars"]["SPY"][0]["o"] == 100
    assert iex_payload["bars"]["SPY"][0]["o"] == 101

    assert acquire("shared-run", [sip_plan], lambda _: pytest.fail("sip checkpoint should resume")) == [sip_ref]
    assert acquire("shared-run", [iex_plan], lambda _: pytest.fail("iex checkpoint should resume")) == [iex_ref]

    # Planting a valid SIP checkpoint body + matching SHA-256 at the IEX key must still fail closed.
    s3.objects[iex_ref.key] = {**s3.objects[sip_ref.key]}
    with pytest.raises(ValueError, match="checkpoint request mismatch"):
        acquire("shared-run", [iex_plan], lambda _: pytest.fail("mismatched feed checkpoint must not fetch or pass"))


def test_no_mutation_of_caller_identity_across_retries_and_pages(s3, monkeypatch):
    monkeypatch.setattr("bayn_research.harness.acquire.time.sleep", lambda _: None)
    caller_symbols = ["SPY", "QQQ"]
    plan_iter = plan_batches(caller_symbols, "2024-11-29", "2024-12-02", feed="iex", symbol_asof="2024-12-02")
    caller_symbols.append("MUTATED")
    (plan,) = plan_iter
    assert plan.symbols == ("SPY", "QQQ")
    expected_identity = plan.request()

    observed_snapshots = []
    recorded_refs = []
    attempts = 0

    def mutating_fetch(request):
        nonlocal attempts
        attempts += 1
        observed_snapshots.append(copy.deepcopy(request))
        recorded_refs.append(request)
        # Mutate the delivered request dict in place; retries, later pages, and checkpoint plan must stay pristine.
        request["feed"] = "sip"
        request["asof"] = "-"
        request["symbols"].append("POISON")
        request["start"] = "1999-01-01T00:00:00+00:00"
        request["page_token"] = "mutated-token"
        if attempts == 1:
            raise httpx.ReadTimeout("transient")
        if attempts == 2:
            return {"bars": {"SPY": [bar("2024-11-29T14:30:00Z")]}, "next_page_token": "p2"}
        if attempts == 3:
            return {"bars": {}, "next_page_token": "p3"}
        return {"bars": {"QQQ": [bar("2024-12-02T14:30:00Z")]}, "next_page_token": None}

    (ref,) = acquire("identity-run", [plan], mutating_fetch)
    assert observed_snapshots == [
        expected_identity,
        expected_identity,
        {**expected_identity, "page_token": "p2"},
        {**expected_identity, "page_token": "p3"},
    ]
    assert len({id(r) for r in recorded_refs}) == 4
    saved = json.loads(s3.objects[ref.key]["Body"])
    assert saved["plan"]["request"] == expected_identity

    # Verify alpaca_rest does not mutate a caller-owned request dict or its symbols list.
    caller_request = plan.request()
    caller_before = copy.deepcopy(caller_request)

    def ok_transport(req):
        assert req.url.params["feed"] == "iex"
        assert req.url.params["asof"] == "2024-12-02"
        assert req.url.params["symbols"] == "SPY,QQQ"
        return httpx.Response(200, json={"bars": {"SPY": [bar("2024-11-29T14:30:00Z")]}, "next_page_token": None})

    with httpx.Client(transport=httpx.MockTransport(ok_transport)) as client:
        alpaca_rest(client)(caller_request)
    assert caller_request == caller_before


def test_empty_new_batch_raises_missing_coverage_without_publishing(s3):
    (plan,) = plan_batches(["AAPL", "MSFT"], "2019-01-02", "2019-01-04", feed="iex", symbol_asof="2019-01-04")

    # HTTP 200 with zero rows via real alpaca_rest must fail visibly as missing coverage, not publish.
    empty_transport = httpx.MockTransport(lambda _req: httpx.Response(200, json={"bars": {}, "next_page_token": None}))
    with (
        httpx.Client(transport=empty_transport) as client,
        pytest.raises(MissingCoverageError, match="missing iex coverage"),
    ):
        acquire("jev-2019", [plan], alpaca_rest(client))

    # Empty symbol arrays and null bars payload must also fail closed as missing coverage.
    for empty_page in (
        {"bars": {"AAPL": [], "MSFT": []}, "next_page_token": None},
        {"bars": None, "next_page_token": None},
        {"bars": {}},
    ):
        with pytest.raises(MissingCoverageError, match="missing iex coverage"):
            acquire("jev-2019", [plan], lambda _, page=empty_page: page)

    # Multi-page responses with zero bars across all pages must fail as missing coverage.
    pages = iter([{"bars": {}, "next_page_token": "p2"}, {"bars": {}, "next_page_token": None}])
    with pytest.raises(MissingCoverageError, match="missing iex coverage"):
        acquire("jev-2019", [plan], lambda _: next(pages))

    # Out-of-session-only responses (holiday, pre-market, post-close) yield 0 scheduled bars -> missing coverage.
    (short_plan,) = plan_batches(["SPY"], "2024-11-29", "2024-11-29", feed="iex", symbol_asof="2024-11-29")
    off_session = {
        "bars": {
            "SPY": [
                bar("2024-11-28T15:30:00Z"),
                bar("2024-11-29T12:00:00Z"),
                bar("2024-11-29T18:00:00Z"),
            ]
        },
        "next_page_token": None,
    }
    with pytest.raises(MissingCoverageError, match=r"filtered 3 out-of-session bars"):
        acquire("jev-2019", [short_plan], lambda _: off_session)

    assert not s3.objects


def test_partial_missingness_sparse_symbols_dst_and_empty_first_page_preserved(s3):
    symbols = ["AAPL", "AMZN", "GOOGL", "INTC", "META", "MSFT", "MU", "NFLX", "NVDA", "TSLA"]
    (dst_plan,) = plan_batches(symbols, "2024-03-08", "2024-03-11", feed="iex", symbol_asof="2024-03-11", minutes=5)

    seen_tokens = []

    def fetch(request):
        assert request["feed"] == "iex"
        assert request["asof"] == "2024-03-11"
        token = request.get("page_token")
        seen_tokens.append(token)
        if token is None:
            # Page 1 has only extended-hours bars before EST (14:30Z) and EDT (13:30Z) opens.
            return {
                "bars": {
                    "AAPL": [bar("2024-03-08T13:30:00Z"), bar("2024-03-11T13:25:00Z")],
                },
                "next_page_token": "rth",
            }
        # Page 2 has sparse RTH coverage across DST boundary (with explicit ET offsets); 7 symbols have no prints.
        return {
            "bars": {
                "AAPL": [bar("2024-03-08T09:30:00-05:00", 170), bar("2024-03-11T09:30:00-04:00", 172)],
                "NVDA": [bar("2024-03-11T15:55:00-04:00", 850)],
                "AMZN": [bar("2024-03-08T16:00:00-05:00", 175)],  # At close -> outside RTH bars, filtered out.
            },
            "next_page_token": None,
        }

    (ref,) = acquire("jev-sparse-dst", [dst_plan], fetch)
    assert seen_tokens == [None, "rth"]
    saved = json.loads(s3.objects[ref.key]["Body"])
    assert saved["plan"]["request"]["feed"] == "iex"
    assert saved["plan"]["request"]["asof"] == "2024-03-11"
    assert saved["bars"]["AAPL"] == [
        bar("2024-03-08T14:30:00+00:00", 170),
        bar("2024-03-11T13:30:00+00:00", 172),
    ]
    assert saved["bars"]["NVDA"] == [bar("2024-03-11T19:55:00+00:00", 850)]
    for sparse_symbol in ("AMZN", "GOOGL", "INTC", "META", "MSFT", "MU", "NFLX", "TSLA"):
        assert saved["bars"][sparse_symbol] == []


def test_multibatch_empty_batch_fails_without_poisoning_checkpoint(s3):
    plans = list(
        plan_batches([f"S{i}" for i in range(13)], "2024-11-29", "2024-12-02", feed="iex", symbol_asof="2024-12-02")
    )
    assert len(plans) == 2

    def partial_outage(request):
        if request["symbols"] == ["S12"]:
            return {"bars": {}, "next_page_token": None}
        return {"bars": {"S0": [bar("2024-11-29T14:30:00Z")]}, "next_page_token": None}

    with pytest.raises(MissingCoverageError, match="missing iex coverage"):
        acquire("partial-run", plans, partial_outage, workers=1)

    # First batch with real data was checkpointed; empty second batch was NOT published.
    assert len(s3.objects) == 1
    fetched = []

    def recovered(request):
        fetched.append(request["symbols"])
        return {"bars": {"S12": [bar("2024-11-29T14:30:00Z")]}, "next_page_token": None}

    refs = acquire("partial-run", plans, recovered, workers=1)
    assert len(refs) == 2
    assert fetched == [["S12"]]


def test_resumed_empty_checkpoint_raises_missing_coverage_without_refetch_or_rewrite(s3, monkeypatch):
    (sip_plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof="2024-12-02")
    plan_doc = {"request": sip_plan.request(), "sessions": [asdict(s) for s in sip_plan.sessions]}
    key = f"bayn-research/acquisition/legacy-run/{hashlib.sha256(canonical(plan_doc)).hexdigest()}.json"
    empty_raw = canonical({"plan": plan_doc, "bars": {"SPY": []}})
    empty_sha = hashlib.sha256(empty_raw).hexdigest()
    s3.objects[key] = {"Body": empty_raw, "LastModified": datetime.now(UTC), "Metadata": {"sha256": empty_sha}}

    monkeypatch.setattr(s3, "put_object", lambda **_kwargs: pytest.fail("must not rewrite existing checkpoint"))

    with pytest.raises(MissingCoverageError, match="missing sip coverage: no scheduled bars"):
        acquire("legacy-run", [sip_plan], lambda _: pytest.fail("must not refetch on resumed empty checkpoint"))

    assert s3.reads == [key]
    assert list(s3.objects) == [key]
    assert s3.objects[key]["Body"] == empty_raw
    assert s3.objects[key]["Metadata"]["sha256"] == empty_sha

    # Digest validation still precedes coverage validation.
    s3.objects[key] = {**s3.objects[key], "Body": b"corrupted"}
    with pytest.raises(ValueError, match="SHA-256"):
        acquire("legacy-run", [sip_plan], lambda _: pytest.fail("must not refetch on digest mismatch"))

    # Request/plan validation still precedes coverage validation (feed and asof mismatches).
    for wrong_request in (
        {**plan_doc["request"], "feed": "iex"},
        {**plan_doc["request"], "asof": "2024-12-01"},
    ):
        wrong_plan = {**plan_doc, "request": wrong_request}
        wrong_raw = canonical({"plan": wrong_plan, "bars": {"SPY": []}})
        wrong_sha = hashlib.sha256(wrong_raw).hexdigest()
        s3.objects[key] = {"Body": wrong_raw, "LastModified": datetime.now(UTC), "Metadata": {"sha256": wrong_sha}}
        with pytest.raises(ValueError, match="checkpoint request mismatch"):
            acquire("legacy-run", [sip_plan], lambda _: pytest.fail("must not refetch on request mismatch"))


def test_invalid_or_missing_symbol_asof_fails_closed_before_storage_and_transport(monkeypatch):
    class SpoofStr(str):
        pass

    with pytest.raises(TypeError, match="symbol_asof"):
        plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip")

    (valid_plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof="2024-12-02")

    with pytest.raises(TypeError, match="symbol_asof"):
        Batch(valid_plan.symbols, valid_plan.sessions, valid_plan.minutes, valid_plan.adjustment, valid_plan.feed)

    monkeypatch.setattr("bayn_research.harness._storage.client", lambda: pytest.fail("storage must not open"))
    transport_calls = 0

    def fail_transport(_req):
        nonlocal transport_calls
        transport_calls += 1
        pytest.fail("transport must not run on invalid symbol_asof")

    bad_asofs = (
        "-",
        "",
        "today",
        "2024-1-2",
        "2024-01-2",
        "20240102",
        "2024-W01-1",
        "2024-02-30",
        "2023-02-29",
        "2024-13-01",
        "2024-00-10",
        "0000-01-01",
        "2024-12-02T00:00:00Z",
        " 2024-12-02",
        "2024-12-02 ",
        "2024-12-02\n",
        "٢٠٢٤-١٢-٠٢",
        date(2024, 12, 2),
        datetime(2024, 12, 2, tzinfo=UTC),
        None,
        20241202,
        True,
        SpoofStr("2024-12-02"),
    )

    with httpx.Client(transport=httpx.MockTransport(fail_transport)) as client:
        rest_fetch = alpaca_rest(client)
        base_request = valid_plan.request()
        with pytest.raises(ValueError, match="asof"):
            rest_fetch({k: v for k, v in base_request.items() if k != "asof"})

        for bad_asof in bad_asofs:
            with pytest.raises(ValueError, match="symbol_asof"):
                plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof=bad_asof)
            with pytest.raises(ValueError, match="symbol_asof"):
                replace(valid_plan, symbol_asof=bad_asof)

            # Simulate an unvalidated/corrupted Batch instance bypassing __post_init__.
            forged = copy.copy(valid_plan)
            object.__setattr__(forged, "symbol_asof", bad_asof)
            with pytest.raises(ValueError, match="symbol_asof"):
                forged.request()
            with pytest.raises(ValueError, match="symbol_asof"):
                acquire("r", [valid_plan, forged], lambda _: pytest.fail("must reject invalid asof before fetch"))
            with pytest.raises(ValueError, match="asof"):
                rest_fetch({**base_request, "asof": bad_asof})

    assert transport_calls == 0


def test_mixed_symbol_asof_within_run_fails_before_storage_and_transport(monkeypatch):
    monkeypatch.setattr("bayn_research.harness._storage.client", lambda: pytest.fail("storage must not open"))
    transport_calls = 0

    def fail_transport(_req):
        nonlocal transport_calls
        transport_calls += 1
        pytest.fail("transport must not run on mixed symbol_asof")

    (early_plan,) = plan_batches(["META"], "2022-05-02", "2022-05-03", feed="sip", symbol_asof="2022-06-08")
    (late_plan,) = plan_batches(["META"], "2022-05-02", "2022-05-03", feed="sip", symbol_asof="2022-06-09")
    (other_sym_plan,) = plan_batches(["SPY"], "2022-05-02", "2022-05-03", feed="sip", symbol_asof="2022-06-09")

    with httpx.Client(transport=httpx.MockTransport(fail_transport)) as client:
        fetch = alpaca_rest(client)
        with pytest.raises(ValueError, match="one symbol_asof"):
            acquire("mixed-asof", [early_plan, late_plan], fetch)
        with pytest.raises(ValueError, match="one symbol_asof"):
            acquire("mixed-asof", [early_plan, other_sym_plan], fetch)

    assert transport_calls == 0


def test_changed_symbol_asof_uses_distinct_checkpoint_and_fresh_fetch_across_rename(s3):
    # Synthetic entity rename illustration: same ticker string, distinct externally verified anchor dates.
    (pre_plan,) = plan_batches(["META"], "2022-05-02", "2022-05-03", feed="sip", symbol_asof="2022-06-08")
    (post_plan,) = plan_batches(["META"], "2022-05-02", "2022-05-03", feed="sip", symbol_asof="2022-06-09")

    assert pre_plan.request()["asof"] == "2022-06-08"
    assert post_plan.request()["asof"] == "2022-06-09"

    # Seed a legacy "asof": "-" checkpoint under the same run_id to verify anchored plans never reuse it.
    legacy_doc = {
        "request": {**pre_plan.request(), "asof": "-"},
        "sessions": [asdict(s) for s in pre_plan.sessions],
    }
    legacy_key = f"bayn-research/acquisition/rename-run/{hashlib.sha256(canonical(legacy_doc)).hexdigest()}.json"
    legacy_raw = canonical({"plan": legacy_doc, "bars": {"META": [bar("2022-05-02T14:30:00Z", 1)]}})
    s3.objects[legacy_key] = {
        "Body": legacy_raw,
        "LastModified": datetime.now(UTC),
        "Metadata": {"sha256": hashlib.sha256(legacy_raw).hexdigest()},
    }

    seen_asofs = []

    def transport(req):
        asof = req.url.params["asof"]
        seen_asofs.append(asof)
        price = 10 if asof == "2022-06-08" else 200
        return httpx.Response(
            200,
            json={"bars": {"META": [bar("2022-05-02T14:30:00Z", price)]}, "next_page_token": None},
        )

    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        fetch = alpaca_rest(client)
        (pre_ref,) = acquire("rename-run", [pre_plan], fetch)
        (post_ref,) = acquire("rename-run", [post_plan], fetch)

    assert seen_asofs == ["2022-06-08", "2022-06-09"]
    assert len({legacy_key, pre_ref.key, post_ref.key}) == 3
    assert len(s3.objects) == 3

    pre_payload = json.loads(s3.objects[pre_ref.key]["Body"])
    post_payload = json.loads(s3.objects[post_ref.key]["Body"])
    assert pre_payload["plan"] != post_payload["plan"]
    assert pre_payload["plan"]["request"]["asof"] == "2022-06-08"
    assert post_payload["plan"]["request"]["asof"] == "2022-06-09"
    assert pre_payload["bars"]["META"][0]["o"] == 10
    assert post_payload["bars"]["META"][0]["o"] == 200

    assert acquire("rename-run", [pre_plan], lambda _: pytest.fail("pre_plan should resume from cache")) == [pre_ref]
    assert acquire("rename-run", [post_plan], lambda _: pytest.fail("post_plan should resume from cache")) == [post_ref]

    # Planting valid pre_plan bytes + SHA-256 at post_plan's checkpoint key must fail closed.
    s3.objects[post_ref.key] = {**s3.objects[pre_ref.key]}
    with pytest.raises(ValueError, match="checkpoint request mismatch"):
        acquire("rename-run", [post_plan], lambda _: pytest.fail("mismatched asof checkpoint must fail"))

    # symbol_asof is preserved independently of feed, interval, opening window, and split adjustment.
    (iex_open_raw,) = plan_batches(
        ["META"],
        "2022-05-02",
        "2022-05-03",
        feed="iex",
        symbol_asof="2022-06-08",
        minutes=1,
        opening_minutes=120,
        adjustment="raw",
    )
    (sip_full_all,) = plan_batches(
        ["META"],
        "2022-05-02",
        "2022-05-03",
        feed="sip",
        symbol_asof="2022-06-08",
        minutes=5,
        opening_minutes=None,
        adjustment="all",
    )
    assert iex_open_raw.request()["asof"] == "2022-06-08"
    assert sip_full_all.request()["asof"] == "2022-06-08"


def test_pagination_preserves_equal_asof_and_request_identity_across_pages_and_retries(s3, monkeypatch):
    monkeypatch.setattr("bayn_research.harness.acquire.time.sleep", lambda _: None)
    (plan,) = plan_batches(["SPY", "QQQ"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof="2026-12-11")
    observed_params = []
    attempts = 0

    def transport(req):
        nonlocal attempts
        attempts += 1
        params = dict(req.url.params)
        observed_params.append(params)
        assert params["asof"] == "2026-12-11"
        token = params.get("page_token")
        if token is None:
            return httpx.Response(
                200,
                json={"bars": {"SPY": [bar("2024-11-29T14:30:00Z", 100)]}, "next_page_token": "p2"},
            )
        if token == "p2" and attempts == 2:
            raise httpx.ReadTimeout("page 2 timeout")
        if token == "p2":
            return httpx.Response(200, json={"bars": {}, "next_page_token": "p3"})
        assert token == "p3"
        return httpx.Response(
            200,
            json={"bars": {"QQQ": [bar("2024-12-02T14:30:00Z", 200)]}, "next_page_token": None},
        )

    with httpx.Client(transport=httpx.MockTransport(transport)) as client:
        (ref,) = acquire("page-asof", [plan], alpaca_rest(client))

    assert [p.get("page_token") for p in observed_params] == [None, "p2", "p2", "p3"]
    base_params = [{k: v for k, v in p.items() if k != "page_token"} for p in observed_params]
    assert all(p == base_params[0] for p in base_params)
    assert base_params[0]["asof"] == "2026-12-11"
    saved = json.loads(s3.objects[ref.key]["Body"])
    assert saved["plan"]["request"]["asof"] == "2026-12-11"
    assert saved["bars"]["SPY"] == [bar("2024-11-29T14:30:00+00:00", 100)]
    assert saved["bars"]["QQQ"] == [bar("2024-12-02T14:30:00+00:00", 200)]


def test_noncanonical_start_end_and_reversed_range_fail_closed(monkeypatch):
    class SpoofStr(str):
        pass

    monkeypatch.setattr("bayn_research.harness._storage.client", lambda: pytest.fail("storage must not open"))
    bad_dates = (
        "2024-1-2",
        "2024-11-29T15:00:00Z",
        date(2024, 11, 29),
        SpoofStr("2024-11-29"),
        "2024-02-30",
        "",
        None,
    )
    for bad in bad_dates:
        with pytest.raises(ValueError, match="start"):
            plan_batches(["SPY"], bad, "2024-12-02", feed="sip", symbol_asof="2024-12-02")
        with pytest.raises(ValueError, match="end"):
            plan_batches(["SPY"], "2024-11-29", bad, feed="sip", symbol_asof="2024-12-02")
    with pytest.raises(ValueError, match="start"):
        plan_batches(["SPY"], "2024-12-02", "2024-11-29", feed="sip", symbol_asof="2024-12-02")


def test_alpaca_rest_validates_request_and_symbols_before_transport():
    class SpoofStr(str):
        pass

    (plan,) = plan_batches(["SPY"], "2024-11-29", "2024-12-02", feed="sip", symbol_asof="2024-12-02")
    base = plan.request()
    transport_calls = 0

    def fail_transport(_req):
        nonlocal transport_calls
        transport_calls += 1
        pytest.fail("transport must not run on invalid request or symbols")

    with httpx.Client(transport=httpx.MockTransport(fail_transport)) as client:
        fetch = alpaca_rest(client)
        for bad_req in ("not-a-dict", [], None):
            with pytest.raises(ValueError, match="request"):
                fetch(bad_req)
        for bad_symbols in (
            ["SPY,META"],
            ["META", "META"],
            ["meta"],
            ["META "],
            [SpoofStr("META")],
            "META",
            [],
        ):
            with pytest.raises(ValueError, match="symbol"):
                fetch({**base, "symbols": bad_symbols})
    assert transport_calls == 0


def test_acquire_rejects_bool_max_bars_and_non_session_before_storage(monkeypatch):
    monkeypatch.setattr("bayn_research.harness._storage.client", lambda: pytest.fail("storage must not open"))
    (plan,) = plan_batches(["SPY"], "2024-11-29", "2024-11-29", feed="sip", symbol_asof="2024-11-29")
    s = plan.sessions[0]
    bad_bool = replace(plan, sessions=(Session(s.date, s.start, True),))
    bad_type = replace(plan, sessions=({"date": s.date, "start": s.start, "max_bars": s.max_bars},))
    for bad in (bad_bool, bad_type):
        with pytest.raises(ValueError):
            acquire("r", [bad], lambda _: pytest.fail("must not fetch"))


@pytest.mark.parametrize(
    "bad_bar",
    [
        "not-a-dict",
        {},
        {"t": 12345, "o": 1, "h": 1, "l": 1, "c": 1, "vw": 1, "v": 1},
        {"t": "2024-11-29T14:30:00Z", "o": 1, "h": 1, "l": 1, "c": 1, "v": 1},  # missing vw
        {"t": "2024-11-29T14:30:00Z", "o": True, "h": 2, "l": 1, "c": 1, "vw": 1, "v": 1},
        {"t": "2024-11-29T14:30:00Z", "o": 1, "h": 2, "l": 1, "c": 1, "vw": 1, "v": True},
    ],
)
def test_fresh_fetch_rejects_malformed_bar_elements_with_value_error(s3, bad_bar):
    (plan,) = plan_batches(["SPY"], "2024-11-29", "2024-11-29", feed="sip", symbol_asof="2024-11-29")
    with pytest.raises(ValueError):
        acquire("bad-bar", [plan], lambda _: {"bars": {"SPY": [bad_bar]}, "next_page_token": None})
    assert not s3.objects


def _seed_checkpoint(s3, run_id, batch, payload_obj, *, metadata=None):
    plan_doc = {"request": batch.request(), "sessions": [asdict(s) for s in batch.sessions]}
    key = f"bayn-research/acquisition/{run_id}/{hashlib.sha256(canonical(plan_doc)).hexdigest()}.json"
    raw = canonical(payload_obj)
    sha = hashlib.sha256(raw).hexdigest()
    meta = {"sha256": sha} if metadata is None else metadata
    s3.objects[key] = {"Body": raw, "LastModified": datetime.now(UTC), "Metadata": meta}
    return key, plan_doc


@pytest.mark.parametrize(
    "case",
    [
        "missing_symbol_key",
        "extra_symbol_key",
        "foreign_symbol_only",
        "non_dict_bar",
        "empty_bar_dict",
        "wrong_date_holdout_bar",
        "post_early_close_bar",
        "off_grid_bar",
        "submicrosecond_bar",
        "floating_session_count",
        "naive_timestamp",
        "duplicate_timestamp",
        "out_of_order_timestamp",
        "inverted_ohlc",
        "nonpositive_open",
        "negative_volume",
        "bool_price",
        "list_payload",
        "missing_bars_key",
        "extra_payload_key",
        "missing_metadata_sha256",
    ],
)
def test_resumed_checkpoint_rejects_malformed_coverage_without_refetch_or_rewrite(s3, case):
    symbols = ["SPY", "META"] if case == "missing_symbol_key" else ["SPY"]
    (plan,) = plan_batches(symbols, "2024-11-29", "2024-11-29", feed="sip", symbol_asof="2024-11-29")
    plan_doc = {"request": plan.request(), "sessions": [asdict(s) for s in plan.sessions]}
    valid_bar = bar("2024-11-29T14:30:00+00:00", 100)
    valid_bar_2 = bar("2024-11-29T14:35:00+00:00", 101)
    metadata = None

    if case == "missing_symbol_key":
        payload = {"plan": plan_doc, "bars": {"SPY": [valid_bar]}}
    elif case == "extra_symbol_key":
        payload = {"plan": plan_doc, "bars": {"SPY": [], "META": [valid_bar]}}
    elif case == "foreign_symbol_only":
        payload = {"plan": plan_doc, "bars": {"FAKE": [valid_bar]}}
    elif case == "non_dict_bar":
        payload = {"plan": plan_doc, "bars": {"SPY": ["garbage"]}}
    elif case == "empty_bar_dict":
        payload = {"plan": plan_doc, "bars": {"SPY": [{}]}}
    elif case == "wrong_date_holdout_bar":
        payload = {"plan": plan_doc, "bars": {"SPY": [bar("2018-01-02T14:30:00+00:00", 100)]}}
    elif case == "post_early_close_bar":
        payload = {"plan": plan_doc, "bars": {"SPY": [bar("2024-11-29T19:00:00+00:00", 100)]}}
    elif case == "off_grid_bar":
        payload = {"plan": plan_doc, "bars": {"SPY": [bar("2024-11-29T14:31:00+00:00", 100)]}}
    elif case == "submicrosecond_bar":
        payload = {"plan": plan_doc, "bars": {"SPY": [bar("2024-11-29T14:30:00.000000001Z", 100)]}}
    elif case == "floating_session_count":
        plan_doc["sessions"][0]["max_bars"] = float(plan.sessions[0].max_bars)
        payload = {"plan": plan_doc, "bars": {"SPY": [valid_bar]}}
    elif case == "naive_timestamp":
        payload = {"plan": plan_doc, "bars": {"SPY": [bar("2024-11-29T14:30:00", 100)]}}
    elif case == "duplicate_timestamp":
        payload = {"plan": plan_doc, "bars": {"SPY": [valid_bar, valid_bar]}}
    elif case == "out_of_order_timestamp":
        payload = {"plan": plan_doc, "bars": {"SPY": [valid_bar_2, valid_bar]}}
    elif case == "inverted_ohlc":
        payload = {"plan": plan_doc, "bars": {"SPY": [{**valid_bar, "l": 105, "h": 95}]}}
    elif case == "nonpositive_open":
        payload = {"plan": plan_doc, "bars": {"SPY": [{**valid_bar, "o": 0}]}}
    elif case == "negative_volume":
        payload = {"plan": plan_doc, "bars": {"SPY": [{**valid_bar, "v": -1}]}}
    elif case == "bool_price":
        payload = {"plan": plan_doc, "bars": {"SPY": [{**valid_bar, "o": True}]}}
    elif case == "list_payload":
        payload = []
    elif case == "missing_bars_key":
        payload = {"plan": plan_doc}
    elif case == "extra_payload_key":
        payload = {"plan": plan_doc, "bars": {"SPY": [valid_bar]}, "extra": 1}
    elif case == "missing_metadata_sha256":
        payload = {"plan": plan_doc, "bars": {"SPY": [valid_bar]}}
        metadata = {}

    key, _ = _seed_checkpoint(s3, "resume-bad", plan, payload, metadata=metadata)
    before = dict(s3.objects[key])
    with pytest.raises(ValueError):
        acquire("resume-bad", [plan], lambda _: pytest.fail("must not refetch on malformed checkpoint"))
    assert s3.objects[key] == before


def test_resumed_checkpoint_accepts_z_suffix_and_preserves_missing_coverage_error(s3):
    (plan,) = plan_batches(["SPY"], "2024-11-29", "2024-11-29", feed="sip", symbol_asof="2024-11-29")
    plan_doc = {"request": plan.request(), "sessions": [asdict(s) for s in plan.sessions]}
    _seed_checkpoint(s3, "resume-z", plan, {"plan": plan_doc, "bars": {"SPY": [bar("2024-11-29T14:30:00Z", 100)]}})
    (ref,) = acquire("resume-z", [plan], lambda _: pytest.fail("valid Z checkpoint should resume"))
    assert ref.key.startswith("bayn-research/acquisition/resume-z/")

    _seed_checkpoint(s3, "resume-empty", plan, {"plan": plan_doc, "bars": {"SPY": []}})
    with pytest.raises(MissingCoverageError, match="missing sip coverage"):
        acquire("resume-empty", [plan], lambda _: pytest.fail("empty exact-symbol checkpoint must raise"))
