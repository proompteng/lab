import gzip
import hashlib
import json
from dataclasses import replace
from datetime import UTC, datetime

import numpy as np
import pytest

from bayn_research.jev import micro_lead_lag
from bayn_research.jev.hft_ofi_microstructure import HftQuoteBucket5s, HftTradeBucket5s
from bayn_research.jev.micro_lead_lag import Fill, Order, Tape, UnpricedExit, compare, economics, evaluate, replay
from bayn_research.validation.causality import assert_strict_causality

DAY = "2026-11-27"
CUTOFF = int(datetime.fromisoformat("2026-11-27T17:55:00Z").timestamp()) * 1000
REGULAR_DAY = "2026-11-25"
REGULAR_CUTOFF = int(datetime.fromisoformat("2026-11-25T20:55:00Z").timestamp()) * 1000
DECISION = CUTOFF - 40_000
SYMBOLS = ("QQQ", "SMH", "INTC", "NVDA")


def _bar(tapes, symbol, end, mid=100_000_000, side=1, volume=1000, depth=100, close=None):
    start = end - 5000
    tapes[symbol].quotes[start] = HftQuoteBucket5s(symbol, start, mid - 10_000, mid + 10_000, depth, depth, 2, 0)
    price = mid + side * 10_000 if close is None else close
    up = volume if side == 1 else 0
    tapes[symbol].trades[start] = HftTradeBucket5s(symbol, start, price, price, price, price, volume, up, volume - up)


def _market(now=DECISION, side=1, *, symbol="NVDA", leader_delay=0):
    tapes = {s: Tape({}, {}) for s in SYMBOLS}
    for s in ("QQQ", "SMH"):
        _bar(tapes, s, now - leader_delay - 30_000)
        _bar(tapes, s, now - leader_delay - 15_000)
        _bar(tapes, s, now - leader_delay, 100_000_000 + side * 100_000)
    _bar(tapes, symbol, now - 15_000)
    _bar(tapes, symbol, now, side=side, volume=480)
    _bar(tapes, symbol, now + 5000, 50_000_000)
    _bar(tapes, symbol, now + 10_000)
    _bar(tapes, symbol, now + 35_000, 150_000_000)
    _bar(tapes, symbol, now + 40_000, 100_000_000 + side * 2_000_000)
    return tapes


@pytest.mark.parametrize(
    "side,entry,exit_price,turnover,fees",
    [(1, 100_010_000, 101_990_000, 9696, 0.12), (-1, 99_990_000, 98_010_000, 9504, 0.11)],
)
def test_crosses_after_full_latency_bucket_and_pays_both_sides(side, entry, exit_price, turnover, fees):
    attempts = replay(DAY, _market(side=side))
    (a,) = attempts
    assert a.order == Order(DECISION, "NVDA", 48 * side, entry)
    assert a.fills == (Fill(DECISION + 10_000, 48 * side, entry, 20_000), Fill(CUTOFF, -48 * side, exit_price, 20_000))
    row = economics(DAY, attempts)
    assert row["turnover_usd"] == turnover
    assert row["mid_move_usd"] == 96
    assert row["spread_paid_usd"] == 0.96
    assert row["gross_usd"] == 95.04
    assert row["fees_usd"] == fees
    assert row["net_usd_by_bps_per_side"] == pytest.approx(
        {bps: 95.04 - fees - bps * turnover / 10_000 for bps in (1, 2, 3)}
    )


@pytest.mark.parametrize("veto", ["drift", "disagree", "one_sided", "small_gap", "wide", "flow", "price", "missing"])
def test_requires_common_innovation_lag_and_print_confirmation(veto):
    tapes = _market()
    if veto == "drift":
        _bar(tapes, "SMH", DECISION - 30_000, 99_900_000)
    elif veto == "disagree":
        _bar(tapes, "QQQ", DECISION, 99_900_000)
    elif veto == "one_sided":
        quotes = tapes["SMH"].quotes
        quotes[DECISION - 5000] = replace(quotes[DECISION - 5000], last_bid_micros=99_990_000)
    elif veto == "small_gap":
        _bar(tapes, "NVDA", DECISION, 100_070_000)
    elif veto == "wide":
        quotes = tapes["NVDA"].quotes
        quotes[DECISION - 5000] = replace(quotes[DECISION - 5000], last_bid_micros=99_900_000)
    elif veto == "flow":
        _bar(tapes, "NVDA", DECISION, side=-1, close=100_010_000)
    elif veto == "price":
        _bar(tapes, "NVDA", DECISION, close=99_990_000)
    else:
        del tapes["QQQ"].quotes[DECISION - 5000]
    assert not replay(DAY, tapes)


