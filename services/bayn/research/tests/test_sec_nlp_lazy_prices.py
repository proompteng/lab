import datetime as dt
import gzip
import json
from collections import Counter
from dataclasses import replace

import numpy as np
import pytest

from bayn_research.models import sec_nlp_lazy_prices as m
from bayn_research.validation.cpcv import annualized_sharpe, generate_cpcv_splits, simulate_cost_surface


def filing(
    n: int,
    filed: str,
    period: str = "2023-03-31",
    acceptance: str | None = None,
    symbol: str = "AAA",
    form: str = "10-Q",
) -> m.Filing:
    return m.Filing(
        symbol,
        "0000000001",
        f"0000000001-23-{n:06d}",
        form,
        filed,
        acceptance,
        period,
        "primary.htm",
    )


def test_filing_session_alignment_open_close_dst_holiday_and_unknown_time():
    dates = ("2023-07-03", "2023-07-05", "2023-07-06", "2023-07-07", "2023-07-10")
    rows = [
        filing(1, "2023-07-03", acceptance="2023-07-03T16:59:59Z"),
        filing(2, "2023-07-03", acceptance="2023-07-03T17:00:00Z"),
        filing(3, "2023-07-05", acceptance="2023-07-04T16:00:00Z"),
        filing(4, "2023-07-05", acceptance="2023-07-05T19:59:59Z"),
        filing(5, "2023-07-05", acceptance="2023-07-05T20:00:00Z"),
        filing(6, "2023-07-06", acceptance="no timestamp"),
        filing(7, "2023-07-08", acceptance="20230708115900"),
        filing(8, "2023-07-10", acceptance="2023-07-10T20:00:00Z"),
        filing(9, "2023-06-29", acceptance="2023-06-29T18:00:00Z"),
    ]
    assert m.align_filing_sessions(dates, rows) == {
        r.accession: i for r, i in zip(rows, (0, 1, 1, 1, 2, 3, 4, None, -1), strict=True) if i is not None
    }
    before = m.align_filing_sessions(dates[:3], rows)
    modified = rows[:5] + [replace(row, accepted="2023-07-08T18:00:00Z") for row in rows[5:8]] + rows[8:]
    assert m.align_filing_sessions(dates[:3], modified) == before
    assert {k: v for k, v in m.align_filing_sessions(dates, modified).items() if v <= 2} == before


def test_qoq_and_same_quarter_yoy_are_same_symbol_and_observed_before_current():
    q = filing(9, "2023-08-01", "2023-06-30", "2023-08-01T16:20:00Z")
    qoq = filing(2, "2023-04-30", "2023-03-31")
    yoy = filing(3, "2022-08-01", "2022-06-30")
    future = filing(6, "2023-08-01", "2023-03-31", "2023-08-01T17:00:00Z")
    other = replace(qoq, accession="0000000001-23-000008", symbol="BBB")
    assert m.comparison_filings(q, [future, other, yoy, qoq]) == {"qoq": qoq, "yoy": yoy}
    q1 = filing(4, "2023-04-30", "2023-03-31")
    prev_q3 = filing(5, "2022-10-31", "2022-09-30")
    prev_k = filing(7, "2023-02-01", "2022-12-31", form="10-K")
    assert m.comparison_filings(q1, [prev_q3, prev_k]) == {}
    annual = filing(11, "2023-02-01", "2022-12-31", form="10-K")
    prior_annual = filing(12, "2022-02-01", "2021-12-31", form="10-K")
    assert m.comparison_filings(annual, [qoq, prev_q3, prior_annual]) == {"yoy": prior_annual}


