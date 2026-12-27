"""Synthetic receipts only. No broker, model download or market history."""
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re

import numpy as np
import pytest

from python import fit


N = 1_000_000_000
ROSTER = ["SPY", "XYZ", "AA", "BB", "CC", "DD", "EE", "FF", "GG", "HH"]
CHOICE = dict(sleeve="continuation", edge_bps=None)


def signal(frame, t):
    # A 199-share request. The arrival at the limit can execute only 50.
    z = 20_000 / 4_999
    ofi = 10 / 19
    spread = 20_000 / 5_001
    hurdle = 2_657_600 * 10_000 / 4_976_990_000
    x = [spread, .2, .1 * spread, ofi, 1, z, z, 0, 0, z, z, z, 0, 2, z, 4, 50, 0, 6000, 4000,
         8, 0, 0, 0, 0, z, 0, z, 0, -z, -z, -5 * z / 6, z, 0, 0, -z, 0, 0, z, 5, 2, 2, 1, 1, 50, 50, 2,
         hurdle, 4976.99, 1, 5, 5, 5 * z, 5 * ofi, 0, -z * ofi, 0, 10, -ofi, 5 * z, 0, 5, 0, -z / hurdle]
    return dict(frame=frame, symbol=1, decision_ns=t, quote_ns=t,
                quote=dict(bid=25_000_000, ask=25_010_000, bid_size=6000, ask_size=4000),
                vector=x, peers=8, mask=1, choice=CHOICE, heads=None)


def receipt(t, *, frame=None, miss=None, final=False):
    buy = frame is not None
    price = 25_010_000 if buy else 24_990_000
    n = 199 if buy else (40 if final else 50)
    depth = 4000 if buy else 5000
    order = dict(symbol=1, issued=t, arrival=t + 394_000_000, reported=t + 591_000_000,
                 side="Buy" if buy else "Sell", qty=n, limit=price, send_depth=depth,
                 reserved=4_977_248_850 if buy else 0)
    if buy:
        delta, reg, friction, available, balance, shares = 50, 10000, 62525, 500, 98_749_427_475, 50
    elif not final:
        delta, reg, friction, available, balance, shares = -10, 30000, 12495, 100, 98_999_284_980, 40
    else:
        delta, reg, friction, available, balance, shares = -40, 50000, 49980, 5000, 99_998_785_000, 0
    fill = dict(symbol=1, issued=t, arrival=order["arrival"], limit=price, price=price, delta=delta,
                costs=dict(regulatory=reg, friction=friction), send_depth=depth,
                arrival_depth=available, holdings_after=shares, cash_after=balance)
    book = dict(ask=price if buy else 25_000_000, bid=25_000_000 if buy else price,
                ask_size=available if buy else 4000, bid_size=5000 if buy else available)
    if miss == "NoBook":
        book = None
    elif miss == "Depth":
        book["ask_size"] = 9
    elif miss == "Limit":
        book["ask"] += 10000
    spy = 300 if buy else (297 if final else 303)
    return dict(order=order, choice=CHOICE, signal=signal(frame, t) if buy else None,
                miss=miss, fill=None if miss else fill, quote=book, spy_mid=spy * 1e6)