def test_placebo_shifts_only_the_leaders():
    tapes = _market(leader_delay=60_000)
    assert not replay(DAY, tapes)
    assert replay(DAY, tapes, delayed=True) == replay(DAY, _market())


def test_no_retroactive_choice_of_executable_runner_up():
    tapes = _market()
    tapes["INTC"] = _market(symbol="INTC")["INTC"]
    _bar(tapes, "NVDA", DECISION - 15_000, 100_020_000)
    assert replay(DAY, tapes)[0].order.symbol == "NVDA"
    del tapes["NVDA"].quotes[DECISION + 5000]
    (attempt,) = replay(DAY, tapes)
    assert attempt.order.symbol == "NVDA"
    assert not attempt.fills and attempt.missed == "liquidity"


def test_control_needs_three_regular_session_snapshots():
    opening = int(datetime.fromisoformat("2026-11-27T14:30:00Z").timestamp()) * 1000
    assert not replay(DAY, _market(opening + 90_000, leader_delay=60_000), delayed=True)
    assert replay(DAY, _market(opening + 95_000, leader_delay=60_000), delayed=True)[0].fills


def test_actual_requested_shares_are_fixed_before_later_books_and_prints():
    bars = np.tile([100_000_000, 100, 1000, 100_010_000], (15, 4, 1))
    bars[3, 3, 0] += 10_000
    bars[6, :2, 0] += 100_000
    bars[6, 3, 2] = 480

    def orders(panel):
        tapes = {s: Tape({}, {}) for s in SYMBOLS}
        start = DECISION - 35_000
        for i, row in enumerate(panel):
            for s, values in zip(SYMBOLS, row, strict=True):
                mid, depth, volume, close = map(int, values)
                _bar(tapes, s, start + (i + 1) * 5000, mid, volume=volume, depth=depth, close=close)
        units = np.zeros(panel.shape[:2])
        for a in replay(DAY, tapes):
            units[(a.order.decision_ms - start) // 5000, SYMBOLS.index(a.order.symbol)] = a.order.shares
        return units

    assert orders(bars)[7].tolist() == [0, 0, 0, 48]
    assert_strict_causality(orders, bars, close_column=3, decisions=[6, 7, 8])


@pytest.mark.parametrize("reason", ["missing", "stale", "locked", "limit", "no_prior_volume", "no_print"])
def test_entry_miss_stays_in_the_denominator(reason):
    tapes = _market()
    q, t = tapes["NVDA"].quotes, tapes["NVDA"].trades
    start = DECISION + 5000
    if reason == "missing":
        del q[start]
    elif reason == "stale":
        q[start] = q[DECISION - 5000]
    elif reason == "locked":
        q[start] = replace(q[start], last_bid_micros=q[start].last_ask_micros)
    elif reason == "limit":
        _bar(tapes, "NVDA", DECISION + 10_000, 100_010_000)
    elif reason == "no_prior_volume":
        t[DECISION] = replace(t[DECISION], volume_shares=0)
    else:
        del t[start]
    attempts = replay(DAY, tapes)
    assert len(attempts) == 1 and not attempts[0].fills
    row = economics(DAY, attempts)
    assert row["round_trips"] == 0
    assert row["limit_misses" if reason == "limit" else "liquidity_misses"] == 1


def test_fixed_notional_then_prior_volume_then_realized_depth():
    tapes = _market()
    _bar(tapes, "NVDA", DECISION, volume=2000)
    _bar(tapes, "NVDA", DECISION + 5000, volume=279)
    (a,) = replay(DAY, tapes)
    assert a.order.shares == 99
    assert a.fills[0].shares == 27
    _bar(tapes, "NVDA", DECISION + 10_000, depth=15)
    (partial,) = replay(DAY, tapes)
    assert partial.order == a.order
    assert partial.fills[0].shares == 15
    with pytest.raises(ValueError, match="open inventory"):
        economics(DAY, [replace(partial, fills=partial.fills[:1])])


def test_partial_fills_keep_the_only_slot_through_a_missing_exit_and_pay_the_late_price():
    now = DECISION - 60_000
    tapes = _market(now)
    _bar(tapes, "NVDA", now + 5000, volume=215)
    _bar(tapes, "NVDA", now + 10_000, volume=199)
    _bar(tapes, "NVDA", now + 40_000, depth=7)
    _bar(tapes, "NVDA", now + 45_000)
    del tapes["NVDA"].quotes[now + 40_000]
    _bar(tapes, "NVDA", now + 50_000, 99_000_000)
    second = _market(now + 45_000, symbol="INTC")
    assert replay(DAY, second)[0].fills
    for s in ("QQQ", "SMH", "INTC"):
        tapes[s].quotes.update(second[s].quotes)
        tapes[s].trades.update(second[s].trades)
    attempts = replay(DAY, tapes)
    (a,) = attempts
    assert a.order.shares == 48
    assert a.fills == (
        Fill(now + 10_000, 19, 100_010_000, 20_000),
        Fill(now + 40_000, -7, 99_990_000, 20_000),
        Fill(now + 50_000, -12, 98_990_000, 20_000),
    )
    row = economics(DAY, attempts)
    assert row["gross_usd"] == -12.38
    assert row["spread_paid_usd"] == 0.38
    assert row["delayed_exits"] == 1
    assert row["fees_usd"] == 0.05


@pytest.mark.parametrize("day,cutoff", [(DAY, CUTOFF), (REGULAR_DAY, REGULAR_CUTOFF)])
def test_cannot_enter_too_late_or_mark_a_missing_exit_at_or_after_cutoff(day, cutoff):
    assert not replay(day, _market(cutoff - 35_000))
    tapes = _market(cutoff - 40_000)
    del tapes["NVDA"].quotes[cutoff - 5000]
    _bar(tapes, "NVDA", cutoff + 5000)
    with pytest.raises(ValueError, match="unpriced"):
        replay(day, tapes)


@pytest.mark.parametrize("side", [1, -1])
def test_partial_exit_at_cutoff_preserves_fills_and_vetoes_either_arm(side):
    now = DECISION - 5000
    tapes = _market(now, side=side, symbol="INTC")
    _bar(tapes, "INTC", now, side=side, volume=500)
    _bar(tapes, "INTC", CUTOFF - 5000, volume=200)
    _bar(tapes, "INTC", CUTOFF, volume=1100)
    _bar(tapes, "INTC", CUTOFF + 5000)
    with pytest.raises(UnpricedExit, match=f"INTC: {10 * side} shares unpriced") as exc:
        replay(DAY, tapes)
    attempts = exc.value.attempts
    assert [f.shares for f in attempts[0].fills] == [50 * side, -20 * side, -20 * side]
    complete = replay(DAY, _market())
    with pytest.raises(ValueError, match="open inventory"):
        economics(DAY, attempts + complete)
    paired = {REGULAR_DAY: replay(REGULAR_DAY, _market(REGULAR_CUTOFF - 40_000)), DAY: complete}
    incomplete = {**paired, DAY: attempts}
    assert compare(paired, incomplete)["screen"] == "REJECT_UNPRICED"
    result = compare(incomplete, paired)
    assert result["screen"] == "REJECT_UNPRICED"
    arm = result["fresh"]
    assert arm["round_trips"] == 1
    assert arm["unpriced_dates"] == [DAY]
    assert arm["break_even_bps_per_side"] is None
    assert arm["daily"][REGULAR_DAY]["net_usd_by_bps_per_side"][3] > 0
    row = arm["daily"][DAY]
    assert row["unpriced"] == {
        "symbol": "INTC",
        "shares": 10 * side,
        "entry_shares": 50 * side,
        "entry_ms": now + 10_000,
        "last_fill_ms": CUTOFF,
    }
    assert row["turnover_usd"] == 9000 + 0.10 * side
    assert row["fees_usd"] == (0.10 if side == 1 else 0.12)
    assert row["round_trips"] == 0
    for key in ("net_usd_by_bps_per_side", "mid_move_usd", "gross_usd"):
        assert row[key] is None
        assert arm[f"mean_{key}"] is None


@pytest.mark.parametrize(
    "exit_mid,screen",
    [
        (100_000_000, "REJECT_DIRECTION"),
        (100_010_000, "REJECT_SPREAD"),
        (100_021_000, "REJECT_FEES"),
        (100_080_000, "REJECT_FRICTION"),
        (102_000_000, "REJECT_DELAYED_LEADERS"),
        (103_000_000, "NOT_FALSIFIED"),
    ],
)
def test_first_loss_hurdle_on_identical_shares(exit_mid, screen):
    tapes = _market()
    _bar(tapes, "NVDA", CUTOFF, exit_mid)
    result = compare({DAY: replay(DAY, tapes)}, {DAY: replay(DAY, _market())})
    assert result["screen"] == screen
    if screen == "REJECT_FRICTION":
        net = result["fresh"]["mean_net_usd_by_bps_per_side"]
        assert net[2] > 0 > net[3]


def test_no_economic_claim_from_missing_or_unpaired_fills():
    assert compare({DAY: []}, {DAY: []})["screen"] == "INCONCLUSIVE_NO_FILLS"
    assert compare({DAY: replay(DAY, _market())}, {DAY: []})["screen"] == "INCONCLUSIVE_NO_CONTROL"
    with pytest.raises(ValueError):
        compare({DAY: []}, {REGULAR_DAY: []})


def test_more_dollars_than_the_control_is_insufficient_with_worse_turnover_economics():
    control = _market()
    _bar(control, "NVDA", DECISION, volume=100)
    _bar(control, "NVDA", CUTOFF, 103_000_000)
    result = compare({DAY: replay(DAY, _market())}, {DAY: replay(DAY, control)})
    assert result["fresh"]["mean_net_usd_by_bps_per_side"][3] > result["delayed_60s"]["mean_net_usd_by_bps_per_side"][3]
    assert result["screen"] == "REJECT_DELAYED_LEADERS"


@pytest.mark.parametrize("exit_volume", [1000, 200])
def test_local_pack_keeps_idle_days_and_requires_explicit_holdout(tmp_path, monkeypatch, exit_volume):
    quotes = [
        "symbol\tbucket_5s_utc\tfirst_bid\tfirst_ask\tlast_bid\tlast_ask\tlast_bid_sz\tlast_ask_sz\tmed_spread_bps\tcks_ofi_5s"
    ]
    trades = ["symbol\tbucket_5s_utc\topen_px\thigh_px\tlow_px\tclose_px\tvolume\tuptick_vol\tdowntick_vol"]
    for day in ("2026-12-07", "2026-12-04", "2026-12-03", "2026-12-02"):
        now = int(datetime.fromisoformat(f"{day}T20:54:20Z").timestamp()) * 1000
        tapes = _market(now)
        if day != "2026-12-04":
            for symbol in SYMBOLS:
                _bar(tapes, symbol, int(datetime.fromisoformat(f"{day}T14:30:05Z").timestamp()) * 1000)
        if day == "2026-12-02":
            _bar(tapes, "QQQ", now)
        if day == "2026-12-07":
            _bar(tapes, "NVDA", now + 40_000, 100_010_000, volume=exit_volume)
        for symbol, tape in tapes.items():
            for start, q in tape.quotes.items():
                ts = datetime.fromtimestamp(start / 1000, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
                bid, ask = q.last_bid_micros / 1e6, q.last_ask_micros / 1e6
                quotes.append(f"{symbol}\t{ts}\t{bid}\t{ask}\t{bid}\t{ask}\t100\t100\t2\t0")
                t = tape.trades[start]
                px = t.close_micros / 1e6
                trades.append(f"{symbol}\t{ts}\t{px}\t{px}\t{px}\t{px}\t{t.volume_shares}\t{t.uptick_shares}\t0")

    files = []
    for name, rows in zip(micro_lead_lag.REQUIRED_HFT_FILES, (quotes, trades), strict=True):
        path = tmp_path / name
        path.write_bytes(gzip.compress("\n".join(rows).encode()))
        files.append({"path": name, "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
    manifest = tmp_path / "MANIFEST.json"
    manifest.write_text(json.dumps({"files": files}))
    monkeypatch.setattr(
        micro_lead_lag, "EXPECTED_HFT_MANIFEST_SHA256", hashlib.sha256(manifest.read_bytes()).hexdigest()
    )

    dev = evaluate(tmp_path)
    assert "holdout" not in dev
    assert dev["verdict"] == "INCONCLUSIVE"
    assert "2026-12-04" in dev["unavailable_dates"]
    fresh = dev["development"]["fresh"]
    assert list(fresh["daily"]) == ["2026-12-02", "2026-12-03"]
    assert fresh["daily"]["2026-12-02"]["orders"] == 0
    assert fresh["mean_turnover_usd"] == 9696 / 2
    both = evaluate(tmp_path, include_holdout=True)
    assert both["development"] == dev["development"]
    assert list(both["holdout"]["fresh"]["daily"]) == ["2026-12-07"]
    if exit_volume == 200:
        assert both["holdout"]["fresh"]["round_trips"] == 0
        assert both["holdout"]["screen"] == "REJECT_UNPRICED"
        assert both["holdout"]["fresh"]["unpriced_dates"] == ["2026-12-07"]
        assert both["holdout"]["fresh"]["mean_net_usd_by_bps_per_side"] is None
    else:
        assert both["holdout"]["fresh"]["round_trips"] == 1
        assert both["holdout"]["screen"] == "REJECT_SPREAD"
    assert both["verdict"] == "REJECT"
    path.write_bytes(b"changed")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        evaluate(tmp_path)