def test_strips_inline_xbrl_metadata_and_finds_real_items_after_toc():
    pytest.importorskip("lxml")
    business = "We design power semiconductors and manufacture renewable control systems for industrial use. " * 4
    md = "Demand for these products was robust and gross margin rose with improved utilization. " * 4
    risk = "Disruptions in the supply of wafers may significantly increase production costs and delay delivery. " * 4
    html = f"""
    <html><head><style>HeadWords</style></head><body>
    <ix:header>HiddenXBRL</ix:header><p style="DISPLAY: none">HiddenStyle</p>
    <div hidden>HiddenDOM</div><script>ScriptWords</script>
    <table><tr><td>Item 1. Business</td><td>3</td></tr>
    <tr><td>Item 1A. Risk Factors</td><td>5</td></tr>
    <tr><td>Item 7. Management's Discussion and Analysis</td><td>8</td></tr></table>
    <div><b>ITEM 1.</b>&nbsp;<strong>BUSINESS</strong></div><p>{business}</p>
    <div>ITEM 1A. RISK FACTORS</div><p>{risk}</p>
    <div>ITEM 7. MANAGEMENT'S DISCUSSION AND ANALYSIS</div><p>{md}</p>
    <div>ITEM 8. FINANCIAL STATEMENTS</div><p>Assets 38</p>
    </body></html>"""
    text = m.extract_sections(html.encode(), "10-K")
    assert text["business"] == business.rstrip()
    assert text["risk"] == risk.rstrip()
    assert text["mda"] == md.rstrip()
    assert "Assets 38" in text["body"]
    assert all(word not in text["body"] for word in ("Hidden", "HeadWords", "ScriptWords"))
    assert "business" not in m.extract_sections(html.encode(), "10-Q")


def test_lexical_pair_local_tfidf_and_exact_set_jaccard():
    lhs, rhs = Counter({"shared": 2, "legacy": 1}), Counter({"shared": 2, "new": 1})
    cosine, jaccard = m.lexical_similarity(lhs, rhs)
    shared = (1 + np.log(2)) ** 2
    assert cosine == pytest.approx(shared / (shared + (1 + np.log(1.5)) ** 2))
    assert jaccard == 1 / 3
    assert m.lexical_similarity(lhs, lhs) == (1, 1)
    assert m.lexical_similarity(lhs, Counter({"other": 1})) == (0, 0)


def fact(concept, value, filed="2023-05-05", *, start="2023-01-01", end="2023-03-31", n=1, priority=0):
    return m.Fact(
        concept, None if concept == "assets" else start, end, filed, f"0000000001-23-{n:06d}", priority, value
    )


def test_xbrl_release_uses_strictly_after_filed_and_revisions_do_not_backfill():
    dates = ("2023-05-04", "2023-05-05", "2023-05-08", "2023-05-09", "2023-05-10")
    original = [fact("assets", 100), fact("revenue", 80), fact("cost", 40), fact("income", 30), fact("cash", 20)]
    revision = fact("revenue", 100, "2023-05-09", n=2)
    all_facts = m.align_xbrl_quality(dates, [*original, revision])
    assert np.isnan(all_facts[:2]).all()
    np.testing.assert_allclose(all_facts[2:4, :2], [[0.4, 0.1]] * 2)
    np.testing.assert_allclose(all_facts[-1, :2], [0.6, 0.1])
    changed = m.align_xbrl_quality(dates, [*original, replace(revision, value=1e6)])
    assert all_facts[:4].tobytes() == changed[:4].tobytes()
    assert m.align_xbrl_quality(dates[:4], [revision, *original]).tobytes() == all_facts[:4].tobytes()


def test_xbrl_uses_usd_periodic_forms_and_preserves_ambiguity_as_missing():
    def revenue(val, accn, **fields):
        return {
            "val": val,
            "accn": accn,
            "start": "2023-01-01",
            "end": "2023-03-31",
            "filed": "2023-05-05",
            "form": "10-Q",
        } | fields

    accn = "0000000001-23-000001"
    payload = {
        "facts": {
            "us-gaap": {
                "Revenues": {
                    "units": {
                        "USD": [
                            revenue(80, accn),
                            revenue(1000, accn, form="8-K"),
                            revenue(1000, accn, filed="2024-01-02"),
                        ],
                        "EUR": [revenue(1, accn)],
                    }
                }
            }
        }
    }
    rows = m.companyfacts_rows(payload, "2023-12-29")
    assert len(rows) == 1 and rows[0].value == 80
    original = [fact("assets", 100), fact("cost", 40)]
    date = ("2023-05-08",)
    assert m.align_xbrl_quality(date, original + rows)[0, 0] == 0.4
    conflict = replace(rows[0], accession="0000000001-23-000002", value=77)
    assert np.isnan(m.align_xbrl_quality(date, original + rows + [conflict])[0, 0])
    higher_priority = replace(conflict, priority=0)
    assert m.align_xbrl_quality(date, original + rows + [higher_priority])[0, 0] == 0.37