def fixture(day="2026-12-21", misses=3, hold=120, hour=16, roster=ROSTER):
    start, close = fit.calendar(day, hour)
    t = start + 360 * N
    rows = [receipt(t, frame=2), receipt(t + hold * N + 394_000_000), receipt(t + (hold + 1) * N, final=True)]
    for i in range(misses):
        why = ("NoBook", "Depth", "Limit")[min(i, 2)]
        rows.append(receipt(t + (hold + 4 + 3 * i) * N, frame=i + 3, miss=why))

    frames = []

    def stamp(ns):
        return datetime.fromtimestamp(ns // N, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def frame(ns, events):
        frames.append(dict(seq=len(frames) + 1, received_ns=ns, frame=events))

    def admin(ns):
        # Receipt-only CTA notice, incapable of creating a mark or a grant.
        frame(ns, [dict(T="s", S="SPY", t=stamp(ns), z="B", sc="C",
                       sm="No Market Imbalance", rc="", rm="")])

    def advance(ns):
        while ns - frames[-1]["received_ns"] > 60 * N:
            admin(frames[-1]["received_ns"] + 60 * N)

    admin(start)
    for row in rows:
        sig = row["signal"]
        if sig:
            ns = sig["decision_ns"]
            advance(ns)
            trades = [dict(T="t", S="XYZ", z="C", x="V", t=stamp(ns), p=25, s=25, c=["@"], i=ns - i) for i in (2, 1)]
            q = dict(T="q", S="XYZ", t=stamp(ns), ap=25.01, bp=25, bs=6000, bx="V", ax="V",
                     **{"as": 4000}, c=["R"], z="C")
            frame(ns, [*trades, q])
            sig["frame"] = len(frames)
    advance(close - N)
    admin(close - N)
    header = dict(format="aranzal-iex-1", feed="iex", date=day, close_hour=hour, symbols=roster,
                  channels=sorted(fit.CHANNELS), lot_sizes=[1] * len(roster), frames=len(frames))
    cap = dict(feed="iex", date=day, symbols=roster, frames=len(frames), first_received_ns=start, last_received_ns=close - N,
               open_ns=start, close_ns=close, complete=True)
    n = 1 + misses
    decisions = dict(arm="union", hold=hold, frames=len(frames), messages=len(frames) + 2 * n,
                     quote_events=n, prints=2 * n, quoted_names=n, vetoed_names=0,
                     unobserved=0, observed=n, outside_arm=0, eligible=n, accepted=n, abstentions=0,
                     spy_trading_confirmed=True, trading_confirmed=10, stopped=False)
    stats = dict(buy_orders=n, sell_orders=2, limit_misses=misses - 2, depth_misses=1, missing_arrival_book=1,
                 partial=2, entries=1, exits=1, sales=2, unmarked_sales=0, bought_micros=1_250_500_000,
                 sold_micros=1_249_500_000, fees_micros=90000, friction_micros=125000,
                 matched_spy_micros=-7_503_000., matched_pnl_micros=-1_215_000., matched_principal_micros=1_250_500_000,
                 equity_peak_micros=100_000_000_000, max_observed_drawdown=.00001215, missing_mark_events=0, max_occupied=1)
    report = dict(format="aranzal-iex-replay-1", capture=cap, names=fit.NAMES, params=fit.PARAMS.copy(), policy="rules",
                  model_sha256=None, arm="union", hold=hold, decisions=decisions, stats=stats,
                  events=dict(messages=len(frames) + 2 * n, ticks=n, prints=2 * n), locked=False,
                  flat=True, complete=True, cash_micros=99_998_785_000, reserved_micros=0, pnl_micros=-1_215_000,
                  residuals=[], spy_session_bps=None)
    return [header, *frames], rows, report


def write(tmp_path, frames, rows, report):
    stem = tmp_path / report["capture"]["date"]
    a, b, c = (stem.with_suffix(s) for s in (".capture", ".orders", ".report"))
    a.write_bytes(b"".join(map(fit.wire, frames)))
    b.write_bytes(b"".join(map(fit.wire, rows)))
    digest = sha256(a.read_bytes()).hexdigest()
    report["capture"]["input_sha256"] = digest
    report["output_sha256"] = sha256(b.read_bytes()).hexdigest()
    c.write_bytes(fit.wire(report))
    return a, digest, b, c


def test_feature_order():
    rust = (Path(__file__).resolve().parents[1] / "src" / "model.rs").read_text()
    names = rust.split("pub const NAMES:", 1)[1].split("= [", 1)[1].split("];", 1)[0]
    assert re.findall(r'"([a-z0-9_]+)"', names) == fit.NAMES
    assert len(fit.NAMES) == 64


@pytest.mark.parametrize("hold", [30, 120, 300])
def test_realized_paths(tmp_path, hold):
    args = write(tmp_path, *fixture(hold=hold))
    day, audit = fit.load_session(*args, hold)
    assert day.x.shape == (4, 64)
    assert audit["attempts"] == 4 and audit["observed"] == 3
    # 50 bought out of 199 requested. Sale quantities 10 and 40, SPY +1% then -1%.
    np.testing.assert_allclose(day.y[0], np.array([-1_215_000, 6_288_000]) * 10000 / 4_976_990_000)
    assert np.isnan(day.y[1]).all() and not day.y[2:].any()


def test_missing_component_censors_whole_attempt(tmp_path):
    frames, rows, r = fixture()
    rows[2]["spy_mid"] = None
    r["stats"].update(unmarked_sales=1, matched_principal_micros=250_100_000,
                      matched_spy_micros=2_501_000., matched_pnl_micros=-257_000.)
    day, audit = fit.load_session(*write(tmp_path, frames, rows, r), 120)
    assert np.isnan(day.y[:2]).all() and audit["censored"] == 2


@pytest.mark.parametrize("field,value", [
    ("capture.feed", "other"), ("complete", False), ("flat", False), ("policy", "fitted"), ("model_sha256", "a" * 64), ("arm", "all"),
    ("hold", 30), ("names", fit.NAMES[::-1]), ("reserved_micros", 1), ("residuals", [[1, 0, {}]]),
    ("pnl_micros", -1), ("cash_micros", 0), ("capture.close_ns", 0), ("capture.complete", False),
    ("params.stress", True), ("params.delay_ns", 1), ("params.report_ns", 0), ("params.capital", 100000),
    ("decisions.observed", 0), ("decisions.stopped", True), ("stats.matched_spy_micros", 0),
    ("stats.max_occupied", 5), ("stats.buy_orders", 1), ("stats.fees_micros", 1),
])
def test_reject_report_drift(tmp_path, field, value):
    frames, rows, r = fixture()
    obj = r
    *parents, key = field.split(".")
    for parent in parents:
        obj = obj[parent]
    obj[key] = value
    with pytest.raises(ValueError):
        fit.load_session(*write(tmp_path, frames, rows, r), 120)


@pytest.mark.parametrize("field,value", [
    ("0.signal.symbol", 0), ("0.order.qty", 198), ("0.signal.quote_ns", 0),
    ("0.signal.heads", [1., 2.]), ("0.signal.frame", 1), ("1.fill.costs.friction", 12494),
    ("0.order.reported", 99), ("0.choice", dict(sleeve="absorption", edge_bps=None)),
    ("0.signal.mask", 0), ("5.miss", "NoBook"), ("0.signal.vector.1", -.8), ("0.quote.ask", 25_010_001),
    ("0.fill.holdings_after", 49), ("0.signal.vector.4", True), ("2.quote.bid_size", 400),
    ("0.future_return", 1.), ("1.order.limit", 24_990_001), ("0.order.reserved", 0),
])
def test_reject_redigested_receipts(tmp_path, field, value):
    frames, rows, r = fixture()
    obj = rows
    *parents, key = field.split(".")
    for part in parents:
        obj = obj[int(part) if isinstance(obj, list) else part]
    obj[int(key) if isinstance(obj, list) else key] = value
    with pytest.raises(ValueError):
        fit.load_session(*write(tmp_path, frames, rows, r), 120)


@pytest.mark.parametrize("fault", [
    "quote", "venue", "trade", "feed", "clock", "seq", "incomplete", "duplicate", "timestamp",
    "reorder", "unresolved", "overlap", "hold",
])
def test_reject_redigested_source_and_path_defects(tmp_path, fault):
    frames, rows, r = fixture()
    delivery = frames[rows[0]["signal"]["frame"]]
    q = delivery["frame"][-1]
    match fault:
        case "quote":
            q["ap"] = 25.05
        case "venue":
            q["ax"] = "P"
        case "trade":
            delivery["frame"][0]["x"] = "Q"
        case "feed":
            frames[0]["feed"] = "other"
        case "clock":
            delivery["received_ns"] += 1
        case "seq":
            frames[1]["seq"] = 2
        case "incomplete":
            frames[-1]["received_ns"] -= 1
        case "duplicate":
            frames[0]["symbols"] = ["SPY"] * 10
        case "timestamp":
            q["t"] = q["t"][:-1] + ".000000001Z"
        case "reorder":
            rows.reverse()
        case "unresolved":
            del rows[2:]
        case "overlap":
            rows.insert(1, rows[0])
        case "hold":
            o = rows[1]["order"]
            for k in ("issued", "arrival", "reported"):
                o[k] -= N
            rows[1]["fill"].update(issued=o["issued"], arrival=o["arrival"])
    with pytest.raises(ValueError):
        fit.load_session(*write(tmp_path, frames, rows, r), 120)


def test_historical_lot_reference(tmp_path):
    frames, rows, r = fixture("2025-10-30")
    frames[0]["lot_sizes"][1] = 100
    for row in rows:
        if not row["signal"]:
            continue
        q = frames[row["signal"]["frame"]]["frame"][-1]
        q["bs"], q["as"] = 60, 40
    fit.load_session(*write(tmp_path, frames, rows, r), 120)
    frames[0]["lot_sizes"][1] = None
    with pytest.raises(ValueError, match="decision quote"):
        fit.load_session(*write(tmp_path, frames, rows, r), 120)


def test_byte_receipts(tmp_path):
    inputs = write(tmp_path, *fixture())
    a, digest, b, c = inputs
    with pytest.raises(ValueError, match="capture checksum"):
        fit.load_session(a, "f" * 64, b, c, 120)
    b.write_bytes(b.read_bytes().replace(b'{"choice"', b'{ "choice"', 1))
    with pytest.raises(ValueError, match="orders checksum"):
        fit.load_session(*inputs, 120)
    c.write_bytes(b'{"arm":"union",' + c.read_bytes()[1:])
    with pytest.raises(ValueError, match="duplicate"):
        fit.load_session(a, digest, b, c, 120)


@pytest.mark.parametrize("day,hour", [
    ("2026-12-25", 16), ("2026-12-24", 16), ("2026-12-23", 13), ("2029-01-03", 16),
    ("2026-12-26", 16), ("2027-11-26", 16), ("2028-07-03", 16), ("2026-1-2", 16),
])
def test_calendar(day, hour):
    with pytest.raises(ValueError):
        fit.calendar(day, hour)


def test_minimum_dates_and_roster(tmp_path):
    def make(day, roster=ROSTER):
        return write(tmp_path, *fixture(day, roster=roster))
    a, b, c = [make("2026-12-" + k) for k in ("21", "22", "23")]
    dest = tmp_path / "trained"
    for sessions in ([a, b], [a, b, c, c], [a, c, b], [a, b, b], [a, b, c]):
        with pytest.raises(ValueError):
            fit.train(dest, sessions, 120, "linear")
    with pytest.raises(ValueError, match="roster"):
        fit.train(dest, [a, b, make("2026-12-23", ROSTER[:-1] + ["JJ"])], 120, "linear")
    assert not dest.exists()


def test_full_cli_and_chronology(tmp_path, monkeypatch):
    argv = ["fit", str(tmp_path / "model"), "--hold", "120", "--kind", "linear"]
    for day in ("2026-12-22", "2026-12-23", "2026-12-24"):
        args = write(tmp_path, *fixture(day, misses=334, hour=13 if day.endswith("24") else 16))
        argv += ["--session", *map(str, args)]
    monkeypatch.setattr("sys.argv", argv)
    fit.main()
    payload = (tmp_path / "model/model.json").read_bytes()
    m = json.loads(payload)
    audit = json.loads((tmp_path / "model/manifest.json").read_bytes())
    assert m["version"] == "aranzal-iex-pressure-1" and m["hold"] == 120
    assert m["n"] == 1002 and len(m["heads"]) == 2
    assert m["through"] == fit.calendar("2026-12-24", 13)[1]
    assert m["names"] == fit.NAMES and audit["model_sha256"] == sha256(payload).hexdigest()
    assert all(day["censored"] == 1 and len(day["report_sha256"]) == 64 for day in audit["sessions"])
    assert all(h["kind"] == "linear" and h["count"] == 1002 and len(h["weights"]) == 64 for h in m["heads"])
    with pytest.raises(FileExistsError):
        fit.main()
    # A grid request cannot silently publish an ordinary head when the weights are missing.
    argv[1] = str(tmp_path / "invalid")
    argv.extend(["--weights", str(tmp_path / "unknown.safetensors")])
    with pytest.raises(ValueError, match="local safetensors"):
        fit.main()
    assert not (tmp_path / "invalid").exists()


def test_linear_centering_and_clipping():
    x = np.zeros((1500, 64))
    x[:, 0] = np.arange(1500)
    x[-1, 0] = 50000
    y = .1 * x[:, 0]
    h = fit.fit_head(x, y, "linear")
    z = np.clip((x[:, 0] - x[:, 0].mean()) / x[:, 0].std(), -5., 5.)
    yc = np.minimum(y, 100)
    weight = (z - z.mean()) @ (yc - yc.mean()) / (np.sum((z - z.mean())**2) + 15)
    np.testing.assert_allclose(h["weights"][0], weight)
    np.testing.assert_allclose(h["intercept"], yc.mean() - z.mean() * weight)
    assert h["scale"][1:] == [1.] * 63
    for target in (np.full(1500, np.nan), y + 101, np.ones(1500)):
        with pytest.raises(ValueError):
            fit.fit_head(x, target, "linear")
    with pytest.raises(ValueError, match="64 trees"):
        fit.fit_head(x, y, "boosted")


def test_full_precision_tree_parity():
    import lightgbm as lgb

    rng = np.random.default_rng(314)
    x = rng.normal(size=(6400, 64))
    y = 2 * x[:, 3] - x[:, 9] + .75 * x[:, 22]**2
    head = json.loads(fit.wire(fit.fit_head(x, y, "boosted")))
    native = lgb.train(fit.BOOST, lgb.Dataset(x, label=y, feature_name=fit.NAMES), num_boost_round=64)
    def predict(row):
        score = 0.
        for tree in head["trees"]:
            nodes = tree["nodes"]
            node = nodes[0]
            while node["feature"] >= 0:
                node = nodes[node["left" if row[node["feature"]] <= node["value"] else "right"]]
            score += node["value"]
        return score
    assert len(head["trees"]) == 64 and head["kind"] == "boosted"
    np.testing.assert_array_equal([predict(r) for r in x[:100]], native.predict(x[:100], num_threads=2))

def test_watchdog_and_one_sided_receipt(tmp_path):
    frames, rows, r = fixture()
    # The source frame is untouched. An invalid bid elsewhere must not
    # become a signal or render the whole recording unreadable.
    frames[2]["frame"][0] = dict(T="q", S="XYZ", t=frames[2]["frame"][0]["t"],
                                z="C", bx=" ", ax="V", bp=0, ap=25, bs=0, **{"as": 500}, c=["R"])
    frames[2]["received_ns"] = frames[1]["received_ns"] + 90 * N - 1
    fit.load_session(*write(tmp_path, frames, rows, r), 120)
    frames[2]["received_ns"] += 1
    with pytest.raises(ValueError, match="90 seconds"):
        fit.load_session(*write(tmp_path, frames, rows, r), 120)
