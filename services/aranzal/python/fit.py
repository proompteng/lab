"""Offline calibration from three complete IEX rules/union replays.

The native replay owns market state and admission. Recheck its receipts, funding
and sales before using any label. The report hash records provenance. A trusted
native replay is still required to establish the upstream observations.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
import json
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory

import numpy as np

from python.tabicl_gate import Day, NY, SECOND, fit_grid

NAMES = """
spread_bps queue_imbalance microprice_bps ofi trade_pressure ret_1s_bps ret_10s_bps
spy_1s_bps spy_10s_bps residual_1s_bps residual_10s_bps volatility_bps bid_replenishment
vs_vwap_bps range_bps messages_1s trade_shares_10s quote_age_ns bid_size ask_size
peers breadth_10s peer_ofi peer_10s_bps peer_60s_bps stock_10s_bps panel_spy_10s_bps
stock_60s_bps spy_60s_bps lag_10s_bps lag_60s_bps acceleration_bps stock_300s_bps
spy_300s_bps peer_300s_bps lag_300s_bps breadth_300s peer_mad_300s_bps relative_300s_z
volume_ratio_60s vs_vwap_60s_bps vs_vwap_300s_bps trade_pressure_60s sign_persistence_60s
shares_60s shares_300s directional_prints_60s hurdle_bps requested_dollars bid_fraction
burst absolute_burst burst_z burst_ofi burst_refill lag_ofi lag_refill burst_vwap
relative_ofi burst_return pressure_change burst_pressure z_refill recovery_to_cost
""".split()
PARAMS = dict(capital=100_000_000_000, delay_ns=394_000_000, report_ns=197_000_000, stress=False)
CHANNELS = {"quotes", "trades", "statuses", "lulds", "corrections", "cancelErrors"}
HOLIDAYS = {
    2026: {101, 119, 216, 403, 525, 619, 703, 907, 1126, 1225},
    2027: {101, 118, 215, 326, 531, 618, 705, 906, 1125, 1224},
    2028: {117, 221, 414, 529, 619, 704, 904, 1123, 1225},
}
SHORT = {(2026, 1127), (2026, 1224), (2027, 1126), (2028, 703), (2028, 1124)}
HOLDS = (30, 120, 300)
BOOST = dict(objective="regression", learning_rate=.06, max_depth=3, num_leaves=8,
             min_data_in_leaf=1000, lambda_l2=10., seed=801, deterministic=True,
             force_col_wise=True, num_threads=2, verbosity=-1)


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def unique(items):
    obj = dict(items)
    require(len(obj) == len(items), "duplicate JSON key")
    return obj


def invalid(_):
    raise ValueError("nonfinite JSON")


def parse(raw, **options):
    return json.loads(raw, parse_constant=invalid, object_pairs_hook=unique, **options)


def wire(data):
    return (json.dumps(data, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def integer(x, lo=0, hi=2**63 - 1):
    return type(x) is int and lo <= x <= hi


def number(x):
    return type(x) in (int, float) and math.isfinite(x)


def keys(obj, names):
    require(isinstance(obj, dict) and obj.keys() == set(names.split()), f"expected fields {names}")


def lines(path, digest):
    with Path(path).open("rb") as f:
        while raw := f.readline((2 << 20) + 1):
            require(len(raw) <= 2 << 20 and raw.startswith(b"{") and raw.endswith(b"\n"), "invalid JSONL")
            digest.update(raw)
            yield raw


def calendar(day, hour):
    d = datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=NY)
    require(d.date().isoformat() == day and d.year >= 2012 and d.weekday() < 5
            and type(hour) is int and hour in (13, 16), "invalid exchange session")
    if d.year >= 2026:
        md = d.month * 100 + d.day
        require(d.year in HOLIDAYS and md not in HOLIDAYS[d.year]
                and hour == (13 if (d.year, md) in SHORT else 16), "wrong exchange calendar")
    return (int(d.replace(hour=9, minute=30).timestamp()) * SECOND,
            int(d.replace(hour=hour).timestamp()) * SECOND)


def source_quote(events, signal, header):
    i = signal["symbol"]
    symbol = header["symbols"][i]
    q = next((e for e in reversed(events) if e["T"] == "q" and e["S"] == symbol), None)
    require(q and q.get("c") == ["R"] and q.get("z") in ("A", "B", "C")
            and q.get("ax") == q.get("bx") == "V", "missing regular decision quote")
    ts = re.fullmatch(r"(.{10}T.{8})(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)", q["t"])
    require(ts, "quote timestamp")
    base = datetime.fromisoformat(ts[1] + ts[3].replace("Z", "+00:00"))
    ns = int(base.timestamp()) * SECOND + int((ts[2] or "").ljust(9, "0"))
    lot = header["lot_sizes"][i] if ns < 1_762_146_000 * SECOND else 1
    book = signal["quote"]
    require(ns == signal["quote_ns"] and lot and integer(q["as"], 1) and integer(q["bs"], 1)
            and (q["bs"] * lot, q["as"] * lot) == (book["bid_size"], book["ask_size"])
            and all(type(q[k]) in (Decimal, int) and q[k] * 1_000_000 == book[side]
                    for k, side in (("bp", "bid"), ("ap", "ask"))), "decision quote differs from capture")


def check_capture(path, expected, evidence, signals, totals):
    digest = sha256()
    stream = lines(path, digest)
    h = parse(next(stream, b""))
    keys(h, "date close_hour feed format channels symbols lot_sizes frames")
    symbols, lots = h["symbols"], h["lot_sizes"]
    require(h["format"] == "aranzal-iex-1" and h["feed"] == "iex" and integer(h["frames"], 1)
            and len(h["channels"]) == 6 and set(h["channels"]) == CHANNELS, "IEX header")
    require(isinstance(symbols, list) and 10 <= len(symbols) <= 64 and symbols[0] == "SPY"
            and len(set(symbols)) == len(symbols) and isinstance(lots, list) and len(symbols) == len(lots)
            and all(len(s) <= 10 and re.fullmatch(r"[A-Z][A-Z0-9]*(?:[.-][A-Z0-9]+)?", s) for s in symbols)
            and all(v is None or integer(v, 1, 2**32 - 1) for v in lots), "IEX roster")
    start, close = calendar(h["date"], h["close_hour"])
    roster = set(symbols)
    frames = defaultdict(list)
    for signal in signals:
        frames[signal["frame"]].append(signal)
    first = n = count = quotes = trades = 0
    last = start - 34200 * SECOND
    for n, raw in enumerate(stream, 1):
        r = parse(raw, parse_float=Decimal if n in frames else float)
        keys(r, "seq received_ns frame")
        events, ns = r["frame"], r["received_ns"]
        require(integer(r["seq"]) and r["seq"] == n and integer(ns, last, close - 1)
                and isinstance(events, list) and events, "IEX sequence or clock")
        require(n == 1 or ns - last < 90 * SECOND, "IEX receipt gap of at least 90 seconds")
        # Non-executable events still count as receipts. The native decoder
        # vetoes one-sided books and excludes prints from other venues.
        for event in events:
            tag = event["T"]
            require(event["S"] in roster and tag in ("q", "t", "s", "l", "c", "x"), "invalid IEX event")
            quotes += tag == "q" and event.get("bx") == event.get("ax") == "V"
            trades += tag == "t" and event.get("x") == "V"
        count += len(events)
        first, last = first or ns, ns
        for signal in frames.pop(n, ()):
            require(ns == signal["decision_ns"], "decision receipt mismatch")
            source_quote(events, signal, h)
    require(digest.hexdigest() == expected.lower(), "capture checksum")
    require(n == h["frames"] and not frames and count == totals["messages"]
            and quotes >= totals["ticks"] and trades >= totals["prints"] >= 2
            and first <= start and last >= close - SECOND, "incomplete IEX delivery")
    actual = dict(feed="iex", date=h["date"], symbols=symbols, input_sha256=digest.hexdigest(), frames=n,
                  first_received_ns=first, last_received_ns=last, open_ns=start, close_ns=close, complete=True)
    require(wire(evidence) == wire(actual), "capture evidence mismatch")


def costs(n, price, buy):
    def cents(x):
        return ((x + 9999) // 10000) * 10000
    p = n * price
    fee = cents(n * 3)
    if not buy:
        fee += cents((p * 206 + 9_999_999) // 10_000_000) + cents(min(n * 195, 9_790_000))
    return dict(regulatory=fee, friction=(p + 19999) // 20000)


def quote(q):
    keys(q, "ask bid ask_size bid_size")
    a, b, sa, sb = q["ask"], q["bid"], q["ask_size"], q["bid_size"]
    require(integer(b, 1) and integer(a, b + 1, 10**13)
            and all(integer(v, 1, 2**32 - 1) for v in (sa, sb)), "invalid quote")
    return a, b, sa, sb


def check_signal(s, order, choice, cap):
    keys(s, "frame symbol decision_ns quote_ns quote peers mask vector heads choice")
    t = order["issued"]
    require(integer(s["frame"], 1, cap["frames"]) and integer(s["decision_ns"]) and s["decision_ns"] == t
            and integer(s["quote_ns"], t - SECOND, t) and integer(s["symbol"], 1)
            and s["symbol"] == order["symbol"] and integer(s["peers"], 8, len(cap["symbols"]) - 2)
            and s["heads"] is None and s["choice"] == choice, "invalid admission")
    a, b, sa, sb = quote(s["quote"])
    n = min(sa // 10, 5_000_000_000 // a)
    entry = sum(costs(n, a, True).values())
    require(b >= 5_000_000 and (a - b) * 20_000 <= 5 * (a + b) and n > 0
            and (order["qty"], order["limit"], order["send_depth"], order["reserved"])
            == (n, a, sa, n * a + entry), "wrong size or reservation")
    x = s["vector"]
    require(isinstance(x, list) and len(x) == len(NAMES) and all(map(number, x)), "nonfinite or wrong feature vector")
    require(all(abs(x[i]) <= 1 for i in (3, 4, 21, 22, 36, 42, 43))
            and all(x[i] >= 0 for i in (11, 12, 14, 37)) and abs(x[30]) <= 1000
            and all(1 <= x[i] <= 2**64 and x[i] % 1 == 0 for i in (15, 16, 44, 45, 46))
            and x[46] >= 2 and x[45] >= x[44] and x[17:21] == [t - s["quote_ns"], sb, sa, s["peers"]],
            "invalid feature domain")
    # Spot-check identities in the fixed native feature order, without fitting on identifiers.
    spread = 20000 * (a - b) / (a + b)
    imbalance = (sb - sa) / (sb + sa)
    lag10, lag60 = .5 * (x[26] + x[23]) - x[25], .5 * (x[28] + x[24]) - x[27]
    z = max(-8, min(8, (x[32] - x[34]) / max(1, 1.4826 * x[37])))
    ratio = 5 * x[44] / x[45]
    ofi, refill = x[3], x[12]
    burst = ratio * x[42] * (1 + x[43]) / 2
    hurdle = (n * (a - b) + entry + sum(costs(n, b, False).values())) * 10000 / (n * a)
    r = min(50, max(-50, lag60))
    expected = {0: spread, 1: imbalance, 2: .5 * spread * imbalance, 9: x[5] - x[7], 10: x[6] - x[8],
                29: lag10, 30: lag60, 31: lag10 - lag60 / 6, 35: .5 * (x[33] + x[34]) - x[32], 38: z, 39: ratio}
    expected.update(enumerate((hurdle, n * a / 1e6, min(n, sb // 10) / n, burst, abs(burst),
                               burst * z, burst * ofi, burst * refill, r * ofi, r * refill, burst * x[40],
                               x[22] - ofi, burst * x[5], x[4] - x[42], burst * x[4], z * refill, r / hurdle), 47))
    require(all(math.isclose(x[i], v, rel_tol=1e-12, abs_tol=1e-12) for i, v in expected.items()),
            "inconsistent native features")
    follow = burst > 0 and z > 0 and x[25] > 0 and ofi > 0
    absorb = burst < 0 and x[5] >= 0 and refill > 0 and ofi > 0
    recover = lag60 > 0 and x[31] <= 0 and ofi > 0 and (refill > 0 or x[5] >= 0)
    mask = follow + 2 * absorb + 4 * recover
    sleeve = "absorption" if absorb else "continuation" if follow else "catch_up"
    require(integer(s["mask"], 1, 7) and s["mask"] == mask
            and choice == dict(sleeve=sleeve, edge_bps=None), "wrong union choice")


@dataclass
class Position:
    index: int
    order: dict
    fill: dict
    spy: float | None
    remaining: int
    net: int
    matched: float | None = 0.
    spent: Counter = field(default_factory=Counter)

    def sell(self, fill, spy, stats):
        n = -fill["delta"]
        purchase = n * self.fill["price"]
        proceeds = n * fill["price"] - sum(fill["costs"].values())
        self.spent[fill["price"]] += n
        self.remaining -= n
        self.net += proceeds
        if self.spy is None or spy is None:
            self.matched = None
            stats["unmarked_sales"] += 1
            return
        benchmark = purchase * (spy / self.spy - 1.)
        if self.matched is not None:
            self.matched += benchmark
        # Each matched sale carries its fraction of the entry charge, as in replay.rs.
        allocated = sum(self.fill["costs"].values()) * n / self.fill["delta"]
        stats["matched_principal_micros"] += purchase
        stats["matched_pnl_micros"] += proceeds - purchase - allocated
        stats["matched_spy_micros"] += benchmark


def execution(order, book, position):
    if book is None:
        return "NoBook", 0, 0, 0
    a, b, sa, sb = quote(book)
    buy = order["side"] == "Buy"
    price, depth = (a, sa) if buy else (b, sb)
    if (price > order["limit"] if buy else price < order["limit"]):
        return "Limit", 0, 0, 0
    room = depth // 10 - (0 if buy else position.spent[price])
    n = min(order["qty"], max(0, room))
    return (None if n else "Depth"), (n if buy else -n), price, depth


def paths(rows, report):
    """One response per admitted buy, collapsing every realized sale and retry."""
    cap = report["capture"]
    cutoff = cap["close_ns"] - 300 * SECOND
    cash = PARAMS["capital"]
    stats, retry = Counter(), Counter()
    positions, occupied, recent = {}, {}, deque()
    signals, labels = [], []
    previous = (0, 0)
    for row in rows:
        keys(row, "order choice signal fill miss spy_mid quote")
        o, s, spy = row["order"], row["signal"], row["spy_mid"]
        keys(o, "symbol issued arrival reported side qty limit reserved send_depth")
        i, t = o["symbol"], o["issued"]
        buy = o["side"] == "Buy"
        require(all(integer(v) for k, v in o.items() if k != "side") and o["side"] in ("Buy", "Sell")
                and 0 < i < len(cap["symbols"]) and 0 < o["send_depth"] < 2**32
                and 0 < o["limit"] <= 10**13 and 0 < o["qty"] <= 1000, "invalid order")
        require((t, i) > previous and t >= retry[i] and o["arrival"] == t + PARAMS["delay_ns"]
                and o["reported"] == o["arrival"] + PARAMS["report_ns"]
                and o["reported"] <= cap["last_received_ns"], "receipt timing or duplicate")
        previous = (t, i)
        retry[i] = o["reported"]
        require(spy is None or (number(spy) and 0 < spy < 10**13 and (2 * spy) % 1 == 0), "benchmark price")
        while recent and t - recent[0][0] >= 60 * SECOND:
            recent.popleft()
        require(len(recent) < 120, "order budget")
        if buy:
            require(i not in positions and cap["open_ns"] + 360 * SECOND <= t and o["arrival"] < cutoff
                    and sum(v for _, v in recent) < 40, "overlapping or ineligible buy")
            check_signal(s, o, row["choice"], cap)
            signals.append(s)
            labels.append((math.nan, math.nan))
            occupied = {k: end for k, end in occupied.items() if end > t}
            occupied[i] = cap["close_ns"]
            require(len(occupied) <= 4, "slot budget")
            stats["max_occupied"] = max(stats["max_occupied"], len(occupied))
        else:
            p = positions.get(i)
            require(p and s is None and row["choice"] == signals[p.index]["choice"] and not o["reserved"]
                    and o["qty"] == min(p.remaining, o["send_depth"] // 10 - p.spent[o["limit"]])
                    and (report["locked"] or t >= min(cutoff, p.order["arrival"] + report["hold"] * SECOND)),
                    "unowned or inconsistent exit")
        recent.append((t, buy))
        stats["buy_orders" if buy else "sell_orders"] += 1
        reason, delta, price, depth = execution(o, row["quote"], positions.get(i))
        require(row["miss"] == reason, "incorrect miss")
        if reason:
            require(row["fill"] is None, "fill on a miss")
            stats[{"NoBook": "missing_arrival_book", "Limit": "limit_misses", "Depth": "depth_misses"}[reason]] += 1
            if buy:
                if reason != "NoBook":
                    labels[-1] = (0., 0.)
                occupied[i] = o["reported"]
                retry[i] += SECOND
            continue
        n = abs(delta)
        fees = costs(n, price, buy)
        cash -= delta * price + sum(fees.values())
        remaining = n if buy else positions[i].remaining - n
        fill = {k: o[k] for k in ("symbol", "issued", "arrival", "limit", "send_depth")}
        fill.update(price=price, delta=delta, arrival_depth=depth, costs=fees, cash_after=cash, holdings_after=remaining)
        require(cash >= 0 and wire(row["fill"]) == wire(fill), "fill conservation or fee mismatch")
        stats["fees_micros"] += fees["regulatory"]
        stats["friction_micros"] += fees["friction"]
        stats["partial"] += n < o["qty"]
        stats["bought_micros" if buy else "sold_micros"] += n * price
        stats["entries" if buy else "sales"] += 1
        if buy:
            positions[i] = Position(len(labels) - 1, o, fill, spy, n, -n * price - sum(fees.values()))
        else:
            p.sell(fill, spy, stats)
            if p.remaining == 0:
                del positions[i]
                stats["exits"] += 1
                occupied[i] = o["reported"]
                retry[i] += SECOND
                if p.matched is not None:
                    requested = p.order["limit"] * p.order["qty"]
                    labels[p.index] = (p.net * 10000 / requested, (p.net - p.matched) * 10000 / requested)
    require(not positions and signals and report["cash_micros"] == cash
            and report["pnl_micros"] == cash - PARAMS["capital"], "unfinished or unreconciled replay")
    return signals, np.asarray(labels, dtype=np.float64), stats


def check_report(r, hold):
    keys(r, "format capture decisions names params arm hold events stats locked flat complete cash_micros "
            "reserved_micros pnl_micros residuals spy_session_bps policy model_sha256 output_sha256")
    require(r["format"] == "aranzal-iex-replay-1" and r["policy"] == "rules" and r["arm"] == "union"
            and r["model_sha256"] is None and integer(r["hold"]) and r["hold"] == hold and hold in HOLDS
            and r["names"] == NAMES and wire(r["params"]) == wire(PARAMS), "wrong replay settings")
    require(r["flat"] is True and r["complete"] is True and r["capture"]["complete"] is True
            and type(r["locked"]) is bool and r["residuals"] == [] and integer(r["reserved_micros"], 0, 0)
            and integer(r["cash_micros"]) and type(r["pnl_micros"]) is int
            and (r["spy_session_bps"] is None or number(r["spy_session_bps"])), "incomplete replay")
    d, e = r["decisions"], r["events"]
    keys(e, "messages ticks prints")
    keys(d, "arm hold frames messages quote_events prints quoted_names vetoed_names unobserved observed "
            "outside_arm eligible abstentions accepted spy_trading_confirmed trading_confirmed stopped")
    require(all(integer(v) for v in e.values()) and all(integer(v) for k, v in d.items()
            if k not in ("arm", "stopped", "spy_trading_confirmed")) and d["stopped"] is False
            and d["arm"] == "union" and d["hold"] == hold and d["frames"] == r["capture"]["frames"]
            and (d["messages"], d["quote_events"], d["prints"]) == (e["messages"], e["ticks"], e["prints"])
            and d["quoted_names"] == d["vetoed_names"] + d["unobserved"] + d["observed"] <= e["ticks"]
            and d["observed"] == d["outside_arm"] + d["eligible"] and d["abstentions"] == 0
            and d["eligible"] == d["accepted"] >= r["stats"]["buy_orders"]
            and e["messages"] >= e["ticks"] + e["prints"], "decision counts")


def reconcile(actual, stats):
    keys(actual, "buy_orders sell_orders limit_misses depth_misses missing_arrival_book partial entries exits "
                 "sales unmarked_sales bought_micros sold_micros fees_micros friction_micros matched_spy_micros "
                 "matched_pnl_micros matched_principal_micros equity_peak_micros max_observed_drawdown "
                 "missing_mark_events max_occupied")
    for k, v in actual.items():
        if k in ("matched_spy_micros", "matched_pnl_micros"):
            require(number(v) and math.isclose(v, stats[k], rel_tol=1e-12, abs_tol=1e-6), k)
        elif k == "max_observed_drawdown":
            require(number(v) and 0 <= v <= 1, k)
        elif k == "equity_peak_micros":
            require(integer(v, PARAMS["capital"]), k)
        else:
            require(integer(v) and (k == "missing_mark_events" or v == stats[k]), k)


def load_session(capture, digest, orders, report, hold):
    raw = Path(report).read_bytes()
    r = parse(raw)
    check_report(r, hold)
    h = sha256()
    signals, y, stats = paths(map(parse, lines(orders, h)), r)
    require(h.hexdigest() == r["output_sha256"], "orders checksum")
    reconcile(r["stats"], stats)
    cap = r["capture"]
    check_capture(capture, digest, cap, signals, r["events"])
    observed = int(np.isfinite(y[:, 0]).sum())
    require(observed > 0 and not np.isinf(y).any(), "no usable responses")
    day = Day(cap["date"].replace("-", ""), np.array([s["symbol"] for s in signals], dtype=np.int64),
              np.array([s["decision_ns"] for s in signals], dtype=np.int64),
              np.array([s["vector"] for s in signals], dtype=np.float64), y, cap["close_ns"])
    return day, dict(capture=cap, output_sha256=h.hexdigest(), report_sha256=sha256(raw).hexdigest(),
                     attempts=len(signals), observed=observed, censored=len(signals) - observed,
                     stats=r["stats"], locked=r["locked"])


def flatten(tree):
    """Preorder, local indices, numerical <= and already scaled leaves."""
    nodes = []

    def walk(branch, depth):
        idx = len(nodes)
        nodes.append(None)
        if "leaf_value" in branch:
            nodes[idx] = dict(feature=-1, left=0, right=0, value=branch["leaf_value"])
        else:
            require(depth < 3 and branch["decision_type"] == "<=" and branch["missing_type"] == "None"
                    and integer(branch["split_feature"], 0, len(NAMES) - 1), "unsupported tree")
            nodes[idx] = dict(feature=branch["split_feature"], value=branch["threshold"],
                              left=walk(branch["left_child"], depth + 1), right=walk(branch["right_child"], depth + 1))
        return idx

    walk(tree["tree_structure"], 0)
    return dict(nodes=nodes)


def fit_head(x, target, kind):
    y = np.clip(target, -100., 100.)
    require(len(y) >= 1000 and x.shape == (len(y), len(NAMES)) and np.isfinite(x).all()
            and np.isfinite(target).all() and np.ptp(y) > 0, "inadequate numeric context")
    if kind == "boosted":
        import lightgbm as lgb

        model = lgb.train(BOOST, lgb.Dataset(x, label=y, feature_name=NAMES), num_boost_round=64)
        raw = model.dump_model()
        require(not raw["average_output"] and raw["num_tree_per_iteration"] == 1
                and len(raw["tree_info"]) == 64, "insufficient support for 64 trees")
        return dict(kind=kind, trees=[flatten(tree) for tree in raw["tree_info"]])
    require(kind == "linear", "unknown estimator")
    center, scale = x.mean(0), x.std(0)
    scale[scale == 0] = 1
    z = np.clip((x - center) / scale, -5., 5.)
    # Clipping shifts the mean. Center again for an unpenalized intercept.
    z0 = z.mean(0)
    z -= z0
    w = np.linalg.solve(z.T @ z + np.eye(len(NAMES)) * (.01 * len(y)), z.T @ (y - y.mean()))
    return dict(kind=kind, count=len(y), center=center.tolist(), scale=scale.tolist(),
                weights=w.tolist(), intercept=float(y.mean() - z0 @ w))


def train(outdir, sessions, hold, kind, weights=None):
    dest = Path(outdir)
    if dest.exists() or dest.is_symlink():
        raise FileExistsError(dest)
    require(len(sessions) == 3 and (weights is None or hold == 120), "three sessions, grid only at 120 s")
    days, reports = [], []
    for session in sessions:
        day, info = load_session(*session, hold)
        if days:
            require(day.yyyymmdd > days[-1].yyyymmdd, "sessions must be strictly chronological")
            require(info["capture"]["symbols"] == reports[0]["capture"]["symbols"], "roster changed")
        days.append(day)
        reports.append(info)
    x, y = np.vstack([d.x for d in days]), np.vstack([d.y for d in days])
    valid = np.isfinite(y).all(1)
    x, y = x[valid], y[valid]
    model = wire(dict(version="aranzal-iex-pressure-1", names=NAMES, hold=hold, through=days[-1].close_ns,
                      n=len(x), heads=[fit_head(x, target, kind) for target in y.T]))
    manifest = dict(sessions=reports, hold=hold, through=days[-1].close_ns, n=len(x), params=PARAMS,
                    policy="rules", arm="union", kind=kind, numpy=np.__version__,
                    targets=["net_bps_requested", "excess_bps_requested"],
                    model_sha256=sha256(model).hexdigest(), trainer_sha256=sha256(Path(__file__).read_bytes()).hexdigest())
    if kind == "boosted":
        from importlib.metadata import version
        manifest.update(lightgbm=version("lightgbm"), options=BOOST)
    artifacts = {"model.json": model}
    if weights is not None:
        size = len(reports[0]["capture"]["symbols"])
        artifacts["grid.json"], manifest["grid"] = fit_grid(days, Path(weights), symbol_count=size)
        require(sha256(artifacts["grid.json"]).hexdigest() == manifest["grid"]["sha256"], "grid checksum")
    artifacts["manifest.json"] = wire(manifest)
    # Publish the complete set only after successful training and readback.
    with TemporaryDirectory(dir=dest.parent) as tmp:
        for name, payload in artifacts.items():
            path = Path(tmp, name)
            path.write_bytes(payload)
            require(path.read_bytes() == payload, "artifact readback")
        if dest.exists() or dest.is_symlink():
            raise FileExistsError(dest)
        Path(tmp).rename(dest)
    return manifest


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("outdir", type=Path)
    p.add_argument("--session", nargs=4, action="append", required=True, metavar=("CAPTURE", "SHA256", "ORDERS", "REPORT"))
    p.add_argument("--hold", type=int, choices=HOLDS, required=True)
    p.add_argument("--kind", choices=("linear", "boosted"), required=True)
    p.add_argument("--weights", type=Path)
    args = p.parse_args()
    manifest = train(args.outdir, args.session, args.hold, args.kind, args.weights)
    print(json.dumps({k: manifest[k] for k in ("n", "through", "model_sha256")}))


if __name__ == "__main__":
    main()