def test_xbrl_q4_flows_are_discrete_and_delta_roa_is_not_annual_minus_quarter():
    prev_end, end = "2022-09-30", "2022-12-31"
    rows = [fact("assets", 100, "2023-02-15", end=end), fact("assets", 80, "2022-11-10", end=prev_end)]
    for concept, ytd, full in (("revenue", 150, 210), ("cost", 100, 135), ("income", 15, 25), ("cash", 20, 32)):
        rows += [
            fact(concept, ytd, "2022-11-10", start="2022-01-01", end=prev_end),
            fact(concept, full, "2023-02-15", start="2022-01-01", end=end),
        ]
    rows += [fact("income", 5, "2022-11-10", start="2022-07-01", end=prev_end)]
    result = m.align_xbrl_quality(("2023-02-16",), rows)
    np.testing.assert_allclose(result[0, :3], [0.25, -0.02, 0.10 - 5 / 80])
    assert np.isnan(result[0, 3])


def test_seasonal_sue_uses_only_earlier_surprises_for_its_scale():
    dates, rows, income = [], [], []
    for i in range(12):
        year = 2020 + i // 4
        s, e = (("01-01", "03-31"), ("04-01", "06-30"), ("07-01", "09-30"), ("10-01", "12-31"))[i % 4]
        start, end = f"{year}-{s}", f"{year}-{e}"
        filed = (dt.date.fromisoformat(end) + dt.timedelta(days=30)).isoformat()
        dates.append((dt.date.fromisoformat(filed) + dt.timedelta(days=1)).isoformat())
        income.append((i + 1) ** 2)
        rows += [
            fact("assets", 1000, filed, end=end, n=i),
            fact("income", income[-1], filed, start=start, end=end, n=i),
        ]
    actual = m.align_xbrl_quality(dates, rows)
    deltas = np.asarray(income[4:]) - income[:-4]
    assert actual[-1, 3] == pytest.approx(deltas[-1] / np.std(deltas[:-1], ddof=1))
    assert actual[:, 3].tobytes() == m.align_xbrl_quality(dates, list(reversed(rows)))[:, 3].tobytes()


def test_tnic_is_mutual_cross_sector_and_excludes_isolates():
    similarity = np.array([[1, 0.99, 0.7, 0.4], [0.99, 1, 0.6, 0.5], [0.7, 0.6, 1, 0.2], [0.4, 0.5, 0.2, 1]])
    graph = m.mutual_top_k(similarity, ("a", "a", "b", "c"), 1)
    expected = np.zeros((4, 4))
    expected[0, 2] = expected[2, 0] = 0.7
    np.testing.assert_equal(graph, expected)
    np.testing.assert_equal(graph.T, graph)


def test_tnic_future_description_and_prices_cannot_change_any_prefix_bits():
    dates = tuple((dt.date(2023, 1, 2) + dt.timedelta(days=i)).isoformat() for i in range(90))
    symbols = ("A", "B", "C", "D")
    old = [filing(i, "2022-12-30", "2022-09-30", symbol=s, form="10-K") for i, s in enumerate(symbols, 1)]
    newer = filing(9, dates[75], "2022-12-31", symbol="A", form="10-K", acceptance=dates[75] + "T22:00:00Z")
    keys = [(f.symbol, f.accession) for f in old]
    vectors = dict(zip(keys, np.array([[1, 0], [1, 0.2], [1, 0.3], [0, 1]]), strict=True))
    prices = np.cumprod(np.tile([1.005, 1.002, 1.001, 0.999], (len(dates), 1)), axis=0)
    states, bank = m.description_history(dates, symbols, old, m.align_filing_sessions(dates, old), vectors)
    scores, graphs, _ = m.tnic_momentum(states, bank, ("a", "a", "b", "b"), prices, k=1)
    assert scores[21][30, 1] == pytest.approx((1.001**21 - 1) - (1.002**21 - 1))
    assert np.isnan(scores[21][30, 0])
    assert np.isnan(scores[63][:63]).all()
    vectors[("A", newer.accession)] = np.array([1.0, 0.3])
    future_filings = [*old, newer]
    states2, bank2 = m.description_history(
        dates, symbols, future_filings, m.align_filing_sessions(dates, future_filings), vectors
    )
    prices[76:, 2] *= 2
    after, graphs2, _ = m.tnic_momentum(states2, bank2, ("a", "a", "b", "b"), prices, k=1)
    assert graphs[:76] == graphs2[:76]
    assert graphs[76] != graphs2[76]
    for h in scores:
        assert scores[h][:76].tobytes() == after[h][:76].tobytes()


def test_tnic_momentum_excludes_peers_without_observed_return():
    close = np.cumprod(np.tile([1.01, 1.02, 1.03], (30, 1)), axis=0)
    close[10, 2] = np.nan
    state = np.tile([1, 2, 3], (30, 1))
    vectors = np.array([[0, 0], [1, 0], [1, 0], [1, 0]], dtype=np.float32)
    scores, _, _ = m.tnic_momentum(state, vectors, ("a", "b", "b"), close, k=2)
    assert scores[21][25, 0] == pytest.approx(1.02**21 - 1.01**21)
    assert np.isnan(scores[21][25, 2])


def test_tnic_latest_filing_without_business_drops_prior_description():
    dates = ("2023-03-01", "2023-03-02", "2023-03-03")
    old = filing(1, "2022-03-01", "2021-12-31", form="10-K")
    next_annual = filing(2, "2023-03-01", "2022-12-31", form="10-K")
    rows = [old, next_annual]
    states, _ = m.description_history(
        dates, ("AAA",), rows, m.align_filing_sessions(dates, rows), {("AAA", old.accession): np.array([1.0, 0.0])}
    )
    assert states[:, 0].tolist() == [1, 0, 0]


@pytest.mark.parametrize("days", [21, 63, 126])
def test_filing_window_uses_latest_event_and_expires_exactly(days):
    events = [(2, (1.0, 2.0, 3.0, 4.0)), (5, (5.0, 6.0, 7.0, 8.0))]
    panel = m.hold_filing_signals(days + 7, events, hold=days)
    assert np.isnan(panel[:2]).all()
    assert panel[4, 0] == 1 and panel[5, 0] == 5
    np.testing.assert_equal(panel[days + 4], events[1][1])
    assert np.isnan(panel[days + 5 :]).all()


def test_projection_is_inverse_gk20_and_neutral_without_reopening_zero_targets():
    directions = np.array([1, 1, -1, -1, 1, 1, -1, -1, 0], dtype=float)
    vol = np.array([0.2, 0.4, 0.4, 0.2, 0.2, 0.4, 0.4, 0.2, 0.15])
    sectors = np.array([0] * 4 + [1] * 5)
    factor = np.array([1.0, -2.0, -2.0, 1.0, -1.0, 2.0, 2.0, -1.0, 20.0])[:, None]
    w = m.inverse_vol_neutral(directions, vol, factor, sectors, cap=1.0)
    assert abs(w).sum() == pytest.approx(1)
    assert w[-1] == 0
    np.testing.assert_allclose(w * vol, directions * abs(w[0] * vol[0]), atol=1e-14)
    np.testing.assert_allclose(w @ factor, 0, atol=1e-14)
    assert abs(w[sectors == 0].sum()) < 1e-14
    assert abs(w[sectors == 1].sum()) < 1e-14


def test_portfolio_lag_expiry_no_dust_and_bitwise_prefix():
    n = 14
    scores = np.tile(np.arange(12, dtype=float), (n, 1))
    gk = np.tile(np.linspace(0.1, 0.5, 12), (n, 1))
    factors = np.zeros((n, 12, 1))
    sectors = np.repeat(["a", "b"], 6)
    vintage = np.zeros_like(scores)
    vintage[3:, 0] = 3
    scores[7, 6] = np.nan
    opts = {"sector_ids": sectors, "cadence": 6, "phase": 0}
    target, trades = m.build_portfolio(scores, gk, factors, text_vintage=vintage, **opts)
    assert not target[0].any()
    assert not trades[0] and trades[1]
    assert target[3, 0] < 0 and target[4, 0] == 0 and target[6, 0] == 0
    assert target[7, 0] < 0
    assert target[7, 6] < 0 and target[8, 6] == 0
    assert (abs(target.sum(axis=1)) <= 1e-14).all()
    for j in ("a", "b"):
        assert (abs(target[:, sectors == j].sum(axis=1)) <= 1e-14).all()
    scores[6:] *= -21
    gk[6:] *= 32
    factors[6:] += np.arange(12)[:, None]
    change, changed_trades = m.build_portfolio(scores, gk, factors, text_vintage=vintage, **opts)
    assert change[:7].tobytes() == target[:7].tobytes()
    assert changed_trades[:7].tobytes() == trades[:7].tobytes()


def test_exact_costs_and_borrow_after_execution_lag():
    values = np.tile([1.0, 2.0], (4, 1))
    targets, reviews = m.build_portfolio(
        values, np.ones_like(values), np.zeros((4, 2, 1)), np.array(["A", "A"]), cadence=3, phase=0
    )
    changes = np.tile([0.002, 0.01], (4, 1))
    results = simulate_cost_surface(targets, reviews, changes, cost_bps=m.COSTS, short_borrow_annual_rate=m.BORROW)
    assert results.daily_turnover[0, 1] == pytest.approx(0.05)
    for i, bp in enumerate(m.COSTS):
        assert results.net_returns[0, i, 0] == 0
        assert results.net_returns[0, i, 1] == pytest.approx(-0.1 * bp / 10000)
        assert results.net_returns[0, i, 2] == pytest.approx(0.05 * (0.01 - 0.002) - 0.05 * m.BORROW / 252)


def test_cpcv_fold_sharpes_match_repo_evaluator_and_have_20_test_splits():
    net = np.random.default_rng(1).normal(0, 0.02, (4, 5, 2012))
    mask = m._split_masks(net.shape[-1])
    got = m._split_sharpes(net, mask, "cpu")
    splits = generate_cpcv_splits(net.shape[-1], n_groups=6, k_test_groups=3, purge_sessions=20, embargo_sessions=5)
    assert got.shape == (5, 40, 4)
    for i, split in enumerate(splits):
        assert not set(split.train_indices) & (
            set(split.test_indices) | set(split.purged_indices) | set(split.embargoed_indices)
        )
        for c, candidate in enumerate(net):
            np.testing.assert_allclose(got[:, i, c], [annualized_sharpe(r[split.train_indices]) for r in candidate])
            np.testing.assert_allclose(got[:, i + 20, c], [annualized_sharpe(r[split.test_indices]) for r in candidate])


def test_dev_input_reader_hard_rejects_holdout_dates(tmp_path):
    mkt = tmp_path / "market.json.gz"
    with gzip.open(mkt, "wt") as handle:
        json.dump({"dates": ["2016-01-04", "2024-01-02"]}, handle)
    with pytest.raises(ValueError, match="dev-only"):
        m.load_market(mkt)
    f = filing(1, "2023-12-29", acceptance="2024-01-02T17:00:00Z")
    payload = {"symbol": "AAA", "through": "2023-12-29", "ciks": [f.cik], "records": [{"filing": m.asdict(f)}]}
    with gzip.open(tmp_path / "AAA.json.gz", "wt") as handle:
        json.dump(payload, handle)
    with pytest.raises(ValueError, match="outside its admitted"):
        m.load_sec_inputs(tmp_path, ("AAA",))
    payload["records"] = []
    payload["facts"] = [m.asdict(fact("assets", 5, "2024-01-02"))]
    with gzip.open(tmp_path / "AAA.json.gz", "wt") as handle:
        json.dump(payload, handle)
    with pytest.raises(ValueError, match="filed date after cutoff"):
        m.load_sec_inputs(tmp_path, ("AAA",))


def test_dev_gate_boundary_and_holdout_gate_does_not_tolerate_nan_or_no_lift():
    surface = {
        str(bp): {"sharpe": m.DEV_MIN[bp], "rho_b0": 0.199, "rho_macro_v3": -0.199, "annual_one_way_turnover": 8}
        for bp in m.DEV_MIN
    }
    row = {"cost_surface": surface, "dsr": {"5": 0.5, "10": 0.6}, "positive_splits": {"5": 16, "10": 16}}
    assert all(m.dev_gates(row, {"5": 0.249, "10": 0.249}, complete_inputs=True).values())
    assert not m.dev_gates(row, {"5": 0.249, "10": 0.25}, complete_inputs=True)["pbo"]
    assert not m.dev_gates(row, {"5": 0.249, "10": 0.249}, complete_inputs=False)["complete_verified_inputs"]
    for bp, threshold in m.HOLDOUT_MIN.items():
        surface[str(bp)].update(sharpe=threshold, baseline_sharpe=m.HOLDOUT_BASELINE[bp], marginal_sharpe_lift=0.01)
    assert all(m.holdout_gates(surface).values())
    surface["10"].update(rho_b0=0.20, rho_macro_v3=np.nan, marginal_sharpe_lift=0.0)
    gates = m.holdout_gates(surface)
    assert not gates["b0"] and not gates["macro_v3"] and not gates["lift"]


def test_ineligible_dev_record_never_opens_sealed_loader_or_lock(tmp_path):
    lock = tmp_path / "holdout.lock"
    with pytest.raises(ValueError, match="stays sealed"):
        m.score_sealed({"freeze": None}, lock, lambda: pytest.fail("opened sealed input"), tmp_path / "sec")
    assert not lock.exists()


def test_qualified_claim_is_consumed_once_even_when_loader_fails(tmp_path, monkeypatch):
    import hashlib
    from pathlib import Path

    monkeypatch.setenv("AGENTS_ARTIFACTS_ENDPOINT", "http://rook-ceph-rgw-objectstore.rook-ceph.svc:80")
    monkeypatch.delenv("COLAB_RELEASE_TAG", raising=False)
    monkeypatch.delenv("COLAB_GPU", raising=False)
    monkeypatch.setattr(m, "_require_cuda", lambda: None)
    candidate = m.CANDIDATES[0]
    freeze = {
        "config": m.asdict(candidate),
        "protocol_sha256": m._sha(m.protocol()),
        "dev_inputs_sha256": "a" * 64,
        "study_code_sha256": hashlib.sha256(Path(m.__file__).read_bytes()).hexdigest(),
    }
    freeze["config_sha256"] = m._sha(freeze)
    surface = {
        str(bp): {"sharpe": m.DEV_MIN[bp], "rho_b0": 0.02, "rho_macro_v3": -0.1, "annual_one_way_turnover": 3}
        for bp in m.DEV_MIN
    }
    row = {
        "id": candidate.id,
        "cost_surface": surface,
        "positive_splits": {"5": 20, "10": 16},
        "dsr": {"5": 0.6, "10": 0.5},
        "gates": {"complete_verified_inputs": True},
    }
    dev = {
        "freeze": freeze,
        "sealed_holdout": {"status": "untouched", "looks_consumed": 0},
        "finalist_id": candidate.id,
        "candidates": [row],
        "telemetry": {"gpu": "NVIDIA L4"},
        "pbo": {"5": 0.1, "10": 0.2},
        "input_sha256": freeze["dev_inputs_sha256"],
        "stress": {"ex_top_1": {"cost_surface": surface}},
    }
    lock, entered = tmp_path / "sealed.lock", []

    def failed_loader():
        entered.append(True)
        raise OSError("verified archive unavailable")

    with pytest.raises(ValueError, match="hash mismatch"):
        altered = {**dev, "freeze": {**freeze, "config_sha256": "0" * 64}}
        m.score_sealed(altered, lock, failed_loader, tmp_path / "sec")
    assert not entered and not lock.exists()
    with pytest.raises(OSError, match="archive unavailable"):
        m.score_sealed(dev, lock, failed_loader, tmp_path / "sec")
    assert json.loads(lock.read_text())["looks_consumed"] == 1
    with pytest.raises(FileExistsError):
        m.score_sealed(dev, lock, failed_loader, tmp_path / "sec")
    assert len(entered) == 1
    assert not (tmp_path / "sec").exists()
